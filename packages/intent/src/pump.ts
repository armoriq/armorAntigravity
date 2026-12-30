import type { Conversation, Registry } from "./registry.ts";
import { writeState } from "./store.ts";
import type { ConversationKey, IntentKeeper, Log } from "./types.ts";

export const CHECK_EVERY_MS = 15_000;
// ASSUMPTION(P0 #8): Antigravity has no conversation-deleted event, so a conversation counts as ended once it
// has had a Stop and then this long with no hook from it or its subagents. Replace with the trigger the spike settles on.
export const IDLE_AFTER_STOP_MS = 30 * 60_000;
const FORGET_AFTER_MS = 24 * 60 * 60_000;
const STOP_WAIT_MS = 11_000;

export interface TokenPump {
  start(): void;
  kick(): void;
  noteStop(key: ConversationKey): void;
  revoke(key: ConversationKey, reason: string): void;
  // Revokes every live plan with cascade, then stops. Called when the daemon shuts down.
  stop(): Promise<void>;
}

export function createTokenPump(deps: {
  registry: Registry;
  keeper: () => IntentKeeper | null;
  log: Log;
  now?: () => number;
  checkEveryMs?: number;
  idleAfterStopMs?: number;
}): TokenPump {
  const { registry, log } = deps;
  const now = deps.now ?? Date.now;
  const idleMs = deps.idleAfterStopMs ?? IDLE_AFTER_STOP_MS;
  const inflight = new Set<Promise<void>>();
  const stoppedAt = new Map<ConversationKey, number>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let running: Promise<void> | null = null;
  let stopped = false;

  const track = (p: Promise<void>) => {
    inflight.add(p);
    void p.finally(() => inflight.delete(p));
  };

  // A subagent keeps running after its parent's Stop (spike capture), so its hooks count as the root's activity.
  const activityByRoot = (): Map<ConversationKey, number> => {
    const latest = new Map<ConversationKey, number>();
    for (const c of registry.all()) {
      const root = registry.root(c.key)?.key ?? c.key;
      latest.set(root, Math.max(latest.get(root) ?? 0, c.lastActivity));
    }
    return latest;
  };

  async function cycle(): Promise<void> {
    const activity = activityByRoot();
    for (const c of [...registry.all()]) {
      if (stopped) return;
      const last = activity.get(c.key) ?? c.lastActivity;
      const at = stoppedAt.get(c.key);
      if (now() - last >= FORGET_AFTER_MS) {
        revokePlan(c, "antigravity conversation expired");
        registry.close(c.key);
        stoppedAt.delete(c.key);
      } else if (at !== undefined && now() - Math.max(at, last) >= idleMs) {
        stoppedAt.delete(c.key);
        revokePlan(c, "antigravity conversation idle");
      }
    }
  }

  function revokePlan(c: Conversation, reason: string): void {
    if (c.parent !== null || !c.plan) return;
    registry.clearPlan(c.key);
    const keeper = deps.keeper();
    if (!keeper) return;
    const store = keeper.store(c.ref.surface);
    const id = c.ref.conversationId;
    const state = store.peek(id)?.state;
    const token = state?.kind === "active" || state?.kind === "pending_reanchor" ? state.token : null;
    track(
      (async () => {
        await writeState(store, id, (r) => ({ ...r, state: { kind: "revoked", at: now() } }));
        if (token) await keeper.revoke(token, reason);
      })().catch((error) => log.warn("intent token revoke failed", { conversation: c.key, planId: token?.planId, reason, error: String(error) })),
    );
  }

  const kick = () => {
    if (stopped || running) return;
    running = cycle()
      .catch((error) => log.error("token pump failed", { error: String(error) }))
      .finally(() => {
        running = null;
      });
    track(running);
  };

  return {
    start() {
      if (timer || stopped) return;
      timer = setInterval(kick, deps.checkEveryMs ?? CHECK_EVERY_MS);
      timer.unref?.();
    },

    kick,

    noteStop(key) {
      stoppedAt.set(key, now());
    },

    revoke(key, reason) {
      const c = registry.get(key);
      if (c) revokePlan(c, reason);
    },

    async stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      for (const c of [...registry.all()]) revokePlan(c, "armoriq-agd shutting down");
      if (inflight.size === 0) return;
      let wait: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.allSettled([...inflight]), new Promise((r) => (wait = setTimeout(r, STOP_WAIT_MS)))]);
      clearTimeout(wait);
    },
  };
}
