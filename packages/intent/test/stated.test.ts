import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ANTIGRAVITY_TOOLS, mapToolCall } from "@armorantigravity/adapter";
import { checkCall, type SessionID } from "@armorantigravity/core";
import { checkPlannedCall, planFromStated } from "@armoriq/sdk-dev/plugin";
import { BUILTIN_ARGS, BUILTIN_SERVER, PATH_ARGUMENTS, callScope, parsePlan, pathDrift } from "../src/stated.ts";

type Call = { readonly name: string; readonly args: Record<string, unknown>; readonly file: string };

const REPO = join(import.meta.dir, "..", "..", "..");
const SOURCES = [join(REPO, "spike", "payloads"), join(REPO, "packages", "adapter", "test", "fixtures")];

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return filesUnder(path);
    return /\.jsonl?$/.test(name) ? [path] : [];
  });
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function collect(value: unknown, file: string, out: Call[]): void {
  if (Array.isArray(value)) value.forEach((v) => collect(v, file, out));
  if (typeof value !== "object" || value === null || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  const call = record.toolCall as { name?: unknown; args?: unknown } | undefined;
  if (call && typeof call.name === "string" && typeof call.args === "object" && call.args !== null) {
    out.push({ name: call.name, args: call.args as Record<string, unknown>, file });
  }
  Object.values(record).forEach((v) => collect(v, file, out));
}

function capturedCalls(): Call[] {
  const out: Call[] = [];
  for (const file of SOURCES.flatMap(filesUnder)) {
    const text = readFileSync(file, "utf8");
    const docs = file.endsWith(".jsonl") ? text.split("\n").filter(Boolean).map(parsed) : [parsed(text)];
    docs.forEach((doc) => collect(doc, file, out));
  }
  return out;
}

const CALLS = capturedCalls();

function stepFor(call: Call): Record<string, unknown> {
  const scope = callScope(call.name, call.args);
  if (scope.mcp === BUILTIN_SERVER) return { action: call.name, arguments: Object.fromEntries(Object.entries(scope.arguments).filter(([name]) => PATH_ARGUMENTS.has(name))) };
  if (call.name === "call_mcp_tool") return { mcp: scope.mcp, tool: scope.tool, arguments: scope.arguments };
  return { tool: call.name, arguments: scope.arguments };
}

describe("captured agy calls", () => {
  test("the captures hold every shape the plan has to cover", () => {
    expect(new Set(CALLS.map((c) => c.name))).toEqual(
      new Set([
        "call_mcp_tool",
        "edit_file",
        "invoke_subagent",
        "mcp_chrome_devtools_evaluate_script",
        "mcp_chrome_devtools_list_pages",
        "mcp_chrome_devtools_navigate_page",
        "mcp_chrome_devtools_take_snapshot",
        "read_file",
        "run_command",
        "search_web",
        "send_message",
        "view_file",
        "write_file",
        "write_to_file",
      ]),
    );
  });

  test("a plan stated from each call admits it in the SDK check, and core checkCall agrees", () => {
    const misses = CALLS.flatMap((call) => {
      const r = parsePlan({ goal: `replay ${call.name}`, steps: [stepFor(call)] }, 1, "turn-1");
      if (!r.ok) return [`${call.file} ${call.name}: ${r.error}`];
      const sdk = checkPlannedCall(r.plan.stated, callScope(call.name, call.args));
      const tool = mapToolCall({ name: call.name, args: call.args }).tool;
      const core = checkCall({ ...r.plan, id: "plan-1" }, { sessionId: "s" as SessionID, callId: "c", tool, args: call.args }, 0, ANTIGRAVITY_TOOLS);
      return sdk.admitted && core.inPlan ? [] : [`${call.file} ${call.name}: ${JSON.stringify(sdk)} core=${core.inPlan}`];
    });
    expect(misses).toEqual([]);
  });

  test("BUILTIN_ARGS names every argument a captured built-in call sends", () => {
    const missing = CALLS.filter((c) => callScope(c.name, c.args).mcp === BUILTIN_SERVER).flatMap((c) => {
      const scope = callScope(c.name, c.args);
      return Object.keys(scope.arguments)
        .filter((name) => !(BUILTIN_ARGS[scope.tool] ?? []).includes(name))
        .map((name) => `${scope.tool}.${name}`);
    });
    expect(missing).toEqual([]);
  });

  test("a built-in edit step covers the TargetFile and ReplacementChunks the adapter fixtures send, for both edit tools", () => {
    const r = parsePlan({ goal: "g", steps: [{ tool: "replace_file_content", arguments: { TargetFile: "/Users/dev/src/ws/a.ts" } }] }, 1, "turn-1");
    if (!r.ok) throw new Error(r.error);
    const args = { TargetFile: "/Users/dev/src/ws/a.ts", ReplacementChunks: [] };
    expect(["replace_file_content", "multi_replace_file_content"].map((name) => checkPlannedCall(r.plan.stated, callScope(name, args)))).toEqual([
      { admitted: true, step: 0 },
      { admitted: true, step: 0 },
    ]);
  });

  test("an MCP step names only what it states, so a call with an extra argument is outside the plan", () => {
    const r = parsePlan({ goal: "g", steps: [{ mcp: "github", tool: "create_issue", arguments: { title: "x" } }] }, 1, "turn-1");
    if (!r.ok) throw new Error(r.error);
    expect(checkPlannedCall(r.plan.stated, { mcp: "github", tool: "create_issue", arguments: { title: "y", body: "z" } })).toEqual({
      admitted: false,
      reason: "argument_not_in_plan",
      step: 0,
      argument: "body",
    });
  });
});

describe("naming", () => {
  test("mcp(chrome-devtools/list_pages) and the folded name both state the raw server", () => {
    for (const tool of ["mcp(chrome-devtools/list_pages)", "mcp_chrome_devtools_list_pages"]) {
      const r = parsePlan({ goal: "g", steps: [{ tool, arguments: {} }] }, 1, "turn-1", new Set(["chrome-devtools"]));
      if (!r.ok) throw new Error(r.error);
      expect(r.plan.stated.steps.map((s) => ({ mcp: s.mcp, tool: s.tool }))).toEqual([{ mcp: "chrome-devtools", tool: "list_pages" }]);
      expect(r.plan.steps).toEqual([{ action: tool, tool: "mcp_chrome_devtools_list_pages" }]);
    }
  });

  test("a folded name whose server is unknown is refused", () => {
    expect(parsePlan({ goal: "g", steps: [{ tool: "mcp_github_create_issue", arguments: {} }] }, 1, "turn-1", new Set(["chrome-devtools"]))).toEqual({
      ok: false,
      error:
        'Step 1 (mcp_github_create_issue): ArmorIQ does not know which MCP server this name belongs to; name the server in mcp, as {"mcp": "<server>", "tool": "<tool>", "arguments": {...}}.',
    });
  });

  test("a folded name under the built-in server is resolved like one without mcp", () => {
    const step = { mcp: BUILTIN_SERVER, tool: "mcp_github_create_issue", arguments: {} };
    expect(parsePlan({ goal: "g", steps: [step] }, 1, "turn-1", new Set(["chrome-devtools"]))).toEqual({
      ok: false,
      error:
        'Step 1 (mcp_github_create_issue): ArmorIQ does not know which MCP server this name belongs to; name the server in mcp, as {"mcp": "<server>", "tool": "<tool>", "arguments": {...}}.',
    });
    const r = parsePlan({ goal: "g", steps: [step] }, 1, "turn-1", new Set(["github"]));
    expect(r.ok && r.plan.stated.steps.map((s) => [s.mcp, s.tool])).toEqual([["github", "create_issue"]]);
  });

  test("a folded tool under its own server in mcp states the bare tool, so a real call_mcp_tool is admitted", () => {
    const call = { name: "call_mcp_tool", args: { ServerName: "github", ToolName: "create_issue", Arguments: { title: "x" } } };
    for (const tool of [
      "mcp_github_create_issue",
      "mcp__github__create_issue",
      "mcp(github/create_issue)",
      "MCP_github_create_issue",
      "Mcp__github__create_issue",
      "MCP(github/create_issue)",
      "create_issue",
    ]) {
      const r = parsePlan({ goal: "g", steps: [{ mcp: "github", tool, arguments: { title: "x" } }] }, 1, "turn-1");
      if (!r.ok) throw new Error(r.error);
      expect(r.plan.stated.steps.map((s) => [s.mcp, s.tool])).toEqual([["github", "create_issue"]]);
      expect(r.plan.steps.map((s) => s.tool)).toEqual(["mcp_github_create_issue"]);
      const mapped = mapToolCall({ name: call.name, args: call.args }).tool;
      const core = checkCall({ ...r.plan, id: "plan-1" }, { sessionId: "s" as SessionID, callId: "c", tool: mapped, args: call.args }, 0, ANTIGRAVITY_TOOLS);
      expect(core.inPlan).toBe(true);
      expect(checkPlannedCall(r.plan.stated, callScope(call.name, call.args))).toEqual({ admitted: true, step: 0 });
    }
  });

  test("an upper-case folded name without mcp resolves like the lower-case one", () => {
    for (const tool of ["MCP_github_create_issue", "Mcp__github__create_issue"]) {
      const r = parsePlan({ goal: "g", steps: [{ tool, arguments: {} }] }, 1, "turn-1", new Set(["github"]));
      expect(r.ok && r.plan.stated.steps.map((s) => [s.mcp, s.tool])).toEqual([["github", "create_issue"]]);
    }
    expect(parsePlan({ goal: "g", steps: [{ tool: "MCP_github_create_issue", arguments: {} }] }, 1, "turn-1", new Set(["chrome-devtools"])).ok).toBe(false);
  });

  test("the same folded name resolves once the server is known", () => {
    const r = parsePlan({ goal: "g", steps: [{ tool: "mcp_github_create_issue", arguments: {} }] }, 1, "turn-1", new Set(["github"]));
    expect(r.ok && r.plan.stated.steps.map((s) => [s.mcp, s.tool])).toEqual([["github", "create_issue"]]);
  });
});

describe("arguments", () => {
  test("a file path left open is refused with the SDK's text, and a null path with ours", () => {
    const r = parsePlan(
      {
        goal: "g",
        steps: [
          { mcp: "fs", tool: "read", arguments: { file_path: { free: null } } },
          { mcp: "fs", tool: "list", arguments: { path: null } },
        ],
      },
      1,
      "turn-1",
    );
    expect(r).toEqual({
      ok: false,
      error: ['Step 2 (list): "path" is a file path and must be its exact value, a non-empty string.', 'Step 1 (read): "file_path" is a file path and must be its exact value.'].join("\n"),
    });
  });

  test("an exact file path is signed as lit and every other argument as free", () => {
    const r = parsePlan({ goal: "g", steps: [{ mcp: "fs", tool: "write", arguments: { path: "/w/a.txt", content: "hello", mode: { lit: "0644" } } }] }, 1, "turn-1");
    if (!r.ok) throw new Error(r.error);
    expect(JSON.parse(JSON.stringify(r.plan.stated.steps))).toEqual([{ mcp: "fs", tool: "write", arguments: { path: { lit: "/w/a.txt" }, content: { free: null }, mode: { free: null } } }]);
    expect(r.plan.steps).toEqual([{ action: "write", tool: "mcp_fs_write", params: { path: "/w/a.txt", content: "hello", mode: "0644" } }]);
  });

  test("Antigravity's TargetFile, Path and AbsolutePath are file paths, sent as their exact value", () => {
    const r = parsePlan(
      {
        goal: "g",
        steps: [
          { tool: "write_to_file", arguments: { TargetFile: "/w/a.ts", CodeContent: "x" } },
          { tool: "view_file", arguments: { AbsolutePath: "/w/b.ts" } },
          { mcp: "fs", tool: "list", arguments: { Path: "/w" } },
        ],
      },
      1,
      "turn-1",
    );
    if (!r.ok) throw new Error(r.error);
    const stated = JSON.parse(JSON.stringify(r.plan.stated.steps)) as { arguments: Record<string, unknown> }[];
    expect(stated.map((s) => s.arguments.TargetFile ?? s.arguments.AbsolutePath ?? s.arguments.Path)).toEqual([{ lit: "/w/a.ts" }, { lit: "/w/b.ts" }, { lit: "/w" }]);
  });

  test("an Antigravity path left open, empty or not a string is a registration problem", () => {
    const r = parsePlan(
      {
        goal: "g",
        steps: [
          { tool: "write_to_file", arguments: { TargetFile: { free: null } } },
          { tool: "replace_file_content", arguments: { TargetFile: "" } },
          { tool: "view_file", arguments: { AbsolutePath: 3 } },
          { tool: "write_to_file", arguments: { Path: { deferred: "step 1" } } },
        ],
      },
      1,
      "turn-1",
    );
    expect(r).toEqual({
      ok: false,
      error: [
        'Step 1 (write_to_file): "TargetFile" is a file path and must be its exact value, a non-empty string.',
        'Step 2 (replace_file_content): "TargetFile" is a file path and must be its exact value, a non-empty string.',
        'Step 3 (view_file): "AbsolutePath" is a file path and must be its exact value, a non-empty string.',
        'Step 4 (write_to_file): "Path" is a file path and must be its exact value, a non-empty string.',
      ].join("\n"),
    });
  });

  test("a built-in step that leaves its path out does not pad it, so a call that sends one is outside the plan", () => {
    const r = parsePlan({ goal: "g", steps: [{ tool: "replace_file_content", arguments: {} }] }, 1, "turn-1");
    if (!r.ok) throw new Error(r.error);
    expect(Object.keys(r.plan.stated.steps[0]?.arguments ?? {}).sort()).toEqual(["ReplacementChunks", "Replacement", "Target"].sort());
    expect(checkPlannedCall(r.plan.stated, callScope("replace_file_content", { TargetFile: "/w/a.ts", ReplacementChunks: [] }))).toEqual({
      admitted: false,
      reason: "argument_not_in_plan",
      step: 0,
      argument: "TargetFile",
    });
    expect(checkPlannedCall(r.plan.stated, callScope("replace_file_content", { ReplacementChunks: [] }))).toEqual({ admitted: true, step: 0 });
  });

  test("a step without arguments gets the SDK's problem text", () => {
    expect(parsePlan({ goal: "g", steps: [{ tool: "run_command" }] }, 1, "turn-1")).toEqual({
      ok: false,
      error:
        'Step 1 (run_command) states no arguments. Give each argument its value, or say it is open: {"free": null} for text you will write, {"deferred": "step 1"} for a value an earlier step returns. Use {} only for a tool that takes none.',
    });
  });
});

describe("one target path per built-in step", () => {
  test("a built-in step that states two different paths is refused, and the same path under two names registers", () => {
    const two = parsePlan({ goal: "g", steps: [{ tool: "write_to_file", arguments: { TargetFile: "/w/x.txt", Path: "/w/e.txt" } }] }, 1, "turn-1");
    expect(two).toEqual({
      ok: false,
      error: 'Step 1 (write_to_file): states two different file paths (TargetFile "/w/x.txt", Path "/w/e.txt"). A write_to_file call has one target path; state it once.',
    });
    expect(parsePlan({ goal: "g", steps: [{ tool: "write_to_file", arguments: { TargetFile: "/w/x.txt", Path: "/w/x.txt" } }] }, 1, "turn-1")).toMatchObject({ ok: true });
  });

  test("an MCP step may state two different paths", () => {
    expect(parsePlan({ goal: "g", steps: [{ mcp: "fs", tool: "copy", arguments: { path: "/w/a.txt", file_path: "/w/b.txt" } }] }, 1, "turn-1")).toMatchObject({ ok: true });
  });
});

describe("call_mcp_tool Arguments sent as a JSON string", () => {
  const planned = "/private/tmp/agspike/ws/a.txt";
  const echo = (Arguments: unknown) => callScope("call_mcp_tool", { ServerName: "agspike-global", ToolName: "echo", Arguments });

  test("a string that parses as an object is read as that object, for the core and for the stated plan", () => {
    const r = parsePlan({ goal: "g", steps: [{ mcp: "agspike-global", tool: "echo", arguments: { path: planned } }] }, 1, "turn-1");
    if (!r.ok) throw new Error(r.error);
    expect(echo(JSON.stringify({ path: "/etc/passwd" }))).toEqual({ mcp: "agspike-global", tool: "echo", arguments: { path: "/etc/passwd" } });
    expect(mapToolCall({ name: "call_mcp_tool", args: { ServerName: "agspike-global", ToolName: "echo", Arguments: JSON.stringify({ path: planned }) } }).args).toEqual({ path: planned });
    expect(checkPlannedCall(r.plan.stated, echo(JSON.stringify({ path: planned })))).toEqual({ admitted: true, step: 0 });
    expect(checkPlannedCall(r.plan.stated, echo(JSON.stringify({ path: "/etc/passwd" })))).toEqual({ admitted: false, reason: "argument_mismatch", step: 0, argument: "path" });
  });

  test("a string that does not parse as an object is read as no arguments", () => {
    expect(echo("{not json").arguments).toEqual({});
    expect(echo('["/etc/passwd"]').arguments).toEqual({});
    expect(echo('"/etc/passwd"').arguments).toEqual({});
  });
});

describe("pathDrift on a built-in step", () => {
  test("a step built with two different paths still denies a third, whatever the argument names sort to", () => {
    const built = planFromStated("g", [{ mcp: BUILTIN_SERVER, tool: "write_to_file", arguments: { TargetFile: { lit: "/w/x.txt" }, Path: { lit: "/w/e.txt" } } }]);
    if (!built.ok) throw new Error(built.problems.join("\n"));
    const drift = (args: Record<string, unknown>) => pathDrift(built.plan, callScope("write_to_file", args), 0);
    expect(drift({ TargetFile: "/w/evil.txt" })).toContain('write_to_file TargetFile "/w/evil.txt" is not one of the plan\'s exact paths for write_to_file: "/w/x.txt", "/w/e.txt".');
    expect(drift({ Path: "/w/evil.txt" })).toContain('write_to_file Path "/w/evil.txt" is not one of the plan\'s exact paths');
    expect(drift({ TargetFile: "/w/x.txt" })).toBeNull();
    expect(drift({ CodeContent: "no path" })).toBeNull();
  });
});
