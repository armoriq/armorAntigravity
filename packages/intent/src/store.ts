import { deniedToolsOf } from "@armorantigravity/adapter";
import type { Surface } from "@armorantigravity/protocol";
import { delegate, messageTrigger, revoke, type PluginEdge, type SessionRecord, type SessionStore, type SessionTokenState } from "@armoriq/sdk-dev/plugin";
import type { IntentKeeper, Plan, Token } from "./types.ts";

export const WRITE_TRIES = 3;

export interface SurfaceStore extends SessionStore {
  readonly clock: () => number;
  peek(sessionId: string): SessionRecord | null;
  touch(sessionId: string): Promise<boolean>;
}

export interface SessionStores {
  for(loginTag: string, surface: Surface): SurfaceStore;
  of(loginTag: string): SurfaceStore[];
  logins(): string[];
  drop(loginTag: string): void;
}

export function createSessionStores(now: () => number = Date.now): SessionStores {
  const byLogin = new Map<string, Map<Surface, SurfaceStore>>();
  return {
    for(loginTag, surface) {
      let surfaces = byLogin.get(loginTag);
      if (!surfaces) byLogin.set(loginTag, (surfaces = new Map()));
      let store = surfaces.get(surface);
      if (!store) surfaces.set(surface, (store = createSurfaceStore(now)));
      return store;
    },
    of: (loginTag) => [...(byLogin.get(loginTag)?.values() ?? [])],
    logins: () => [...byLogin.keys()],
    drop: (loginTag) => void byLogin.delete(loginTag),
  };
}

function createSurfaceStore(now: () => number): SurfaceStore {
  const records = new Map<string, SessionRecord>();
  const update: SessionStore["update"] = async (sessionId, expectedGeneration, next) => {
    const current = records.get(sessionId) ?? { state: { kind: "no_plan" }, generation: 0, lastActivityAt: now() };
    if (current.generation !== expectedGeneration) return false;
    records.set(sessionId, { ...next(current), generation: current.generation + 1 });
    return true;
  };
  return {
    clock: now,
    read: async (sessionId) => records.get(sessionId) ?? null,
    peek: (sessionId) => records.get(sessionId) ?? null,
    update,
    async touch(sessionId) {
      const current = records.get(sessionId);
      return current ? update(sessionId, current.generation, (r) => ({ ...r, lastActivityAt: now() })) : false;
    },
    activeSessions: async (since) => [...records].filter(([, r]) => r.lastActivityAt >= since).map(([id]) => id),
    keeperLease: async () => true,
  };
}

export async function writeState(store: SurfaceStore, sessionId: string, next: (current: SessionRecord) => SessionRecord): Promise<boolean> {
  for (let attempt = 0; attempt < WRITE_TRIES; attempt++) {
    const current = await store.read(sessionId);
    if (await store.update(sessionId, current?.generation ?? 0, (r) => ({ ...next(r), lastActivityAt: store.clock() }))) return true;
  }
  return false;
}

type Pending = Extract<SessionTokenState, { kind: "pending" }>;

export function pendingFor(plan: Plan, turn: number): Pending & Required<Pick<Pending, "mint">> {
  const trigger = messageTrigger({ userMessage: plan.goal, turn });
  return { kind: "pending", plan: plan.stated, planHash: plan.hash, mint: trigger ? { trigger } : {}, attempts: 0, nextAttemptAt: 0 };
}

export function tokenOf(record: SessionRecord | null, now: number): Token | null {
  const state = record?.state;
  switch (state?.kind) {
    case "active":
    case "pending_reanchor":
      if (state.token.expiresAt * 1000 > now) {
        return { status: "active", jwt: state.token.jwtToken, expiresAt: state.token.expiresAt * 1000, planId: state.token.planId, deniedTools: deniedToolsOf(state.token.planCheck) };
      }
      break;
    case "pending":
      break;
    case "plan_refused":
      return { status: "refused", code: "plan_refused", detail: `${state.path}: ${state.message}` };
    case "too_large":
      return { status: "refused", code: "plan_too_large" };
    default:
      return null;
  }
  return record?.billing === "degraded" ? { status: "refused", code: "billing_blocked" } : { status: "pending" };
}

export function intentKeeper(stores: SessionStores, edge: Extract<PluginEdge, { kind: "ready" }>, kick: () => Promise<void>): IntentKeeper {
  return {
    store: (surface) => stores.for(edge.loginTag, surface),
    kick,
    revoke: async (token, reason) => void (await revoke({ transport: edge.backgroundTransport() }, token, reason, { cascade: true })),
    delegate: (token, opts) => delegate({ transport: edge.backgroundTransport() }, token, opts),
  };
}
