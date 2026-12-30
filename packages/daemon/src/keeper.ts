import type { SessionStores, SurfaceStore } from "@armorantigravity/intent";
import { isReloginRequired, KeyRejectedError, QuotaExceededError } from "@armoriq/sdk-dev";
import { tick } from "@armoriq/sdk-dev/plugin";
import { loginBinding, type Auth, type Login } from "./auth.ts";
import type { Edges } from "./edge.ts";
import type { Log } from "./log.ts";

export const KEEPER_EVERY_MS = 5_000;
export const KEEPER_AGENT_ID = "armorantigravity";
export const KEEPER_VALIDITY_SECONDS = 3600;

export interface KeeperRunnerOptions {
  readonly stores: SessionStores;
  readonly edges: Edges;
  readonly auth: Pick<Auth, "uploadLogin" | "signedInLogin" | "reportStatus">;
  readonly log: Log;
  readonly everyMs?: number;
  readonly clock?: () => number;
}

export interface KeeperRunner {
  kick(login: Login): Promise<void>;
  idle(loginTag: string): Promise<void>;
  stop(): Promise<void>;
}

type Runner = { login: Login; running: Promise<void> | null; rerun: boolean; waiters: (() => void)[] };

export function createKeeperRunner(opts: KeeperRunnerOptions): KeeperRunner {
  const { stores, edges, auth, log } = opts;
  const runners = new Map<string, Runner>();
  let stopped = false;

  const current = (login: Login) => {
    const signedIn = auth.signedInLogin();
    return signedIn !== null && loginBinding(signedIn) === loginBinding(login);
  };

  const report = (login: Login, error: unknown) => {
    if (!current(login)) return log.warn("keeper tick error for a previous login", { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error) });
    const status = error instanceof KeyRejectedError ? 401 : error instanceof QuotaExceededError ? 402 : numberField(error, "statusCode");
    const code = stringField(error, "error");
    if (status === 402 || (status === 401 && (error instanceof KeyRejectedError || code === "key_rejected")) || (status !== null && isReloginRequired(status, { error: code }))) {
      auth.reportStatus(status, { error: code }, "mint");
      return;
    }
    log.warn("keeper tick error", { error: error instanceof Error ? `${error.name}: ${error.message}` : String(error), status });
  };

  const tickLogin = async (runner: Runner) => {
    const { login } = runner;
    const edge = edges.for(login);
    if (!edge) return;
    for (const store of stores.of(edge.loginTag)) {
      const before = await lastMint(store);
      let errors: unknown[];
      try {
        errors = await tick({ store, edge, userId: login.userId || login.email, agentId: KEEPER_AGENT_ID, validitySeconds: KEEPER_VALIDITY_SECONDS, ...(opts.clock ? { clock: opts.clock } : {}) });
      } catch (error) {
        errors = [error];
      }
      errors.forEach((error) => report(login, error));
      if ((await lastMint(store)) > before && current(login)) auth.reportStatus(200, null, "mint");
    }
  };

  const run = (runner: Runner) => {
    runner.running = (async () => {
      do {
        runner.rerun = false;
        const covered = runner.waiters.splice(0);
        await tickLogin(runner);
        covered.forEach((resolve) => resolve());
      } while (runner.rerun && !stopped);
      runner.waiters.splice(0).forEach((resolve) => resolve());
      runner.running = null;
    })();
  };

  const kick = (login: Login): Promise<void> => {
    const edge = edges.for(login);
    if (!edge || stopped) return Promise.resolve();
    const runner = runners.get(edge.loginTag) ?? { login, running: null, rerun: false, waiters: [] };
    runners.set(edge.loginTag, runner);
    runner.login = login;
    const done = new Promise<void>((resolve) => runner.waiters.push(resolve));
    if (runner.running) runner.rerun = true;
    else run(runner);
    return done;
  };

  const timer = setInterval(() => {
    const login = auth.uploadLogin();
    if (login) void kick(login);
  }, opts.everyMs ?? KEEPER_EVERY_MS);
  timer.unref?.();

  return {
    kick,
    idle: async (loginTag) => void (await runners.get(loginTag)?.running),
    async stop() {
      stopped = true;
      clearInterval(timer);
      await Promise.all([...runners.values()].map((r) => r.running));
    },
  };
}

async function lastMint(store: SurfaceStore): Promise<number> {
  const ids = await store.activeSessions(Number.NEGATIVE_INFINITY);
  return Math.max(0, ...ids.map((id) => store.peek(id)?.mintedAt?.at(-1) ?? 0));
}

function numberField(value: unknown, key: string): number | null {
  const field = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
  return typeof field === "number" ? field : null;
}

function stringField(value: unknown, key: string): string | undefined {
  const field = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
  return typeof field === "string" ? field : undefined;
}
