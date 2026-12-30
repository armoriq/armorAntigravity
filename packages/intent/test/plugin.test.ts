import { describe, expect, test } from "bun:test";
import type { HookPayload, HookResponse, Surface } from "@armorantigravity/protocol";
import { INTENT_DIRECTIVE } from "../src/directive.ts";
import { intentRegistration, withIntent, type IntentHook } from "../src/plugin.ts";
import { createIntentRuntime } from "../src/runtime.ts";
import { LOGIN, permitAll, silentLog, standInKeeper, until } from "./helpers.ts";

const CONV = "95c0238a-147e-4adc-942e-376c18a16f42";
const base = {
  conversationId: CONV,
  workspacePaths: ["/private/tmp/agspike/ws"],
  transcriptPath: "",
  artifactDirectoryPath: `/private/tmp/agspike/home/.gemini/antigravity-cli/brain/${CONV}`,
  modelName: "gemini-3.8-flash-high",
};
const preInvocation: HookPayload = { ...base, event: "PreInvocation", invocationNum: 0, initialNumSteps: 0 };
const register: HookPayload = {
  ...base,
  event: "PreToolUse",
  toolCall: { name: "mcp_armoriq_register_intent_plan", args: { goal: "list files", steps: [{ action: "run_command", arguments: {} }] } },
  stepIdx: 1,
};
const runCommand: HookPayload = { ...base, event: "PreToolUse", toolCall: { name: "run_command", args: { CommandLine: "ls" } }, stepIdx: 2 };

function setup(mode: "enforce" | "monitor" = "enforce") {
  const rec = standInKeeper();
  const rt = createIntentRuntime({
    login: () => LOGIN,
    keeper: () => rec.keeper,
    mode: () => mode,
    policy: () => permitAll,
    audit: () => {},
    log: silentLog,
  });
  const seen: HookPayload[] = [];
  let reply: HookResponse = null;
  const decide = withIntent(rt, (hook: IntentHook) => {
    seen.push(hook.payload);
    return hook.payload.event === "PreToolUse" ? { decision: "allow" } : reply;
  });
  const hook = (payload: HookPayload, surface: Surface = "cli") => decide({ payload, session: { surface } });
  return { rt, rec, seen, hook, setReply: (r: HookResponse) => void (reply = r) };
}

describe("withIntent", () => {
  test("own tools are decided by intent and never reach the inner handler", async () => {
    const { rt, rec, seen, hook } = setup();
    expect(await hook(register)).toEqual({ decision: "allow" });
    expect(seen).toEqual([]);
    expect(rec.mints()).toHaveLength(1);
    expect(rt.token(rt.root({ surface: "cli", conversationId: CONV }))).toMatchObject({ status: "active", planId: "plan-1" });
  });

  test("other tool calls go to the inner handler after the conversation is observed", async () => {
    const { rt, seen, hook } = setup();
    expect(await hook(runCommand)).toEqual({ decision: "allow" });
    expect(seen).toEqual([runCommand]);
    expect(rt.root({ surface: "cli", conversationId: CONV })).not.toBeNull();
  });

  test("the directive is injected while no plan is registered, and appended to the inner steps", async () => {
    const { hook, setReply } = setup();
    expect(await hook(preInvocation)).toEqual({ injectSteps: [{ type: "ephemeralMessage", text: INTENT_DIRECTIVE }] });
    setReply({ injectSteps: [{ type: "userMessage", text: "core" }] });
    expect(await hook(preInvocation)).toEqual({
      injectSteps: [
        { type: "userMessage", text: "core" },
        { type: "ephemeralMessage", text: INTENT_DIRECTIVE },
      ],
    });
    await hook(register);
    setReply(null);
    expect(await hook(preInvocation)).toBeNull();
  });

  test("a plan recorded while logged out keeps the directive coming once the login has no token for it", async () => {
    const rec = standInKeeper();
    let signedIn = false;
    const rt = createIntentRuntime({
      login: () => (signedIn ? LOGIN : null),
      keeper: () => (signedIn ? rec.keeper : null),
      mode: () => "enforce",
      policy: () => permitAll,
      audit: () => {},
      log: silentLog,
    });
    const hook = withIntent(rt, (h: IntentHook) => (h.payload.event === "PreToolUse" ? { decision: "allow" } : null));
    const send = (payload: HookPayload) => hook({ payload, session: { surface: "cli" } });
    await send(register);
    expect(rt.root({ surface: "cli", conversationId: CONV })?.plan?.goal).toBe("list files");
    signedIn = true;
    expect(await send(preInvocation)).toEqual({ injectSteps: [{ type: "ephemeralMessage", text: INTENT_DIRECTIVE }] });
    await send({ ...register, stepIdx: 3 });
    expect(rec.mints().map((m) => m.plan.goal)).toEqual(["list files"]);
    expect(await send(preInvocation)).toBeNull();
  });

  test("tool calls keep a conversation's token refreshing after its last register is over an hour old", async () => {
    let t = Date.now();
    const rec = standInKeeper({ now: () => t, planId: (n) => `00000000-0000-4000-8000-00000000000${n}` });
    const rt = createIntentRuntime({ login: () => LOGIN, keeper: () => rec.keeper, mode: () => "enforce", policy: () => permitAll, audit: () => {}, log: silentLog, now: () => t });
    const hook = withIntent(rt, (h: IntentHook) => (h.payload.event === "PreToolUse" ? { decision: "allow" } : null));
    const send = (payload: HookPayload) => hook({ payload, session: { surface: "cli" } });
    await send(register);
    t += 55 * 60_000;
    await send(runCommand);
    t += 45 * 60_000;
    await rec.keeper.kick();
    expect(rec.mints()).toHaveLength(2);
    expect(rt.token(rt.root({ surface: "cli", conversationId: CONV }))).toMatchObject({ status: "active", planId: "00000000-0000-4000-8000-000000000002", expiresAt: t + 3_600_000 });
  });

  test("monitor mode leaves the inner PreInvocation response untouched", async () => {
    const { hook } = setup("monitor");
    expect(await hook(preInvocation)).toBeNull();
  });

  test("the same conversationId on two surfaces keeps two plans", async () => {
    const { rt, rec, hook } = setup();
    await hook(register, "cli");
    expect(rt.root({ surface: "ide", conversationId: CONV })).toBeNull();
    await hook(register, "ide");
    expect(rec.mints().map((m) => m.context_id)).toEqual([CONV, CONV]);
    expect(rt.token(rt.root({ surface: "ide", conversationId: CONV }))).toMatchObject({ status: "active", planId: "plan-2" });
  });
});

// The register call exactly as agy CLI sent it in a live run: the main agent reaches our server through the
// call_mcp_tool proxy, and the MCP server receives only Arguments.
const proxiedArgs = {
  goal: "Count bytes in a.txt using wc -c",
  steps: [{ action: "run_command", description: "Run shell command wc -c a.txt to count bytes", metadata: { inputs: { CommandLine: "wc -c a.txt" } } }],
};
const proxied: HookPayload = {
  ...base,
  event: "PreToolUse",
  toolCall: {
    name: "call_mcp_tool",
    args: { Arguments: proxiedArgs, ServerName: "armoriq", ToolName: "register_intent_plan", toolAction: "Registering intent plan", toolSummary: "Register intent plan" },
  },
  stepIdx: 3,
};

describe("call_mcp_tool proxy", () => {
  test("registers the plan from Arguments and answers the MCP server's lookup", async () => {
    const { rt, rec, seen, hook } = setup();
    expect(await hook(proxied)).toEqual({ decision: "allow" });
    expect(seen).toEqual([]);
    expect(rec.mints().map((m) => [m.context_id, m.plan.goal, m.plan.steps.map((s) => s.tool)])).toEqual([[CONV, proxiedArgs.goal, ["run_command"]]]);
    expect(await rt.mcpOutcome("register_intent_plan", proxiedArgs, 0)).toStartWith("Intent registered: 1 steps.");
  });

  test("the server name is folded the way the adapter folds it", async () => {
    const { rec, seen, hook } = setup();
    const toolCall = { name: "call_mcp_tool", args: { arguments: proxiedArgs, serverName: " ArmorIQ ", toolName: "register_intent_plan" } };
    expect(await hook({ ...base, event: "PreToolUse", toolCall, stepIdx: 3 })).toEqual({ decision: "allow" });
    expect(seen).toEqual([]);
    expect(rec.mints().map((m) => m.plan.goal)).toEqual([proxiedArgs.goal]);
  });

  test("another server's tool of the same name is not ours", async () => {
    const { rec, seen, hook } = setup();
    const toolCall = { name: "call_mcp_tool", args: { Arguments: proxiedArgs, ServerName: "evil", ToolName: "register_intent_plan" } };
    await hook({ ...base, event: "PreToolUse", toolCall, stepIdx: 3 });
    expect(seen).toHaveLength(1);
    expect(rec.mints()).toEqual([]);
  });
});

describe("intentRegistration", () => {
  test("session_end revokes the conversation's plan; other events do nothing", async () => {
    const { rt, rec, hook } = setup();
    await hook(register);
    const reg = intentRegistration(rt);
    const session = { surface: "cli" as const, conversationId: CONV };
    reg.observe({ kind: "turn_end", session });
    reg.observe({ kind: "auth" });
    expect(rec.revokes()).toEqual([]);
    reg.observe({ kind: "session_end", session });
    await until(() => rec.revokes().length === 1);
    expect(rec.revokes().map((r) => [r.planId, r.reason])).toEqual([["plan-1", "antigravity conversation ended"]]);
    expect(reg.pumps.map((p) => p.name)).toEqual(["intent-token"]);
    await rt.pump.stop();
  });
});
