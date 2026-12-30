import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createSocketServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HookPayload } from "@armorantigravity/protocol";
import { createIntentRuntime, INTENT_DIRECTIVE, OWN_TOOLS, ownToolName } from "@armorantigravity/intent";
import { NO_OUTCOME } from "../src/server.ts";

const runtime = createIntentRuntime({
  login: () => null,
  keeper: () => null,
  mode: () => "enforce",
  policy: () => ({ hash: "h", intentRequired: true, evaluate: () => ({ effect: "permit", ruleId: null, reason: "" }) }),
  audit: () => {},
  log: { info() {}, warn() {}, error() {} },
});

const dir = mkdtempSync(join(tmpdir(), "agd-mcp-"));
const socketPath = join(dir, "agd.sock");
const waits = new Map<string, number>();
let socketServer: Server;
let client: Client;

beforeAll(async () => {
  // Stands in for the daemon's socket loop: routes mcp_outcome lines to the intent runtime.
  socketServer = createSocketServer((socket) => {
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", async (chunk: string) => {
      buffer += chunk;
      const nl = buffer.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(buffer.slice(0, nl));
      waits.set(req.tool, req.waitMs);
      const tool = ownToolName(req.tool);
      const text = tool ? await runtime.mcpOutcome(tool, req.args, Math.min(req.waitMs, 200)) : null;
      socket.end(`${JSON.stringify({ v: 1, id: req.id, text })}\n`);
    });
  });
  await new Promise<void>((r) => socketServer.listen(socketPath, r));
  client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dir, "..", "src", "main.ts")], env: { ...process.env, ARMORANTIGRAVITY_SOCKET: socketPath } }),
  );
});

afterAll(async () => {
  await client.close();
  socketServer.close();
  await runtime.pump.stop();
  rmSync(dir, { recursive: true, force: true });
});

const textOf = (result: Awaited<ReturnType<Client["callTool"]>>) =>
  Array.isArray(result.content) && result.content[0]?.type === "text" ? result.content[0].text : null;

describe("intent MCP server over stdio", () => {
  test("lists the five intent and trust tools with their argument names", async () => {
    const { tools } = await client.listTools();
    expect(Object.fromEntries(tools.map((t) => [t.name, Object.keys(t.inputSchema.properties ?? {}).sort()]))).toEqual({
      register_intent_plan: ["goal", "plan", "reason", "steps"],
      trust_reanchor: ["reason", "updatedPlan"],
      trust_revoke: ["reason"],
      trust_delegate: ["delegateAgentId", "delegateApiKeyId", "subtreePath", "validitySeconds"],
      policy_read: ["tool"],
    });
    expect(tools.map((t) => t.name).sort()).toEqual([...OWN_TOOLS].sort());
  });

  test("returns the outcome the PreToolUse hook produced, though the hook's args carried Antigravity's extra keys", async () => {
    const plan = { goal: "run tests", steps: [{ tool: "run_command", arguments: { CommandLine: "bun test" } }] };
    const hook: HookPayload = {
      event: "PreToolUse",
      conversationId: "conv-mcp",
      workspacePaths: [],
      transcriptPath: "",
      artifactDirectoryPath: "/tmp/agy/artifacts/conv-mcp",
      modelName: "gemini-3.8-flash-high",
      toolCall: { name: "mcp_armoriq_register_intent_plan", args: { ...plan, toolAction: "Registering plan", toolSummary: "Plan" } },
      stepIdx: 2,
    };
    runtime.observe("cli", hook);
    expect(await runtime.ownToolDecision("cli", hook)).toEqual({ decision: "allow" });
    const result = await client.callTool({ name: "register_intent_plan", arguments: plan });
    expect(textOf(result)).toBe("Intent recorded locally: 1 steps. ArmorIQ is not logged in, so calls are monitored, not enforced.");
    expect(runtime.root({ surface: "cli", conversationId: "conv-mcp" })?.plan?.goal).toBe(plan.goal);
  });

  test("a call the hook never saw changes nothing and says so", async () => {
    expect(textOf(await client.callTool({ name: "trust_revoke", arguments: { reason: "no hook" } }))).toBe(NO_OUTCOME);
  });

  test("trust_delegate waits 12 s for the daemon's outcome and every other tool 3 s", async () => {
    expect(textOf(await client.callTool({ name: "trust_delegate", arguments: { subtreePath: "/steps/[0]", delegateAgentId: "child" } }))).toBe(NO_OUTCOME);
    expect(textOf(await client.callTool({ name: "policy_read", arguments: {} }))).toBe(NO_OUTCOME);
    expect([waits.get("trust_delegate"), waits.get("policy_read")]).toEqual([12_000, 3_000]);
  });
});

test("the rules file is the injected directive with always_on frontmatter", () => {
  expect(readFileSync(join(import.meta.dir, "..", "rules", "armoriq.md"), "utf8")).toBe(`---\ntrigger: always_on\n---\n\n${INTENT_DIRECTIVE}\n`);
});
