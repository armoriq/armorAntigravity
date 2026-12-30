import { activeProfile, removeProfile, saveLoginProfile } from "@armoriq/sdk-dev";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAuth, loginBinding, readLogin, resolveBackend, type Auth, type AuthState } from "../src/auth.ts";
import { DEFAULT_CONFIG, type Config } from "../src/config.ts";
import type { Log } from "../src/log.ts";
import { sandboxHome } from "./sandbox.ts";

const STAGING = "https://staging-api.armoriq.ai";
const quiet: Log = { info() {}, warn() {}, error() {} };
let sandbox: ReturnType<typeof sandboxHome>;
let auth: Auth | null = null;

beforeEach(() => {
  sandbox = sandboxHome();
});
afterEach(() => {
  auth?.stop();
  auth = null;
  sandbox.cleanup();
});

const save = (backend: string, product: string, apiKey: string) =>
  saveLoginProfile({ backend, product, apiKey, email: "dev@example.com", userId: "user-1", orgId: "org-1" });
const dataDir = () => path.join(sandbox.home, ".armoriq", "armorantigravity");
// These tests cover how sign-in state picks the mode, so the workspace is pinned to Block; Monitor has its own tests.
const start = (config: Partial<Config> = {}, env: Record<string, string> = {}) =>
  (auth = createAuth(quiet, { env: { ARMORIQ_ORG_MODE: "enforce", ...env }, config: { ...DEFAULT_CONFIG, backendUrl: STAGING, ...config }, dataDir: dataDir(), pollMs: 50 }));
const nextChange = (a: Auth) => new Promise<AuthState>((resolve) => a.onChange(resolve));

test("backend order is ARMORIQ_BACKEND_URL, then config, then prod", () => {
  expect(resolveBackend({ ARMORIQ_BACKEND_URL: "http://localhost:3000/" }, STAGING)).toBe("http://localhost:3000");
  expect(resolveBackend({}, STAGING)).toBe(STAGING);
  expect(resolveBackend({ ARMORIQ_BACKEND_URL: "  " }, null)).toBe("https://api.armoriq.ai");
});

test("every trailing slash is dropped, however many, without a slow scan", () => {
  expect(resolveBackend({ ARMORIQ_BACKEND_URL: "http://localhost:3000///" }, null)).toBe("http://localhost:3000");
  expect(resolveBackend({ ARMORIQ_BACKEND_URL: "http://localhost:3000/a/b/" }, null)).toBe("http://localhost:3000/a/b");
  expect(resolveBackend({ ARMORIQ_BACKEND_URL: "/" }, null)).toBe("");
  const padded = `http://x${"/".repeat(200_000)}a`;
  const t = performance.now();
  expect(resolveBackend({ ARMORIQ_BACKEND_URL: padded }, null)).toBe(padded);
  expect(performance.now() - t).toBeLessThan(200);
});

test("only the armorantigravity profile for the resolved backend counts", () => {
  save(STAGING, "armoropencode", "ak_opencode");
  save("https://api.armoriq.ai", "armorantigravity", "ak_prod");
  expect(readLogin({}, STAGING)).toBeNull();
  save(STAGING, "armorantigravity", "ak_staging");
  expect(readLogin({}, STAGING)).toMatchObject({ backend: STAGING, apiKey: "ak_staging", userId: "user-1", email: "dev@example.com" });
});

test("ARMORIQ_API_KEY overrides the stored key and keeps the profile only when it matches", () => {
  save(STAGING, "armorantigravity", "ak_staging");
  expect(readLogin({ ARMORIQ_API_KEY: "ak_staging" }, STAGING)).toMatchObject({ apiKey: "ak_staging", userId: "user-1" });
  expect(readLogin({ ARMORIQ_API_KEY: "ak_other" }, STAGING)).toMatchObject({ apiKey: "ak_other", userId: "", email: "" });
  rmSync(path.join(sandbox.home, ".armoriq", "credentials.json"));
  expect(readLogin({ ARMORIQ_API_KEY: "ak_env_only" }, STAGING)).toMatchObject({ apiKey: "ak_env_only" });
});

test("the client header carries the channel and the package version", () => {
  const stable = start();
  expect(stable.headers).toEqual({ "X-ArmorIQ-Client": `armorantigravity/${stable.client.version}`, "X-ArmorIQ-Monitor-Aware": "1" });
  stable.stop();
  expect(start({ channel: "dev" }).headers["X-ArmorIQ-Client"]).toMatch(/^armorantigravity-dev\/\d+\.\d+\.\d+$/);
});

test("login and logout through the SDK flip the mode within the debounce", async () => {
  mkdirSync(path.join(sandbox.home, ".armoriq"), { recursive: true });
  const a = start();
  expect(a.mode()).toBe("monitor");
  expect(a.uploadLogin()).toBeNull();

  const loggedIn = nextChange(a);
  save(STAGING, "armorantigravity", "ak_1");
  expect((await loggedIn).kind).toBe("active");
  expect(a.mode()).toBe("enforce");
  expect(a.uploadLogin()?.apiKey).toBe("ak_1");

  const loggedOut = nextChange(a);
  removeProfile(`armorantigravity@staging-api.armoriq.ai`);
  expect((await loggedOut).kind).toBe("logged_out");
  expect(a.mode()).toBe("monitor");
});

test("a login saved under the ARMORIQ_API_KEY already in use fills in the identity", async () => {
  mkdirSync(path.join(sandbox.home, ".armoriq"), { recursive: true });
  const a = start({}, { ARMORIQ_API_KEY: "ak_1" });
  expect(a.state()).toMatchObject({ kind: "active", login: { apiKey: "ak_1", userId: "" } });

  const identified = nextChange(a);
  save(STAGING, "armorantigravity", "ak_1");
  expect(await identified).toMatchObject({ kind: "active", login: { apiKey: "ak_1", userId: "user-1", orgId: "org-1" } });
});

test("a deleted ~/.armoriq falls back to polling and picks up a later login", async () => {
  const a = start();
  expect(a.state().kind).toBe("logged_out");
  const loggedIn = nextChange(a);
  save(STAGING, "armorantigravity", "ak_late");
  expect((await loggedIn).kind).toBe("active");
});

test("403 relogin_required writes the marker, pauses uploads, and survives a restart until the key changes", async () => {
  save(STAGING, "armorantigravity", "ak_1");
  const a = start();
  const login = a.uploadLogin();
  if (!login) throw new Error("expected a login");
  a.reportStatus(403, { error: "forbidden" }, "upload");
  expect(a.state().kind).toBe("active");

  a.reportStatus(403, { error: "relogin_required" }, "upload");
  expect(a.state().kind).toBe("relogin_required");
  expect(a.uploadLogin()).toBeNull();
  expect(a.mode()).toBe("enforce");
  expect(readdirSync(dataDir())).toEqual([`relogin-required-${loginBinding(login)}`]);

  a.stop();
  const restarted = start();
  expect(restarted.state().kind).toBe("relogin_required");

  const relogged = nextChange(restarted);
  save(STAGING, "armorantigravity", "ak_2");
  expect((await relogged).kind).toBe("active");
  expect(restarted.uploadLogin()?.apiKey).toBe("ak_2");
});

test("a 401 on mint or probe blocks non-read calls until the key checks out; uploads never change state", () => {
  save(STAGING, "armorantigravity", "ak_1");
  const a = start();
  a.reportStatus(401, {}, "upload");
  expect(a.state().kind).toBe("active");
  a.reportStatus(401, {}, "probe");
  expect(a.state().kind).toBe("local_only");
  expect(a.mode()).toBe("enforce");
  expect(a.failClosed()).toMatchObject({ code: "login_rejected", reason: expect.stringContaining("login") });
  expect(a.uploadLogin()).toBeNull();
  a.reportStatus(200, {}, "probe");
  expect(a.state().kind).toBe("active");
  expect(a.mode()).toBe("enforce");
  a.reportStatus(401, {}, "mint");
  expect(a.state().kind).toBe("local_only");
  a.reportStatus(200, {}, "mint");
  expect(a.state().kind).toBe("active");
});

test("402 on mint refuses until a mint succeeds", () => {
  save(STAGING, "armorantigravity", "ak_1");
  const a = start();
  a.reportStatus(402, {}, "probe");
  expect(a.state().kind).toBe("active");
  a.reportStatus(402, {}, "mint");
  expect(a.state()).toMatchObject({ kind: "refused", code: "billing_blocked" });
  expect(a.uploadLogin()?.apiKey).toBe("ak_1");
  a.reportStatus(200, {}, "mint");
  expect(a.state().kind).toBe("active");
});

test("config mode monitor keeps a logged-in user in monitor", () => {
  save(STAGING, "armorantigravity", "ak_1");
  expect(start({ forceMonitor: true }).mode()).toBe("monitor");
});

test("a signed-in workspace whose mode was never confirmed fails closed instead of monitoring", () => {
  save(STAGING, "armorantigravity", "ak_1");
  const a = start({}, { ARMORIQ_ORG_MODE: "" });
  expect(a.orgMode.current()).toBeNull();
  expect(a.orgMonitor()).toBe(false);
  expect(a.mode()).toBe("enforce");
  expect(a.failClosed()).toMatchObject({ code: "org_mode_unknown" });
  a.orgMode.set({ mode: "shadow", notices: false });
  expect(a.mode()).toBe("monitor");
  expect(a.failClosed()).toBeNull();
});

test("a corrupt mode file is unknown, and the last confirmed mode is kept across a restart", () => {
  save(STAGING, "armorantigravity", "ak_1");
  mkdirSync(dataDir(), { recursive: true });
  writeFileSync(path.join(dataDir(), "org-mode.json"), "{not json");
  const a = start({}, { ARMORIQ_ORG_MODE: "" });
  expect(a.failClosed()).toMatchObject({ code: "org_mode_unknown" });
  a.orgMode.set({ mode: "enforce", notices: false });
  a.stop();
  const restarted = start({}, { ARMORIQ_ORG_MODE: "" });
  expect(restarted.orgMode.current()).toEqual({ mode: "enforce", notices: false });
  expect(restarted.failClosed()).toBeNull();
});

test("a mode confirmed under another login is not taken as confirmed for this one", () => {
  save(STAGING, "armorantigravity", "ak_1");
  const a = start({}, { ARMORIQ_ORG_MODE: "" });
  a.orgMode.set({ mode: "shadow", notices: false });
  expect(a.mode()).toBe("monitor");
  a.stop();
  save(STAGING, "armorantigravity", "ak_2");
  const other = start({}, { ARMORIQ_ORG_MODE: "" });
  expect(other.orgMode.current()).toBeNull();
  expect(other.mode()).toBe("enforce");
  expect(other.failClosed()).toMatchObject({ code: "org_mode_unknown" });
});

test("signed out has nothing to fail closed on", () => {
  expect(start({}, { ARMORIQ_ORG_MODE: "" }).failClosed()).toBeNull();
});

test("posture: a rejected key from the probe blocks until an ok posture; an upload's rejected key changes nothing", () => {
  save(STAGING, "armorantigravity", "ak_1");
  const a = start();
  const login = a.uploadLogin();
  if (!login) throw new Error("not signed in");
  a.applyPosture(login, { kind: "key_rejected" }, "upload");
  expect(a.state().kind).toBe("active");
  a.applyPosture(login, { kind: "unreachable", since: 1 }, "probe");
  expect(a.state().kind).toBe("active");
  a.applyPosture(login, { kind: "key_rejected" }, "probe");
  expect(a.state().kind).toBe("local_only");
  expect(a.failClosed()).toMatchObject({ code: "login_rejected" });
  a.applyPosture(login, { kind: "ok" }, "upload");
  expect(a.state().kind).toBe("local_only");
  a.applyPosture(login, { kind: "ok" }, "probe");
  expect(a.state().kind).toBe("active");
});

test("posture: relogin_required from any source writes the marker and pauses uploads; another login's posture is ignored", () => {
  save(STAGING, "armorantigravity", "ak_1");
  const a = start();
  const login = a.uploadLogin();
  if (!login) throw new Error("not signed in");
  a.applyPosture({ ...login, apiKey: "ak_other" }, { kind: "relogin_required" }, "upload");
  expect(a.state().kind).toBe("active");
  a.applyPosture(login, { kind: "relogin_required" }, "upload");
  expect(a.state().kind).toBe("relogin_required");
  expect(a.uploadLogin()).toBeNull();
  expect(readdirSync(dataDir()).some((f) => f.startsWith("relogin-required-"))).toBe(true);
  a.applyPosture(login, { kind: "ok" }, "probe");
  expect(a.state().kind).toBe("relogin_required");
});

test("a login the 0.8.24 CLI device flow saved loads through sdk-dev into the same Login, active pointer and device id included", async () => {
  const sent: { path: string; body: unknown }[] = [];
  let polls = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body: unknown = await request.json();
      sent.push({ path: url.pathname, body });
      if (url.pathname === "/auth/device/code") {
        return Response.json({ device_code: "dc-1", user_code: "ABCD-EFGH", verification_uri_complete: `${url.origin}/auth/device?user_code=ABCD-EFGH`, interval: 0.02, expires_in: 10 });
      }
      if (url.pathname === "/auth/device/token") {
        polls += 1;
        if (polls === 1) return Response.json({ error: "authorization_pending" });
        return Response.json({ api_key: "ak_cli_flow", email: "cli@example.com", user_id: "user-cli", org_id: "org-cli" });
      }
      return new Response("", { status: 404 });
    },
  });
  const noBrowser = mkdtempSync(path.join(tmpdir(), "agy-nobrowser-"));
  try {
    const backend = server.url.origin;
    const cli = path.resolve(import.meta.dir, "../../cli/src/main.ts");
    const proc = Bun.spawn([process.execPath, cli, "login", "--backend", backend], {
      env: { HOME: sandbox.home, PATH: noBrowser, ARMORIQ_DASHBOARD_URL: backend },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, output] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    expect({ code, output: output.includes("Logged in as") }).toEqual({ code: 0, output: true });
    expect(sent.map((r) => r.path)).toEqual(["/auth/device/code", "/auth/device/token", "/auth/device/token"]);

    const deviceId = readFileSync(path.join(sandbox.home, ".armoriq", "device-id"), "utf8").trim();
    expect(sent[0]?.body).toEqual({ product: "armorantigravity", deviceId, deviceName: expect.any(String) });
    expect(readLogin({}, backend)).toEqual({
      backend,
      apiKey: "ak_cli_flow",
      userId: "user-cli",
      orgId: "org-cli",
      email: "cli@example.com",
      deviceId,
      deviceName: expect.any(String),
    });
    expect(activeProfile()).toMatchObject({ backend, product: "armorantigravity", apiKey: "ak_cli_flow" });
    expect(start({ backendUrl: backend }).state()).toMatchObject({ kind: "active", login: { apiKey: "ak_cli_flow", userId: "user-cli" } });
  } finally {
    server.stop(true);
    rmSync(noBrowser, { recursive: true, force: true });
  }
}, 30_000);
