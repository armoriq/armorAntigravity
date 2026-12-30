import { createSessionStores, parsePlan, writeState, type SessionStores } from "@armorantigravity/intent";
import { saveLoginProfile } from "@armoriq/sdk-dev";
import { messageTrigger } from "@armoriq/sdk-dev/plugin";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import path from "node:path";
import { createAuth, type Auth, type Login } from "../src/auth.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { createEdges } from "../src/edge.ts";
import { createKeeperRunner, type KeeperRunner } from "../src/keeper.ts";
import type { Log } from "../src/log.ts";
import { sandboxHome } from "./sandbox.ts";

type Seen = { path: string; headers: Record<string, string>; body: any };
type Answer = { status: number; body: unknown };

const GOAL = "write the release notes";
const PLAN_UUID = "11111111-2222-4333-8444-555555555555";
const warnings: string[] = [];
const quiet: Log = { info() {}, warn: (message) => void warnings.push(message), error() {} };
let sandbox: ReturnType<typeof sandboxHome>;
let server: ReturnType<typeof Bun.serve>;
let requests: Seen[];
let answer: (body: unknown) => Answer | Promise<Answer>;
let auth: Auth;
let login: Login;
let stores: SessionStores;
let loginTag: string;
let keepers: KeeperRunner[];

const minted = (): Answer => ({
  status: 200,
  body: { success: true, jwt_token: "jwt-1", plan_id: "plan-1", plan_hash: "hash-1", expires_at: new Date(Date.now() + 3_600_000).toISOString() },
});
const mints = () => requests.filter((r) => r.path === "/v1/tokens");
const runner = (everyMs = 60_000, clock?: () => number) => {
  const keeper = createKeeperRunner({ stores, edges: createEdges(auth.client, { ARMORIQ_CSRG_URL: server.url.origin, ARMORIQ_PROXY_URL: server.url.origin }), auth, log: quiet, everyMs, ...(clock ? { clock } : {}) });
  keepers.push(keeper);
  return keeper;
};
const store = () => stores.for(loginTag, "ide");
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await Bun.sleep(10);
  expect(ok()).toBe(true);
};

async function register(conversationId: string) {
  const parsed = parsePlan({ goal: GOAL, steps: [{ tool: "run_command", arguments: { CommandLine: "git log" } }] }, 1, "turn-1");
  if (!parsed.ok) throw new Error(parsed.error);
  const { stated: plan, hash: planHash } = parsed.plan;
  const trigger = messageTrigger({ userMessage: GOAL, turn: 1 });
  if (!trigger) throw new Error("no trigger for the goal");
  const written = await writeState(store(), conversationId, (r) => ({ ...r, state: { kind: "pending", plan, planHash, mint: { trigger }, attempts: 0, nextAttemptAt: 0 } }));
  expect(written).toBe(true);
  return { plan, planHash };
}

beforeEach(() => {
  sandbox = sandboxHome();
  requests = [];
  warnings.length = 0;
  keepers = [];
  answer = minted;
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const raw = await req.text();
      const seen = { path: new URL(req.url).pathname, headers: Object.fromEntries(req.headers), body: raw ? JSON.parse(raw) : null };
      requests.push(seen);
      if (seen.path !== "/v1/tokens") return Response.json({ error: "no_such_route" }, { status: 404 });
      const reply = await answer(seen.body);
      return Response.json(reply.body, { status: reply.status });
    },
  });
  saveLoginProfile({ backend: server.url.origin, product: "armorantigravity", apiKey: "ak_test_keeper", email: "dev@example.com", userId: "user-1", orgId: "org-1" });
  auth = createAuth(quiet, { env: { ARMORIQ_ORG_MODE: "enforce" }, config: { ...DEFAULT_CONFIG, backendUrl: server.url.origin }, dataDir: path.join(sandbox.home, ".armoriq", "armorantigravity") });
  const current = auth.uploadLogin();
  if (!current) throw new Error("the saved login did not load");
  login = current;
  stores = createSessionStores();
  const edge = createEdges(auth.client, { ARMORIQ_CSRG_URL: server.url.origin, ARMORIQ_PROXY_URL: server.url.origin }).for(login);
  if (!edge) throw new Error("no edge for the saved login");
  loginTag = edge.loginTag;
});

afterEach(async () => {
  await Promise.all(keepers.map((k) => k.stop()));
  auth.stop();
  await server.stop(true);
  sandbox.cleanup();
});

test("a kick while a tick is minting reruns once and mints exactly once", async () => {
  const keeper = runner();
  const { plan } = await register("conv-1");
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  answer = async () => {
    await held;
    return minted();
  };
  const first = keeper.kick(login);
  await until(() => mints().length === 1);
  let secondDone = false;
  const second = keeper.kick(login).then(() => (secondDone = true));
  await Bun.sleep(50);
  expect(secondDone).toBe(false);
  release();
  await first;
  expect(store().peek("conv-1")?.state).toMatchObject({ kind: "active", plan, token: { jwtToken: "jwt-1", planId: "plan-1" } });
  await second;
  expect(mints()).toHaveLength(1);
  const body = mints()[0]?.body;
  expect(body).toMatchObject({
    plan,
    agent_id: "armorantigravity",
    user_id: "user-1",
    context_id: "conv-1",
    expires_in: 3600,
    trigger: { turn: 1, request_sha256: createHash("sha256").update(GOAL).digest("hex") },
  });
  expect(mints()[0]?.headers["x-api-key"]).toBe("ak_test_keeper");
});

test("a 401 key_rejected from the mint signs the device out", async () => {
  const keeper = runner();
  await register("conv-1");
  answer = () => ({ status: 401, body: { code: "key_rejected" } });
  await keeper.kick(login);
  expect(auth.state()).toMatchObject({ kind: "local_only" });
  expect(store().peek("conv-1")?.state).toMatchObject({ kind: "pending", attempts: 1 });
});

test("a 402 marks the session billing degraded and blocks the login on billing", async () => {
  const keeper = runner();
  await register("conv-1");
  answer = () => ({ status: 402, body: { error: "quota_exceeded" } });
  await keeper.kick(login);
  expect(store().peek("conv-1")).toMatchObject({ billing: "degraded", state: { kind: "pending", attempts: 0 } });
  expect(auth.state()).toMatchObject({ kind: "refused", code: "billing_blocked" });
});

test("a 403 relogin_required from the mint asks for a new login", async () => {
  const keeper = runner();
  await register("conv-1");
  answer = () => ({ status: 403, body: { error: "relogin_required" } });
  await keeper.kick(login);
  expect(auth.state()).toMatchObject({ kind: "relogin_required" });
});

test("any other refusal is logged and leaves the login alone", async () => {
  const keeper = runner();
  await register("conv-1");
  answer = () => ({ status: 400, body: { error: "bad_request", message: "nope" } });
  await keeper.kick(login);
  expect(auth.state()).toMatchObject({ kind: "active" });
  expect(warnings).toEqual(["keeper tick error"]);
});

test("the interval mints without a kick and stops when the runner stops", async () => {
  const keeper = runner(50);
  await register("conv-1");
  await until(() => store().peek("conv-1")?.state.kind === "active");
  await keeper.stop();
  await register("conv-2");
  await Bun.sleep(200);
  expect(mints()).toHaveLength(1);
  expect(store().peek("conv-2")?.state.kind).toBe("pending");
});

test("with no session records the runner sends nothing", async () => {
  const keeper = runner(20);
  await keeper.kick(login);
  await Bun.sleep(100);
  expect(requests).toEqual([]);
});

test("a mint refusal for a login that is no longer signed in leaves the new login alone", async () => {
  const keeper = runner();
  await register("conv-1");
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  answer = async () => {
    await held;
    return { status: 401, body: { code: "key_rejected" } };
  };
  const done = keeper.kick(login);
  await until(() => mints().length === 1);
  saveLoginProfile({ backend: server.url.origin, product: "armorantigravity", apiKey: "ak_test_other", email: "other@example.com", userId: "user-2", orgId: "org-1" });
  await until(() => auth.signedInLogin()?.apiKey === "ak_test_other");
  release();
  await done;
  expect(auth.state()).toMatchObject({ kind: "active", login: { apiKey: "ak_test_other", userId: "user-2" } });
  expect(warnings).toEqual(["keeper tick error for a previous login"]);
});

test("a mint that succeeds after a 402 lifts the billing block", async () => {
  let offset = 0;
  const clock = () => Date.now() + offset;
  stores = createSessionStores(clock);
  const keeper = runner(60_000, clock);
  await register("conv-1");
  answer = () => ({ status: 402, body: { error: "quota_exceeded" } });
  await keeper.kick(login);
  expect(auth.state()).toMatchObject({ kind: "refused", code: "billing_blocked" });
  answer = minted;
  offset = 16 * 60_000;
  await keeper.kick(login);
  expect(mints()).toHaveLength(2);
  expect(store().peek("conv-1")?.state.kind).toBe("active");
  expect(auth.state()).toMatchObject({ kind: "active", login: { apiKey: "ak_test_keeper" } });
});

test("a login with no user id mints as its email", async () => {
  const keeper = runner();
  await register("conv-1");
  await keeper.kick({ ...login, userId: "" });
  expect(mints().map((m) => m.body.user_id)).toEqual(["dev@example.com"]);
});

test("a session idle for longer than a token lifetime stops refreshing", async () => {
  let offset = 0;
  const clock = () => Date.now() + offset;
  stores = createSessionStores(clock);
  const keeper = runner(60_000, clock);
  answer = () => ({ status: 200, body: { ...minted().body as object, plan_id: PLAN_UUID, expires_at: new Date(clock() + 3_600_000).toISOString() } });
  await register("conv-1");
  for (const minutes of [0, 51, 102, 153]) {
    offset = minutes * 60_000;
    await keeper.kick(login);
  }
  expect(mints().map((m) => m.headers["x-armoriq-plan-kind"] ?? null)).toEqual([null, "refresh"]);
});
