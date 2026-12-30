import type { Surface } from "@armorantigravity/protocol";
import type { SessionRecord, SessionStore } from "@armoriq/sdk-dev/plugin";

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
