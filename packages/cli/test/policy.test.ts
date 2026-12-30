import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { compileAntigravityPolicy } from "@armorantigravity/adapter";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parsePolicyArgs, runPolicyCommand, type PolicyContext } from "../src/policy.ts";

let dataDir: string;
const NOW = Date.parse("2026-12-30T10:00:00.000Z");
const human: Omit<PolicyContext, "dataDir"> = { interactive: true, now: NOW };
const agent: Omit<PolicyContext, "dataDir"> = { interactive: false, now: NOW };
const run = (line: string, who = human) => runPolicyCommand(parsePolicyArgs(line.split(" ").filter(Boolean)), { dataDir, ...who });
const policyFile = () => path.join(dataDir, "policy.json");
const pendingFile = () => path.join(dataDir, "policy-pending.json");
const proposalId = (output: string) => /pol_[0-9a-f]{8}/.exec(output)?.[0] ?? "";
const enforced = (tool: string) => {
  const compiled = compileAntigravityPolicy(JSON.parse(readFileSync(policyFile(), "utf8")));
  if (!compiled.ok) throw new Error(compiled.error);
  return compiled.policy.evaluate({ sessionId: "s" as never, callId: "1", tool, args: {} }).effect;
};

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "agy-policy-"));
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

  test("confirm is refused outside an interactive terminal and leaves the proposal staged", () => {
    const id = proposalId(run("add deny run_command", agent).output);
    const refused = run(`confirm ${id}`, agent);
    expect(refused).toEqual({ code: 1, output: expect.stringContaining(`Applying a policy change is human-only. Run it yourself in a terminal:\n  ${path.join(dataDir, "bin", "armorantigravity")} policy confirm ${id}`) });
    expect(existsSync(policyFile())).toBe(false);
    expect(existsSync(pendingFile())).toBe(true);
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
    expect(run(`confirm ${later}`, { interactive: true, now: NOW + 31 * 60_000 }).output).toBe(`Proposal ${later} expired. Stage the change again.`);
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

  test("the agent cannot replace a proposal staged from the terminal, and cancel discards it", () => {
    const id = proposalId(run("add deny run_command").output);
    expect(run("add allow run_command", agent).output).toBe(`Proposal ${id} from your terminal is waiting for confirmation, so it cannot be replaced from here.`);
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

  test("an unchanged proposal is not staged", () => {
    expect(run("reset").output).toBe("No changes: the proposed policy is the same as the current one.");
    expect(existsSync(pendingFile())).toBe(false);
  });
});
