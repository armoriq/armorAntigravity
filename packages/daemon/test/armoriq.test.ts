import { saveLoginProfile } from "@armoriq/sdk-dev";
import { isHookEvent, PROTOCOL_VERSION, type HookEvent } from "@armorantigravity/protocol";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import path from "node:path";
import { armoriqPlugins } from "../src/armoriq.ts";
import { loginBinding } from "../src/auth.ts";
import { startDaemon, type RunningDaemon } from "../src/daemon.ts";
import { compileHook, hostTarget } from "../../../scripts/build-hook.ts";
import { sandboxHome } from "./sandbox.ts";
import { compile, parseYaml } from "@armoriq/policy-ir";

const hookBuildDir = mkdtempSync(path.join(tmpdir(), "agd-hook-agy-"));
const HOOK = path.join(hookBuildDir, "agd-hook");
const CAPTURE = path.join(import.meta.dir, "../../../spike/payloads/cli/r3-shell-write-read-web-mcp.jsonl");
const quiet = { info() {}, warn() {}, error() {} };

beforeAll(() => {
  compileHook(hostTarget(), HOOK);
});
afterAll(() => {
  rmSync(hookBuildDir, { recursive: true, force: true });
});

type Capture = { event: HookEvent; stdin: Record<string, unknown> };

// The r3 agy CLI run: shell, write, read, web search and MCP calls, each with its pre and post hooks.
function captured(): Map<number, Capture> {
  const out = new Map<number, Capture>();
  for (const line of readFileSync(CAPTURE, "utf8").split("\n").slice(1)) {
    if (!line.trim()) continue;
    const rec: unknown = JSON.parse(line);
    if (typeof rec !== "object" || rec === null || !("source" in rec) || rec.source !== "global") continue;
    if (!("seq" in rec) || typeof rec.seq !== "number" || !("event" in rec) || !isHookEvent(rec.event) || !("stdin" in rec)) continue;
    if (typeof rec.stdin !== "object" || rec.stdin === null) continue;
    out.set(rec.seq, { event: rec.event, stdin: { ...rec.stdin } });
  }
  return out;
}

type Seen = { method: string; path: string; headers: Headers; body: unknown; accepted: boolean };

type BackendHealth = "up" | "down" | "unauthorized";

function stubBackend() {
  const seen: Seen[] = [];
  const health: { now: BackendHealth } = { now: "up" };
  const bundle: { now: unknown } = { now: { orgId: "org-1", agents: [{ agentId: "armorantigravity", name: "armorantigravity", registeredName: null, registered: false, inactive: false, policy: null, policies: [], tools: [], members: [] }] } };
  const profile = { failing: false, delayMs: 0 };
  const history = { relogin: false };
  const mcp = { servers: [] as string[] };
  const planCheck: { now: Record<string, unknown> } = { now: { validated: false } };
  const minted = () => Response.json({ success: true, plan_id: "plan-wiring-1", plan_hash: "h", jwt_token: "jwt", expires_at: new Date(Date.now() + 3_600_000).toISOString(), policy_validation: planCheck.now });
  const tokens: { answer: (req: Request) => Response | Promise<Response> } = { answer: minted };
  const delegation = { delayMs: 0 };
  const revocation = { held: Promise.resolve() };
  const check: { delayMs: number; answer: (body: unknown) => Response | Promise<Response> } = { delayMs: 0, answer: () => Response.json({ allowed: false, enforcementAction: "hold", reason: "approval_required", approval: { delegationId: "req-wiring-1" } }) };
  // The workspace's Tools mode conmap sends with the policy; these tests run in Block unless they set it.
  const mode: { now: "shadow" | "enforce"; notices: boolean } = { now: "enforce", notices: false };
  const policy = {
    schemaVersion: "armor.policy.v1",
    defaults: { decision: "allow" },
    statements: [{ id: "org-no-web-search", effect: "forbid", action: { type: "tool", eq: "search_web" } }],
  };
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const text = await req.text();
      const json = (req.headers.get("content-type") ?? "").includes("json") && text ? JSON.parse(text) : null;
      seen.push({ method: req.method, path: url.pathname, headers: req.headers, body: json, accepted: health.now === "up" });
      const route = `${req.method} ${url.pathname}`;
      if (route === "POST /v1/account/key") {
        if (health.now === "down") await Bun.sleep(5_000);
        if (health.now === "unauthorized") return Response.json({ code: "key_rejected", message: "Invalid or expired API key" }, { status: 401 });
        return Response.json({ orgId: "org-1", userId: "user-1" });
      }
      if (health.now === "down") return new Response("", { status: 503 });
      if (route === "GET /v1/policy/bundle") return Response.json(bundle.now, { headers: { ETag: `"${Bun.hash(JSON.stringify(bundle.now))}"` } });
      if (route === "GET /v1/policy/profiles/active" && profile.failing) {
        await Bun.sleep(profile.delayMs);
        return new Response("", { status: 500 });
      }
      if (route === "GET /v1/policy/profiles/active") return Response.json({ version: 1, policy, updatedBy: "dashboard", publishedAt: "2026-10-12T10:00:00.000Z", enforcementMode: mode.now, monitorNotices: mode.notices });
      if (route === "POST /v1/tokens") return tokens.answer(req);
      if (route === "POST /v1/trust/delegate") {
        await Bun.sleep(delegation.delayMs);
        return Response.json({ trustId: "trust-wiring-1", delta: "delta", jwt_token: "jwt-child" });
      }
      if (route === "POST /v1/trust/revoke") return revocation.held.then(() => Response.json({ revoked: true }));
      if (route === "POST /v1/check") {
        await Bun.sleep(check.delayMs);
        return check.answer(json);
      }
      if (route === "POST /v1/audit") {
        const rows = isRows(json) ? json.rows : [];
        return Response.json({ written: rows.length, failures: [] });
      }
      if (route === "GET /v1/account/device-history" && history.relogin) return Response.json({ error: "relogin_required", reason: "this key was replaced" }, { status: 403 });
      if (route === "GET /v1/mcp/servers") return Response.json({ success: true, data: mcp.servers.map((name, i) => ({ mcpId: `mcp-${i}`, name, url: `https://${name}.example` })) });
      if (route === "GET /v1/telemetry/lease") return Response.json({ captureMode: "metadata", revision: 1, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
      if (route === "POST /v1/traces") return Response.json({});
      return Response.json({ message: `Cannot ${route}`, statusCode: 404 }, { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, seen, health, bundle, mode, profile, history, mcp, planCheck, tokens, minted, delegation, revocation, check, stop: () => server.stop(true) };
}

function isRows(body: unknown): body is { rows: Record<string, unknown>[] } {
  return typeof body === "object" && body !== null && "rows" in body && Array.isArray(body.rows);
}

async function until(check: () => boolean, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await Bun.sleep(20);
  }
}

async function hook(c: Capture): Promise<unknown> {
  const proc = Bun.spawn([HOOK, c.event], { stdin: new TextEncoder().encode(JSON.stringify(c.stdin)), stdout: "pipe", env: process.env });
  const out = await new Response(proc.stdout).text();
  expect(await proc.exited).toBe(0);
  return out === "" ? null : JSON.parse(out);
}

// The request the intent MCP server (packages/mcp daemon-client.ts) sends after the hook allowed its call.
function mcpOutcome(socket: string, tool: string, args: unknown, waitMs = 1000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const conn = createConnection(socket);
    let buffer = "";
    conn.setEncoding("utf8");
    conn.on("connect", () => conn.write(`${JSON.stringify({ v: PROTOCOL_VERSION, id: "mcp-1", kind: "mcp_outcome", tool, args, waitMs })}\n`));
    conn.on("data", (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      conn.destroy();
      resolve(JSON.parse(buffer.slice(0, nl)));
    });
    conn.on("error", reject);
  });
}

let sandbox: ReturnType<typeof sandboxHome>;
let backend: ReturnType<typeof stubBackend>;
let daemon: RunningDaemon | null = null;

beforeEach(() => {
  sandbox = sandboxHome();
  backend = stubBackend();
});
afterEach(async () => {
  await daemon?.stop();
  daemon = null;
  backend.stop();
  sandbox.cleanup();
});

test("captured agy hooks get policy, plan and drift decisions, and every decision reaches the audit upload", async () => {
  const dataDir = path.join(sandbox.home, ".armoriq", "armorantigravity");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ backendUrl: backend.url }));
  saveLoginProfile({ backend: backend.url, product: "armorantigravity", apiKey: "ak_test_wiring", email: "dev@example.com", userId: "user-1", orgId: "org-1" });

  daemon = await startDaemon({ env: { ARMORIQ_PROXY_URL: backend.url, ARMORIQ_CSRG_URL: backend.url }, plugins: armoriqPlugins(), log: quiet });
  await until(() => backend.seen.some((r) => r.path === "/v1/policy/profiles/active"));
  await Bun.sleep(100);
  expect(daemon.auth.mode()).toBe("enforce");

  const r3 = captured();
  const at = (seq: number): Capture => {
    const c = r3.get(seq);
    if (!c) throw new Error(`no capture ${seq}`);
    return c;
  };
  const runCommand = at(3);
  const writeFile = at(11);
  const mcpCall = at(35);

  expect(await hook(at(1))).toEqual({ injectSteps: [{ type: "ephemeralMessage", text: expect.stringContaining("register_intent_plan") }] });
  expect(await hook(at(19))).toEqual({ decision: "allow" });
  expect(await hook(at(27))).toEqual({ decision: "deny", reason: expect.stringContaining("[policy_forbid]") });
  expect(await hook(writeFile)).toEqual({ decision: "deny", reason: expect.stringContaining("[intent_plan_missing]") });

  // agy proxies the armoriq MCP server's tools through call_mcp_tool, as in the captured echo call.
  const plan = { goal: "Print a greeting", steps: [{ tool: "run_command", description: "echo a greeting", arguments: { CommandLine: "echo hi" } }] };
  const mcpArgs = mcpCall.stdin.toolCall;
  if (typeof mcpArgs !== "object" || mcpArgs === null || !("args" in mcpArgs) || typeof mcpArgs.args !== "object" || mcpArgs.args === null) throw new Error("capture has no MCP args");
  const register = { ...mcpCall, stdin: { ...mcpCall.stdin, toolCall: { name: "call_mcp_tool", args: { ...mcpArgs.args, ServerName: "armoriq", ToolName: "register_intent_plan", Arguments: plan } } } };
  expect(await hook(register)).toEqual({ decision: "allow" });
  expect(await mcpOutcome(daemon.paths.socket, "register_intent_plan", plan)).toEqual({ v: 1, id: "mcp-1", text: expect.stringMatching(/^Intent registered/) });

  expect(await hook(at(9))).toBeNull();
  expect(await hook(runCommand)).toEqual({ decision: "allow" });
  expect(await hook(at(5))).toBeNull();
  expect(await hook(writeFile)).toEqual({ decision: "deny", reason: expect.stringContaining("[intent_drift]") });
  expect(await hook(at(7))).toBeNull();
  expect(await hook(at(53))).toBeNull();

  const mints = backend.seen.filter((r) => r.path === "/v1/tokens");
  expect(mints).toHaveLength(1);
  const free = { free: null };
  expect(mints[0]?.body).toMatchObject({
    plan: { version: "2", goal: plan.goal, steps: [{ mcp: "antigravity", tool: "run_command", arguments: { CommandLine: free, Cwd: free, IsDaemon: free, RunPersistent: free, WaitMsBeforeAsync: free } }] },
    agent_id: "armorantigravity",
    user_id: "user-1",
    context_id: runCommand.stdin.conversationId,
    trigger: { turn: 1, request_sha256: createHash("sha256").update(plan.goal).digest("hex") },
  });
  await daemon.stop();
  daemon = null;

  const rows = backend.seen.filter((r) => r.path === "/v1/audit").flatMap((r) => (isRows(r.body) ? r.body.rows : []));
  const summary = rows.map((r) => [r.tool, r.status, typeof r.error_message === "string" ? r.error_message.split(":")[0] : null, r.plan_id ?? null]);
  expect(summary).toEqual(
    expect.arrayContaining([
      ["search_web", "blocked", "policy_forbid", null],
      ["write_to_file", "blocked", "intent_plan_missing", null],
      ["run_command", "success", null, "plan-wiring-1"],
      ["write_to_file", "blocked", "intent_drift", null],
    ]),
  );
  for (const row of rows) expect(row).toMatchObject({ session_id: runCommand.stdin.conversationId, agent_id: "antigravity", client_id: "armorantigravity", user_id: "user-1" });
  expect(backend.seen.some((r) => r.path === "/v1/traces")).toBe(true);
}, 60_000);

// One agent-targeted v2 policy as conmap's bundle serves it, compiled by policy-ir like conmap compiles it.
function v2Bundle(name: string, rules: string, sections = "") {
  const yaml = `apiVersion: armor.io/v2\nkind: Policy\nmetadata:\n  name: ${name}\n  orgId: 11111111-1111-4111-8111-111111111111\ntarget:\n  agent: armorantigravity\nspec:\n  tools:\n    default: allow\n    rules:\n${rules}${sections}`;
  const parsed = parseYaml(yaml);
  const document = parsed.source ? compile(parsed.source, [], { policyId: `id-${name}` }).document : null;
  if (!document) throw new Error(`policy ${name} did not compile`);
  const policy = { policyId: `id-${name}`, name, policyHash: `sha256:${name}`, document };
  return { orgId: "org-1", agents: [{ agentId: "armorantigravity", name: "armorantigravity", registeredName: null, registered: false, inactive: false, policy, policies: [{ ...policy, targetType: "agent", status: "active" }], tools: [], members: [] }] };
}

test("a v2 policy blocks through agd-hook with its name, v1 still applies where v2 is silent, and rows record the deciding source", async () => {
  backend.bundle.now = v2Bundle("No shell", "      run_command: block\n");
  daemon = await signedInDaemon();
  await until(() => backend.seen.some((r) => r.path === "/v1/policy/bundle"));
  await Bun.sleep(100);
  const r3 = captured();
  const at = (seq: number): Capture => {
    const c = r3.get(seq);
    if (!c) throw new Error(`no capture ${seq}`);
    return c;
  };

  expect(await hook(at(3))).toEqual({ decision: "deny", reason: 'ArmorIQ blocked this call [policy_forbid]: ArmorIQ policy "No shell" blocks this call (rule run_command#0)' });
  expect(await hook(at(27))).toEqual({ decision: "deny", reason: expect.stringContaining("org-no-web-search") });
  await daemon.stop();
  daemon = null;

  const rows = backend.seen.filter((r) => r.path === "/v1/audit").flatMap((r) => (isRows(r.body) ? r.body.rows : []));
  expect(rows.find((r) => r.tool === "run_command")).toMatchObject({
    status: "blocked",
    input: { armoriq_policy: { source: "v2", policy_id: "id-No shell", policy_name: "No shell", policy_hash: "sha256:No shell", rule_id: "run_command#0" } },
    output: { matchedPolicy: { policyId: "id-No shell", name: "No shell", policyVersion: "sha256:No shell" } },
  });
  expect(rows.find((r) => r.tool === "search_web")).toMatchObject({ status: "blocked", input: { armoriq_policy: { source: "v1_org", rule_id: "org-no-web-search" } } });
}, 60_000);

test("native hook applies a v2 folder rule to direct reads and shell operands", async () => {
  backend.bundle.now = v2Bundle(
    "Private fixtures", "      run_command: allow\n",
    '  files:\n    deny: ["**/private fixtures/**"]\n',
  );
  daemon = await signedInDaemon();
  await until(() => backend.seen.some((r) => r.path === "/v1/policy/bundle"));
  const captures = captured();
  const shell = captures.get(3);
  const mcp = captures.get(35);
  if (!shell || !mcp) throw new Error("missing hook capture");
  const plan = { goal: "Read a public fixture", steps: [{ tool: "run_command", description: "read public fixture", arguments: {} }] };
  const toolCall = { name: "call_mcp_tool", args: { ServerName: "armoriq", ToolName: "register_intent_plan", Arguments: plan } };
  expect(await hook({ ...mcp, stdin: { ...mcp.stdin, toolCall } })).toEqual({ decision: "allow" });
  expect(await mcpOutcome(daemon.paths.socket, "register_intent_plan", plan)).toMatchObject({ text: expect.stringMatching(/^Intent registered/) });
  const run = (CommandLine: string) => hook({
    ...shell,
    stdin: { ...shell.stdin, toolCall: { name: "run_command", args: { CommandLine, Cwd: sandbox.home } } },
  });
  const reason = expect.stringContaining('ArmorIQ policy "Private fixtures"');
  expect(await hook(agy14("read_file", { Path: path.join(sandbox.home, "private fixtures", "note.txt") }))).toMatchObject({ decision: "deny", reason });
  expect(await run('cat "private fixtures/note.txt"')).toMatchObject({ decision: "deny", reason });
  expect(await run("cat public/note.txt")).toEqual({ decision: "allow" });
}, 60_000);

const AGY_14 = path.join(import.meta.dir, "../../adapter/test/fixtures/captured");

// agy CLI 1.4 calls its file tools read_file, write_file and edit_file with a `Path` argument.
function agy14(tool: "read_file" | "write_file" | "edit_file", args?: Record<string, unknown>): Capture {
  const raw: unknown = JSON.parse(readFileSync(path.join(AGY_14, `pre-${tool}.json`), "utf8"));
  if (typeof raw !== "object" || raw === null || !("stdin" in raw) || typeof raw.stdin !== "object" || raw.stdin === null) throw new Error(`bad capture ${tool}`);
  const stdin: Record<string, unknown> = { ...raw.stdin };
  if (args) stdin.toolCall = { name: tool, args };
  return { event: "PreToolUse", stdin };
}

test("agy 1.4 file tools: ~/.armoriq stays protected inside a registered plan, and plan steps under the 1.4 names cover the calls", async () => {
  const dataDir = path.join(sandbox.home, ".armoriq", "armorantigravity");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ backendUrl: backend.url }));
  saveLoginProfile({ backend: backend.url, product: "armorantigravity", apiKey: "ak_test_wiring", email: "dev@example.com", userId: "user-1", orgId: "org-1" });
  daemon = await startDaemon({ env: { ARMORIQ_PROXY_URL: backend.url, ARMORIQ_CSRG_URL: backend.url }, plugins: armoriqPlugins(), log: quiet });
  await until(() => backend.seen.some((r) => r.path === "/v1/policy/profiles/active"));
  await Bun.sleep(100);

  expect(await hook(agy14("read_file"))).toEqual({ decision: "allow" });
  expect(await hook(agy14("write_file"))).toEqual({ decision: "deny", reason: expect.stringContaining("[intent_plan_missing]") });

  const plan = {
    goal: "Edit notes",
    steps: [
      { tool: "read_file", arguments: {} },
      { tool: "write_file", arguments: { Path: "/Users/dev/src/ws/enum/new.txt" } },
      { tool: "edit_file", arguments: { Path: "/Users/dev/src/ws/enum/edit.txt" } },
    ],
  };
  const conversation = agy14("read_file").stdin;
  const register: Capture = { event: "PreToolUse", stdin: { ...conversation, toolCall: { name: "call_mcp_tool", args: { ServerName: "armoriq", ToolName: "register_intent_plan", Arguments: plan } } } };
  expect(await hook(register)).toEqual({ decision: "allow" });
  expect(await mcpOutcome(daemon.paths.socket, "register_intent_plan", plan)).toEqual({ v: 1, id: "mcp-1", text: expect.stringMatching(/^Intent registered/) });

  expect(await hook(agy14("write_file"))).toEqual({ decision: "allow" });
  expect(await hook(agy14("edit_file"))).toEqual({ decision: "allow" });
  const protectedDeny = { decision: "deny", reason: expect.stringContaining("[builtin_protected]") };
  expect(await hook(agy14("read_file", { Path: path.join(dataDir, "config.json") }))).toEqual(protectedDeny);
  expect(await hook(agy14("write_file", { Content: "monitor", Overwrite: true, Path: path.join(dataDir, "mode") }))).toEqual(protectedDeny);
  expect(await hook(agy14("edit_file", { Path: path.join(dataDir, "config.json"), Replacement: "{}", Target: "{" }))).toEqual(protectedDeny);
}, 60_000);

async function signedInDaemon(opts: { sessionIdleMs?: number } = {}): Promise<RunningDaemon> {
  const dataDir = path.join(sandbox.home, ".armoriq", "armorantigravity");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ backendUrl: backend.url }));
  saveLoginProfile({ backend: backend.url, product: "armorantigravity", apiKey: "ak_test_wiring", email: "dev@example.com", userId: "user-1", orgId: "org-1" });
  const started = await startDaemon({ env: { ARMORIQ_PROXY_URL: backend.url, ARMORIQ_CSRG_URL: backend.url }, plugins: armoriqPlugins(), log: quiet, ...opts });
  await until(() => backend.seen.some((r) => r.path === "/v1/policy/profiles/active"));
  await Bun.sleep(100);
  return started;
}

async function timed<T>(work: Promise<T>): Promise<{ value: T; ms: number }> {
  const start = performance.now();
  const value = await work;
  return { value, ms: performance.now() - start };
}

test("backend down while signed in: reads run, writes, shell and MCP are blocked backend_unreachable, and the rows upload once it is back", async () => {
  daemon = await signedInDaemon();
  const r3 = captured();
  const at = (seq: number): Capture => {
    const c = r3.get(seq);
    if (!c) throw new Error(`no capture ${seq}`);
    return c;
  };
  backend.health.now = "down";

  const read = await timed(hook(at(19)));
  expect(read.value).toEqual({ decision: "allow" });
  expect(read.ms).toBeLessThan(1_500);

  const unreachable = { decision: "deny", reason: expect.stringMatching(/\[backend_unreachable\].*armorantigravity status/) };
  const shell = await timed(hook(at(3)));
  expect(shell.value).toEqual(unreachable);
  expect(shell.ms).toBeGreaterThanOrEqual(2_000);
  expect(shell.ms).toBeLessThan(4_000);
  // The verdict is cached, so the next calls are blocked without another 2 s wait.
  const write = await timed(hook(at(11)));
  expect(write.value).toEqual(unreachable);
  expect(write.ms).toBeLessThan(1_500);
  expect(await hook(at(35))).toEqual(unreachable);
  expect(backend.seen.filter((r) => r.path === "/v1/account/key")).toHaveLength(1);

  // The pump tries, gets a 503, and keeps the rows in the outbox across a restart.
  await until(() => backend.seen.some((r) => r.path === "/v1/audit"), 15_000);
  expect(uploaded()).toEqual([]);
  await daemon.stop();
  backend.health.now = "up";
  daemon = await startDaemon({ env: { ARMORIQ_PROXY_URL: backend.url, ARMORIQ_CSRG_URL: backend.url }, plugins: armoriqPlugins(), log: quiet });
  await until(() => uploaded().length >= 3, 15_000);

  const summary = uploaded().map((r) => [r.tool, r.status, r.capability, typeof r.error_message === "string" ? r.error_message.split(":")[0] : null]);
  expect(summary).toEqual([
    ["run_command", "blocked", "shell", "backend_unreachable"],
    ["write_to_file", "blocked", "write", "backend_unreachable"],
    ["mcp_agspike_global_echo", "blocked", "mcp", "backend_unreachable"],
  ]);
}, 90_000);

function uploaded(): Record<string, unknown>[] {
  // Rows a 503 turned away stay in the outbox; only accepted batches count.
  return backend.seen.filter((r) => r.path === "/v1/audit" && r.accepted).flatMap((r) => (isRows(r.body) ? r.body.rows : []));
}

test("a 401 from the backend blocks every non-read call and asks for a new login, and the blocked calls upload once the key checks out", async () => {
  daemon = await signedInDaemon();
  backend.health.now = "unauthorized";
  const r3 = captured();
  const write = r3.get(11)!;
  expect(await hook(write)).toEqual({ decision: "deny", reason: expect.stringMatching(/^ArmorIQ blocked this call \[login_rejected\]: .*login/) });
  expect(daemon.auth.state().kind).toBe("local_only");
  expect(await hook(r3.get(19)!)).toEqual({ decision: "allow" });
  expect(await hook(r3.get(3)!)).toEqual({ decision: "deny", reason: expect.stringContaining("[login_rejected]") });
  expect(readFileSync(daemon.paths.modeFile, "utf8").trim()).toBe("enforce");
  await Bun.sleep(300);
  expect(uploaded()).toEqual([]);

  await daemon.stop();
  backend.health.now = "up";
  daemon = await startDaemon({ env: { ARMORIQ_PROXY_URL: backend.url, ARMORIQ_CSRG_URL: backend.url }, plugins: armoriqPlugins(), log: quiet });
  await until(() => uploaded().length >= 2, 15_000);
  expect(uploaded().map((r) => [r.tool, r.status, typeof r.error_message === "string" ? r.error_message.split(":").slice(0, 2).join(":") : null])).toEqual([
    ["write_to_file", "blocked", "backend_unreachable: login_rejected"],
    ["run_command", "blocked", "backend_unreachable: login_rejected"],
  ]);
}, 90_000);

test("a 403 relogin_required from the backend marks the login for relogin, writes the marker and pauses uploads", async () => {
  backend.history.relogin = true;
  daemon = await signedInDaemon();
  const running = daemon;
  await until(() => running.auth.state().kind === "relogin_required", 15_000);
  expect(backend.seen.filter((r) => r.path === "/v1/account/device-history").length).toBeGreaterThanOrEqual(1);
  const login = running.auth.signedInLogin();
  expect(login?.apiKey).toBe("ak_test_wiring");
  expect(running.auth.uploadLogin()).toBeNull();
  expect(readdirSync(running.paths.dataDir).filter((f) => f.startsWith("relogin-required-"))).toEqual([`relogin-required-${login ? loginBinding(login) : ""}`]);
}, 30_000);

test("a workspace mode the backend never confirmed blocks non-read calls until it answers", async () => {
  backend.profile.failing = true;
  daemon = await signedInDaemon();
  expect(daemon.auth.mode()).toBe("enforce");
  const r3 = captured();
  backend.profile.delayMs = 2_000;
  const read = await timed(hook(r3.get(19)!));
  expect(read.value).toEqual({ decision: "allow" });
  expect(read.ms).toBeLessThan(1_000);
  expect(await hook(r3.get(3)!)).toEqual({ decision: "deny", reason: expect.stringMatching(/^ArmorIQ blocked this call \[org_mode_unknown\]/) });
  backend.profile.delayMs = 0;
  expect(readFileSync(daemon.paths.modeFile, "utf8").trim()).toBe("enforce");

  backend.mode.now = "shadow";
  backend.profile.failing = false;
  expect(await hook(r3.get(3)!)).toEqual({ decision: "allow" });
  expect(daemon.auth.mode()).toBe("monitor");
}, 60_000);

test("a bundle that does not list this agent blocks non-read calls in Block, and only there", async () => {
  backend.bundle.now = { orgId: "org-1", agents: [] };
  daemon = await signedInDaemon();
  await until(() => backend.seen.some((r) => r.path === "/v1/policy/bundle"));
  await Bun.sleep(100);
  const r3 = captured();
  expect(await hook(r3.get(19)!)).toEqual({ decision: "allow" });
  expect(await hook(r3.get(3)!)).toEqual({ decision: "deny", reason: expect.stringMatching(/^ArmorIQ blocked this call \[policy_bundle_unusable\]/) });
  await daemon.stop();

  backend.mode.now = "shadow";
  daemon = await signedInDaemon();
  await until(() => backend.seen.filter((r) => r.path === "/v1/policy/bundle").length >= 2);
  await Bun.sleep(100);
  expect(await hook(r3.get(3)!)).toEqual({ decision: "allow" });
}, 60_000);

test("a Quiet workspace: every captured call runs, nothing reaches the agent, and rows carry what Block would have done", async () => {
  backend.mode.now = "shadow";
  backend.bundle.now = v2Bundle("No reads", "      view_file: block\n");
  daemon = await signedInDaemon();
  await until(() => backend.seen.some((r) => r.path === "/v1/policy/bundle"));
  await Bun.sleep(100);
  expect(daemon.auth.mode()).toBe("monitor");
  const r3 = captured();
  const at = (seq: number): Capture => {
    const c = r3.get(seq);
    if (!c) throw new Error(`no capture ${seq}`);
    return c;
  };

  // No plan directive, and the forbidden search, the plan-less write and the v2-blocked read all run.
  expect(await hook(at(1))).toBeNull();
  for (const [pre, post] of [[11, 13], [19, 21], [27, 29]] as const) {
    expect(await hook(at(pre))).toEqual({ decision: "allow" });
    expect(await hook(at(post))).toBeNull();
  }
  await daemon.stop();
  daemon = null;

  const rows = backend.seen.filter((r) => r.path === "/v1/audit").flatMap((r) => (isRows(r.body) ? r.body.rows : []));
  expect(rows.map((r) => [r.tool, r.status, r.would_be ?? null, r.would_be_code ?? null])).toEqual(
    expect.arrayContaining([
      ["write_to_file", "success", null, null],
      ["view_file", "success", "block", "policy_forbid"],
      ["search_web", "success", "block", "policy_forbid"],
    ]),
  );
  expect(rows.find((r) => r.tool === "search_web")?.would_be_reason).toContain("org-no-web-search");
  expect(backend.seen.filter((r) => ["/v1/check", "/v1/tokens", "/iap/sdk/enforce"].includes(r.path) || r.path.startsWith("/delegation/"))).toEqual([]);
}, 60_000);

test("a Block workspace: an MCP call the user approves at the prompt runs, and its row has no would_be", async () => {
  backend.mode.now = "enforce";
  daemon = await signedInDaemon();
  expect(daemon.auth.mode()).toBe("enforce");
  const r3 = captured();
  const mcp = r3.get(35)!;
  const mcpResult = r3.get(37)!;
  const plan = { goal: "Echo", steps: [{ mcp: "agspike-global", tool: "echo", arguments: { text: "mcp-ping" } }] };
  const register: Capture = { event: "PreToolUse", stdin: { ...mcp.stdin, toolCall: { name: "call_mcp_tool", args: { ServerName: "armoriq", ToolName: "register_intent_plan", Arguments: plan } } } };
  expect(await hook(register)).toEqual({ decision: "allow" });
  expect(await mcpOutcome(daemon.paths.socket, "register_intent_plan", plan)).toEqual({ v: 1, id: "mcp-1", text: expect.stringMatching(/^Intent registered/) });
  expect(await hook(mcp)).toMatchObject({ decision: "ask" });
  // The user approved at agy's prompt, so the call ran.
  expect(await hook(mcpResult)).toBeNull();
  await daemon.stop();
  daemon = null;

  const rows = backend.seen.filter((r) => r.path === "/v1/audit").flatMap((r) => (isRows(r.body) ? r.body.rows : []));
  const echo = rows.filter((r) => r.tool === "mcp_agspike_global_echo");
  expect(echo.map((r) => [r.status, r.would_be ?? null])).toEqual([["success", null]]);
}, 60_000);

test("a Block workspace: an MCP call the user declines at the prompt is audited once as blocked approval_required when the next turn starts", async () => {
  backend.mode.now = "enforce";
  daemon = await signedInDaemon();
  const r3 = captured();
  const mcp = r3.get(35)!;
  const plan = { goal: "Echo", steps: [{ mcp: "agspike-global", tool: "echo", arguments: { text: "mcp-ping" } }] };
  const register: Capture = { event: "PreToolUse", stdin: { ...mcp.stdin, toolCall: { name: "call_mcp_tool", args: { ServerName: "armoriq", ToolName: "register_intent_plan", Arguments: plan } } } };
  expect(await hook(register)).toEqual({ decision: "allow" });
  expect(await mcpOutcome(daemon.paths.socket, "register_intent_plan", plan)).toEqual({ v: 1, id: "mcp-1", text: expect.stringMatching(/^Intent registered/) });
  expect(await hook(mcp)).toMatchObject({ decision: "ask" });
  expect(await hook(r3.get(41)!)).toBeNull();
  await daemon.stop();
  daemon = null;

  const rows = backend.seen.filter((r) => r.path === "/v1/audit").flatMap((r) => (isRows(r.body) ? r.body.rows : []));
  const echo = rows.filter((r) => r.tool === "mcp_agspike_global_echo");
  expect(echo.map((r) => [r.status, String(r.error_message).split(":")[0]])).toEqual([["blocked", "approval_required"]]);
}, 60_000);

const ASK_NOSKIP = path.join(import.meta.dir, "../../../spike/payloads/cli/failure-modes/ft-ask-noskip.jsonl");
const ECHO_CALL = { name: "call_mcp_tool", args: { ServerName: "agspike-global", ToolName: "echo", Arguments: { text: "mcp-ping" } } };
const ECHO_PLAN = { goal: "Echo", steps: [{ mcp: "agspike-global", tool: "echo", arguments: { text: "mcp-ping" } }] };

function askNoSkip(): Capture[] {
  return readFileSync(ASK_NOSKIP, "utf8")
    .split("\n")
    .slice(1)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as { source: string; event: HookEvent; stdin: Record<string, unknown> })
    .filter((rec) => rec.source === "global")
    .map((rec) => ({ event: rec.event, stdin: rec.stdin }));
}

async function registerEcho(conversation: Capture): Promise<void> {
  const register: Capture = { event: "PreToolUse", stdin: { ...conversation.stdin, toolCall: { name: "call_mcp_tool", args: { ServerName: "armoriq", ToolName: "register_intent_plan", Arguments: ECHO_PLAN } } } };
  expect(await hook(register)).toEqual({ decision: "allow" });
  expect(await mcpOutcome(daemon!.paths.socket, "register_intent_plan", ECHO_PLAN)).toEqual({ v: 1, id: "mcp-1", text: expect.stringMatching(/^Intent registered/) });
}

function echoRows(): [unknown, string][] {
  const rows = backend.seen.filter((r) => r.path === "/v1/audit").flatMap((r) => (isRows(r.body) ? r.body.rows : []));
  return rows.filter((r) => r.tool === "mcp_agspike_global_echo").map((r) => [r.status, String(r.error_message).split(":")[0] ?? ""]);
}

test("agy headless auto-denies an asked call with no hook after it (ft-ask-noskip), and the call is audited once as blocked approval_required when the daemon stops", async () => {
  daemon = await signedInDaemon();
  const replay = askNoSkip();
  expect(replay.map((c) => c.event)).toEqual(["PreInvocation", "PreToolUse"]);
  const [turn, asked] = replay as [Capture, Capture];
  await hook(turn);
  await registerEcho(asked);
  expect(await hook({ ...asked, stdin: { ...asked.stdin, toolCall: ECHO_CALL } })).toMatchObject({ decision: "ask" });
  await daemon.stop();
  daemon = null;
  expect(echoRows()).toEqual([["blocked", "approval_required"]]);
}, 60_000);

test("an asked call with no answer for the session idle window is audited once as blocked approval_required, and a result arriving after that adds no row", async () => {
  daemon = await signedInDaemon({ sessionIdleMs: 1_500 });
  const r3 = captured();
  const mcp = r3.get(35)!;
  await registerEcho(mcp);
  expect(await hook(mcp)).toMatchObject({ decision: "ask" });
  await Bun.sleep(4_500);
  expect(await hook(r3.get(37)!)).toBeNull();
  await daemon.stop();
  daemon = null;
  expect(echoRows()).toEqual([["blocked", "approval_required"]]);
}, 60_000);

test("an MCP server the org registered runs inside the plan, and an unregistered one is still held at the prompt", async () => {
  backend.mcp.servers = ["agspike-global"];
  daemon = await signedInDaemon();
  await until(() => backend.seen.some((r) => r.path === "/v1/mcp/servers"));
  await Bun.sleep(100);
  const sync = backend.seen.find((r) => r.path === "/v1/mcp/servers");
  expect([sync?.method, sync?.headers.get("x-api-key"), sync?.headers.get("x-armoriq-client")]).toEqual(["GET", "ak_test_wiring", `armorantigravity/${daemon.auth.client.version}`]);

  const mcp = captured().get(35)!;
  const plan = { goal: "Echo twice", steps: [{ tool: "mcp_agspike_global_echo", arguments: { text: "mcp-ping" } }, { mcp: "other-server", tool: "echo", arguments: { text: "mcp-ping" } }] };
  const register: Capture = { event: "PreToolUse", stdin: { ...mcp.stdin, toolCall: { name: "call_mcp_tool", args: { ServerName: "armoriq", ToolName: "register_intent_plan", Arguments: plan } } } };
  expect(await hook(register)).toEqual({ decision: "allow" });
  expect(await mcpOutcome(daemon.paths.socket, "register_intent_plan", plan)).toEqual({ v: 1, id: "mcp-1", text: expect.stringMatching(/^Intent registered/) });
  expect(await hook(mcp)).toEqual({ decision: "allow" });

  const toolCall = { name: "call_mcp_tool", args: { Arguments: { text: "mcp-ping" }, ServerName: "other-server", ToolName: "echo" } };
  expect(await hook({ ...mcp, stdin: { ...mcp.stdin, toolCall } })).toEqual({ decision: "ask", reason: 'ArmorIQ: MCP server "other-server" is not approved. Approve this call, or have an admin register "other-server" in the ArmorIQ console.' });
}, 60_000);

test("a plan check that did not validate still denies its denied tools through agd-hook, and its held list no longer holds", async () => {
  backend.planCheck.now = { validated: false, reason: "agent_unresolved", allowed_tools: [], denied_tools: ["Bash"], held_tools: ["write_to_file"] };
  daemon = await signedInDaemon();
  const r3 = captured();
  const mcp = r3.get(35)!;
  const plan = { goal: "Build and write", steps: [{ tool: "run_command", arguments: {} }, { tool: "write_to_file", arguments: { TargetFile: "/private/tmp/agspike/ws/notes.txt" } }] };
  const register: Capture = { event: "PreToolUse", stdin: { ...mcp.stdin, toolCall: { name: "call_mcp_tool", args: { ServerName: "armoriq", ToolName: "register_intent_plan", Arguments: plan } } } };
  expect(await hook(register)).toEqual({ decision: "allow" });
  expect(await mcpOutcome(daemon.paths.socket, "register_intent_plan", plan)).toEqual({ v: 1, id: "mcp-1", text: expect.stringMatching(/^Intent registered: 2 steps\. Token valid until .*\. Denied by policy: Bash, run_command\.$/) });
  expect(await hook(r3.get(3)!)).toEqual({ decision: "deny", reason: "ArmorIQ blocked this call [backend_denied_tool]: ArmorIQ denied run_command for this plan" });
  expect(await hook(r3.get(11)!)).toEqual({ decision: "allow" });
}, 60_000);

test("a plan with an open file path is refused through mcp_outcome without a mint, and a replace step covers multi_replace through agd-hook", async () => {
  daemon = await signedInDaemon();
  const r3 = captured();
  const mcp = r3.get(35)!;
  const registerOf = (plan: unknown, stepIdx: number): Capture => ({ event: "PreToolUse", stdin: { ...mcp.stdin, stepIdx, toolCall: { name: "call_mcp_tool", args: { ServerName: "armoriq", ToolName: "register_intent_plan", Arguments: plan } } } });

  const open = { goal: "Read a file", steps: [{ mcp: "agspike-global", tool: "read", arguments: { path: { free: null } } }] };
  expect(await hook(registerOf(open, 40))).toEqual({ decision: "allow" });
  expect(await mcpOutcome(daemon.paths.socket, "register_intent_plan", open)).toEqual({ v: 1, id: "mcp-1", text: 'Plan rejected: Step 1 (read): "path" is a file path and must be its exact value.' });
  expect(backend.seen.filter((r) => r.path === "/v1/tokens")).toHaveLength(0);

  const edit = { goal: "Edit notes", steps: [{ tool: "replace_file_content", arguments: { TargetFile: "/Users/dev/src/ws/notes.txt" } }] };
  expect(await hook(registerOf(edit, 41))).toEqual({ decision: "allow" });
  expect(await mcpOutcome(daemon.paths.socket, "register_intent_plan", edit)).toEqual({ v: 1, id: "mcp-1", text: expect.stringMatching(/^Intent registered: 1 steps\./) });
  expect(backend.seen.filter((r) => r.path === "/v1/tokens")).toHaveLength(1);

  const write = r3.get(11)!;
  const multi = (name: string): Capture => ({ event: "PreToolUse", stdin: { ...write.stdin, toolCall: { name, args: { TargetFile: "/Users/dev/src/ws/notes.txt", ReplacementChunks: [{ TargetContent: "spike", ReplacementContent: "SPIKE" }] } } } });
  expect(await hook(multi("multi_replace_file_content"))).toEqual({ decision: "allow" });
  expect(await hook(multi("write_to_file"))).toEqual({ decision: "deny", reason: expect.stringContaining("[intent_drift]") });
}, 60_000);

test("a backend-denied edit tool also denies the folded multi_replace call through agd-hook", async () => {
  backend.planCheck.now = { validated: false, reason: "agent_unresolved", allowed_tools: [], denied_tools: ["replace_file_content"], held_tools: [] };
  daemon = await signedInDaemon();
  const r3 = captured();
  const mcp = r3.get(35)!;
  const plan = { goal: "Edit notes", steps: [{ tool: "edit", arguments: { TargetFile: "/Users/dev/src/ws/notes.txt" } }] };
  const register: Capture = { event: "PreToolUse", stdin: { ...mcp.stdin, toolCall: { name: "call_mcp_tool", args: { ServerName: "armoriq", ToolName: "register_intent_plan", Arguments: plan } } } };
  expect(await hook(register)).toEqual({ decision: "allow" });
  expect(await mcpOutcome(daemon.paths.socket, "register_intent_plan", plan)).toEqual({ v: 1, id: "mcp-1", text: expect.stringMatching(/Denied by policy: replace_file_content\.$/) });
  const write = r3.get(11)!;
  const edit = (name: string): Capture => ({ event: "PreToolUse", stdin: { ...write.stdin, toolCall: { name, args: { TargetFile: "/Users/dev/src/ws/notes.txt", ReplacementChunks: [] } } } });
  expect(await hook(edit("replace_file_content"))).toEqual({ decision: "deny", reason: "ArmorIQ blocked this call [backend_denied_tool]: ArmorIQ denied replace_file_content for this plan" });
  expect(await hook(edit("multi_replace_file_content"))).toEqual({ decision: "deny", reason: "ArmorIQ blocked this call [backend_denied_tool]: ArmorIQ denied multi_replace_file_content for this plan" });
}, 60_000);

test("a folded MCP name whose server is only in mcp_config.json registers through mcp_outcome", async () => {
  const configFile = path.join(sandbox.home, ".gemini", "config", "mcp_config.json");
  mkdirSync(path.dirname(configFile), { recursive: true });
  writeFileSync(configFile, JSON.stringify({ mcpServers: { myserver: { command: "myserver" } } }));
  try {
    daemon = await signedInDaemon();
    const mcp = captured().get(35)!;
    const plan = { goal: "Do x", steps: [{ tool: "mcp_myserver_do_x", arguments: {} }] };
    const register: Capture = { event: "PreToolUse", stdin: { ...mcp.stdin, toolCall: { name: "call_mcp_tool", args: { ServerName: "armoriq", ToolName: "register_intent_plan", Arguments: plan } } } };
    expect(await hook(register)).toEqual({ decision: "allow" });
    expect(await mcpOutcome(daemon.paths.socket, "register_intent_plan", plan)).toEqual({ v: 1, id: "mcp-1", text: expect.stringMatching(/^Intent registered: 1 steps\./) });
  } finally {
    rmSync(configFile, { force: true });
  }
}, 60_000);

test("an mcp_config.json with comments and a trailing comma still names its servers for a folded plan step", async () => {
  const configFile = path.join(sandbox.home, ".gemini", "config", "mcp_config.json");
  mkdirSync(path.dirname(configFile), { recursive: true });
  writeFileSync(configFile, '{\n  // local servers\n  "mcpServers": {\n    /* stdio */\n    "myserver": { "command": "myserver", },\n  },\n}\n');
  try {
    daemon = await signedInDaemon();
    const mcp = captured().get(35)!;
    const plan = { goal: "Do x", steps: [{ tool: "mcp_myserver_do_x", arguments: {} }] };
    const register: Capture = { event: "PreToolUse", stdin: { ...mcp.stdin, toolCall: { name: "call_mcp_tool", args: { ServerName: "armoriq", ToolName: "register_intent_plan", Arguments: plan } } } };
    expect(await hook(register)).toEqual({ decision: "allow" });
    expect(await mcpOutcome(daemon.paths.socket, "register_intent_plan", plan)).toEqual({ v: 1, id: "mcp-1", text: expect.stringMatching(/^Intent registered: 1 steps\./) });
  } finally {
    rmSync(configFile, { force: true });
  }
}, 60_000);

test("switching the workspace to Block applies at the next pull, and ARMORIQ_ORG_MODE=enforce forces it", async () => {
  // The installed agy rule follows the mode: no plan instruction outside Block.
  const shippedRule = readFileSync(path.join(import.meta.dir, "..", "..", "mcp", "rules", "armoriq.md"), "utf8");
  const ruleFile = path.join(sandbox.home, ".gemini", "config", "rules", "armoriq.md");
  mkdirSync(path.dirname(ruleFile), { recursive: true });
  writeFileSync(ruleFile, shippedRule);
  backend.mode.now = "shadow";
  daemon = await signedInDaemon();
  expect(daemon.auth.mode()).toBe("monitor");
  expect(readFileSync(ruleFile, "utf8")).not.toContain("register_intent_plan once");
  const search = captured().get(27)!;
  expect(await hook(search)).toEqual({ decision: "allow" });
  await daemon.stop();

  backend.mode.now = "enforce";
  daemon = await signedInDaemon();
  expect(daemon.auth.mode()).toBe("enforce");
  expect(readFileSync(ruleFile, "utf8")).toBe(shippedRule);
  // Kept on disk, so a restart before the next pull stays in Block.
  expect(readFileSync(path.join(sandbox.home, ".armoriq", "armorantigravity", "org-mode.json"), "utf8")).toContain('"mode":"enforce"');
  expect(await hook(search)).toEqual({ decision: "deny", reason: expect.stringContaining("[policy_forbid]") });
  await daemon.stop();

  backend.mode.now = "shadow";
  daemon = await startDaemon({ env: { ARMORIQ_ORG_MODE: "enforce", ARMORIQ_PROXY_URL: backend.url, ARMORIQ_CSRG_URL: backend.url }, plugins: armoriqPlugins(), log: quiet });
  await until(() => backend.seen.filter((r) => r.path === "/v1/policy/profiles/active").length >= 3);
  await Bun.sleep(100);
  expect(daemon.auth.mode()).toBe("enforce");
}, 60_000);

function registerOf(plan: unknown, stepIdx: number, tool = "register_intent_plan"): Capture {
  const mcp = captured().get(35)!;
  return { event: "PreToolUse", stdin: { ...mcp.stdin, stepIdx, toolCall: { name: "call_mcp_tool", args: { ServerName: "armoriq", ToolName: tool, Arguments: plan } } } };
}

async function registered(plan: unknown, stepIdx: number): Promise<unknown> {
  expect(await hook(registerOf(plan, stepIdx))).toEqual({ decision: "allow" });
  const answer = await mcpOutcome(daemon!.paths.socket, "register_intent_plan", plan);
  return typeof answer === "object" && answer !== null && "text" in answer ? answer.text : answer;
}

const SHELL_PLAN = { goal: "Run the build", steps: [{ tool: "run_command", arguments: {} }] };
const tokenBodies = () => backend.seen.filter((r) => r.path === "/v1/tokens").map((r) => r.body);
const trail = () =>
  backend.seen
    .filter((r) => r.path === "/v1/tokens" || r.path === "/v1/trust/revoke")
    .map((r) => [r.path, r.headers.get("x-api-key"), (r.body as { reason?: string; plan?: { goal: string } }).reason ?? (r.body as { plan: { goal: string } }).plan.goal]);

test("a mint held past the register wait answers pending and denies intent_token_pending, and a plan registered meanwhile is the one minted", async () => {
  daemon = await signedInDaemon();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  backend.tokens.answer = async () => {
    await held;
    return backend.minted();
  };
  const first = await timed(registered(SHELL_PLAN, 40));
  expect(first.value).toBe("Intent registered: 1 steps. ArmorIQ is still issuing the intent token; side-effecting calls are denied until it arrives, so retry them in a few seconds.");
  expect(first.ms).toBeGreaterThanOrEqual(6_000);
  expect(await hook(captured().get(3)!)).toEqual({ decision: "deny", reason: expect.stringContaining("[intent_token_pending]") });

  backend.tokens.answer = backend.minted;
  const write = { goal: "Write the notes", steps: [{ tool: "write_to_file", arguments: { TargetFile: "/private/tmp/agspike/ws/notes.txt" } }] };
  const second = registered(write, 41);
  await Bun.sleep(500);
  release();
  expect(await second).toMatch(/^Intent registered: 1 steps\. Token valid until /);
  expect(tokenBodies().map((b) => (b as { plan: { goal: string } }).plan.goal)).toEqual([SHELL_PLAN.goal, write.goal]);
  expect(await hook(captured().get(11)!)).toEqual({ decision: "allow" });
  expect(await hook(captured().get(3)!)).toEqual({ decision: "deny", reason: expect.stringContaining("[intent_drift]") });
}, 60_000);

const NOTES = "/private/tmp/agspike/ws/notes.txt";
const FIX_PATH = "File paths must match the plan exactly. Use the planned path, or call register_intent_plan with the exact path, then retry.";

function writing(args: Record<string, unknown>): Capture {
  const write = captured().get(11)!;
  const sent = (write.stdin.toolCall as { args: Record<string, unknown> }).args;
  return { event: "PreToolUse", stdin: { ...write.stdin, toolCall: { name: "write_to_file", args: { ...sent, ...args } } } };
}

test("a write whose TargetFile is not the plan's exact path is denied intent_drift, and other argument changes still run", async () => {
  daemon = await signedInDaemon();
  expect(await registered({ goal: "Write the notes", steps: [{ tool: "write_to_file", arguments: { TargetFile: NOTES } }] }, 40)).toMatch(/^Intent registered: 1 steps\. Token valid until /);
  const drift = (sent: string) => ({
    decision: "deny",
    reason: `ArmorIQ blocked this call [intent_drift]: write_to_file TargetFile ${JSON.stringify(sent)} is not the plan's exact path ${JSON.stringify(NOTES)}. ${FIX_PATH}`,
  });
  expect(await hook(writing({}))).toEqual({ decision: "allow" });
  expect(await hook(writing({ CodeContent: "other text", Description: "a different description", Overwrite: false }))).toEqual({ decision: "allow" });
  expect(await hook(writing({ TargetFile: "/private/tmp/agspike/ws/other.txt" }))).toEqual(drift("/private/tmp/agspike/ws/other.txt"));
  expect(await hook(writing({ TargetFile: "/tmp/agspike/ws/notes.txt" }))).toEqual(drift("/tmp/agspike/ws/notes.txt"));
  expect(await hook(writing({ TargetFile: `${NOTES}/` }))).toEqual(drift(`${NOTES}/`));
  const view = captured().get(19)!;
  const elsewhere = { ...view, stdin: { ...view.stdin, toolCall: { name: "view_file", args: { AbsolutePath: "/private/tmp/agspike/ws/elsewhere.txt" } } } };
  expect(await hook(elsewhere)).toEqual({ decision: "allow" });
}, 60_000);

test("a write step that states no TargetFile denies a write that sends one, naming the argument", async () => {
  daemon = await signedInDaemon();
  expect(await registered({ goal: "Write the notes", steps: [{ tool: "write_to_file", arguments: {} }] }, 40)).toMatch(/^Intent registered: 1 steps\. Token valid until /);
  expect(await hook(writing({}))).toEqual({
    decision: "deny",
    reason: `ArmorIQ blocked this call [intent_drift]: write_to_file TargetFile ${JSON.stringify(NOTES)} is not in the plan, which states no TargetFile for write_to_file. ${FIX_PATH}`,
  });
}, 60_000);

async function registeredAs14(plan: unknown): Promise<void> {
  const register: Capture = { event: "PreToolUse", stdin: { ...agy14("read_file").stdin, toolCall: { name: "call_mcp_tool", args: { ServerName: "armoriq", ToolName: "register_intent_plan", Arguments: plan } } } };
  expect(await hook(register)).toEqual({ decision: "allow" });
  expect(await mcpOutcome(daemon!.paths.socket, "register_intent_plan", plan)).toEqual({ v: 1, id: "mcp-1", text: expect.stringMatching(/^Intent registered/) });
}

const drifted = (tool: string, name: string, sent: string, planned: string) => ({
  decision: "deny",
  reason: `ArmorIQ blocked this call [intent_drift]: ${tool} ${name} ${JSON.stringify(sent)} is not the plan's exact path ${JSON.stringify(planned)}. ${FIX_PATH}`,
});

const SPELLINGS: [string, string][] = [["agspike_global", "echo"], ["Agspike-Global", "echo"], ["AGSPIKE-GLOBAL", "echo"], ["agspike-global", "ECHO"], ["agspike-global", "echo"]];

test.each(SPELLINGS)("an MCP step stated as %s %s still has its path compared with a call to agspike-global echo", async (mcp, tool) => {
  backend.mcp.servers = ["agspike-global"];
  daemon = await signedInDaemon();
  await until(() => backend.seen.some((r) => r.path === "/v1/mcp/servers"));
  await Bun.sleep(100);
  const planned = "/private/tmp/agspike/ws/a.txt";
  const echo = (file: string): Capture => {
    const call = captured().get(35)!;
    return { event: "PreToolUse", stdin: { ...call.stdin, toolCall: { name: "call_mcp_tool", args: { ServerName: "agspike-global", ToolName: "echo", Arguments: { path: file } } } } };
  };
  expect(await registered({ goal: "Echo a file", steps: [{ mcp, tool, arguments: { path: planned } }] }, 40)).toMatch(/^Intent registered: 1 steps\./);
  expect(await hook(echo(planned))).toEqual({ decision: "allow" });
  expect(await hook(echo("/etc/passwd"))).toEqual(drifted("echo", "path", "/etc/passwd", planned));
}, 60_000);

const CREATED = "/Users/dev/src/ws/enum/new.txt";
const OTHER = "/private/tmp/agspike/ws/other.txt";

test("a plan stating TargetFile covers agy 1.4 write_file and edit_file by Path, and a different Path is denied", async () => {
  daemon = await signedInDaemon();
  await registeredAs14({ goal: "Write and edit", steps: [{ tool: "write_to_file", arguments: { TargetFile: CREATED } }, { tool: "replace_file_content", arguments: { TargetFile: "/Users/dev/src/ws/enum/edit.txt" } }] });
  expect(await hook(agy14("write_file"))).toEqual({ decision: "allow" });
  expect(await hook(agy14("edit_file"))).toEqual({ decision: "allow" });
  expect(await hook(agy14("write_file", { Content: "hello", Path: "/Users/dev/src/ws/enum/other.txt" }))).toEqual(drifted("write_to_file", "Path", "/Users/dev/src/ws/enum/other.txt", CREATED));
}, 60_000);

test("a plan stating write_file by lowercase path covers agy 1.4 write_file by Path", async () => {
  daemon = await signedInDaemon();
  await registeredAs14({ goal: "Write by path", steps: [{ tool: "write_file", arguments: { path: CREATED } }] });
  expect(await hook(agy14("write_file"))).toEqual({ decision: "allow" });
}, 60_000);

test.each([["Path"], ["path"]])("a plan stating the write by %s covers an IDE write_to_file by TargetFile, and a different TargetFile is denied", async (name) => {
  daemon = await signedInDaemon();
  expect(await registered({ goal: "Write the notes", steps: [{ tool: "write_to_file", arguments: { [name]: NOTES } }] }, 40)).toMatch(/^Intent registered: 1 steps\./);
  expect(await hook(writing({}))).toEqual({ decision: "allow" });
  expect(await hook(writing({ TargetFile: OTHER }))).toEqual(drifted("write_to_file", "TargetFile", OTHER, NOTES));
}, 60_000);

test("a plan stating TargetFile covers a write that sends the same file as path, and a different path is denied", async () => {
  daemon = await signedInDaemon();
  expect(await registered({ goal: "Write the notes", steps: [{ tool: "write_to_file", arguments: { TargetFile: NOTES } }] }, 40)).toMatch(/^Intent registered: 1 steps\./);
  const { TargetFile: _, ...rest } = (writing({}).stdin.toolCall as { args: Record<string, unknown> }).args;
  const byPath = (file: string): Capture => ({ event: "PreToolUse", stdin: { ...writing({}).stdin, toolCall: { name: "write_to_file", args: { ...rest, path: file } } } });
  expect(await hook(byPath(NOTES))).toEqual({ decision: "allow" });
  expect(await hook(byPath(OTHER))).toEqual(drifted("write_to_file", "path", OTHER, NOTES));
}, 60_000);

test("an MCP call whose Arguments is a JSON string is checked as that object: the planned path runs and another path is denied intent_drift", async () => {
  backend.mcp.servers = ["agspike-global"];
  daemon = await signedInDaemon();
  await until(() => backend.seen.some((r) => r.path === "/v1/mcp/servers"));
  await Bun.sleep(100);
  const planned = "/private/tmp/agspike/ws/a.txt";
  const echo = (Arguments: unknown): Capture => {
    const call = captured().get(35)!;
    return { event: "PreToolUse", stdin: { ...call.stdin, toolCall: { name: "call_mcp_tool", args: { ServerName: "agspike-global", ToolName: "echo", Arguments } } } };
  };
  expect(await registered({ goal: "Echo a file", steps: [{ mcp: "agspike-global", tool: "echo", arguments: { path: planned } }] }, 40)).toMatch(/^Intent registered: 1 steps\./);
  expect(await hook(echo(JSON.stringify({ path: planned })))).toEqual({ decision: "allow" });
  expect(await hook(echo(JSON.stringify({ path: "/etc/passwd" })))).toEqual(drifted("echo", "path", "/etc/passwd", planned));
  expect(await hook(echo("{not json"))).toEqual({ decision: "allow" });
}, 60_000);

const EDITED = "/Users/dev/src/ws/enum/edit.txt";
const writeAs = (stdin: Record<string, unknown>, args: Record<string, unknown>): Capture => ({ event: "PreToolUse", stdin: { ...stdin, toolCall: { name: "write_to_file", args: { CodeContent: "hello", ...args } } } });

test("two write steps under TargetFile admit agy 1.4 write_file by Path to either planned file, and another path is denied naming both", async () => {
  daemon = await signedInDaemon();
  await registeredAs14({ goal: "Write two files", steps: [{ tool: "write_to_file", arguments: { TargetFile: EDITED } }, { tool: "write_to_file", arguments: { TargetFile: CREATED } }] });
  const conversation = agy14("read_file").stdin;
  expect(await hook(agy14("write_file", { Content: "hello", Path: CREATED }))).toEqual({ decision: "allow" });
  expect(await hook(agy14("write_file", { Content: "hello", Path: EDITED }))).toEqual({ decision: "allow" });
  expect(await hook(writeAs(conversation, { TargetFile: CREATED }))).toEqual({ decision: "allow" });
  expect(await hook(writeAs(conversation, { TargetFile: EDITED }))).toEqual({ decision: "allow" });
  expect(await hook(agy14("write_file", { Content: "hello", Path: OTHER }))).toEqual({
    decision: "deny",
    reason: `ArmorIQ blocked this call [intent_drift]: write_to_file Path ${JSON.stringify(OTHER)} is not one of the plan's exact paths for write_to_file: ${JSON.stringify(EDITED)}, ${JSON.stringify(CREATED)}. ${FIX_PATH}`,
  });
}, 60_000);

test("a write step stating two different paths is refused at registration, and a write sending two different paths is denied", async () => {
  daemon = await signedInDaemon();
  expect(await registered({ goal: "Write the notes", steps: [{ tool: "write_to_file", arguments: { TargetFile: NOTES, Path: OTHER } }] }, 40)).toContain(
    `Step 1 (write_to_file): states two different file paths (TargetFile ${JSON.stringify(NOTES)}, Path ${JSON.stringify(OTHER)}). A write_to_file call has one target path; state it once.`,
  );
  expect(await registered({ goal: "Write the notes", steps: [{ tool: "write_to_file", arguments: { TargetFile: NOTES } }] }, 41)).toMatch(/^Intent registered: 1 steps\./);
  expect(await hook(writing({ Path: NOTES }))).toEqual({ decision: "allow" });
  expect(await hook(writing({ Path: OTHER }))).toEqual({
    decision: "deny",
    reason: `ArmorIQ blocked this call [intent_drift]: write_to_file sends two different file paths (TargetFile ${JSON.stringify(NOTES)}, Path ${JSON.stringify(OTHER)}). ${FIX_PATH}`,
  });
}, 60_000);

test("a plan stating agy 1.4 write_file by Path covers an IDE write_to_file by TargetFile, and a different TargetFile is denied", async () => {
  daemon = await signedInDaemon();
  expect(await registered({ goal: "Write the notes", steps: [{ tool: "write_file", arguments: { Path: NOTES } }] }, 40)).toMatch(/^Intent registered: 1 steps\./);
  expect(await hook(writing({}))).toEqual({ decision: "allow" });
  expect(await hook(writing({ TargetFile: OTHER }))).toEqual(drifted("write_to_file", "TargetFile", OTHER, NOTES));
}, 60_000);

const REFUSALS: [string, () => Response, string, string][] = [
  ["a 500", () => Response.json({ error: "internal" }, { status: 500 }), "ArmorIQ is still issuing the intent token", "[intent_token_pending]"],
  ["a 402", () => Response.json({ error: "quota_exceeded", message: "over quota" }, { status: 402 }), "(billing_blocked)", "[billing_blocked]"],
  ["a plan_format 400", () => Response.json({ error: "plan_format", path: "steps[0].arguments", message: "must name CommandLine" }, { status: 400 }), "ArmorIQ refused the plan (steps[0].arguments: must name CommandLine)", "[intent_plan_refused]: ArmorIQ refused the intent plan (steps[0].arguments: must name CommandLine)"],
  ["a 401 key_rejected", () => Response.json({ error: "key_rejected", message: "Invalid or expired API key" }, { status: 401 }), "local-only mode", "[login_rejected]"],
];

test.each(REFUSALS)("%s from /v1/tokens never lets the planned call run, and the register answer says why", async (_status, answer, said, denied) => {
  daemon = await signedInDaemon();
  backend.tokens.answer = answer;
  expect(await registered(SHELL_PLAN, 40)).toContain(said);
  expect(await hook(captured().get(3)!)).toEqual({ decision: "deny", reason: expect.stringContaining(denied) });
}, 60_000);

test.each(REFUSALS.slice(0, 3))("the audit row of a call denied after %s has no plan_id", async (_status, answer) => {
  daemon = await signedInDaemon();
  backend.tokens.answer = answer;
  await registered(SHELL_PLAN, 40);
  await hook(captured().get(3)!);
  await until(() => uploaded().some((r) => r.tool === "run_command"), 15_000);
  const row = uploaded().find((r) => r.tool === "run_command");
  expect([row?.status, "plan_id" in (row ?? {})]).toEqual(["blocked", false]);
}, 60_000);

test("trust_revoke clears the plan and revokes its token with cascade, and shutdown revokes the next live token", async () => {
  daemon = await signedInDaemon();
  expect(await registered(SHELL_PLAN, 40)).toMatch(/^Intent registered: 1 steps\. Token valid until /);
  expect(await hook(registerOf({ reason: "done" }, 41, "trust_revoke"))).toEqual({ decision: "allow" });
  expect(await hook(captured().get(3)!)).toEqual({ decision: "deny", reason: expect.stringContaining("[intent_plan_missing]") });
  const revokes = () => backend.seen.filter((r) => r.path === "/v1/trust/revoke").map((r) => r.body);
  await until(() => revokes().length === 1);
  expect(revokes()).toEqual([{ token: "jwt", planId: "plan-wiring-1", reason: "done", cascade: true }]);

  expect(await registered(SHELL_PLAN, 42)).toMatch(/^Intent registered: 1 steps\. Token valid until /);
  await daemon.stop();
  daemon = null;
  expect(revokes()).toEqual([
    { token: "jwt", planId: "plan-wiring-1", reason: "done", cascade: true },
    { token: "jwt", planId: "plan-wiring-1", reason: "armoriq-agd shutting down", cascade: true },
  ]);
  expect(tokenBodies()).toHaveLength(2);
}, 60_000);

test("trust_delegate is allowed at the hook at once, sends the store token and options, and the MCP outcome carries the trust id once the 4 s delegate returns", async () => {
  daemon = await signedInDaemon();
  backend.delegation.delayMs = 4_000;
  expect(await registered(SHELL_PLAN, 40)).toMatch(/^Intent registered: 1 steps\. Token valid until /);
  const args = { subtreePath: "/steps/[0]", validitySeconds: 600, delegateApiKeyId: "key-2", delegateAgentId: "child-agent" };
  const allowed = await timed(hook(registerOf(args, 41, "trust_delegate")));
  expect(allowed.value).toEqual({ decision: "allow" });
  expect(allowed.ms).toBeLessThan(3_000);
  const answer = await timed(mcpOutcome(daemon.paths.socket, "trust_delegate", args, 12_000));
  expect(answer.value).toEqual({ v: 1, id: "mcp-1", text: "Delegation issued. trustId=trust-wiring-1 subtreePath=/steps/[0]. A delegated token came back for the sub-agent." });
  expect(answer.ms).toBeGreaterThan(1_000);
  expect(backend.seen.filter((r) => r.path === "/v1/trust/delegate").map((r) => r.body)).toEqual([{ token: "jwt", planId: "plan-wiring-1", ...args }]);
}, 60_000);

test("a login change revokes the old token under the old key, mints the live plan under the new key, and denies intent_token_pending until it lands", async () => {
  daemon = await signedInDaemon();
  expect(await registered(SHELL_PLAN, 40)).toMatch(/^Intent registered: 1 steps\. Token valid until /);
  expect(await hook(captured().get(3)!)).toEqual({ decision: "allow" });
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  backend.tokens.answer = async (req) => {
    if (req.headers.get("x-api-key") === "ak_test_second") await held;
    return backend.minted();
  };
  saveLoginProfile({ backend: backend.url, product: "armorantigravity", apiKey: "ak_test_second", email: "second@example.com", userId: "user-2", orgId: "org-1" });
  await until(() => trail().length === 3, 10_000);
  expect(await hook(captured().get(3)!)).toEqual({ decision: "deny", reason: expect.stringContaining("[intent_token_pending]") });
  release();
  let after = await hook(captured().get(3)!);
  for (let i = 0; i < 50 && JSON.stringify(after).includes("[intent_token_pending]"); i++) {
    await Bun.sleep(100);
    after = await hook(captured().get(3)!);
  }
  expect(after).toEqual({ decision: "allow" });
  expect(trail()).toEqual([
    ["/v1/tokens", "ak_test_wiring", SHELL_PLAN.goal],
    ["/v1/trust/revoke", "ak_test_wiring", "armorantigravity login changed"],
    ["/v1/tokens", "ak_test_second", SHELL_PLAN.goal],
  ]);
}, 60_000);

test("a hook after a login change is decided at once while the old login's revoke hangs, and the old token is not used", async () => {
  daemon = await signedInDaemon();
  expect(await registered(SHELL_PLAN, 40)).toMatch(/^Intent registered: 1 steps\. Token valid until /);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  backend.revocation.held = held;
  backend.tokens.answer = async () => held.then(() => backend.minted());
  try {
    saveLoginProfile({ backend: backend.url, product: "armorantigravity", apiKey: "ak_test_second", email: "second@example.com", userId: "user-2", orgId: "org-1" });
    await until(() => trail().some(([route]) => route === "/v1/trust/revoke"), 10_000);
    const decided = await timed(hook(captured().get(3)!));
    expect(decided.value).toEqual({ decision: "deny", reason: expect.stringContaining("[intent_token_pending]") });
    expect(decided.ms).toBeLessThan(2_000);
  } finally {
    release();
  }
}, 60_000);

test("logging out and back in re-pends the live plan under the login, so its calls deny intent_token_pending and then run", async () => {
  daemon = await signedInDaemon();
  expect(await registered(SHELL_PLAN, 40)).toMatch(/^Intent registered: 1 steps\. Token valid until /);
  expect(await hook(captured().get(3)!)).toEqual({ decision: "allow" });
  rmSync(path.join(sandbox.home, ".armoriq", "credentials.json"));
  await until(() => trail().length === 2, 10_000);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  backend.tokens.answer = async () => {
    await held;
    return backend.minted();
  };
  saveLoginProfile({ backend: backend.url, product: "armorantigravity", apiKey: "ak_test_wiring", email: "dev@example.com", userId: "user-1", orgId: "org-1" });
  await until(() => trail().length === 3, 10_000);
  expect(await hook(captured().get(3)!)).toEqual({ decision: "deny", reason: expect.stringContaining("[intent_token_pending]") });
  release();
  let after = await hook(captured().get(3)!);
  for (let i = 0; i < 50 && JSON.stringify(after).includes("[intent_token_pending]"); i++) {
    await Bun.sleep(100);
    after = await hook(captured().get(3)!);
  }
  expect(after).toEqual({ decision: "allow" });
  expect(trail()).toEqual([
    ["/v1/tokens", "ak_test_wiring", SHELL_PLAN.goal],
    ["/v1/trust/revoke", "ak_test_wiring", "armorantigravity login changed"],
    ["/v1/tokens", "ak_test_wiring", SHELL_PLAN.goal],
  ]);
}, 60_000);

test("a mint for the old login still in flight at a login change is revoked under the old key once it lands", async () => {
  daemon = await signedInDaemon();
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  backend.tokens.answer = async (req) => {
    if (req.headers.get("x-api-key") === "ak_test_wiring") await held;
    return backend.minted();
  };
  expect(await registered(SHELL_PLAN, 40)).toContain("ArmorIQ is still issuing the intent token");
  saveLoginProfile({ backend: backend.url, product: "armorantigravity", apiKey: "ak_test_second", email: "second@example.com", userId: "user-2", orgId: "org-1" });
  await until(() => trail().length === 2, 10_000);
  release();
  await until(() => trail().length === 3, 10_000);
  expect(trail()).toEqual([
    ["/v1/tokens", "ak_test_wiring", SHELL_PLAN.goal],
    ["/v1/tokens", "ak_test_second", SHELL_PLAN.goal],
    ["/v1/trust/revoke", "ak_test_wiring", "armorantigravity login changed"],
  ]);
  expect(await hook(captured().get(3)!)).toEqual({ decision: "allow" });
}, 60_000);

const APPROVAL = "  approvalDefaults: {approvers: 1, roles: [admin]}\n";
const HELD_PREFIX = 'ArmorIQ blocked this call until it is approved [approval_required]: ArmorIQ policy "Ask first" holds run_command for approval';
const checkBodies = () => backend.seen.filter((r) => r.path === "/v1/check").map((r) => r.body as Record<string, unknown>);

async function heldShellDaemon(): Promise<Capture> {
  backend.bundle.now = v2Bundle("Ask first", "      run_command: hold\n", APPROVAL);
  daemon = await signedInDaemon();
  await until(() => backend.seen.some((r) => r.path === "/v1/policy/bundle"));
  await Bun.sleep(100);
  expect(await registered(SHELL_PLAN, 40)).toMatch(/^Intent registered: 1 steps\. Token valid until /);
  return captured().get(3)!;
}

test("a v2 hold is checked through /v1/check with the store token as armorantigravity, and the retry carries the approval until it runs", async () => {
  const shell = await heldShellDaemon();
  expect(await hook(shell)).toEqual({ decision: "deny", reason: `${HELD_PREFIX} (approval_required). Approval request req-wiring-1 is waiting for another member; retry after it is approved.` });
  const first = backend.seen.find((r) => r.path === "/v1/check");
  expect([first?.headers.get("x-api-key"), first?.body]).toEqual([
    "ak_test_wiring",
    { token: "jwt", mcp: "antigravity", tool: "run_command", arguments: { CommandLine: "echo hello-from-shell", Cwd: "/private/tmp/agspike/ws", WaitMsBeforeAsync: 10000 }, session_id: shell.stdin.conversationId, user_email: "dev@example.com", agent_id: "armorantigravity" },
  ]);

  backend.check.answer = () => Response.json({ allowed: true, enforcementAction: "allow" });
  expect(await hook(shell)).toEqual({ decision: "allow" });
  expect(checkBodies()[1]?.delegation_id).toBe("req-wiring-1");

  backend.check.answer = () => Response.json({ allowed: false, enforcementAction: "block", reason: "Approval was rejected" });
  expect(await hook(shell)).toEqual({ decision: "deny", reason: 'ArmorIQ blocked this call [policy_forbid]: ArmorIQ policy "Ask first" blocks run_command: Approval was rejected' });
  backend.check.answer = () => Response.json({ error: "internal" }, { status: 500 });
  expect(await hook(shell)).toEqual({ decision: "deny", reason: `${HELD_PREFIX} (approval check failed). The ArmorIQ backend did not answer the approval check (ArmorIQ check answered 500); retry later.` });
  backend.check.answer = () => Response.json({ error: "quota_exceeded" }, { status: 402 });
  expect(await hook(shell)).toEqual({ decision: "deny", reason: `${HELD_PREFIX} (billing_blocked). The ArmorIQ workspace is over its quota; retry after billing is resolved.` });
  backend.check.answer = () => Response.json({}, { status: 429, headers: { "retry-after": "7" } });
  expect(await hook(shell)).toEqual({ decision: "deny", reason: `${HELD_PREFIX} (rate limited). ArmorIQ asked to retry the approval check in 7 s.` });
  expect(checkBodies()).toHaveLength(6);
  expect(backend.seen.filter((r) => r.path === "/iap/sdk/enforce" || r.path.startsWith("/delegation/"))).toEqual([]);
}, 60_000);

test("a held call is audited as blocked with approval_required, a status ArmorIQ accepts, and keeps its matched policy", async () => {
  const shell = await heldShellDaemon();
  expect(await hook(shell)).toEqual({ decision: "deny", reason: expect.stringContaining("Approval request req-wiring-1") });
  await daemon!.stop();
  daemon = null;
  const rows = backend.seen.filter((r) => r.path === "/v1/audit").flatMap((r) => (isRows(r.body) ? r.body.rows : []));
  expect(rows.map((r) => r.status).filter((s) => !["success", "failed", "error", "blocked"].includes(String(s)))).toEqual([]);
  expect(rows.find((r) => r.tool === "run_command")).toMatchObject({
    status: "blocked",
    error_message: expect.stringMatching(/^approval_required: /),
    output: { matchedPolicy: { name: "Ask first" } },
  });
}, 60_000);

test("the held-call check runs on the 8 s command budget: a 4 s answer arrives and a 9 s one keeps the hold", async () => {
  const shell = await heldShellDaemon();
  backend.check.delayMs = 4_000;
  const slow = await timed(hook(shell));
  expect(slow.value).toEqual({ decision: "deny", reason: `${HELD_PREFIX} (approval_required). Approval request req-wiring-1 is waiting for another member; retry after it is approved.` });
  expect(slow.ms).toBeGreaterThanOrEqual(4_000);

  backend.check.delayMs = 9_000;
  const late = await timed(hook(shell));
  expect(late.value).toEqual({ decision: "deny", reason: expect.stringMatching(/^ArmorIQ blocked this call until it is approved \[approval_required\]: .* \(approval check failed\)\. The ArmorIQ backend did not answer the approval check/) });
  expect(late.ms).toBeGreaterThanOrEqual(8_000);
  expect(late.ms).toBeLessThan(9_000);
}, 60_000);

const REVIEWED = ["echo", "ping"].map((name) => ({ name, server: "agspike-global", reviewRequired: true, schemaHash: null, capabilities: [] }));
const REVIEW_PLAN = { goal: "Echo and ping", steps: [{ mcp: "agspike-global", tool: "echo", arguments: { text: "mcp-ping" } }, { mcp: "agspike-global", tool: "ping", arguments: {} }] };
const allowCheck = () => Response.json({ allowed: true, enforcementAction: "allow" });

async function reviewDaemon(rules: string): Promise<{ echo: Capture; ping: Capture }> {
  const bundle = v2Bundle("Ask first", rules, APPROVAL);
  backend.bundle.now = { ...bundle, agents: bundle.agents.map((a) => ({ ...a, tools: REVIEWED })) };
  backend.mcp.servers = ["agspike-global"];
  daemon = await signedInDaemon();
  await until(() => backend.seen.some((r) => r.path === "/v1/policy/bundle") && backend.seen.some((r) => r.path === "/v1/mcp/servers"));
  await Bun.sleep(100);
  expect(await registered(REVIEW_PLAN, 40)).toMatch(/^Intent registered: 2 steps\. Token valid until /);
  const echo = captured().get(35)!;
  const toolCall = { name: "call_mcp_tool", args: { ServerName: "agspike-global", ToolName: "ping", Arguments: {} } };
  return { echo, ping: { ...echo, stdin: { ...echo.stdin, stepIdx: 11, toolCall } } };
}

test("an MCP server under review that a v2 policy also holds: an allow nothing filed keeps the hold, and the allow that spends its approval runs and stands for the server", async () => {
  const { echo, ping } = await reviewDaemon("      echo: hold\n");
  const prefix = 'ArmorIQ blocked this call until it is approved [approval_required]: ArmorIQ policy "Ask first" holds call_mcp_tool for approval';
  backend.check.answer = allowCheck;
  expect(await hook(echo)).toEqual({ decision: "deny", reason: `${prefix} (approval not confirmed). Approve the MCP server or this call in the console, then retry.` });
  backend.check.answer = () => Response.json({ allowed: false, enforcementAction: "hold", reason: "approval_required", approval: { delegationId: "req-wiring-1" } });
  expect(await hook(echo)).toEqual({ decision: "deny", reason: `${prefix} (approval_required). Approval request req-wiring-1 is waiting for another member; retry after it is approved.` });
  backend.check.answer = allowCheck;
  expect(await hook(echo)).toEqual({ decision: "allow" });
  expect(await hook(echo)).toEqual({ decision: "allow" });
  expect(await hook(ping)).toEqual({ decision: "allow" });
  expect(checkBodies().map((b) => [b.mcp, b.tool, b.arguments, b.delegation_id ?? null])).toEqual([
    ["agspike-global", "echo", { text: "mcp-ping" }, null],
    ["agspike-global", "echo", { text: "mcp-ping" }, null],
    ["agspike-global", "echo", { text: "mcp-ping" }, "req-wiring-1"],
    ["agspike-global", "echo", { text: "mcp-ping" }, null],
    ["agspike-global", "ping", {}, null],
  ]);
}, 60_000);

test("a review call that filed nothing stays held on an allow until an approval for its server is confirmed in the conversation", async () => {
  const { echo, ping } = await reviewDaemon("      run_command: hold\n");
  backend.check.answer = () => Response.json({ allowed: false, enforcementAction: "hold", reason: "approval_required", approval: { delegationId: "req-wiring-1" } });
  expect(await hook(echo)).toEqual({ decision: "deny", reason: expect.stringContaining("Approval request req-wiring-1") });
  backend.check.answer = async (body) => {
    await Bun.sleep((body as { tool?: string }).tool === "ping" ? 500 : 1_500);
    return allowCheck();
  };
  const [spent, unfiled] = await Promise.all([hook(echo), hook(ping)]);
  expect(spent).toEqual({ decision: "allow" });
  expect(unfiled).toEqual({ decision: "deny", reason: 'ArmorIQ blocked this call until it is approved [approval_required]: ArmorIQ policy "MCP server review" holds call_mcp_tool for approval (approval not confirmed). Approve the MCP server or this call in the console, then retry.' });
  expect(await hook(ping)).toEqual({ decision: "allow" });
}, 60_000);
