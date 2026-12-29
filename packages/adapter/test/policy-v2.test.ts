import { afterEach, describe, expect, test } from "bun:test";
import { createPluginEdge } from "@armoriq/sdk-next/plugin";
import { startStandIn, type StandInAnswer, type StandInRequest } from "@armoriq/sdk-next/plugin/testing";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPolicyBundle, decideV2, parseBundleAgent, type ReadyEdge } from "../src/policy-v2.ts";
import { v2CallOf } from "../src/decision.ts";
import { mapToolCall } from "../src/tools.ts";
import { memoryLog } from "./support/log.ts";
import { AGENT, APPROVAL, agentOf, bundleOf, doc, entry, ORG } from "./support/v2.ts";

const home = "/Users/dev";
const NOW = 1_760_000_000_000;

const run = (CommandLine: string) => v2CallOf(mapToolCall({ name: "run_command", args: { CommandLine, Cwd: "/Users/dev/ws" } }), home, NOW, "dev@example.com", "/Users/dev/ws");
const view = (AbsolutePath: string) => v2CallOf(mapToolCall({ name: "view_file", args: { AbsolutePath } }), home, NOW, "dev@example.com", "/Users/dev/ws");
const fetchUrl = (Url: string) => v2CallOf(mapToolCall({ name: "read_url_content", args: { Url } }), home, NOW, undefined);

describe("parseBundleAgent", () => {
  test("reads the canonical policies[] list", () => {
    const a = agentOf([entry("floor", "org", "active", doc("floor", ORG, "      run_command: block\n")), entry("try", "agent", "shadow", doc("try", AGENT, "      view_file: block\n"))]);
    expect(a.policies.map((p) => [p.name, p.targetType, p.status])).toEqual([
      ["floor", "org", "active"],
      ["try", "agent", "shadow"],
    ]);
  });

  test("falls back to the legacy single policy on an older backend", () => {
    const document = doc("legacy", AGENT, "      run_command: block\n");
    const a = parseBundleAgent({ orgId: "o", agents: [{ agentId: "uuid", name: "armorantigravity", inactive: false, policy: { policyId: "p1", name: "Legacy", policyHash: null, document }, tools: [], members: [] }] }, "armorantigravity");
    expect(a?.policies).toEqual([{ policyId: "p1", name: "Legacy", policyHash: null, document, targetType: "agent", status: "active" }]);
  });

  test("an org with no entry for this agent has no v2 policy", () => {
    expect(parseBundleAgent({ orgId: "o", agents: [] }, "armorantigravity")).toBeNull();
    expect(decideV2(null, run("ls")).enforced).toBeNull();
  });
});

describe("decideV2", () => {
  test("a registered MCP tool under review requires approval, scoped to its server", () => {
    const tools = [{ name: "read_note", qualifiedName: "mcp__team_notes__read_note", server: "team_notes", schemaHash: null, capabilities: [], reviewRequired: true }];
    const call = (ServerName: string) => v2CallOf(mapToolCall({ name: "call_mcp_tool", args: { ServerName, ToolName: "read_note", Arguments: {} } }), home, NOW, undefined);
    const agent = agentOf([], { tools });
    expect(decideV2(agent, call("team_notes")).enforced).toMatchObject({ verdict: "hold", rule: "mcp_server.review_required" });
    expect(decideV2(agent, call("other")).enforced).toBeNull();
    const blocked = agentOf([entry("Workspace", "org", "active", doc("block", ORG, "      read_note: block\n"))], { tools });
    expect(decideV2(blocked, call("team_notes")).enforced).toMatchObject({ verdict: "block" });
  });

  test("no active document leaves the call to v1 and the local file", () => {
    expect(decideV2(agentOf([]), run("ls")).enforced).toBeNull();
  });

  test("an agent rule blocks and names its policy", () => {
    const out = decideV2(agentOf([entry("No shell", "agent", "active", doc("no-shell", AGENT, "      run_command: block\n"))]), run("ls"));
    expect(out.enforced?.verdict).toBe("block");
    expect(out.enforced?.policy?.name).toBe("No shell");
    expect(out.enforced?.rule).toBe("run_command#0");
  });

  test("an org-wide block wins over an agent allow", () => {
    const org = entry("Org floor", "org", "active", doc("org-floor", ORG, "      run_command: block\n"));
    const own = entry("Agent allow", "agent", "active", doc("agent-allow", AGENT, "      run_command: allow\n"));
    const out = decideV2(agentOf([org, own]), run("ls"));
    expect(out.enforced?.verdict).toBe("block");
    expect(out.enforced?.policy?.name).toBe("Org floor");
  });

  test("an agent rule tightens an org allow", () => {
    const org = entry("Org allow", "org", "active", doc("org-allow", ORG, "      run_command: allow\n"));
    const own = entry("Agent hold", "agent", "active", doc("agent-hold", AGENT, "      run_command: hold\n", "allow", APPROVAL));
    const out = decideV2(agentOf([org, own]), run("ls"));
    expect(out.enforced?.verdict).toBe("hold");
    expect(out.enforced?.policy?.name).toBe("Agent hold");
  });

  test("a rule written for ArmorClaude's Bash reaches run_command", () => {
    const out = decideV2(agentOf([entry("Org no Bash", "org", "active", doc("org-bash", ORG, "      Bash: block\n"))]), run("ls"));
    expect(out.enforced?.verdict).toBe("block");
  });

  test("an allow-list is read by the primary name, not blocked by an alias it does not list", () => {
    const out = decideV2(agentOf([entry("Allow list", "agent", "active", doc("allow-list", AGENT, "      run_command: allow\n", "block"))]), run("ls"));
    expect(out.enforced?.verdict).toBe("allow");
  });

  test("a network deny matches the URL's host", () => {
    const agent = agentOf([entry("No example", "org", "active", doc("net", ORG, "      run_command: allow\n", "allow", "  network:\n    deny: [\"*.example.com\"]\n"))]);
    expect(decideV2(agent, fetchUrl("https://api.example.com/x")).enforced?.verdict).toBe("block");
    expect(decideV2(agent, fetchUrl("https://armoriq.ai/")).enforced?.verdict).toBe("allow");
  });

  test("a files deny matches a home-relative path", () => {
    const agent = agentOf([entry("No ssh", "org", "active", doc("files", ORG, "      run_command: allow\n", "allow", '  files:\n    deny: ["~/.ssh/**"]\n'))]);
    expect(decideV2(agent, view("/Users/dev/.ssh/id_rsa")).enforced?.verdict).toBe("block");
    expect(decideV2(agent, view("/Users/dev/ws/readme.md")).enforced?.verdict).toBe("allow");
  });

  test("files deny applies to both a direct read and shell file operands", () => {
    const agent = agentOf([entry("Folder rule", "org", "active", doc("files", ORG, "      run_command: allow\n", "allow", '  files:\n    deny: ["private fixtures/**"]\n'))]);
    expect(decideV2(agent, view("/Users/dev/ws/private fixtures/note.txt")).enforced?.verdict).toBe("block");
    expect(decideV2(agent, run('cat readme.md "private fixtures/note.txt"')).enforced?.verdict).toBe("block");
    expect(decideV2(agent, run("cat public/note.txt")).enforced?.verdict).toBe("allow");
  });

  test("allowOutsideWorkspace: false blocks a file outside the workspace only", () => {
    const agent = agentOf([entry("Stay inside", "org", "active", doc("inside", ORG, "      run_command: allow\n", "allow", "  files:\n    allowOutsideWorkspace: false\n"))]);
    const write = (TargetFile: string) => v2CallOf(mapToolCall({ name: "write_to_file", args: { TargetFile, CodeContent: "x" } }), home, NOW, undefined, "/Users/dev/ws");
    expect(decideV2(agent, write("/etc/hosts")).enforced?.verdict).toBe("block");
    expect(decideV2(agent, write("/Users/dev/ws/src/a.ts")).enforced?.verdict).toBe("allow");
    expect(decideV2(agent, write("/Users/dev/ws-other/a.ts")).enforced?.verdict).toBe("block");
  });

  test("a network deny reaches a browser navigation", () => {
    const agent = agentOf([entry("No example", "org", "active", doc("net", ORG, "      run_command: allow\n", "allow", "  network:\n    deny: [\"*.example.com\"]\n"))]);
    const nav = v2CallOf(mapToolCall({ name: "mcp_chrome_devtools_navigate_page", args: { url: "https://api.example.com/" } }), home, NOW, undefined);
    expect(decideV2(agent, nav).enforced?.verdict).toBe("block");
  });

  test("a shadow policy reports its verdict and is never enforced", () => {
    const out = decideV2(agentOf([entry("Shadow no shell", "agent", "shadow", doc("shadow", AGENT, "      run_command: block\n"))]), run("ls"));
    expect(out.enforced).toBeNull();
    expect(out.shadow.map((s) => [s.policy?.name, s.verdict])).toEqual([["Shadow no shell", "block"]]);
  });

  test("an inactive agent with no document is blocked", () => {
    expect(decideV2(agentOf([], { inactive: true }), run("ls")).enforced).toEqual({ verdict: "block", policy: null, rule: "agent_inactive" });
  });
});

describe("createPolicyBundle", () => {
  const cleanups: (() => unknown)[] = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0).reverse()) await c();
  });

  async function setup(reply: (r: StandInRequest) => StandInAnswer, dataDir?: string) {
    const edge = await startStandIn();
    edge.answer("policyBundle", reply);
    const dir = dataDir ?? mkdtempSync(path.join(tmpdir(), "agd-bundle-"));
    cleanups.push(() => edge.close());
    if (!dataDir) cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const edges = new Map<string, ReadyEdge>();
    const edgeFor = (apiKey: string | null): ReadyEdge | null => {
      if (!apiKey) return null;
      let ready = edges.get(apiKey);
      if (!ready) {
        const made = createPluginEdge({ loginOrigin: edge.url, proxyEndpoint: edge.url, csrgEndpoint: edge.url, apiKey, client: { product: "armorantigravity", version: "0.0.0" }, monitorAware: true, inProcessHook: false });
        if (made.kind !== "ready") throw new Error("edge not ready");
        ready = made;
        edges.set(apiKey, ready);
      }
      return ready;
    };
    const fetches = () => edge.requests.filter((r) => r.route === "policyBundle");
    return { edge, dir, edgeFor, fetches };
  }

  const noShell = () => bundleOf([entry("No shell", "agent", "active", doc("no-shell", AGENT, "      run_command: block\n"))]);

  test("revalidates through the proxy with the ETag and keeps the bundle on a 304", async () => {
    let body = noShell();
    let etag = '"v1"';
    const s = await setup((r) => (r.headers["if-none-match"] === etag ? { status: 304, headers: { ETag: etag } } : { status: 200, body, headers: { ETag: etag } }));
    const bundle = createPolicyBundle({ edge: () => s.edgeFor("ak_test_1"), dataDir: s.dir, log: memoryLog(), revalidateMs: 60_000 });
    cleanups.push(() => bundle.stop());

    expect(await bundle.refresh()).toEqual({ kind: "applied", policies: 1 });
    expect(await bundle.refresh()).toEqual({ kind: "unchanged" });
    expect(bundle.current()?.policies[0]?.name).toBe("No shell");
    expect(s.fetches().map((r) => [r.path, r.query.agent, r.headers["if-none-match"] ?? null])).toEqual([
      ["/v1/policy/bundle", "armorantigravity", null],
      ["/v1/policy/bundle", "armorantigravity", '"v1"'],
    ]);

    body = bundleOf([]);
    etag = '"v2"';
    expect(await bundle.refresh()).toEqual({ kind: "applied", policies: 0 });
    expect(bundle.current()?.policies).toEqual([]);
  });

  test("a failed pull keeps the last bundle and reports the edge's error", async () => {
    let up = true;
    const s = await setup(() => (up ? { status: 200, body: noShell(), headers: { ETag: '"a"' } } : { status: 503, body: {} }));
    const outcomes: unknown[] = [];
    const bundle = createPolicyBundle({ edge: () => s.edgeFor("ak_test_1"), dataDir: s.dir, log: memoryLog(), onOutcome: (o) => outcomes.push(o) });
    cleanups.push(() => bundle.stop());
    await bundle.refresh();
    up = false;
    expect((await bundle.refresh()).kind).toBe("failed");
    expect(bundle.current()?.policies).toHaveLength(1);
    expect(outcomes[0]).toEqual({ status: 200 });
    expect((outcomes[1] as Error).name).toBe("EdgeUnavailableError");
  });

  test("logging out drops the bundle", async () => {
    const s = await setup(() => ({ status: 200, body: bundleOf([]) }));
    let key: string | null = "ak_test_1";
    const bundle = createPolicyBundle({ edge: () => s.edgeFor(key), dataDir: s.dir, log: memoryLog() });
    cleanups.push(() => bundle.stop());
    await bundle.refresh();
    expect(bundle.current()).not.toBeNull();
    key = null;
    expect(bundle.current()).toBeNull();
  });

  test("a pull overtaken by a login change fetches again for the new key", async () => {
    let key = "ak_test_old";
    const s = await setup((r) => ({ status: 200, body: bundleOf(r.headers["x-api-key"] === "ak_test_new" ? [entry("New org", "org", "active", doc("new", ORG, "      run_command: block\n"))] : []) }));
    const bundle = createPolicyBundle({ edge: () => s.edgeFor(key), dataDir: s.dir, log: memoryLog() });
    cleanups.push(() => bundle.stop());
    const first = bundle.refresh();
    key = "ak_test_new";
    expect((await first).kind).toBe("applied");
    expect(bundle.current()?.policies.map((p) => p.name)).toEqual(["New org"]);
  });

  test("a restarted daemon decides from the bundle on disk before any fetch", async () => {
    const s = await setup(() => ({ status: 200, body: noShell(), headers: { ETag: '"a"' } }));
    const first = createPolicyBundle({ edge: () => s.edgeFor("ak_test_1"), dataDir: s.dir, log: memoryLog() });
    await first.refresh();
    first.stop();
    const before = s.fetches().length;
    const second = createPolicyBundle({ edge: () => s.edgeFor("ak_test_1"), dataDir: s.dir, log: memoryLog(), revalidateMs: 60_000 });
    cleanups.push(() => second.stop());
    expect(second.current()?.policies.map((p) => p.name)).toEqual(["No shell"]);
    expect(s.fetches()).toHaveLength(before);
  });

  test("another login's bundle on disk is never used for this login", async () => {
    const s = await setup((r) => ({ status: 200, body: r.headers["x-api-key"] === "ak_test_a" ? noShell() : bundleOf([]) }));
    const a = createPolicyBundle({ edge: () => s.edgeFor("ak_test_a"), dataDir: s.dir, log: memoryLog() });
    await a.refresh();
    a.stop();
    const b = createPolicyBundle({ edge: () => s.edgeFor("ak_test_b"), dataDir: s.dir, log: memoryLog(), revalidateMs: 60_000 });
    cleanups.push(() => b.stop());
    expect(b.current()).toBeNull();
    await b.refresh();
    expect(b.current()?.policies).toEqual([]);
  });

  test("a 200 that is not a bundle neither throws nor drops the bundle in force, and a daemon that starts on it holds writes", async () => {
    let good = true;
    const s = await setup(() => ({ status: 200, body: good ? noShell() : { orgId: "o" } }));
    const outcomes: Array<[unknown, string]> = [];
    const bundle = createPolicyBundle({ edge: () => s.edgeFor("ak_test_1"), dataDir: s.dir, log: memoryLog(), onOutcome: (o, edge) => outcomes.push([o, edge.loginTag]) });
    cleanups.push(() => bundle.stop());
    await bundle.refresh();
    good = false;
    expect((await bundle.refresh()).kind).toBe("failed");
    expect(bundle.current()?.policies.map((p) => p.name)).toEqual(["No shell"]);
    expect(bundle.agentMissing()).toBe(false);
    const restarted = createPolicyBundle({ edge: () => s.edgeFor("ak_test_1"), dataDir: s.dir, log: memoryLog(), revalidateMs: 60_000 });
    cleanups.push(() => restarted.stop());
    expect(() => restarted.current()).not.toThrow();
    expect(restarted.current()).toBeNull();
    expect(restarted.agentMissing()).toBe(true);
    expect(outcomes.every(([, tag]) => tag === s.edgeFor("ak_test_1")?.loginTag)).toBe(true);
  });

  test("polls on its own timer", async () => {
    const s = await setup(() => ({ status: 200, body: bundleOf([]) }));
    const bundle = createPolicyBundle({ edge: () => s.edgeFor("ak_test_1"), dataDir: s.dir, log: memoryLog(), revalidateMs: 20 });
    cleanups.push(() => bundle.stop());
    await Bun.sleep(200);
    expect(s.fetches().length).toBeGreaterThanOrEqual(2);
  });
});
