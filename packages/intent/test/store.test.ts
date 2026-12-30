import { expect, test } from "bun:test";
import type { SessionRecord } from "@armoriq/sdk-dev/plugin";
import { createSessionStores, writeState } from "../src/store.ts";

const revokedAt = (at: number) => (r: SessionRecord): SessionRecord => ({ ...r, state: { kind: "revoked", at } });

test("a missing record reads as generation 0 holding no plan, and an update bumps it", async () => {
  let now = 1_000;
  const store = createSessionStores(() => now).for("login-a", "ide");
  expect(await store.read("conv-1")).toBeNull();
  expect(store.peek("conv-1")).toBeNull();
  const seen: SessionRecord[] = [];
  now = 2_000;
  expect(await store.update("conv-1", 0, (r) => (seen.push(r), revokedAt(5)(r)))).toBe(true);
  expect(seen).toEqual([{ state: { kind: "no_plan" }, generation: 0, lastActivityAt: 2_000 }]);
  expect(store.peek("conv-1")).toEqual({ state: { kind: "revoked", at: 5 }, generation: 1, lastActivityAt: 2_000 });
  expect(await store.read("conv-1")).toEqual({ state: { kind: "revoked", at: 5 }, generation: 1, lastActivityAt: 2_000 });
});

test("an update at a stale generation returns false and changes nothing", async () => {
  const store = createSessionStores(() => 7).for("login-a", "ide");
  expect(await store.update("conv-1", 0, revokedAt(1))).toBe(true);
  expect(await store.update("conv-1", 0, revokedAt(2))).toBe(false);
  expect(await store.update("conv-1", 5, revokedAt(3))).toBe(false);
  expect(store.peek("conv-1")).toEqual({ state: { kind: "revoked", at: 1 }, generation: 1, lastActivityAt: 7 });
});

test("activeSessions lists the records touched at or after since", async () => {
  let now = 100;
  const store = createSessionStores(() => now).for("login-a", "cli");
  await writeState(store, "old", revokedAt(1));
  now = 200;
  await writeState(store, "edge", revokedAt(1));
  now = 300;
  await writeState(store, "new", revokedAt(1));
  expect(await store.activeSessions(200)).toEqual(["edge", "new"]);
  expect(await store.activeSessions(301)).toEqual([]);
  now = 400;
  expect(await store.touch("old")).toBe(true);
  expect(await store.activeSessions(400)).toEqual(["old"]);
  expect(store.peek("old")).toEqual({ state: { kind: "revoked", at: 1 }, generation: 2, lastActivityAt: 400 });
});

test("a plain update keeps the activity time next returns, so keeper writes never revive an idle session", async () => {
  let now = 100;
  const store = createSessionStores(() => now).for("login-a", "ide");
  await writeState(store, "conv-1", revokedAt(1));
  now = 5_000;
  const record = await store.read("conv-1");
  expect(await store.update("conv-1", record?.generation ?? -1, (r) => ({ ...r, mintedAt: [now] }))).toBe(true);
  expect(store.peek("conv-1")).toEqual({ state: { kind: "revoked", at: 1 }, generation: 2, lastActivityAt: 100, mintedAt: [5_000] });
  expect(await store.activeSessions(101)).toEqual([]);
  await writeState(store, "conv-1", revokedAt(2));
  expect(store.peek("conv-1")).toEqual({ state: { kind: "revoked", at: 2 }, generation: 3, lastActivityAt: 5_000, mintedAt: [5_000] });
});

test("touch leaves a conversation with no record alone", async () => {
  const store = createSessionStores(() => 1).for("login-a", "ide");
  expect(await store.touch("never-seen")).toBe(false);
  expect(store.peek("never-seen")).toBeNull();
  expect(await store.activeSessions(0)).toEqual([]);
});

test("two logins and two surfaces never see each other's records", async () => {
  const stores = createSessionStores(() => 1);
  await writeState(stores.for("login-a", "ide"), "conv-1", revokedAt(1));
  await writeState(stores.for("login-a", "cli"), "conv-1", revokedAt(2));
  await writeState(stores.for("login-b", "ide"), "conv-1", revokedAt(3));
  expect(stores.for("login-a", "ide").peek("conv-1")?.state).toEqual({ kind: "revoked", at: 1 });
  expect(stores.for("login-a", "cli").peek("conv-1")?.state).toEqual({ kind: "revoked", at: 2 });
  expect(stores.for("login-b", "ide").peek("conv-1")?.state).toEqual({ kind: "revoked", at: 3 });
  expect(stores.for("login-b", "cli").peek("conv-1")).toBeNull();
  expect(await stores.for("login-b", "app").activeSessions(0)).toEqual([]);
  expect(stores.logins()).toEqual(["login-a", "login-b"]);
  expect(stores.of("login-a")).toEqual([stores.for("login-a", "ide"), stores.for("login-a", "cli")]);
  stores.drop("login-a");
  expect(stores.logins()).toEqual(["login-b"]);
  expect(stores.for("login-a", "ide").peek("conv-1")).toBeNull();
});

test("writeState retries a lost race and gives up after three tries", async () => {
  const store = createSessionStores(() => 1).for("login-a", "ide");
  const mint = (r: SessionRecord): SessionRecord => ({ ...r, mintedAt: [...(r.mintedAt ?? []), r.generation] });
  const results = await Promise.all([1, 2, 3, 4].map(() => writeState(store, "conv-1", mint)));
  expect(results).toEqual([true, true, true, false]);
  expect(store.peek("conv-1")).toEqual({ state: { kind: "no_plan" }, generation: 3, lastActivityAt: 1, mintedAt: [0, 1, 2] });
});
