import { readPosture, ROUTES, type Posture } from "@armoriq/sdk-next/plugin";
import { startStandIn, type StandIn, type StandInAnswer } from "@armoriq/sdk-next/plugin/testing";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Login } from "../src/auth.ts";
import { createEdges } from "../src/edge.ts";
import { CACHE_MS, createReachability, PROBE_TIMEOUT_MS } from "../src/reachability.ts";

const quiet = { info() {}, warn() {}, error() {} };
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function setup(reply: () => StandInAnswer, timeoutMs = 200) {
  const edge: StandIn = await startStandIn();
  edge.answer("accountKey", reply);
  const dataDir = mkdtempSync(path.join(tmpdir(), "agd-reach-"));
  cleanups.push(() => edge.close(), () => rmSync(dataDir, { recursive: true, force: true }));
  let clock = 1_000;
  const postures: Array<[string, Posture["kind"], string]> = [];
  const edges = createEdges({ product: "armorantigravity", version: "0.0.0" }, { ARMORIQ_PROXY_URL: edge.url, ARMORIQ_CSRG_URL: edge.url });
  const reach = createReachability({
    log: quiet,
    dataDir,
    edges,
    onPosture: (probed, posture, source) => postures.push([probed.apiKey, posture.kind, source]),
    now: () => clock,
    timeoutMs,
  });
  const login: Login = { backend: edge.url, apiKey: "ak_test_1", userId: "u", orgId: "o", email: "e", deviceId: "d", deviceName: "n" };
  const probes = () => edge.requests.filter((r) => r.route === "accountKey");
  return { reach, edge, edges, login, dataDir, postures, probes, advance: (ms: number) => (clock += ms) };
}

test("the spec's numbers: a 2 second probe timeout and a 30 second cache", () => {
  expect(PROBE_TIMEOUT_MS).toBe(2_000);
  expect(CACHE_MS).toBe(30_000);
});

test("the probe is the proxy's key check through the SDK transport, and its answer is the login's posture", async () => {
  const s = await setup(() => ({ status: 200, body: { userId: "u" } }));
  expect(await s.reach.check(s.login)).toEqual({ kind: "reachable" });
  expect(s.probes().map((r) => [r.method, r.path, r.headers["x-api-key"], typeof r.headers["x-armoriq-transport"]])).toEqual([["POST", "/v1/account/key", "ak_test_1", "string"]]);
  expect(readPosture(s.dataDir, s.edges.for(s.login)?.loginTag ?? "")).toEqual({ kind: "ok" });
  expect(s.postures).toEqual([["ak_test_1", "ok", "probe"]]);
});

test("no answer within the timeout and a 503 each mean unreachable", async () => {
  const hung = await setup(() => ({ status: 200, hang: true }), 50);
  const started = Date.now();
  expect((await hung.reach.check(hung.login)).kind).toBe("unreachable");
  expect(Date.now() - started).toBeLessThan(1_500);
  const down = await setup(() => ({ status: 503, body: {} }));
  expect(await down.reach.check(down.login)).toEqual({ kind: "unreachable", reason: "HTTP 503" });
  expect(down.probes()).toHaveLength(1);
  expect(down.postures.map(([, kind]) => kind)).toEqual(["unreachable"]);
});

test("a key the edge rejects is signed out; a 401 that says nothing about the key is not", async () => {
  const rejected = await setup(() => ({ status: 401, body: { code: "key_rejected", message: "Invalid or expired API key" } }));
  expect(await rejected.reach.check(rejected.login)).toEqual({ kind: "signed_out" });
  expect(rejected.postures.map(([, kind]) => kind)).toEqual(["key_rejected"]);
  const bare = await setup(() => ({ status: 401, body: { message: "Unauthorized" } }));
  expect(await bare.reach.check(bare.login)).toEqual({ kind: "unreachable", reason: "HTTP 401" });
});

test("relogin_required from the edge reaches auth as relogin_required", async () => {
  const s = await setup(() => ({ status: 403, body: { error: "relogin_required", reason: "org_switched", message: "sign in again" } }));
  await s.reach.check(s.login);
  expect(s.postures).toEqual([["ak_test_1", "relogin_required", "probe"]]);
});

test("a verdict is cached for 30 s, shared by concurrent callers, and dropped when the key changes", async () => {
  let status = 503;
  const s = await setup(() => ({ status, body: {} }));
  const [a, b] = await Promise.all([s.reach.check(s.login), s.reach.check(s.login)]);
  expect(a).toEqual(b);
  expect(s.probes()).toHaveLength(1);
  status = 200;
  s.advance(CACHE_MS - 1);
  expect((await s.reach.check(s.login)).kind).toBe("unreachable");
  expect(s.probes()).toHaveLength(1);
  s.advance(1);
  expect((await s.reach.check(s.login)).kind).toBe("reachable");
  expect(s.probes()).toHaveLength(2);
  expect((await s.reach.check({ ...s.login, apiKey: "ak_test_2" })).kind).toBe("reachable");
  expect(s.probes()).toHaveLength(3);
});

test("a real call's outcome answers the next check without a probe", async () => {
  const s = await setup(() => ({ status: 200, body: {} }));
  s.edge.answer("audit", () => ({ status: 503, body: {} }));
  const edge = s.edges.for(s.login);
  const failed = await edge?.request(ROUTES.audit, "hook", { body: { rows: [] } }).catch((error: unknown) => error);
  s.reach.note(s.login, failed, "upload");
  expect(await s.reach.check(s.login)).toEqual({ kind: "unreachable", reason: "HTTP 503" });
  expect(s.probes()).toHaveLength(0);
  expect(s.postures).toEqual([["ak_test_1", "unreachable", "upload"]]);
  s.reach.note(s.login, { status: 200 }, "upload");
  expect(await s.reach.check(s.login)).toEqual({ kind: "reachable" });
  expect(s.probes()).toHaveLength(0);
});

for (const source of ["upload", "probe"] as const) {
  test(`a good ${source} outcome from a real call does not stand in for the key check, so a key rejected since then is still caught`, async () => {
    const s = await setup(() => ({ status: 401, body: { code: "key_rejected", message: "Invalid or expired API key" } }));
    s.reach.note(s.login, { status: 200 }, source);
    expect(await s.reach.check(s.login)).toEqual({ kind: "signed_out" });
    expect(s.probes()).toHaveLength(1);
  });
}

test("a real call the edge answered with a 404 or 500 does not mark the backend unreachable", async () => {
  const s = await setup(() => ({ status: 200, body: {} }));
  for (const status of [404, 400, 500]) {
    const failed = Object.assign(new Error(`policy bundle answered ${status}`), { response: { status, data: {} } });
    expect(s.reach.note(s.login, failed, "probe")).toBeNull();
    expect(s.reach.note(s.login, { status, data: {} }, "probe")).toBeNull();
  }
  expect(await s.reach.check(s.login)).toEqual({ kind: "reachable" });
  expect(s.postures).toEqual([["ak_test_1", "ok", "probe"]]);
});

test("an upload that sees a rejected key does not stand in for the key check", async () => {
  const s = await setup(() => ({ status: 200, body: {} }));
  const edge = s.edges.for(s.login);
  s.edge.answer("audit", () => ({ status: 401, body: { code: "key_rejected", message: "Invalid or expired API key" } }));
  const rejected = await edge?.request(ROUTES.audit, "hook", { body: { rows: [] } }).catch((error: unknown) => error);
  s.reach.note(s.login, rejected, "upload");
  expect(await s.reach.check(s.login)).toEqual({ kind: "reachable" });
  expect(s.probes()).toHaveLength(1);
});

test("a login whose endpoints are misconfigured or whose client is outdated blocks writes", async () => {
  const s = await setup(() => ({ status: 403, body: { code: "client_outdated", update: "update ArmorAntigravity" } }));
  expect(await s.reach.check(s.login)).toEqual({ kind: "unreachable", reason: "this ArmorAntigravity build is outdated: update ArmorAntigravity" });
  const { ConfigurationException } = await import("@armoriq/sdk-next");
  const t = await setup(() => ({ status: 200, body: {} }));
  t.reach.note(t.login, new ConfigurationException("no proxy endpoint for this login"), "probe");
  expect(await t.reach.check(t.login)).toEqual({ kind: "unreachable", reason: "misconfigured: no proxy endpoint for this login" });
});

test("a posture that cannot be saved still blocks on an outage", async () => {
  const s = await setup(() => ({ status: 503, body: {} }));
  rmSync(s.dataDir, { recursive: true, force: true });
  writeFileSync(s.dataDir, "not a directory");
  expect((await s.reach.check(s.login)).kind).toBe("unreachable");
});

test("a login whose edge cannot be built blocks writes instead of reading as signed out", async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), "agd-reach-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const previous = process.env.PROXY_ENDPOINT;
  process.env.PROXY_ENDPOINT = "https://old-name.invalid";
  cleanups.push(() => (previous === undefined ? delete process.env.PROXY_ENDPOINT : (process.env.PROXY_ENDPOINT = previous)));
  const warnings: string[] = [];
  const reach = createReachability({ log: { ...quiet, warn: (message: string) => void warnings.push(message) }, dataDir, edges: createEdges({ product: "armorantigravity", version: "0.0.0" }, {}), onPosture: () => {} });
  const login: Login = { backend: "https://api.armoriq.ai", apiKey: "ak_test_1", userId: "u", orgId: "o", email: "e", deviceId: "d", deviceName: "n" };
  expect(await reach.check(login)).toMatchObject({ kind: "unreachable", reason: expect.stringContaining("PROXY_ENDPOINT was renamed") });
  expect(await reach.check(login)).toMatchObject({ kind: "unreachable" });
  expect(warnings).toEqual(["backend misconfigured; side-effecting calls are blocked"]);
});

test("after an outage, a key check the backend answers without judging the key clears the block but does not vouch for the key", async () => {
  let answer: StandInAnswer = { status: 503, body: {} };
  const s = await setup(() => answer);
  expect((await s.reach.check(s.login)).kind).toBe("unreachable");
  for (const next of [{ status: 429, body: {} }, { status: 403, body: { reason: "plan refused" } }]) {
    answer = next;
    s.advance(CACHE_MS + 1);
    expect(await s.reach.check(s.login)).toEqual({ kind: "reachable" });
  }
  expect(s.postures.map(([, kind]) => kind)).toEqual(["unreachable"]);
});

test("while the posture cannot be saved, a real call's refusal does not clear an outage", async () => {
  const s = await setup(() => ({ status: 503, body: {} }));
  rmSync(s.dataDir, { recursive: true, force: true });
  writeFileSync(s.dataDir, "not a directory");
  expect((await s.reach.check(s.login)).kind).toBe("unreachable");
  const refused = Object.assign(new Error("refused"), { response: { status: 403, data: { reason: "plan refused" } } });
  expect(s.reach.note(s.login, refused, "probe")).toBeNull();
  expect((await s.reach.check(s.login)).kind).toBe("unreachable");
  expect(s.probes()).toHaveLength(1);
});
