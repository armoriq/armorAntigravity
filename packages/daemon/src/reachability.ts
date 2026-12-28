import { notePosture, postureFrom, ROUTES, type Posture } from "@armoriq/sdk-next/plugin";
import type { Login } from "./auth.ts";
import type { Edges } from "./edge.ts";
import type { Log } from "./log.ts";

export const PROBE_TIMEOUT_MS = 2_000;
export const CACHE_MS = 30_000;

export type Reach = { readonly kind: "reachable" } | { readonly kind: "unreachable"; readonly reason: string } | { readonly kind: "signed_out" };

export type OutcomeSource = "probe" | "upload";

export interface ReachabilityOptions {
  readonly log: Log;
  readonly dataDir: string;
  readonly edges: Edges;
  onPosture(login: Login, posture: Posture, source: OutcomeSource): void;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly cacheMs?: number;
}

export interface Reachability {
  check(login: Login): Promise<Reach>;
  note(login: Login, outcome: unknown, source: OutcomeSource): Posture | null;
}

function describe(outcome: unknown): string {
  if (outcome instanceof Error) {
    const status = (outcome as { status?: unknown }).status;
    return typeof status === "number" ? `HTTP ${status}` : outcome.message || outcome.name;
  }
  const status = (outcome as { status?: unknown } | null)?.status;
  return typeof status === "number" ? `HTTP ${status}` : "no answer";
}

const OUTAGE_STATUSES = new Set([502, 503, 504]);

function answeredStatus(outcome: unknown): number | null {
  const status = outcome instanceof Error ? (outcome as { response?: { status?: unknown } }).response?.status : (outcome as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : null;
}

const answeredWithoutOutage = (status: number | null) =>
  status !== null && !OUTAGE_STATUSES.has(status) && status !== 401 && status !== 403 && (status < 200 || status >= 300) && status !== 304;

function toReach(posture: Posture, outcome: unknown): Reach {
  if (posture.kind === "unreachable") return { kind: "unreachable", reason: describe(outcome) };
  if (posture.kind === "misconfigured") return { kind: "unreachable", reason: `misconfigured: ${posture.message}` };
  if (posture.kind === "outdated") return { kind: "unreachable", reason: `this ArmorAntigravity build is outdated${posture.update ? `: ${posture.update}` : ""}` };
  if (posture.kind === "key_rejected") return { kind: "signed_out" };
  return { kind: "reachable" };
}

export function createReachability(opts: ReachabilityOptions): Reachability {
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const cacheMs = opts.cacheMs ?? CACHE_MS;
  let cached: { key: string; reach: Reach; until: number } | null = null;
  let inflight: { key: string; done: Promise<Reach> } | null = null;
  const keyOf = (login: Login) => `${login.backend}\n${login.apiKey}`;

  function record(login: Login, outcome: unknown, source: OutcomeSource, keyCheck: boolean): Posture | null {
    const edge = opts.edges.for(login);
    if (!edge) return null;
    if (!keyCheck && answeredWithoutOutage(answeredStatus(outcome))) return null;
    const key = keyOf(login);
    if (!postureFrom(outcome, now())) {
      if (keyCheck && answeredStatus(outcome) !== null) {
        if (cached?.key === key && cached.reach.kind === "unreachable") opts.log.info("backend reachable", { backend: login.backend, status: answeredStatus(outcome) });
        cached = { key, reach: { kind: "reachable" }, until: now() + cacheMs };
      }
      return null;
    }
    let posture: Posture;
    try {
      posture = notePosture(opts.dataDir, edge.loginTag, outcome, now());
    } catch (error) {
      opts.log.error("posture not saved", { error: String(error) });
      const unsaved = postureFrom(outcome, now());
      if (!unsaved) return null;
      posture = unsaved;
    }
    const reach = toReach(posture, outcome);
    const previous = cached?.key === key ? cached.reach.kind : null;
    const fresh = cached?.key === key && now() < cached.until;
    const applies = keyCheck || reach.kind === "unreachable" || (reach.kind === "reachable" && fresh && previous !== "reachable");
    if (applies) cached = { key, reach, until: now() + cacheMs };
    if (applies && reach.kind !== previous) {
      const extra = { backend: login.backend, posture: posture.kind, ...(reach.kind === "unreachable" ? { reason: reach.reason, recheckMs: cacheMs } : {}) };
      if (reach.kind === "unreachable") opts.log.warn("backend unreachable; side-effecting calls are blocked", extra);
      else opts.log.info(`backend ${reach.kind === "reachable" ? "reachable" : "rejected the key"}`, extra);
    }
    opts.onPosture(login, posture, source);
    return posture;
  }

  async function probe(login: Login, key: string): Promise<Reach> {
    const edge = opts.edges.for(login);
    if (!edge) {
      const problem = opts.edges.problem(login);
      if (!problem) return { kind: "signed_out" };
      const reach: Reach = { kind: "unreachable", reason: `misconfigured: ${problem}` };
      if (cached?.key !== key || cached.reach.kind !== "unreachable") opts.log.warn("backend misconfigured; side-effecting calls are blocked", { backend: login.backend, reason: reach.reason });
      cached = { key, reach, until: now() + cacheMs };
      return reach;
    }
    let outcome: unknown;
    try {
      outcome = await edge.request(ROUTES.accountKey, "hook", { body: {}, timeoutMs });
    } catch (error) {
      outcome = error;
    }
    record(login, outcome, "probe", true);
    return cached?.key === key ? cached.reach : { kind: "reachable" };
  }

  return {
    note: (login, outcome, source) => record(login, outcome, source, false),
    check(login) {
      const key = keyOf(login);
      if (cached?.key === key && now() < cached.until) return Promise.resolve(cached.reach);
      if (inflight?.key === key) return inflight.done;
      const done = probe(login, key).finally(() => {
        if (inflight?.done === done) inflight = null;
      });
      inflight = { key, done };
      return done;
    },
  };
}
