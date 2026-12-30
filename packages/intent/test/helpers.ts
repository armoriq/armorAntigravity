import { createPluginEdge, tick } from "@armoriq/sdk-dev/plugin";
import { startStandIn, type StandInRequest } from "@armoriq/sdk-dev/plugin/testing";
import { createOwnTools } from "../src/own-tools.ts";
import { checkCall } from "../src/plan.ts";
import { createTokenPump } from "../src/pump.ts";
import { createRegistry, type Conversation } from "../src/registry.ts";
import { createSessionStores, intentKeeper } from "../src/store.ts";
import type { AuditRow, IntentKeeper, Login, PolicyView, Token } from "../src/types.ts";

export const LOGIN: Login = { backend: "http://backend.test", apiKey: "ak_test_x", userId: "user-1" };

export function planned(root: Conversation | null, token: Token | null, tool: string) {
  return { status: token?.status ?? null, check: root?.plan ? checkCall(root.plan.steps, tool, {}, root.stepCursor) : null };
}

export const silentLog = { info() {}, warn() {}, error() {} };

export const permitAll: PolicyView = {
  hash: "policy-hash",
  intentRequired: true,
  evaluate: () => ({ effect: "permit", ruleId: null, reason: "" }),
};

const csrg = await startStandIn();

export async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(10);
  if (!ok()) throw new Error("condition not met in time");
}

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

export function standInKeeper(opts: { gate?: boolean; now?: () => number; planId?: (n: number) => string } = {}) {
  const now = opts.now ?? Date.now;
  const from = csrg.requests.length;
  let next = 0;
  csrg.answer("mint", () => {
    next += 1;
    return { status: 200, body: { success: true, jwt_token: `jwt-${next}`, plan_id: opts.planId?.(next) ?? `plan-${next}`, plan_hash: "h", expires_at: new Date(now() + 3_600_000).toISOString() } };
  });
  csrg.answer("reanchor", (r: StandInRequest) => {
    const trigger = (r.body as { trigger: { turn: number; request_sha256: string } }).trigger;
    return { status: 200, body: { trustId: "trust-1", delta: `${encode({})}.${encode({ change: { class: ["revision"] }, trigger: { turn: trigger.turn, req: trigger.request_sha256 } })}.sig` } };
  });
  const edge = createPluginEdge({ loginOrigin: csrg.url, apiKey: LOGIN.apiKey, client: { product: "armorantigravity", version: "0.0.0" }, monitorAware: true, inProcessHook: false, proxyEndpoint: csrg.url, csrgEndpoint: csrg.url });
  if (edge.kind !== "ready") throw new Error("the stand-in edge is not ready");
  const stores = createSessionStores(now);
  let release = () => {};
  const gate = opts.gate ? new Promise<void>((resolve) => (release = resolve)) : null;
  let chain = Promise.resolve();
  const kick = () =>
    (chain = chain.then(async () => {
      await gate;
      await Promise.all(stores.of(edge.loginTag).map((store) => tick({ store, edge, userId: LOGIN.userId, agentId: "armorantigravity", clock: now })));
    }));
  const keeper = intentKeeper(stores, edge, kick);
  const revoking: Promise<void>[] = [];
  const sent = (route: StandInRequest["route"]) => csrg.requests.slice(from).filter((r) => r.route === route);
  return {
    keeper: {
      ...keeper,
      revoke(token, reason) {
        const revoked = keeper.revoke(token, reason);
        revoking.push(revoked);
        return revoked;
      },
    } satisfies IntentKeeper,
    settled: () => Promise.allSettled(revoking),
    mints: () => sent("mint").map((r) => r.body as { context_id: string; plan: { goal: string; steps: { tool: string }[] } }),
    reanchors: () => sent("reanchor").map((r) => r.body as { planId: string; reason: string }),
    revokes: () => sent("revoke").map((r) => r.body as { planId: string; reason: string; cascade: boolean }),
    delegates: () => sent("delegate").map((r) => r.body),
    answer: csrg.answer,
    release: () => release(),
  };
}

export function harness(opts: { gate?: boolean; login?: Login | null; policy?: PolicyView; knownMcpServers?: string[]; now?: () => number; idleAfterStopMs?: number } = {}) {
  const now = opts.now ?? Date.now;
  const registry = createRegistry(now);
  const csrg = standInKeeper({ gate: opts.gate ?? false });
  const audit: AuditRow[] = [];
  let login = opts.login === undefined ? LOGIN : opts.login;
  const keeper = () => (login ? csrg.keeper : null);
  const pump = createTokenPump({ registry, keeper, log: silentLog, now, ...(opts.idleAfterStopMs ? { idleAfterStopMs: opts.idleAfterStopMs } : {}) });
  const tools = createOwnTools({
    registry,
    login: () => login,
    keeper,
    revoke: pump.revoke,
    mode: () => (login ? "enforce" : "monitor"),
    policy: () => opts.policy ?? permitAll,
    knownMcpServers: () => opts.knownMcpServers ?? [],
    audit: (row) => audit.push(row),
    log: silentLog,
    now,
  });
  return { registry, tools, audit, pump, signIn: (on: boolean) => void (login = on ? LOGIN : null), ...csrg };
}
