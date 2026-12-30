import {
  ANTIGRAVITY,
  capabilityOf,
  compileAntigravityPolicy,
  createCoreDecide,
  createDecisionHandler,
  createMcpGate,
  createPolicyBundle,
  createPolicySource,
  DEFAULT_OWN_MCP_SERVER,
  guardPaths,
  mapToolCall,
  toHookResponse,
  type AdapterDecision,
  type BackendAccess,
  type DecisionRecord,
  type HookInput,
  type MappedCall,
  type PolicyAttribution,
  type RawToolCall,
  type SessionPair,
  V2_AGENT,
} from "@armorantigravity/adapter";
import { DEFAULT_POLICY_SOURCE, toAuditRow, type AuditStatus, type Capability, type CompiledPolicy, type Decision, type Session as CoreSession, type SessionID, type ToolCall as CoreToolCall } from "@armorantigravity/core";
import { callIdOf, createAgySource, evidencePlugin, type EvidenceRecorder } from "@armorantigravity/evidence";
import {
  callScope,
  conversationKey,
  createIntentRuntime,
  createSessionStores,
  intentKeeper,
  intentRegistration,
  OWN_TOOLS,
  ownToolName,
  pathDrift,
  pendingFor,
  withIntent,
  writeState,
  type Conversation,
  type ConversationRef,
  type IntentKeeper,
  type IntentRuntime,
  type PolicyView,
  type Token,
} from "@armorantigravity/intent";
import type { HookPayload, HookResponse, Surface } from "@armorantigravity/protocol";
import { parseJsonc } from "@armorantigravity/protocol/jsonc";
import type { IntentToken } from "@armoriq/sdk-dev";
import { ROUTES } from "@armoriq/sdk-dev/plugin";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { DaemonContext, DaemonPlugin, HookContext, PluginRegistration } from "./plugin.ts";
import { loginBinding, type AuthState, type FailClosed } from "./auth.ts";
import { approvedServers, createHoldResolver, type HoldSession } from "./hold.ts";
import type { ReadyEdge } from "./edge.ts";
import { createKeeperRunner } from "./keeper.ts";
import type { Reachability } from "./reachability.ts";
import { APP_DATA_DIRS } from "./surface.ts";

const MAX_OPEN_CALLS = 10_000;
const ORG_MODE_WAIT_MS = 3_000;

type PostToolUse = Extract<HookPayload, { event: "PostToolUse" }>;
type PreToolUse = Extract<HookPayload, { event: "PreToolUse" }>;
type OpenCall = {
  readonly surface: Surface;
  readonly call: CoreToolCall;
  readonly decision: Decision;
  readonly attribution: PolicyAttribution;
  readonly capability: Capability;
  readonly at: number;
  readonly orgMonitor: boolean;
};

const BUILTIN_ATTRIBUTION: PolicyAttribution = { source: "builtin", v2: null, ruleId: null, shadow: [] };

// conmap's audit DTO rejects unknown top-level fields, so the deciding source rides in `input`
// under a key every ArmorIQ plugin shares. A blocked v2 row also carries `output.matchedPolicy`,
// the shape the console reads to name the policy (conmap iap.service matchedPolicy()).
function withAttribution<T extends { input: Record<string, unknown>; output?: Record<string, unknown>; status: AuditStatus }>(row: T, a: PolicyAttribution): T {
  const ruleId = a.v2?.rule ?? a.ruleId;
  row.input = {
    ...row.input,
    armoriq_policy: {
      source: a.source,
      ...(a.v2 ? { policy_id: a.v2.policyId, policy_name: a.v2.policyName, policy_hash: a.v2.policyHash } : {}),
      ...(ruleId ? { rule_id: ruleId } : {}),
      ...(a.shadow.length ? { shadow: a.shadow.map((s) => ({ policy_id: s.policyId, policy_name: s.policyName, verdict: s.verdict, rule_id: s.rule })) } : {}),
    },
  };
  if (a.v2 && row.status === "blocked" && row.output === undefined) {
    row.output = { matchedPolicy: { policyId: a.v2.policyId, name: a.v2.policyName, policyVersion: a.v2.policyHash } };
  }
  return row;
}

export const DOCTOR_COMMAND = "armorantigravity status";

// Evidence is set up first so the guard can hand it every decision; the daemon runs setups in order.
export function armoriqPlugins(): readonly DaemonPlugin[] {
  let recorder: EvidenceRecorder | null = null;
  // agy's transcript names no model; every hook payload does, and hooks arrive before the turn end
  // that reads the transcript.
  const models = new Map<string, string>();
  const appDirs = Object.entries(APP_DATA_DIRS).map(([name, surface]) => ({ dir: path.join(homedir(), ".gemini", name), surface }));
  const source = createAgySource({ appDirs, modelOf: (id) => models.get(id) });
  return [
    {
      name: "models",
      setup: () => ({
        observe(event) {
          if (event.kind === "hook" && event.hook.payload.modelName) models.set(event.hook.payload.conversationId, event.hook.payload.modelName);
        },
      }),
    },
    evidencePlugin({ source, onRecorder: (r) => (recorder = r) }),
    {
      name: "guard",
      setup(ctx) {
        if (!recorder) throw new Error("the evidence plugin must be set up before the guard");
        return guardRegistration(ctx, recorder, ctx.reachability);
      },
    },
  ];
}

function guardRegistration(ctx: DaemonContext, recorder: EvidenceRecorder, reachability: Reachability): PluginRegistration {
  const { log, auth } = ctx;
  const home = homedir();
  const access = (): BackendAccess | null => {
    const login = auth.uploadLogin();
    return login ? { login, client: `${auth.client.product}/${auth.client.version}` } : null;
  };
  const currentEdge = () => {
    const login = auth.uploadLogin();
    return login ? ctx.edges.for(login) : null;
  };
  const noteOutcome = (outcome: unknown, edge: { loginTag: string }) => {
    const login = auth.uploadLogin();
    if (login && ctx.edges.for(login)?.loginTag === edge.loginTag) ctx.reachability.note(login, outcome, "probe");
  };
  const policy = createPolicySource({
    path: path.join(ctx.paths.dataDir, "policy.json"),
    compile: compileAntigravityPolicy,
    defaultSource: DEFAULT_POLICY_SOURCE,
    edge: currentEdge,
    onOutcome: noteOutcome,
    log,
    onOrgMode: (mode) => {
      const before = auth.mode();
      auth.orgMode.set(mode);
      if (auth.mode() !== before) log.info("workspace mode changed", { mode: mode.mode, notices: mode.notices });
    },
  });
  const bundle = createPolicyBundle({ edge: currentEdge, dataDir: ctx.paths.dataDir, log, onOutcome: noteOutcome });
  const mcpGate = createMcpGate({ access, listServers: () => currentEdge()?.request(ROUTES.mcpServers, "background") ?? null, log, ownServer: DEFAULT_OWN_MCP_SERVER });
  const syncOrg = () => {
    void policy.refresh();
    void bundle.refresh();
    void mcpGate.sync();
  };

  const knownMcpServers = () => [...mcpGate.statuses().keys(), ...configuredMcpServers()];
  const stores = createSessionStores();
  const keeper = createKeeperRunner({ stores, edges: ctx.edges, auth, log });
  const currentKeeper = (): IntentKeeper | null => {
    const login = auth.uploadLogin();
    const edge = login ? ctx.edges.for(login) : null;
    return login && edge ? intentKeeper(stores, edge, () => keeper.kick(login)) : null;
  };
  const runtime: IntentRuntime = createIntentRuntime({
    login: () => auth.uploadLogin(),
    keeper: currentKeeper,
    mode: () => auth.mode(),
    policy: () => policyView(policy.current().policy),
    knownMcpServers,
    // Intent rows come from the plugin's own MCP tools.
    audit: (row) => recorder.audit({ ...row, capability: "mcp" }, { surface: surfaceOf(runtime, row.session_id) }),
    log,
  });
  const intent = intentRegistration(runtime);

  let followed: ReadyEdge | null = null;
  let carried: ConversationRef[] = [];
  let following: Promise<void> = Promise.resolve();
  const retire = async (previous: ReadyEdge, skipClaimed: boolean) => {
    const oldKeeper = intentKeeper(stores, previous, () => Promise.resolve());
    const revokes: Promise<void>[] = [];
    for (const store of stores.of(previous.loginTag)) {
      for (const id of await store.activeSessions(Number.NEGATIVE_INFINITY)) {
        const live: { token?: IntentToken } = {};
        await writeState(store, id, (r) => {
          const state = r.state;
          delete live.token;
          if (state.kind !== "active" && state.kind !== "pending_reanchor" && state.kind !== "pending") return r;
          if (skipClaimed && (state.claim?.until ?? 0) > store.clock()) return r;
          if (state.kind !== "pending") live.token = state.token;
          return { ...r, state: { kind: "revoked", at: store.clock() } };
        });
        const token = live.token;
        if (token) revokes.push(oldKeeper.revoke(token, "armorantigravity login changed").catch((error) => log.warn("intent token revoke failed", { planId: token.planId, error: String(error) })));
      }
    }
    return { revoked: Promise.allSettled(revokes) };
  };
  const switchLogin = async () => {
    const login = auth.signedInLogin();
    const edge = login ? ctx.edges.for(login) : null;
    const previous = followed;
    if (edge?.loginTag === previous?.loginTag) return;
    followed = edge;
    if (previous) {
      log.info("login changed; revoking the previous login's intent tokens", { previous: previous.loginTag, next: edge?.loginTag ?? null });
      carried = [...runtime.registry.all()]
        .filter((c) => {
          const kind = c.parent === null && c.plan ? stores.for(previous.loginTag, c.ref.surface).peek(c.ref.conversationId)?.state.kind : undefined;
          return kind === "active" || kind === "pending" || kind === "pending_reanchor";
        })
        .map((c) => c.ref);
      const retired = retire(previous, true);
      const away = () => followed?.loginTag !== previous.loginTag;
      void retired
        .then(({ revoked }) => revoked)
        .then(() => keeper.idle(previous.loginTag))
        .then(() => (away() ? retire(previous, false).then(({ revoked }) => revoked) : null))
        .then(() => {
          if (away()) stores.drop(previous.loginTag);
        })
        .catch((error) => log.error("retiring the previous login failed", { error: String(error) }));
      await retired;
    }
    if (!edge) return;
    const roots = carried;
    carried = [];
    for (const ref of roots) {
      const c = runtime.registry.get(conversationKey(ref));
      const plan = c?.parent === null ? c.plan : null;
      if (c && plan) await writeState(stores.for(edge.loginTag, ref.surface), ref.conversationId, (r) => ({ ...r, state: pendingFor(plan, c.turn) }));
    }
    const active = auth.uploadLogin();
    if (roots.length && active && ctx.edges.for(active)?.loginTag === edge.loginTag) void keeper.kick(active);
  };
  const followLogin = () => (following = following.then(switchLogin).catch((error) => log.error("login change handling failed", { error: String(error) })));
  void followLogin();

  const sessions = (surface: Surface, id: SessionID): SessionPair => {
    const ref = { surface, conversationId: id };
    const own = runtime.registry.get(conversationKey(ref)) ?? runtime.registry.open(ref);
    const root = runtime.root(ref) ?? own;
    const rootSession = toCoreSession(root, null, runtime.token(root));
    return { session: root === own ? rootSession : toCoreSession(own, rootSession.id, null), root: rootSession };
  };

  const pathDriftOf = (surface: Surface, id: SessionID, raw: RawToolCall, stepIndex: number): string | null => {
    const ref = { surface, conversationId: id };
    const stated = (runtime.root(ref) ?? runtime.registry.get(conversationKey(ref)))?.plan?.stated;
    return stated ? pathDrift(stated, callScope(raw.name, raw.args, new Set(knownMcpServers())), stepIndex) : null;
  };

  const open = new Map<string, OpenCall>();
  const auditRow = (
    surface: Surface,
    call: CoreToolCall,
    decision: Decision,
    attribution: PolicyAttribution,
    status: AuditStatus,
    extra: { at: number; durationMs: number | null; error: string | null; capability: Capability; orgMonitor: boolean },
  ) => {
    const { session, root } = sessions(surface, call.sessionId);
    const login = auth.signedInLogin();
    // Logged out is monitor mode: nothing is recorded, so no row can upload later under no user.
    if (!login) return;
    const row = toAuditRow({ call, session, root, status, decision, output: null, ...extra, userId: login.userId || undefined, userEmail: login.email || undefined }, ANTIGRAVITY);
    recorder.audit(withAttribution(row, attribution), { surface });
  };

  const onDecision = (surface: Surface, record: DecisionRecord) => {
    const call: CoreToolCall = { sessionId: toSessionId(record.conversationId), callId: callIdOf(record.conversationId, record.stepIdx), tool: record.call.tool, args: record.call.args };
    const decision = toCoreDecision(record.decision);
    recorder.decided({
      conversationId: record.conversationId,
      stepIdx: record.stepIdx,
      tool: record.call.name,
      args: record.call.args,
      mcpServer: record.call.category === "mcp" ? record.call.mcp.server : null,
      decision,
      at: record.at,
    });
    const capability = capabilityOf(record.call);
    const opened: OpenCall = { surface, call, decision, attribution: record.attribution, capability, at: record.at, orgMonitor: record.orgMonitor };
    if (record.status === "held" && record.decision.kind === "ask") return track(asking, opened);
    if (record.status !== "allowed") return unanswered(opened);
    track(open, opened);
  };

  const unanswered = (o: OpenCall) => auditRow(o.surface, o.call, o.decision, o.attribution, "blocked", { at: o.at, durationMs: null, error: null, capability: o.capability, orgMonitor: o.orgMonitor });

  const asking = new Map<string, OpenCall>();
  const track = (calls: Map<string, OpenCall>, o: OpenCall) => {
    calls.set(o.call.callId, o);
    if (calls.size <= MAX_OPEN_CALLS) return;
    const [callId, oldest] = calls.entries().next().value ?? [o.call.callId, o];
    calls.delete(callId);
    if (calls === asking) unanswered(oldest);
  };

  const notRun = (conversationId: string | null) => {
    for (const [callId, o] of asking) {
      if (conversationId !== null && o.call.sessionId !== conversationId) continue;
      asking.delete(callId);
      unanswered(o);
    }
  };

  const onResult = (payload: PostToolUse, at: number) => {
    const callId = callIdOf(payload.conversationId, payload.stepIdx);
    const opened = open.get(callId) ?? asking.get(callId);
    if (!opened) return;
    open.delete(callId);
    asking.delete(callId);
    const status: AuditStatus = payload.error === "" ? "success" : "failed";
    auditRow(opened.surface, opened.call, opened.decision, opened.attribution, status, { at, durationMs: Math.max(0, at - opened.at), error: payload.error || null, capability: opened.capability, orgMonitor: opened.orgMonitor });
  };

  const posture = async (surface: Surface, payload: PreToolUse, at: number): Promise<HookResponse | null> => {
    const state = auth.state();
    if (state.kind === "local_only") void reachability.check(state.login);
    const call: MappedCall = mapToolCall(payload.toolCall);
    if (capabilityOf(call) === "read") return null;
    if (auth.failClosed()?.code === "org_mode_unknown") await withinMs(policy.refresh(), ORG_MODE_WAIT_MS);
    const decision = closedFor(auth.failClosed()) ?? (await unusable(state)) ?? closedFor(auth.failClosed());
    if (!decision) return null;
    const response = toHookResponse(decision);
    onDecision(surface, { conversationId: payload.conversationId, stepIdx: payload.stepIdx, at, call, decision, status: "blocked", response, attribution: BUILTIN_ATTRIBUTION, orgMonitor: false });
    return response;
  };

  const unusable = async (state: AuthState): Promise<AdapterDecision | null> => {
    if ((state.kind !== "active" && state.kind !== "refused") || auth.mode() === "monitor") return null;
    if (bundle.agentMissing()) {
      return { kind: "deny", code: "policy_bundle_unusable", reason: `the ArmorIQ policy bundle does not list the ${V2_AGENT} agent; only read calls run until it does. Run \`${DOCTOR_COMMAND}\` to check.`, ruleId: null };
    }
    const reach = await reachability.check(state.login);
    if (reach.kind !== "unreachable") return null;
    return {
      kind: "deny",
      code: "backend_unreachable",
      reason: `the ArmorIQ backend at ${state.login.backend} is unreachable (${reach.reason}); only read calls run until it answers. Run \`${DOCTOR_COMMAND}\` to check.`,
      ruleId: null,
    };
  };

  const approved = approvedServers(path.join(ctx.paths.dataDir, "approvals"), log);
  const builtin = { armoriqDir: ctx.paths.armoriqDir, ownTools: new Set<string>(OWN_TOOLS), shadowedTools: new Set<string>() };
  const guard = { home, protectedPaths: guardPaths(home) };
  // createCoreDecide resolves a session from the conversationId alone, but intent keys plans by surface too,
  // so each surface gets its own handler.
  const holdSession = (surface: Surface, conversationId: string): HoldSession | null => {
    const login = auth.uploadLogin();
    const edge = login ? ctx.edges.for(login) : null;
    if (!login || !edge) return null;
    const ref = runtime.root({ surface, conversationId })?.ref ?? { surface, conversationId };
    return { edge, store: stores.for(edge.loginTag, ref.surface), sessionId: ref.conversationId, userEmail: login.email };
  };
  const handlers = new Map<Surface, (hook: HookInput) => HookResponse | Promise<HookResponse>>();
  const handlerFor = (surface: Surface) => {
    let handler = handlers.get(surface);
    if (!handler) {
      handler = createDecisionHandler({
        decide: createCoreDecide({ sessions: (id) => sessions(surface, id), builtin, pathDrift: (id, raw, stepIndex) => pathDriftOf(surface, id, raw, stepIndex) }),
        policy,
        bundle,
        userEmail: () => auth.uploadLogin()?.email || undefined,
        mcpGate,
        guard,
        log,
        onDecision: (record) => onDecision(surface, record),
        orgMonitor: () => auth.orgMonitor(),
        resolveHold: createHoldResolver({ session: (id) => holdSession(surface, id), knownServers: () => new Set(knownMcpServers()), approved, log }),
      });
      handlers.set(surface, handler);
    }
    return handler;
  };

  const unsubscribe = auth.onChange(syncOrg);
  const unfollow = auth.onChange(() => void followLogin());
  syncOrg();

  // The plugin's own intent tools are decided before this runs; they need the backend anyway and fail on their own.
  const intentDecide = withIntent(runtime, async (hook: HookContext) => {
    const surface = hook.session.surface;
    if (hook.payload.event !== "PreToolUse") return handlerFor(surface)(hook);
    const blocked = await posture(surface, hook.payload, hook.receivedAt);
    // A probe can turn a 401 into local-only mode; decide with the mode it left behind.
    return blocked ?? handlerFor(surface)({ payload: hook.payload, mode: auth.mode(), receivedAt: hook.receivedAt });
  });

  return {
    decide: async (hook: HookContext) => {
      await followLogin();
      return intentDecide(hook);
    },
    observe(event) {
      if (event.kind === "session_end") notRun(event.session.conversationId);
      intent.observe(event);
      if (event.kind === "session_start") syncOrg();
      if (event.kind === "hook" && event.hook.payload.event === "PostToolUse") onResult(event.hook.payload, event.hook.receivedAt);
      if (event.kind === "hook" && event.hook.payload.event !== "PreToolUse" && event.hook.payload.event !== "PostToolUse") notRun(event.hook.payload.conversationId);
    },
    pumps: [
      { name: "asks", kick() {}, stop: async () => notRun(null) },
      ...intent.pumps,
      { name: "keeper", kick() {}, stop: () => keeper.stop() },
      {
        name: "policy",
        kick() {},
        async stop() {
          unsubscribe();
          unfollow();
          policy.stop();
          bundle.stop();
        },
      },
    ],
    mcpOutcome: async (tool, args, waitMs) => {
      const own = ownToolName(tool);
      return own ? runtime.mcpOutcome(own, args, waitMs) : null;
    },
  };
}

function configuredMcpServers(): string[] {
  try {
    const config: unknown = parseJsonc(readFileSync(path.join(homedir(), ".gemini", "config", "mcp_config.json"), "utf8"));
    const servers = typeof config === "object" && config !== null ? (config as { mcpServers?: unknown }).mcpServers : undefined;
    return typeof servers === "object" && servers !== null && !Array.isArray(servers) ? Object.keys(servers) : [];
  } catch {
    return [];
  }
}

function closedFor(closed: FailClosed | null): AdapterDecision | null {
  return closed ? { kind: "deny", code: closed.code, reason: closed.reason, ruleId: null } : null;
}

async function withinMs(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work.catch(() => undefined), new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

function isSessionId(id: string): id is SessionID {
  return id.length > 0;
}

function toSessionId(id: string): SessionID {
  if (!isSessionId(id)) throw new Error("empty conversationId");
  return id;
}

function toCoreSession(c: Conversation, parentId: SessionID | null, token: Token | null): CoreSession {
  return {
    id: toSessionId(c.ref.conversationId),
    parentId,
    mode: "enforce",
    plan: c.plan && { ...c.plan, id: token?.status === "active" ? token.planId : "" },
    token,
    stepCursor: c.stepCursor,
    revisionsThisMessage: c.revisionsThisTurn,
    currentMessageId: `turn-${c.turn}`,
  };
}

const POLICY_VIEW_SESSION = toSessionId("armoriq-policy-view");

function policyView(compiled: CompiledPolicy): PolicyView {
  return {
    hash: compiled.hash,
    intentRequired: compiled.intentRequired,
    evaluate: (tool, args) => compiled.evaluate({ sessionId: POLICY_VIEW_SESSION, callId: "", tool, args }),
  };
}

// Core's Decision has no MCP gate verdicts: an unapproved server is a hold and a denied one a forbid.
function toCoreDecision(decision: AdapterDecision): Decision {
  if (decision.kind === "ask") return { kind: "hold", ruleId: null, reason: decision.reason };
  if (decision.kind !== "deny") return decision;
  switch (decision.code) {
    case "mcp_server_denied":
      return { kind: "deny", code: "policy_forbid", reason: decision.reason, ruleId: decision.ruleId };
    case "login_rejected":
    case "org_mode_unknown":
    case "policy_bundle_unusable":
      return { kind: "deny", code: "backend_unreachable", reason: `${decision.code}: ${decision.reason}`, ruleId: null };
    default:
      return { kind: "deny", code: decision.code, reason: decision.reason, ruleId: decision.ruleId };
  }
}

function surfaceOf(runtime: IntentRuntime, conversationId: string): Surface {
  for (const c of runtime.registry.all()) if (c.ref.conversationId === conversationId) return c.ref.surface;
  return "unknown";
}
