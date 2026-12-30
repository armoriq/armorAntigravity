import type { IntentToken } from "@armoriq/sdk-dev";
import { messageTrigger, planHashOf, toPendingReanchor, type DelegateOptions, type SessionRecord } from "@armoriq/sdk-dev/plugin";
import { createHash } from "node:crypto";
import { isPlainObject, mcpPart } from "./plan.ts";
import type { Conversation, Registry } from "./registry.ts";
import { parsePlan } from "./stated.ts";
import { tokenOf, writeState, type SurfaceStore } from "./store.ts";
import { AGENT_ID, CLIENT_ID, conversationKey, type AuditRow, type ConversationKey, type ConversationRef, type Draft, type IntentKeeper, type Log, type Login, type Plan, type PolicyView, type Token } from "./types.ts";

export const OWN_TOOLS = ["register_intent_plan", "trust_reanchor", "trust_revoke", "trust_delegate", "policy_read"] as const;
export type OwnTool = (typeof OWN_TOOLS)[number];

// The argument names each tool declares in the MCP server's schema (ArmorOpenCode tools/intent.ts plus
// ArmorClaude's trust_delegate).
export const OWN_TOOL_ARGS: Readonly<Record<OwnTool, readonly string[]>> = {
  register_intent_plan: ["goal", "steps", "plan", "reason"],
  trust_reanchor: ["updatedPlan", "reason"],
  trust_revoke: ["reason"],
  trust_delegate: ["subtreePath", "validitySeconds", "delegateApiKeyId", "delegateAgentId"],
  policy_read: ["tool"],
};

export const MCP_SERVER_NAME = "armoriq";
export const MAX_REVISIONS_PER_TURN = 2;
export const REGISTER_WAIT_MS = 6_000;

// The MCP call follows its PreToolUse within moments; a short TTL limits how long an unclaimed outcome waits.
const OUTCOME_TTL_MS = 15_000;

export const AMBIGUOUS_OUTCOME =
  "ArmorIQ handled this exact call for more than one conversation at the same moment, so it cannot tell which result belongs to this one. The call was processed; call policy_read to see this conversation's state.";

function isOwnTool(name: string): name is OwnTool {
  return (OWN_TOOLS as readonly string[]).includes(name);
}

const PLUGIN_SERVER_NAME = `${MCP_SERVER_NAME}_${MCP_SERVER_NAME}`;
const OWN_SERVERS = [MCP_SERVER_NAME, PLUGIN_SERVER_NAME];
const OWN_PREFIXES = [`mcp_${PLUGIN_SERVER_NAME}_`, `mcp__${PLUGIN_SERVER_NAME}__`, `mcp_${MCP_SERVER_NAME}_`, `mcp__${MCP_SERVER_NAME}__`];

export function ownToolName(name: string): OwnTool | null {
  const prefix = OWN_PREFIXES.find((p) => name.toLowerCase().startsWith(p));
  const bare = prefix ? name.slice(prefix.length) : name;
  return isOwnTool(bare) ? bare : null;
}

const MCP_CALL_TOOL = "call_mcp_tool";
// Same keys and server folding as the adapter's resolveMcpCall, so a call core allows as an own tool is always
// one intent handles. The first of each is what agy sent in a live run.
const SERVER_KEYS = ["ServerName", "serverName", "server"];
const TOOL_KEYS = ["ToolName", "toolName", "tool"];
const ARGUMENT_KEYS = ["Arguments", "arguments", "args"];

function firstOf(args: Record<string, unknown>, keys: readonly string[]): unknown {
  const key = keys.find((k) => args[k] !== undefined);
  return key === undefined ? undefined : args[key];
}

// The main agent reaches mcp_config.json servers through call_mcp_tool with ServerName, ToolName and Arguments
// (live agy CLI run); a per-tool mcp_<server>_<tool> name was captured only for the built-in browser server.
export function ownToolCall(name: string, args: unknown): { readonly tool: OwnTool; readonly args: unknown } | null {
  if (name !== MCP_CALL_TOOL) {
    const tool = ownToolName(name);
    return tool ? { tool, args } : null;
  }
  if (!isPlainObject(args)) return null;
  const server = firstOf(args, SERVER_KEYS);
  const tool = firstOf(args, TOOL_KEYS);
  if (typeof server !== "string" || !OWN_SERVERS.includes(mcpPart(server)) || typeof tool !== "string" || !isOwnTool(tool)) return null;
  return { tool, args: firstOf(args, ARGUMENT_KEYS) };
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (isPlainObject(value)) return Object.fromEntries(Object.keys(value).sort().map((k) => [k, stable(value[k])]));
  return value;
}

// MCP calls carry no conversation id, so the MCP server finds the outcome the hook computed for the same
// call by tool name plus a digest of the arguments. Only declared arguments count: the hook payload also
// carries Antigravity's own toolAction and toolSummary (spike capture), which the MCP server never sees.
export function callDigest(tool: OwnTool, args: unknown): string {
  const record = isPlainObject(args) ? args : {};
  const declared = Object.fromEntries(OWN_TOOL_ARGS[tool].filter((k) => record[k] !== undefined).map((k) => [k, record[k]]));
  return createHash("sha256").update(JSON.stringify([tool, stable(declared)])).digest("hex");
}

export interface OwnToolDeps {
  readonly registry: Registry;
  login(): Login | null;
  keeper(): IntentKeeper | null;
  revoke(key: ConversationKey, reason: string): void;
  mode(): "enforce" | "monitor";
  policy(): PolicyView;
  knownMcpServers?(): Iterable<string>;
  audit(row: AuditRow): void;
  readonly log: Log;
  readonly now?: () => number;
}

export interface OwnTools {
  // Runs on PreToolUse for an own tool. All state changes happen here, before the MCP server answers.
  // A repeat for the same conversation and stepIdx returns the first outcome without acting again.
  handle(ref: ConversationRef, tool: OwnTool, args: unknown, stepIdx?: number): Promise<string>;
  // The MCP server's view: the outcome text for a call the hook already handled, or null after waitMs.
  outcome(tool: OwnTool, args: unknown, waitMs: number): Promise<string | null>;
  token(conv: Conversation | null): Token | null;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

type Ran = string | { readonly now: string; readonly later: Promise<string> };

export function createOwnTools(deps: OwnToolDeps): OwnTools {
  const { registry, log } = deps;
  const now = deps.now ?? Date.now;
  const registering = new Set<ConversationKey>();
  const outcomes = new Map<string, { text: string; conversation: ConversationKey; at: number }[]>();
  const waiters = new Map<string, ((text: string | null) => void)[]>();
  const handled = new Map<string, { result: Promise<string>; at: number }>();

  function publish(digest: string, conversation: ConversationKey, text: string): void {
    const cutoff = now() - OUTCOME_TTL_MS;
    const queue = (outcomes.get(digest) ?? []).filter((o) => o.at >= cutoff);
    queue.push({ text, conversation, at: now() });
    outcomes.set(digest, queue);
    const waiting = waiters.get(digest);
    const first = waiting?.shift();
    if (waiting && waiting.length === 0) waiters.delete(digest);
    if (first) first(take(digest));
  }

  // Outcomes are matched by digest alone, so when two conversations made the same call at once the text of
  // either could be the wrong one's. Then neither is handed out.
  function take(digest: string): string | null {
    const cutoff = now() - OUTCOME_TTL_MS;
    const queue = (outcomes.get(digest) ?? []).filter((o) => o.at >= cutoff);
    const next = queue.shift();
    if (queue.length) outcomes.set(digest, queue);
    else outcomes.delete(digest);
    if (!next) return null;
    return new Set([next.conversation, ...queue.map((o) => o.conversation)]).size > 1 ? AMBIGUOUS_OUTCOME : next.text;
  }

  const storeOf = (conv: Conversation) => deps.keeper()?.store(conv.ref.surface) ?? null;
  function tokenFor(conv: Conversation | null): Token | null {
    const keeper = deps.keeper();
    const record = conv && keeper ? keeper.store(conv.ref.surface).peek(conv.ref.conversationId) : null;
    const plan = conv?.plan;
    if (!conv || !plan || !keeper || !record || !mintedForOther(record, plan)) return tokenOf(record, now());
    const repend = (r: SessionRecord) => (!registering.has(conv.key) && registry.get(conv.key)?.plan === plan && mintedForOther(r, plan) ? { ...r, state: pendingState(plan, conv.turn) } : r);
    void writeState(keeper.store(conv.ref.surface), conv.ref.conversationId, repend).then(() => keeper.kick()).catch((error) => log.warn("re-pending a replaced plan failed", { error: String(error) }));
    return tokenOf({ ...record, state: pendingState(plan, conv.turn) }, now());
  }

  async function register(conv: Conversation, raw: unknown, reason: string): Promise<string> {
    if (conv.parent !== null) {
      return "This is a subagent conversation. It inherits the plan registered by its parent and cannot register its own. Continue within the parent plan.";
    }
    if (registering.has(conv.key)) return "A plan registration is already in progress for this conversation. Wait for it to finish.";
    const keeper = deps.keeper();
    const store = keeper?.store(conv.ref.surface) ?? null;
    const held = store?.peek(conv.ref.conversationId)?.state;
    const previous = conv.plan;
    const revising = previous !== null && (held?.kind === "active" || held?.kind === "pending_reanchor") ? { plan: previous, token: held.token } : null;
    if (revising && !reason.trim()) return 'Plan revision rejected: a plan is already registered. Pass a "reason" explaining why the plan changed.';
    if (revising && conv.revisionsThisTurn >= MAX_REVISIONS_PER_TURN) {
      return `Plan revision rejected: at most ${MAX_REVISIONS_PER_TURN} revisions are allowed per user message. Continue with the current plan or ask the user how to proceed.`;
    }

    const parsed = parsePlan(raw, previous ? previous.revision + 1 : 1, `turn-${conv.turn}`, new Set(deps.knownMcpServers?.() ?? []));
    if (!parsed.ok) return `Plan rejected: ${parsed.error}`;
    const forbidden = forbiddenStep(parsed.plan);
    if (forbidden) return forbidden;

    if (!keeper || !store) {
      registry.setPlan(conv.key, parsed.plan);
      return `Intent recorded locally: ${parsed.plan.steps.length} steps. ArmorIQ is not logged in, so calls are monitored, not enforced.`;
    }
    registering.add(conv.key);
    try {
      return await issue(keeper, store, conv, parsed.plan, revising, reason);
    } finally {
      registering.delete(conv.key);
    }
  }

  function forbiddenStep(draft: Draft): string | null {
    const policy = deps.policy();
    for (const [i, step] of draft.steps.entries()) {
      const verdict = policy.evaluate(step.tool, step.params ?? {});
      if (verdict.effect === "forbid") {
        return `Plan rejected: step ${i + 1} uses ${step.tool}, which the current policy forbids${verdict.ruleId ? ` (rule ${verdict.ruleId})` : ""}: ${verdict.reason}`;
      }
    }
    return null;
  }

  async function issue(keeper: IntentKeeper, store: SurfaceStore, conv: Conversation, plan: Plan, revising: { plan: Plan; token: IntentToken } | null, reason: string): Promise<string> {
    const id = conv.ref.conversationId;
    const pending = pendingState(plan, conv.turn);
    const written = await writeState(store, id, (r) => ({
      ...r,
      state: revising && (r.state.kind === "active" || r.state.kind === "pending_reanchor") ? { ...toPendingReanchor(r.state, plan.stated), mint: pending.mint } : pending,
    }));
    if (!written) return "Plan not registered: ArmorIQ was updating this conversation's token at the same moment. Try again.";
    registry.setPlan(conv.key, plan);
    if (revising) registry.noteRevision(conv.key);
    await withinMs(keeper.kick(), REGISTER_WAIT_MS);
    if (!deps.login()) {
      return "Plan not registered: ArmorIQ did not accept the API key, so this session runs in local-only mode on local rules. Run `armorantigravity status` to check the login.";
    }
    const token = tokenFor(conv);
    if (revising) recordRevision(conv, revising, plan, token, reason);
    return describeRegistered(plan, token, revising !== null);
  }

  function recordRevision(conv: Conversation, previous: { plan: Plan; token: IntentToken }, plan: Plan, token: Token | null, reason: string): void {
    const userId = deps.login()?.userId;
    try {
      deps.audit({
        ...(token?.status === "active" ? { plan_id: token.planId } : {}),
        session_id: conv.ref.conversationId,
        // ArmorOpenCode omits these, so its revisions show as unknown-agent and unknown-client in the console.
        agent_id: AGENT_ID,
        client_id: CLIENT_ID,
        ...(userId ? { user_id: userId } : {}),
        step_index: -1,
        action: "plan_revision",
        tool: "register_intent_plan",
        input: {
          reason: reason.slice(0, 2000),
          old_plan_id: previous.token.planId,
          old_plan_hash: previous.plan.hash,
          new_plan_hash: plan.hash,
          revision: plan.revision,
        },
        status: "held",
        error_message: `plan_revision: ${reason.slice(0, 500)}`,
        executed_at: new Date(now()).toISOString(),
      });
    } catch (error) {
      log.error("audit enqueue failed", { error: String(error) });
    }
  }

  function revoke(conv: Conversation, reason: string): string {
    if (conv.parent !== null) return "This is a subagent conversation; its plan belongs to the parent conversation and cannot be revoked here.";
    if (registering.has(conv.key)) return "A plan registration is in progress for this conversation. Revoke after it finishes.";
    if (!conv.plan) return "No registered plan to revoke.";
    if (!reason.trim()) return 'Revoke rejected: pass a "reason".';
    deps.revoke(conv.key, reason);
    return "Intent token revoked. Side-effecting calls are blocked until a new plan is registered.";
  }

  function policyRead(conv: Conversation, tool: string): string {
    const policy = deps.policy();
    const lines = [`Policy hash: ${policy.hash}`, `Intent plan required: ${policy.intentRequired ? "yes" : "no"}`, `Mode: ${deps.mode()}`];
    if (tool) {
      const v = policy.evaluate(tool, {});
      lines.push(`${tool}: ${v.effect}${v.ruleId ? ` (rule ${v.ruleId})` : ""}${v.reason ? `: ${v.reason}` : ""}`);
    }
    const t = tokenFor(registry.root(conv.key));
    if (t?.status === "active" && t.deniedTools.size) lines.push(`Denied by backend: ${[...t.deniedTools].join(", ")}`);
    return lines.join("\n");
  }

  function delegateCall(conv: Conversation, args: Record<string, unknown>): Ran {
    if (conv.parent !== null) return "This is a subagent conversation; only the parent conversation can delegate its plan.";
    const subtreePath = str(args.subtreePath);
    if (!subtreePath.trim()) return 'Delegate rejected: pass a "subtreePath", such as /steps/[0].';
    const { validitySeconds, delegateApiKeyId, delegateAgentId } = args;
    if (validitySeconds !== undefined && !(typeof validitySeconds === "number" && Number.isInteger(validitySeconds) && validitySeconds > 0)) {
      return 'Delegate rejected: "validitySeconds" must be a positive whole number.';
    }
    if ((delegateApiKeyId !== undefined && typeof delegateApiKeyId !== "string") || (delegateAgentId !== undefined && typeof delegateAgentId !== "string")) {
      return 'Delegate rejected: "delegateApiKeyId" and "delegateAgentId" must be strings.';
    }
    const keeper = deps.keeper();
    const state = conv.plan ? storeOf(conv)?.peek(conv.ref.conversationId)?.state : undefined;
    const token = (state?.kind === "active" || state?.kind === "pending_reanchor") && tokenFor(conv)?.status === "active" ? state.token : null;
    if (!keeper || !token) return "Delegate rejected: this conversation has no active intent token. Register a plan, wait for its token, then delegate.";
    const opts: DelegateOptions = {
      subtreePath,
      ...(validitySeconds === undefined ? {} : { validitySeconds }),
      ...(delegateApiKeyId === undefined ? {} : { delegateApiKeyId }),
      ...(delegateAgentId === undefined ? {} : { delegateAgentId }),
    };
    const later = keeper.delegate(token, opts).then(
      (result) => `Delegation issued. trustId=${result.trustId} subtreePath=${subtreePath}. ${result.delegatedToken ? "A delegated token came back for the sub-agent." : "No delegated token came back."}`,
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        log.warn("trust_delegate failed", { conversationId: conv.ref.conversationId, error: message });
        return `Delegate failed: ${message.replace(/^Delegation failed: /, "")}. Continue within the registered plan.`;
      },
    );
    return { now: "Delegation requested.", later };
  }

  async function run(conv: Conversation, tool: OwnTool, args: Record<string, unknown>): Promise<Ran> {
    switch (tool) {
      case "register_intent_plan": {
        const { reason, ...raw } = args;
        return register(conv, raw, str(reason));
      }
      case "trust_reanchor":
        if (conv.parent === null && !conv.plan) return "No registered plan to re-anchor. Call register_intent_plan first.";
        return register(conv, { plan: args.updatedPlan }, str(args.reason));
      case "trust_revoke":
        return revoke(conv, str(args.reason));
      case "trust_delegate":
        return delegateCall(conv, args);
      case "policy_read":
        return policyRead(conv, str(args.tool));
      default: {
        const _exhaustive: never = tool;
        return _exhaustive;
      }
    }
  }

  return {
    handle(ref, tool, rawArgs, stepIdx) {
      const cutoff = now() - OUTCOME_TTL_MS;
      for (const [k, v] of handled) if (v.at < cutoff) handled.delete(k);
      // Antigravity runs every matching hook registration, so a global and a plugin hooks.json both deliver
      // the same PreToolUse (seen twice per call in the spike capture).
      const onceKey = stepIdx === undefined ? null : `${conversationKey(ref)}:${stepIdx}:${tool}`;
      const seen = onceKey ? handled.get(onceKey) : undefined;
      if (seen) return seen.result;
      const result = (async () => {
        const args = isPlainObject(rawArgs) ? rawArgs : {};
        const conv = registry.open(ref);
        let ran: Ran;
        try {
          ran = await run(conv, tool, args);
        } catch (error) {
          log.error("own tool failed", { tool, conversationId: ref.conversationId, error: String(error) });
          ran = `ArmorIQ could not process ${tool}: internal error. No state was changed.`;
        }
        const digest = callDigest(tool, rawArgs);
        if (typeof ran === "string") {
          publish(digest, conversationKey(ref), ran);
          return ran;
        }
        void ran.later.then((text) => publish(digest, conversationKey(ref), text));
        return ran.now;
      })();
      if (onceKey) handled.set(onceKey, { result, at: now() });
      return result;
    },

    outcome(tool, args, waitMs) {
      const digest = callDigest(tool, args);
      const ready = take(digest);
      if (ready !== null) return Promise.resolve(ready);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          const list = waiters.get(digest);
          const i = list?.indexOf(done) ?? -1;
          if (list && i >= 0) list.splice(i, 1);
          if (list?.length === 0) waiters.delete(digest);
          resolve(null);
        }, waitMs);
        const done = (text: string | null) => {
          clearTimeout(timer);
          resolve(text);
        };
        waiters.set(digest, [...(waiters.get(digest) ?? []), done]);
      });
    },

    token: tokenFor,
  };
}

const mintedForOther = (r: SessionRecord, plan: Plan) => ![null, plan.hash].includes("planHash" in r.state ? r.state.planHash : "plan" in r.state ? planHashOf(r.state.plan) : null);

function pendingState(plan: Plan, turn: number) {
  const trigger = messageTrigger({ userMessage: plan.goal, turn });
  return { kind: "pending" as const, plan: plan.stated, planHash: plan.hash, mint: trigger ? { trigger } : {}, attempts: 0, nextAttemptAt: 0 };
}

function describeRegistered(plan: Plan, token: Token | null, isRevision: boolean): string {
  const intent = `Intent ${isRevision ? `revised (revision ${plan.revision})` : "registered"}: ${plan.steps.length} steps.`;
  if (token?.status === "refused") {
    if (token.code === "plan_refused") return `Plan not registered: ArmorIQ refused the plan (${token.detail ?? "plan refused"}). Fix that step and call register_intent_plan again.`;
    if (token.code === "plan_too_large") return "Plan not registered: ArmorIQ refused the plan as too large. Register a shorter plan.";
    return "Plan not registered: the ArmorIQ organization has no active subscription or is over quota (billing_blocked). Tool calls are blocked.";
  }
  if (token?.status !== "active") return `${intent} ArmorIQ is still issuing the intent token; side-effecting calls are denied until it arrives, so retry them in a few seconds.`;
  const denied = token.deniedTools.size ? ` Denied by policy: ${[...token.deniedTools].join(", ")}.` : "";
  return `${intent} Token valid until ${new Date(token.expiresAt).toISOString()}.${denied}`;
}

async function withinMs(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work.catch(() => undefined), new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}
