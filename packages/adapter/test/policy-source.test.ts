import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CoreToolCall, SessionID } from "../src/core-contract.ts";
import { createPolicySource, type OrgMode, type PolicySource } from "../src/policy-source.ts";
import { edgesOn, standInFor } from "./support/edge.ts";
import type { ReadyEdge } from "../src/policy-v2.ts";
import { DEFAULT_POLICY_SOURCE } from "@armorantigravity/core";
import { compileAntigravityPolicy } from "../src/product.ts";
import { memoryLog } from "./support/log.ts";

const call = (tool: string): CoreToolCall => ({ sessionId: "c0ffee00" as SessionID, callId: "1", tool, args: {} });

const forbid = (id: string, tool: string) => ({
  schemaVersion: "armor.policy.v1",
  kind: "PolicyProfile",
  metadata: { name: "current", description: "" },
  defaults: { decision: "allow", conflictResolution: "deny_overrides" },
  statements: [{ id, effect: "forbid", principal: { type: "agent", id: "claude-code" }, action: { type: "tool", eq: tool }, resource: { type: "workspace", scope: "current" }, conditions: [] }],
});

const allowAll = (id: string) => ({ ...forbid(id, "*"), statements: [{ ...forbid(id, "*").statements[0], effect: "permit" }] });
const hold = (id: string, tool: string) => ({ ...forbid(id, tool), statements: [{ ...forbid(id, tool).statements[0], effect: "require_approval" }] });

const active = (version: number, policy: unknown) => ({ status: 200, body: { version, policy, updatedBy: "dashboard", publishedAt: policy ? "2026-10-12T10:00:00.000Z" : null } });

let dir = "";
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function source(opts: { edge?: () => ReadyEdge | null; onOutcome?: (o: unknown, edge: ReadyEdge) => void; refreshMs?: number; file?: unknown; onOrgMode?: (mode: OrgMode) => void } = {}): { src: PolicySource; path: string; log: ReturnType<typeof memoryLog> } {
  dir = mkdtempSync(join(tmpdir(), "agd-policy-"));
  const path = join(dir, "policy.json");
  if (opts.file !== undefined) writeFileSync(path, typeof opts.file === "string" ? opts.file : JSON.stringify(opts.file));
  const log = memoryLog();
  const src = createPolicySource({
    path,
    compile: compileAntigravityPolicy,
    defaultSource: DEFAULT_POLICY_SOURCE,
    edge: opts.edge ?? (() => null),
    ...(opts.onOutcome ? { onOutcome: opts.onOutcome } : {}),
    log,
    pollMs: 10,
    refreshMs: opts.refreshMs ?? 60_000,
    ...(opts.onOrgMode ? { onOrgMode: opts.onOrgMode } : {}),
  });
  cleanups.push(() => src.stop());
  return { src, path, log };
}

const until = async (check: () => boolean, ms = 1000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
};

describe("local policy file", () => {
  test("missing file uses the default allow-all policy", () => {
    const { src } = source();
    expect(src.current().origin).toBe("default");
    expect(src.current().policy.evaluate(call("run_command")).effect).toBe("permit");
  });

  test("a valid file is enforced and an edit is picked up without a restart", async () => {
    const { src, path } = source({ file: forbid("no-shell", "run_command") });
    expect(src.current().origin).toBe("file");
    expect(src.current().policy.evaluate(call("run_command"))).toMatchObject({ effect: "forbid", ruleId: "no-shell" });
    writeFileSync(path, JSON.stringify(forbid("no-writes", "write_to_file")));
    await until(() => src.current().policy.evaluate(call("write_to_file")).effect === "forbid");
    expect(src.current().policy.evaluate(call("run_command")).effect).toBe("permit");
  });

  test("a file that never compiled fails closed", () => {
    const { src, log } = source({ file: "{ not json" });
    expect(src.current().origin).toBe("fail_closed");
    expect(src.current().policy.evaluate(call("view_file")).effect).toBe("forbid");
    expect(log.entries.some((e) => e.level === "error")).toBe(true);
  });

  test("a bad edit keeps the last good policy", async () => {
    const { src, path, log } = source({ file: forbid("no-shell", "run_command") });
    writeFileSync(path, JSON.stringify({ schemaVersion: "armor.policy.v2" }));
    await until(() => log.entries.some((e) => e.message.startsWith("policy change rejected")));
    expect(src.current().policy.evaluate(call("run_command")).ruleId).toBe("no-shell");
  });

  test("deleting the file falls back to the default", async () => {
    const { src, path } = source({ file: forbid("no-shell", "run_command") });
    unlinkSync(path);
    await until(() => src.current().origin === "default");
  });
});

describe("org policy from the proxy's active profile route", () => {
  const profile = async (reply: Parameters<typeof standInFor>[1]) => {
    const edge = await standInFor("profilesActive", reply);
    cleanups.push(() => edge.close());
    return edge;
  };

  test("a confirmed org policy applies together with the local file and is pulled through the SDK transport with the key and client", async () => {
    const backend = await profile(() => active(3, forbid("org-no-shell", "run_command")));
    const { src } = source({ file: forbid("local-no-writes", "write_to_file"), edge: () => backend.edgeFor("ak_test_0123456789") });

    expect(await src.refresh()).toMatchObject({ kind: "applied", version: 3 });
    expect(src.current()).toMatchObject({ origin: "backend", backendVersion: 3 });
    expect(src.current().policy.evaluate(call("run_command")).ruleId).toBe("org-no-shell");
    expect(src.current().policy.evaluate(call("write_to_file")).ruleId).toBe("local-no-writes");
    expect(src.current().policy.evaluate(call("view_file")).effect).toBe("permit");

    const req = backend.hits()[0];
    expect([req?.method, req?.path]).toEqual(["GET", "/v1/policy/profiles/active"]);
    expect(req?.headers["x-api-key"]).toBe("ak_test_0123456789");
    expect(req?.headers["x-armoriq-client"]).toBe("armorantigravity/0.1.0");
    expect(req?.headers["x-armoriq-monitor-aware"]).toBe("1");
  });

  test.each([
    ["org allow + local deny", allowAll("org-allow"), forbid("local-deny", "run_command"), "local-deny", "file"],
    ["org deny + local allow", forbid("org-deny", "run_command"), allowAll("local-allow"), "org-deny", "backend"],
    ["org hold + local deny", hold("org-hold", "run_command"), forbid("local-deny", "run_command"), "local-deny", "file"],
  ])("%s: the stricter decision wins", async (_label, org, file, ruleId, layer) => {
    const backend = await profile(() => active(7, org));
    const { src } = source({ file, edge: () => backend.edgeFor("ak_test_1") });
    await src.refresh();
    const merged = src.current();
    expect(merged).toMatchObject({ origin: "backend", backendVersion: 7, layers: { local: { origin: "file" } } });
    expect(merged.policy.evaluate(call("run_command"))).toMatchObject({ effect: "forbid", ruleId });
    expect(merged.layers?.org.evaluate(call("run_command")).effect === "forbid" ? "backend" : "file").toBe(layer);
    expect(src.current()).toBe(merged);
  });

  test.each([
    ["a local file without the flag", { ...forbid("local-deny", "write_to_file") }, false],
    ["a local file that turns it on", { ...forbid("local-deny", "write_to_file"), intentRequired: true }, true],
    ["a local file that turns it off", { version: 1, intentRequired: false, policy: forbid("local-deny", "write_to_file") }, false],
  ])("workspace intent plans off, %s", async (_label, file, expected) => {
    const backend = await profile(() => active(1, { ...allowAll("org-allow"), intentRequired: false }));
    const { src } = source({ file, edge: () => backend.edgeFor("ak_test_1") });
    await src.refresh();
    expect(src.current().origin).toBe("backend");
    expect(src.current().policy.intentRequired).toBe(expected);
  });

  test("workspace intent plans on stay on whatever the local file says", async () => {
    const backend = await profile(() => active(1, allowAll("org-allow")));
    const { src } = source({ file: { ...forbid("local-deny", "write_to_file"), intentRequired: false }, edge: () => backend.edgeFor("ak_test_1") });
    await src.refresh();
    expect(src.current().policy.intentRequired).toBe(true);
  });

  test("a local edit that adds the flag is picked up on top of the org policy", async () => {
    const backend = await profile(() => active(1, { ...allowAll("org-allow"), intentRequired: false }));
    const { src, path } = source({ file: forbid("local-deny", "write_to_file"), edge: () => backend.edgeFor("ak_test_1") });
    await src.refresh();
    expect(src.current().policy.intentRequired).toBe(false);
    writeFileSync(path, JSON.stringify({ ...forbid("local-deny", "write_to_file"), intentRequired: true }));
    await until(() => src.current().policy.intentRequired);
  });

  test("org hold + local allow holds", async () => {
    const backend = await profile(() => active(1, hold("org-hold", "run_command")));
    const { src } = source({ file: allowAll("local-allow"), edge: () => backend.edgeFor("ak_test_1") });
    await src.refresh();
    expect(src.current().policy.evaluate(call("run_command"))).toMatchObject({ effect: "require_approval", ruleId: "org-hold" });
  });

  test("a local policy edit applies on top of the org policy without a refresh", async () => {
    const backend = await profile(() => active(1, allowAll("org-allow")));
    const { src, path } = source({ file: allowAll("local-allow"), edge: () => backend.edgeFor("ak_test_1") });
    await src.refresh();
    expect(src.current().policy.evaluate(call("run_command")).effect).toBe("permit");
    writeFileSync(path, JSON.stringify(forbid("local-deny", "run_command")));
    await until(() => src.current().policy.evaluate(call("run_command")).effect === "forbid");
  });

  test("an answer without a Tools mode confirms Block, and one with a mode confirms that mode", async () => {
    let mode: string | undefined;
    const backend = await profile(() => (mode ? { status: 200, body: { version: 0, policy: null, enforcementMode: mode } } : active(0, null)));
    const seen: OrgMode[] = [];
    const { src } = source({ edge: () => backend.edgeFor("ak_test_1"), onOrgMode: (m) => seen.push(m) });
    await src.refresh();
    mode = "shadow";
    await src.refresh();
    expect(seen).toEqual([{ mode: "enforce", notices: false }, { mode: "shadow", notices: false }]);
  });

  test("an org with no confirmed policy (policy:null) keeps the local policy", async () => {
    const backend = await profile(() => active(0, null));
    const { src } = source({ file: forbid("local", "write_to_file"), edge: () => backend.edgeFor("ak_test_1") });
    expect(await src.refresh()).toEqual({ kind: "no_backend_policy" });
    expect(src.current().origin).toBe("file");
    expect(src.current().layers).toBeUndefined();
    expect(src.current().policy.evaluate(call("write_to_file"))).toMatchObject({ effect: "forbid", ruleId: "local" });
  });

  test("an admin unpublishing the policy drops it on the next refresh", async () => {
    let policy: unknown = forbid("org", "run_command");
    const backend = await profile(() => active(policy ? 1 : 0, policy));
    const { src } = source({ edge: () => backend.edgeFor("ak_test_1") });
    await src.refresh();
    expect(src.current().origin).toBe("backend");
    policy = null;
    await src.refresh();
    expect(src.current().origin).toBe("default");
  });

  test.each([
    ["a 500", () => ({ status: 500, body: { message: "boom" } })],
    ["a 401 that says nothing about the key", () => ({ status: 401, body: { message: "Invalid API key" } })],
    ["an invalid org policy", () => active(4, { schemaVersion: "armor.policy.v9" })],
  ])("%s keeps the org policy already enforced", async (_label, failing) => {
    let fail = false;
    const backend = await profile(() => (fail ? failing() : active(2, forbid("org", "run_command"))));
    const { src } = source({ edge: () => backend.edgeFor("ak_test_1") });
    await src.refresh();
    fail = true;
    expect((await src.refresh()).kind).toBe("failed");
    expect(src.current()).toMatchObject({ origin: "backend", backendVersion: 2 });
  });

  test("an unreachable edge keeps the local policy and reports the error", async () => {
    const outcomes: unknown[] = [];
    const { src } = source({ file: forbid("local", "write_to_file"), edge: () => edgesOn("http://127.0.0.1:1")("ak_test_1"), onOutcome: (o) => outcomes.push(o) });
    expect((await src.refresh()).kind).toBe("failed");
    expect(src.current().origin).toBe("file");
    expect((outcomes[0] as Error).name).toBe("EdgeUnavailableError");
  });

  test("logging out drops the org policy", async () => {
    const backend = await profile(() => active(1, forbid("org", "run_command")));
    let key: string | null = "ak_test_1";
    const { src } = source({ edge: () => backend.edgeFor(key) });
    await src.refresh();
    key = null;
    expect(await src.refresh()).toEqual({ kind: "skipped", reason: "not logged in" });
    expect(src.current().origin).toBe("default");
  });

  test("a pull that returns after the key changed is discarded, and the new login's policy is pulled at once", async () => {
    let key = "ak_test_old";
    const backend = await profile((r) => {
      if (r.headers["x-api-key"] === "ak_test_new") return active(2, forbid("new-org", "run_command"));
      key = "ak_test_new";
      return active(1, forbid("old-org", "run_command"));
    });
    const { src } = source({ edge: () => backend.edgeFor(key) });
    expect((await src.refresh()).kind).toBe("applied");
    expect(src.current().policy.evaluate(call("run_command")).ruleId).toBe("new-org");
  });

  test("another login never sees this login's org policy, even before its own pull succeeds", async () => {
    const backend = await profile((r) => (r.headers["x-api-key"] === "ak_test_a" ? active(1, forbid("org-a", "run_command")) : { status: 503, body: {} }));
    let key = "ak_test_a";
    const outcomes: string[] = [];
    const { src } = source({ edge: () => backend.edgeFor(key), onOutcome: (_o, edge) => outcomes.push(edge.loginTag) });
    await src.refresh();
    expect(src.current().origin).toBe("backend");
    key = "ak_test_b";
    expect(src.current().origin).toBe("default");
    expect((await src.refresh()).kind).toBe("failed");
    expect(src.current().origin).toBe("default");
    key = "ak_test_a";
    expect(src.current().policy.evaluate(call("run_command")).ruleId).toBe("org-a");
    expect(outcomes).toEqual([backend.edgeFor("ak_test_a")?.loginTag ?? "", backend.edgeFor("ak_test_b")?.loginTag ?? ""]);
  });

  test("concurrent refreshes share one request", async () => {
    const backend = await profile(() => active(1, forbid("org", "run_command")));
    const { src } = source({ edge: () => backend.edgeFor("ak_test_1") });
    await Promise.all([src.refresh(), src.refresh(), src.refresh()]);
    expect(backend.hits()).toHaveLength(1);
  });

  test("the refresh timer picks up a newly confirmed policy without a restart", async () => {
    let policy: unknown = null;
    const backend = await profile(() => active(policy ? 5 : 0, policy));
    const { src } = source({ edge: () => backend.edgeFor("ak_test_1"), refreshMs: 20 });
    policy = forbid("org", "run_command");
    await until(() => src.current().origin === "backend");
    expect(src.current().backendVersion).toBe(5);
  });
});
