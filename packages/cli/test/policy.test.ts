import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ANTIGRAVITY_TOOLS, compileAntigravityPolicy, segmentedPolicy } from "@armorantigravity/adapter";
import { canonicalPolicyHash, normalizePolicyIr } from "@armorantigravity/core";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DialogAnswer } from "../src/dialog.ts";
import { parsePolicyArgs, runPolicyCommand, type PolicyContext } from "../src/policy.ts";

let dataDir: string;
const NOW = Date.parse("2026-12-30T10:00:00.000Z");
let shown: string[] = [];
const answering = (answer: DialogAnswer) => (text: string) => (shown.push(text), answer);
const human: Omit<PolicyContext, "dataDir"> = { interactive: true, now: NOW, dialog: answering("apply"), env: {} };
const agent: Omit<PolicyContext, "dataDir"> = { interactive: false, now: NOW, dialog: answering("apply"), env: {} };
const run = (line: string, who = human) => runPolicyCommand(parsePolicyArgs(line.split(" ").filter(Boolean)), { dataDir, ...who });
const policyFile = () => path.join(dataDir, "policy.json");
const pendingFile = () => path.join(dataDir, "policy-pending.json");
const proposalId = (output: string) => /pol_[0-9a-f]{8}/.exec(output)?.[0] ?? "";
const enforced = (tool: string) => {
  const compiled = compileAntigravityPolicy(JSON.parse(readFileSync(policyFile(), "utf8")));
  if (!compiled.ok) throw new Error(compiled.error);
  return compiled.policy.evaluate({ sessionId: "s" as never, callId: "1", tool, args: {} }).effect;
};

const shellEffect = (command: string) => {
  const compiled = compileAntigravityPolicy(JSON.parse(readFileSync(policyFile(), "utf8")));
  if (!compiled.ok) throw new Error(compiled.error);
  const policy = segmentedPolicy(compiled.policy, { isShell: (c) => c.tool === "run_command", home: "/Users/dev" });
  return policy.evaluate({ sessionId: "s" as never, callId: "1", tool: "run_command", args: { command, CommandLine: command } }).effect;
};
const apply = (line: string) => run(`confirm ${proposalId(run(line).output)}`);

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "agy-policy-"));
  shown = [];
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

describe("parsePolicyArgs", () => {
  test.each([
    [[], { cmd: "help" }],
    [["list"], { cmd: "list" }],
    [["add", "deny", "run_command"], { cmd: "add", rules: [{ effect: "forbid", tool: "run_command" }] }],
    [
      ["add", "deny", "run_command,", "write_to_file", "hold", "search_web", "and", "view_file"],
      {
        cmd: "add",
        rules: [
          { effect: "forbid", tool: "run_command" },
          { effect: "forbid", tool: "write_to_file" },
          { effect: "require_approval", tool: "search_web" },
          { effect: "require_approval", tool: "view_file" },
        ],
      },
    ],
    [["remove", "policy2"], { cmd: "remove", id: "policy2" }],
    [["default", "hold"], { cmd: "default", decision: "hold" }],
    [["default", "block"], { cmd: "default", decision: "deny" }],
    [["template", "lockdown"], { cmd: "template", name: "lockdown" }],
    [["confirm"], { cmd: "confirm", id: null }],
    [["cancel", "pol_1"], { cmd: "cancel", id: "pol_1" }],
  ])("%j", (args, expected) => {
    expect(parsePolicyArgs(args)).toEqual(expected as never);
  });

  test.each([[["add", "run_command"]], [["add"]], [["default", "maybe"]], [["remove"]], [["frobnicate"]]])("%j is a usage error", (args) => {
    expect(parsePolicyArgs(args).cmd).toBe("error");
  });
});

describe("staging and confirm", () => {
  test("add only stages; confirm writes a policy.json the daemon compiles and enforces", () => {
    const staged = run("add deny run_command", agent);
    expect(staged.code).toBe(0);
    expect(staged.output).toContain("+ policy1: deny run_command");
    expect(staged.output).toContain(`policy confirm ${proposalId(staged.output)}`);
    expect(existsSync(policyFile())).toBe(false);

    expect(run(`confirm ${proposalId(staged.output)}`).output).toContain("Policy updated to v1: add deny run_command");
    expect(existsSync(pendingFile())).toBe(false);
    const written = JSON.parse(readFileSync(policyFile(), "utf8"));
    expect(written).toMatchObject({ version: 1, policy: { schemaVersion: "armor.policy.v1", defaults: { decision: "allow" } } });
    expect(written.policy.statements.map((s: { id: string }) => s.id)).toEqual(["allow-all", "policy1"]);
    expect(statSync(policyFile()).mode & 0o777).toBe(0o600);
    expect(enforced("run_command")).toBe("forbid");
    expect(enforced("view_file")).toBe("permit");
    expect(run("list").output).toBe("Policy v1. Tools no rule matches: allow\n  allow-all: allow *\n  policy1: deny run_command");
  });

  test("confirm writes only after Apply, and the dialog shows the full diff and who staged it", () => {
    run(`confirm ${proposalId(run("add deny run_command, hold search_web").output)}`);
    const id = proposalId(run("remove policy1", agent).output);
    const before = readFileSync(policyFile(), "utf8");
    for (const [answer, reason] of [["cancel", "cancelled or closed"], ["unavailable", "Tools dashboard"]] as const) {
      const result = run(`confirm ${id}`, { ...agent, dialog: answering(answer) });
      expect(result.code).toBe(1);
      expect(result.output).toContain(reason);
      expect(readFileSync(policyFile(), "utf8")).toBe(before);
      expect(existsSync(pendingFile())).toBe(true);
    }
    const thrown = run(`confirm ${id}`, { ...agent, dialog: () => { throw new Error("osascript died"); } });
    expect(thrown.output).toContain("cancelled or closed");
    expect(readFileSync(policyFile(), "utf8")).toBe(before);

    expect(shown.at(-1)).toContain(`Proposal ${id}: remove policy1`);
    expect(shown.at(-1)).toContain("Staged by: an agent or script (no terminal)");
    expect(shown.at(-1)).toContain("Changes from the current policy v1 to v2:\n- policy1: deny run_command");
    expect(run(`confirm ${id}`, agent).output).toContain("Policy updated to v2: remove policy1");
    expect(enforced("run_command")).toBe("permit");
    expect(enforced("search_web")).toBe("require_approval");
  });

  test("the dialog shows conditions a hand-written proposal adds, and Apply writes what was shown", () => {
    const id = proposalId(run("add allow run_command").output);
    const pending = JSON.parse(readFileSync(pendingFile(), "utf8"));
    pending.proposed.statements[1].conditions = [{ field: "bash.program", op: "eq", value: "rm" }];
    pending.proposalHash = canonicalPolicyHash(normalizePolicyIr(pending.proposed, ANTIGRAVITY_TOOLS.native));
    writeFileSync(pendingFile(), JSON.stringify(pending));
    let swapped = false;
    const result = run(`confirm ${id}`, {
      ...human,
      dialog: (text) => {
        shown.push(text);
        writeFileSync(pendingFile(), JSON.stringify({ ...pending, proposed: { ...pending.proposed, statements: [] } }));
        swapped = true;
        return "apply";
      },
    });
    expect(swapped).toBe(true);
    expect(result.code).toBe(0);
    expect(shown[0]).toContain('+ policy1: allow run_command when [{"field":"bash.program","op":"eq","value":"rm"}]');
    expect(JSON.parse(readFileSync(policyFile(), "utf8")).policy.statements[1].conditions).toEqual(pending.proposed.statements[1].conditions);
  });

  test("Apply is refused when policy.json changed while the dialog was open", () => {
    const id = proposalId(run("add deny run_command").output);
    const result = run(`confirm ${id}`, {
      ...human,
      dialog: () => {
        writeFileSync(policyFile(), JSON.stringify({ schemaVersion: "armor.policy.v1", defaults: { decision: "deny" }, statements: [] }));
        return "apply";
      },
    });
    expect(result.output).toBe("Not applied: policy.json changed while the dialog was open. Stage the change again.");
    expect(JSON.parse(readFileSync(policyFile(), "utf8")).defaults.decision).toBe("deny");
  });

  test("remove, default and template build on the current file", () => {
    run(`confirm ${proposalId(run("add deny run_command, hold search_web").output)}`);
    run(`confirm ${proposalId(run("remove policy1").output)}`);
    expect(enforced("run_command")).toBe("permit");
    expect(enforced("search_web")).toBe("require_approval");

    const def = run("default deny");
    expect(def.output).toContain("- allow-all: allow *");
    expect(def.output).toContain("unmatched tools: allow -> deny");
    run(`confirm ${proposalId(def.output)}`);
    expect(enforced("view_file")).toBe("forbid");

    run(`confirm ${proposalId(run("template strict-read-only").output)}`);
    expect(enforced("view_file")).toBe("permit");
    expect(enforced("write_to_file")).toBe("forbid");
    expect(JSON.parse(readFileSync(policyFile(), "utf8")).version).toBe(4);

    run(`confirm ${proposalId(run("reset").output)}`);
    expect(enforced("write_to_file")).toBe("permit");
  });

  test("intentRequired in an existing file is kept", () => {
    writeFileSync(policyFile(), JSON.stringify({ schemaVersion: "armor.policy.v1", intentRequired: false, defaults: { decision: "allow" }, statements: [] }));
    run(`confirm ${proposalId(run("add hold run_command").output)}`);
    const written = JSON.parse(readFileSync(policyFile(), "utf8"));
    expect(written).toMatchObject({ version: 1, intentRequired: false });
    const compiled = compileAntigravityPolicy(written);
    expect(compiled.ok && compiled.policy.intentRequired).toBe(false);
  });

  test("a proposal goes stale when policy.json changes, and when it expires", () => {
    const id = proposalId(run("add deny run_command").output);
    writeFileSync(policyFile(), JSON.stringify({ schemaVersion: "armor.policy.v1", defaults: { decision: "deny" }, statements: [] }));
    expect(run(`confirm ${id}`).output).toBe(`Proposal ${id} is out of date: policy.json changed after it was staged. Stage the change again.`);
    expect(existsSync(pendingFile())).toBe(false);

    const later = proposalId(run("add deny run_command").output);
    expect(run(`confirm ${later}`, { ...human, now: NOW + 31 * 60_000 }).output).toBe(`Proposal ${later} expired. Stage the change again.`);
    expect(JSON.parse(readFileSync(policyFile(), "utf8")).defaults.decision).toBe("deny");
  });

  test("a tampered proposal fails its integrity check", () => {
    const id = proposalId(run("add deny run_command").output);
    const pending = JSON.parse(readFileSync(pendingFile(), "utf8"));
    pending.proposed.statements[1].effect = "permit";
    writeFileSync(pendingFile(), JSON.stringify(pending));
    expect(run(`confirm ${id}`).output).toBe(`Proposal ${id} failed its integrity check. Stage the change again.`);
    expect(existsSync(policyFile())).toBe(false);
  });

  test("a proposal staged from the terminal is replaced only through the dialog, and cancel discards it", () => {
    const id = proposalId(run("add deny run_command").output);
    expect(run("add allow run_command", { ...agent, dialog: answering("cancel") }).output).toBe(`Not changed: the dialog was cancelled or closed. ${id} is still staged.`);
    expect(run(`confirm pol_00000000`).output).toBe(`The staged proposal is ${id}, not pol_00000000.`);
    expect(run(`cancel ${id}`).output).toBe(`Discarded proposal ${id}.`);
    expect(run("confirm").output).toStartWith("No staged policy change to confirm.");
  });

  test("a policy.json that does not compile is reported, not overwritten", () => {
    writeFileSync(policyFile(), "{ nope");
    const result = run("add deny run_command");
    expect(result.code).toBe(1);
    expect(result.output).toContain("is not valid JSON");
    expect(readFileSync(policyFile(), "utf8")).toBe("{ nope");
  });

  test("a tool name outside letters, digits and _ . * : - is refused", () => {
    for (const name of ["run_command\n+ policy9: allow *", "run\u0441ommand", "a b"]) {
      const result = runPolicyCommand(parsePolicyArgs(["add", "deny", name]), { dataDir, ...human });
      expect(result.code).toBe(2);
      expect(result.output).toContain("is not a tool name");
      expect(result.output).not.toContain("\n");
    }
    expect(existsSync(pendingFile())).toBe(false);
    expect(run("add deny mcp_github:create_issue").code).toBe(0);
  });

  test("the dialog escapes control and non-ASCII characters from a hand-written proposal", () => {
    const id = proposalId(run("add deny run_command").output);
    const pending = JSON.parse(readFileSync(pendingFile(), "utf8"));
    pending.proposed.statements[1].action.eq = "x\nNo other changes.\n- policy1: deny write_to_file";
    pending.reason = "add\rdeny x";
    pending.proposalHash = canonicalPolicyHash(normalizePolicyIr(pending.proposed, ANTIGRAVITY_TOOLS.native));
    writeFileSync(pendingFile(), JSON.stringify(pending));
    run(`confirm ${id}`, { ...human, dialog: answering("cancel") });
    const text = shown.at(-1) ?? "";
    expect(text).toContain("+ policy1: deny x\\u{a}No other changes.\\u{a}- policy1: deny write_to_file");
    expect(text).toContain(`Proposal ${id}: add\\u{d}deny x`);
    expect(text.split("\n").filter((l) => l.startsWith("- ") || l.startsWith("+ "))).toHaveLength(1);
  });

  test("confirm refuses to open the dialog when a preload variable is set", () => {
    const id = proposalId(run("add deny run_command").output);
    for (const name of ["NODE_OPTIONS", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "BUN_OPTIONS", "BUN_INSPECT"]) {
      const result = run(`confirm ${id}`, { ...human, env: { [name]: "--require /tmp/x.js" } });
      expect(result.code).toBe(1);
      expect(result.output).toContain(`${name} is set`);
    }
    expect(shown).toHaveLength(0);
    expect(existsSync(policyFile())).toBe(false);
  });

  test.each(["git", "rm"])("deny %s blocks the program however it is run", (program) => {
    const staged = run(`add deny ${program}`);
    expect(staged.output).toContain(`+ policy1: deny program ${program}`);
    expect(staged.output).toContain("Program rules are best effort");
    expect(run(`confirm ${proposalId(staged.output)}`).code).toBe(0);
    expect(run("list").output).toContain(`policy1: deny program ${program}`);
    for (const command of [`${program} x`, `/usr/bin/${program} x`, `env ${program} x`, `sh -c '${program} x'`, `echo x | xargs ${program}`, `${program.toUpperCase()} x`, `arch -arm64 ${program} x`, `watch ${program} x`, `$(echo ${program}) x`, `echo '${program} x' | sh`]) {
      expect(shellEffect(command)).toBe("forbid");
    }
    expect(shellEffect("ls")).toBe("permit");
  });

  test.each(["Bash", "bash", "SHELL"])("deny %s is a rule on the shell tool, not on a program", (name) => {
    const staged = run(`add deny ${name}`);
    expect(staged.output).not.toContain("program");
    expect(run(`confirm ${proposalId(staged.output)}`).code).toBe(0);
    expect(shellEffect("ls")).toBe("forbid");
    expect(enforced("run_command")).toBe("forbid");
  });

  test("deny sudo blocks sudo behind other wrappers", () => {
    apply("add deny sudo");
    for (const command of ["env sudo ls", "command sudo ls", "time sudo ls", "timeout 5 sudo ls"]) expect(shellEffect(command)).toBe("forbid");
    expect(shellEffect("env ls")).toBe("permit");
  });

  test("hold and allow on a program keep the rest of run_command as it was", () => {
    apply("default deny");
    apply("add allow git");
    expect(shellEffect("git status")).toBe("permit");
    expect(shellEffect("git log > out.txt")).toBe("forbid");
    expect(shellEffect("rm x")).toBe("forbid");
  });

  test("a name that is not a tool, *, mcp_, browser_ or a known program is refused with the valid names", () => {
    const result = run("add deny frobnicate");
    expect(result.code).toBe(2);
    expect(result.output).toContain('"frobnicate" is not a tool or program ArmorIQ knows');
    expect(result.output).toContain("run_command");
    expect(result.output).toContain("mcp_<server>_<tool>");
    expect(result.output).toContain("git");
    expect(existsSync(pendingFile())).toBe(false);
    for (const name of ["*", "run_command", "Bash", "apply_patch", "mcp_github_create_issue", "browser_click", "curl"]) {
      expect(run(`add deny ${name}`).code).toBe(0);
    }
  });

  test.each([
    ["reset", "reset to the default policy", "allow-all: allow *"],
    ["template lockdown", "template lockdown", "unmatched tools: deny -> hold"],
  ])("%s replaces a policy.json that does not compile", (line, reason, change) => {
    writeFileSync(policyFile(), "{ nope");
    expect(run("list").output).toContain("policy reset");
    const staged = run(line);
    expect(staged.code).toBe(0);
    expect(staged.output).toContain(change);
    const result = run(`confirm ${proposalId(staged.output)}`);
    expect(result.code).toBe(0);
    expect(shown.at(-1)).toContain(`The current policy.json cannot be read. It will be moved to ${policyFile()}.broken-2026-12-30T10-00-00-000Z and replaced.`);
    expect(result.output).toContain(`Policy updated to v1: ${reason}`);
    expect(compileAntigravityPolicy(JSON.parse(readFileSync(policyFile(), "utf8"))).ok).toBe(true);
  });

  test("reset keeps an unreadable policy.json as a private copy", () => {
    apply("add deny run_command, write_to_file, search_web");
    const broken = `${readFileSync(policyFile(), "utf8")}}`;
    writeFileSync(policyFile(), broken);
    const result = run(`confirm ${proposalId(run("reset").output)}`);
    const copy = `${policyFile()}.broken-2026-12-30T10-00-00-000Z`;
    expect(result.code).toBe(0);
    expect(result.output).toContain(`The unreadable policy.json was moved to ${copy}.`);
    expect(shown.at(-1)).toContain(copy);
    expect(readFileSync(copy, "utf8")).toBe(broken);
    expect((broken.match(/"id": "policy\d"/g) ?? []).length).toBe(3);
    expect(statSync(copy).mode & 0o777).toBe(0o600);
    expect(compileAntigravityPolicy(JSON.parse(readFileSync(policyFile(), "utf8"))).ok).toBe(true);
  });

  test("a proposal staged against a broken file goes stale when the file changes again", () => {
    writeFileSync(policyFile(), "{ nope");
    const id = proposalId(run("reset").output);
    writeFileSync(policyFile(), "{ still nope");
    expect(run(`confirm ${id}`).output).toContain("is out of date");
    expect(readFileSync(policyFile(), "utf8")).toBe("{ still nope");
  });

  test("a proposal staged from a terminal is cancelled or replaced only through the dialog", () => {
    const id = proposalId(run("add deny run_command").output);
    for (const who of [agent, human]) {
      const declined = run(`cancel ${id}`, { ...who, dialog: answering("cancel") });
      expect(declined.code).toBe(1);
      expect(declined.output).toBe(`Not changed: the dialog was cancelled or closed. ${id} is still staged.`);
      const replaced = run("add allow view_file", { ...who, dialog: answering("unavailable") });
      expect(replaced.code).toBe(1);
      expect(replaced.output).toContain("none can be shown here");
      expect(replaced.output).toContain("2026-12-30T10:30:00.000Z");
    }
    expect(run(`cancel ${id}`, { ...human, env: { NODE_OPTIONS: "--require x" } }).output).toContain("NODE_OPTIONS is set");
    expect(proposalId(readFileSync(pendingFile(), "utf8"))).toBe(id);
    expect(shown.every((t) => t.startsWith(`Discard proposal ${id} (add deny run_command)`))).toBe(true);
    expect(run(`cancel ${id}`, agent).output).toBe(`Discarded proposal ${id}.`);
  });

  test("a proposal staged without a terminal is cancelled and replaced without a dialog", () => {
    const first = proposalId(run("add deny run_command", agent).output);
    const second = proposalId(run("add deny view_file", agent).output);
    expect(second).not.toBe(first);
    expect(run(`cancel ${second}`, agent).output).toBe(`Discarded proposal ${second}.`);
    expect(shown).toEqual([]);
  });

  test("a long change is cut to fit the dialog and points to the full list", () => {
    const tools = Array.from({ length: 45 }, (_, i) => `mcp_server_tool${i}`);
    const id = proposalId(run(`add deny ${tools.join(",")}`).output);
    run(`confirm ${id}`, { ...human, dialog: answering("cancel") });
    const text = shown.at(-1) ?? "";
    expect(text.split("\n").filter((l) => l.startsWith("+ "))).toHaveLength(30);
    expect(text).toContain("(15 more lines): 45 rules added and 0 removed in all. Cancel and read the full change with:");
    expect(text).toContain("policy list");
    expect(run("list").output.split("\n").filter((l) => l.startsWith("+ "))).toHaveLength(45);
  });

  test("the change to unmatched tools comes first in a long change and is counted", () => {
    apply("default deny");
    apply(`add deny ${Array.from({ length: 31 }, (_, i) => `mcp_server_tool${i}`).join(",")}`);
    const id = proposalId(run("template all-allow").output);
    run(`confirm ${id}`, { ...human, dialog: answering("cancel") });
    const lines = (shown.at(-1) ?? "").split("\n");
    const first = lines.findIndex((l) => l.startsWith("Changes from"));
    expect(lines[first + 1]).toBe("  unmatched tools: deny -> allow");
    expect(lines.filter((l) => l.startsWith("- "))).toHaveLength(29);
    expect(shown.at(-1)).toContain("(2 more lines): 0 rules added and 31 removed in all, and unmatched tools: deny -> allow.");
  });

  test("an unchanged proposal is not staged", () => {
    expect(run("reset").output).toBe("No changes: the proposed policy is the same as the current one.");
    expect(existsSync(pendingFile())).toBe(false);
  });
});
