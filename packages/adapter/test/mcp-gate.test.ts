import { ROUTES } from "@armoriq/sdk-dev/plugin";
import { afterEach, describe, expect, test } from "bun:test";
import { createMcpGate, parseServerList } from "../src/mcp-gate.ts";
import { stubBackend } from "./support/backend.ts";
import { standInFor, type StandInAnswer } from "./support/edge.ts";
import { memoryLog } from "./support/log.ts";

const stops: (() => unknown)[] = [];
afterEach(() => stops.splice(0).forEach((s) => s()));

const until = async (check: () => boolean) => {
  const end = Date.now() + 1000;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
};

describe("parseServerList", () => {
  test("the proxy's /v1/mcp/servers rows are approved", () => {
    expect(parseServerList({ success: true, data: [{ mcpId: "m1", name: "github", url: "https://mcp.github.com" }] })).toEqual([{ name: "github", status: "approved" }]);
  });
  test("armorClaude shapes with explicit statuses", () => {
    expect(parseServerList({ servers: [{ mcpName: "linear", status: "denied" }, { mcpName: "x", status: "weird" }] })).toEqual([
      { name: "linear", status: "denied" },
      { name: "x", status: "approved" },
    ]);
    expect(parseServerList([{ mcpName: "a", status: "pending" }])).toEqual([{ name: "a", status: "pending" }]);
  });
  test("junk yields nothing", () => {
    expect(parseServerList(null)).toEqual([]);
    expect(parseServerList({ data: [null, 3, { name: "" }] })).toEqual([]);
  });
});

describe("createMcpGate", () => {
  test("an unknown server is unapproved and registered once, in the background, as armorClaude does", async () => {
    const backend = stubBackend({});
    stops.push(backend.stop);
    const gate = createMcpGate({ access: () => ({ login: backend.login, client: "armorantigravity/0.1.0" }), listServers: () => null, log: memoryLog(), ownServer: "armoriq" });
    expect(gate.check("github")).toEqual({ kind: "unapproved", firstSeen: true });
    expect(gate.check("github")).toEqual({ kind: "unapproved", firstSeen: false });
    await until(() => backend.seen.length === 1);
    expect(backend.seen[0]).toMatchObject({ method: "POST", path: "/mcp/auto-register", body: { mcpName: "github", source: "armorantigravity-autodetect" } });
    expect(backend.seen[0]?.headers.get("x-armoriq-client")).toBe("armorantigravity/0.1.0");
  });

  test("own server is always approved and never registered", () => {
    const gate = createMcpGate({ access: () => null, listServers: () => null, log: memoryLog(), ownServer: "armoriq" });
    expect(gate.check("armoriq")).toEqual({ kind: "approved" });
    expect(gate.check("armoriq_armoriq")).toEqual({ kind: "approved" });
    expect(gate.statuses().size).toBe(0);
  });

  test("approve and deny are local decisions reported through onChange", () => {
    const changes: string[] = [];
    const gate = createMcpGate({ access: () => null, listServers: () => null, log: memoryLog(), ownServer: "armoriq", onChange: (s, st) => changes.push(`${s}:${st}`) });
    gate.approve("github");
    gate.deny("evil");
    expect(gate.check("github")).toEqual({ kind: "approved" });
    expect(gate.check("evil")).toEqual({ kind: "denied" });
    expect(changes).toEqual(["github:approved", "evil:denied"]);
  });

  const proxy = async (reply: () => StandInAnswer) => {
    const edge = await standInFor("mcpServers", reply);
    stops.push(() => edge.close());
    const ready = edge.edgeFor("ak_test_0123456789");
    const listServers = () => ready?.request(ROUTES.mcpServers, "background") ?? null;
    return { edge, listServers };
  };

  test("sync reads the org's servers from the proxy through the SDK edge, and keeps local denies", async () => {
    const { edge, listServers } = await proxy(() => ({
      status: 200,
      body: { success: true, data: [{ mcpId: "m1", name: "github", url: "https://mcp.github.com" }, { mcpId: "m2", name: "evil", url: "https://evil.example" }] },
    }));
    const gate = createMcpGate({ access: () => null, listServers, log: memoryLog(), ownServer: "armoriq", initial: new Map([["evil", "denied"]]) });
    expect(await gate.sync()).toEqual({ kind: "synced", servers: 2 });
    expect(gate.check("github")).toEqual({ kind: "approved" });
    expect(gate.check("evil")).toEqual({ kind: "denied" });
    expect(gate.check("linear")).toEqual({ kind: "unapproved", firstSeen: true });
    const req = edge.hits()[0];
    expect([req?.method, req?.path, req?.headers["x-api-key"], req?.headers["x-armoriq-client"]]).toEqual(["GET", "/v1/mcp/servers", "ak_test_0123456789", "armorantigravity/0.1.0"]);
    expect(edge.requests.map((r) => r.path)).toEqual(["/v1/mcp/servers"]);
  });

  test("a proxy that refuses or does not know the route leaves statuses alone", async () => {
    const cases: [StandInAnswer, (url: string) => string][] = [
      [{ status: 404, body: { message: "Cannot GET /v1/mcp/servers", statusCode: 404 } }, () => "HTTP 404"],
      [{ status: 401, body: { message: "Invalid access token" } }, (url) => `ArmorIQ proxy at ${url}/v1/mcp/servers is unavailable: HTTP 401`],
    ];
    for (const [answer, reason] of cases) {
      const { edge, listServers } = await proxy(() => answer);
      const gate = createMcpGate({ access: () => null, listServers, log: memoryLog(), ownServer: "armoriq", initial: new Map([["github", "approved"]]) });
      expect(await gate.sync()).toEqual({ kind: "failed", reason: reason(edge.url) });
      expect(gate.check("github")).toEqual({ kind: "approved" });
      expect(gate.statuses().size).toBe(1);
    }
  });

  test("signed out, sync sends nothing", async () => {
    const out = createMcpGate({ access: () => null, listServers: () => null, log: memoryLog(), ownServer: "armoriq" });
    expect(await out.sync()).toEqual({ kind: "skipped", reason: "not logged in" });
  });
});
