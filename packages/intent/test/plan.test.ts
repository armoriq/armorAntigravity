import { describe, expect, test } from "bun:test";
import { checkCall, planToolName } from "../src/plan.ts";
import { parsePlan } from "../src/stated.ts";

describe("parsePlan", () => {
  test("maps Claude and OpenCode names to Antigravity tools and hashes the stated plan", () => {
    const r = parsePlan(
      { goal: "fix the build", steps: [{ action: "Bash", arguments: {} }, { tool: "write_to_file", metadata: { inputs: { TargetFile: "a.ts" } } }] },
      1,
      "turn-3",
    );
    expect(r.ok && { hash: r.plan.hash, steps: r.plan.steps, revision: r.plan.revision, registeredInMessage: r.plan.registeredInMessage }).toEqual({
      hash: "4bb3bc54a0c59ca29a734e6a6751959e6c3424236c43587e28936e5b59be252e",
      steps: [
        { action: "Bash", tool: "run_command" },
        { action: "write_to_file", tool: "write_to_file", params: { TargetFile: "a.ts" } },
      ],
      revision: 1,
      registeredInMessage: "turn-3",
    });
    const free = { free: null };
    expect(r.ok && JSON.parse(JSON.stringify(r.plan.stated))).toEqual({
      version: "2",
      goal: "fix the build",
      steps: [
        { tool: "run_command", mcp: "antigravity", arguments: { CommandLine: free, Cwd: free, IsDaemon: free, RunPersistent: free, WaitMsBeforeAsync: free } },
        { tool: "write_to_file", mcp: "antigravity", arguments: { TargetFile: { lit: "a.ts" }, CodeContent: free, Content: free, Description: free, Overwrite: free } },
      ],
    });
  });

  test("accepts the plan wrapped in `plan` and steps as a JSON string", () => {
    const r = parsePlan({ plan: JSON.stringify({ goal: "g", steps: '[{"action":"edit","arguments":{}}]' }) }, 1, "turn-0");
    expect(r.ok && r.plan.steps).toEqual([{ action: "edit", tool: "replace_file_content" }]);
  });

  test("rejects a plan with no steps or a step with no tool", () => {
    expect(parsePlan({ goal: "g", steps: [] }, 1, "turn-0")).toEqual({
      ok: false,
      error: "steps: a non-empty array of {tool, mcp?, arguments} is required",
    });
    expect(parsePlan({ goal: "g", steps: [{ description: "x" }] }, 1, "turn-0")).toEqual({
      ok: false,
      error: "steps[0].tool is required (a tool name such as run_command or write_to_file)",
    });
  });
});

describe("planToolName", () => {
  test("normalizes MCP spellings to the hook's mcp_<server>_<tool>", () => {
    expect(planToolName("mcp__chrome-devtools__list_pages")).toBe("mcp_chrome_devtools_list_pages");
    expect(planToolName("mcp(chrome-devtools/list_pages)")).toBe("mcp_chrome_devtools_list_pages");
    expect(planToolName("run_command")).toBe("run_command");
    expect(planToolName("multi_replace_file_content")).toBe("replace_file_content");
  });
});

describe("agy 1.4 file tool names", () => {
  test.each([
    ["read_file", "view_file"],
    ["write_file", "write_to_file"],
    ["edit_file", "replace_file_content"],
  ])("a plan step %s means %s", (name, tool) => {
    expect(planToolName(name)).toBe(tool);
  });
});

describe("checkCall", () => {
  const steps = [
    { action: "run_command", tool: "run_command", params: { CommandLine: "npm test" } },
    { action: "edit", tool: "replace_file_content" },
  ];

  test("a tool outside the plan is not in plan", () => {
    expect(checkCall(steps, "write_to_file", {}, 0)).toEqual({ inPlan: false });
  });

  test("params are advisory: a mismatch still matches, flagged", () => {
    expect(checkCall(steps, "run_command", { CommandLine: "rm -rf /" }, 0)).toEqual({ inPlan: true, stepIndex: 0, paramMismatch: true });
    expect(checkCall(steps, "run_command", { CommandLine: "npm test", Cwd: "/r" }, 0)).toEqual({ inPlan: true, stepIndex: 0, paramMismatch: false });
  });

  test("the two replace tools count as one", () => {
    expect(checkCall(steps, "multi_replace_file_content", {}, 0)).toEqual({ inPlan: true, stepIndex: 1, paramMismatch: false });
  });
});
