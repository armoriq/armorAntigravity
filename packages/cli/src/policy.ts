import { ANTIGRAVITY_TOOLS, compileAntigravityPolicy } from "@armorantigravity/adapter";
import { canonicalPolicyHash, DEFAULT_POLICY_SOURCE, normalizePolicyIr, type PolicyIr, type Statement } from "@armorantigravity/core";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ConfirmDialog } from "./dialog.ts";

type Effect = Statement["effect"];
type Decision = PolicyIr["defaults"]["decision"];
type Rule = { readonly effect: Effect; readonly tool: string };

const TTL_MS = 30 * 60_000;
const DASHBOARD = "https://tools.armoriq.ai";
const EFFECTS: Readonly<Record<string, Effect>> = {
  allow: "permit",
  permit: "permit",
  deny: "forbid",
  block: "forbid",
  forbid: "forbid",
  hold: "require_approval",
  ask: "require_approval",
  require_approval: "require_approval",
};
const DECISIONS: Readonly<Record<Effect, Decision>> = { permit: "allow", forbid: "deny", require_approval: "hold" };
const WORDS: Readonly<Record<Effect, string>> = { permit: "allow", forbid: "deny", require_approval: "hold" };
const TOOL_NAME = /^[A-Za-z0-9_.*:-]+$/;
const PRELOAD_VAR = /^(NODE_OPTIONS|LD_PRELOAD|BUN_OPTIONS|DYLD_\w*|BUN_INSPECT\w*)$/;
const READ_TOOLS = ["view_file", "list_dir", "find_by_name", "grep_search"];
const TEMPLATES: Readonly<Record<string, { decision: Decision; rules: Rule[] }>> = {
  "all-allow": { decision: "allow", rules: [] },
  lockdown: { decision: "hold", rules: [] },
  "strict-read-only": { decision: "deny", rules: READ_TOOLS.map((tool) => ({ effect: "permit", tool })) },
  balanced: { decision: "allow", rules: [{ effect: "require_approval", tool: "run_command" }, { effect: "require_approval", tool: "apply_patch" }] },
};

export type PolicyCommand =
  | { cmd: "help" }
  | { cmd: "list" }
  | { cmd: "view" }
  | { cmd: "add"; rules: Rule[] }
  | { cmd: "remove"; id: string }
  | { cmd: "reset" }
  | { cmd: "default"; decision: Decision }
  | { cmd: "template"; name: string }
  | { cmd: "confirm"; id: string | null }
  | { cmd: "cancel"; id: string | null }
  | { cmd: "error"; message: string };

export type PolicyContext = {
  readonly dataDir: string;
  readonly interactive: boolean;
  readonly now: number;
  readonly dialog: ConfirmDialog;
  readonly env: Readonly<Record<string, string | undefined>>;
};
export type PolicyResult = { readonly code: number; readonly output: string };

type State = { version: number; intentRequired: boolean | undefined; ir: PolicyIr; hash: string };
type Pending = {
  proposalId: string;
  reason: string;
  stagedBy: "terminal" | "agent";
  baseVersion: number;
  baseHash: string;
  proposalHash: string;
  proposed: PolicyIr;
  expiresAt: string;
};

export const POLICY_HELP = `Usage: armorantigravity policy <command>

  list                              show the rules in ~/.armoriq/armorantigravity/policy.json
  view                              print the policy file as JSON
  add allow|deny|hold <tool>[, ...] stage new rules, e.g. add deny run_command, hold write_to_file
  remove <id>                       stage removing a rule
  reset                             stage the default allow-all policy
  default allow|deny|hold           stage the decision for tools no rule matches
  template <name>                   stage a template: ${Object.keys(TEMPLATES).join(", ")}
  confirm [id]                      show the staged change in a system dialog and apply it if you click Apply
  cancel [id]                       discard the staged change

Changes are staged first and only applied when you click Apply in the confirm dialog. Without a
desktop session (SSH, headless) confirm refuses; change the policy in the Tools dashboard instead.
Your ArmorIQ workspace policy still applies on
top of this file: for every call the stricter of the two decisions wins.`;

export function parsePolicyArgs(args: readonly string[]): PolicyCommand {
  const [verb = "help", ...rest] = args;
  const one = rest[0] ?? null;
  switch (verb.toLowerCase()) {
    case "help":
    case "--help":
    case "-h":
      return { cmd: "help" };
    case "list":
    case "show":
      return { cmd: "list" };
    case "view":
      return { cmd: "view" };
    case "reset":
      return { cmd: "reset" };
    case "confirm":
      return { cmd: "confirm", id: one };
    case "cancel":
      return { cmd: "cancel", id: one };
    case "remove":
      return one ? { cmd: "remove", id: one } : { cmd: "error", message: "Usage: armorantigravity policy remove <id>" };
    case "template":
      return one ? { cmd: "template", name: one } : { cmd: "error", message: `Usage: armorantigravity policy template <${Object.keys(TEMPLATES).join("|")}>` };
    case "default": {
      const effect = one ? EFFECTS[one.toLowerCase()] : undefined;
      return effect ? { cmd: "default", decision: DECISIONS[effect] } : { cmd: "error", message: "Usage: armorantigravity policy default allow|deny|hold" };
    }
    case "add":
      return parseRules(rest);
    default:
      return { cmd: "error", message: `Unknown policy command: ${verb}\n\n${POLICY_HELP}` };
  }
}

function parseRules(words: readonly string[]): PolicyCommand {
  const rules: Rule[] = [];
  let effect: Effect | null = null;
  for (const word of words.flatMap((w) => w.split(",")).map((w) => w.trim()).filter(Boolean)) {
    const next = EFFECTS[word.toLowerCase()];
    if (next) effect = next;
    else if (word.toLowerCase() === "and") continue;
    else if (!effect) return { cmd: "error", message: `Start each rule with allow, deny or hold; got "${visible(word)}"` };
    else if (!TOOL_NAME.test(word)) return { cmd: "error", message: `"${visible(word)}" is not a tool name: use only letters, digits and _ . * : -` };
    else rules.push({ effect, tool: word });
  }
  return rules.length ? { cmd: "add", rules } : { cmd: "error", message: "Usage: armorantigravity policy add allow|deny|hold <tool>[, <tool>]" };
}

export function runPolicyCommand(command: PolicyCommand, ctx: PolicyContext): PolicyResult {
  const file = path.join(ctx.dataDir, "policy.json");
  const pendingFile = path.join(ctx.dataDir, "policy-pending.json");
  const cli = path.join(ctx.dataDir, "bin", "armorantigravity");
  if (command.cmd === "help") return { code: 0, output: POLICY_HELP };
  if (command.cmd === "error") return { code: 2, output: command.message };

  let state: State;
  try {
    state = loadState(file);
  } catch (error) {
    return { code: 1, output: error instanceof Error ? error.message : String(error) };
  }
  const pending = readPending(pendingFile);
  const stage = (statements: Statement[], decision: Decision, reason: string): PolicyResult => {
    const proposed = normalize({ ...state.ir, defaults: { ...state.ir.defaults, decision }, statements });
    const proposalHash = canonicalPolicyHash(proposed);
    if (proposalHash === state.hash) return { code: 0, output: "No changes: the proposed policy is the same as the current one." };
    if (!ctx.interactive && pending?.stagedBy === "terminal" && Date.parse(pending.expiresAt) > ctx.now) {
      return { code: 1, output: `Proposal ${pending.proposalId} from your terminal is waiting for confirmation, so it cannot be replaced from here.` };
    }
    const next: Pending = {
      proposalId: `pol_${randomUUID().slice(0, 8)}`,
      reason,
      stagedBy: ctx.interactive ? "terminal" : "agent",
      baseVersion: state.version,
      baseHash: state.hash,
      proposalHash,
      proposed,
      expiresAt: new Date(ctx.now + TTL_MS).toISOString(),
    };
    writeJson(pendingFile, next);
    return {
      code: 0,
      output: [
        `Staged proposal ${next.proposalId} (${reason}), based on policy v${state.version}:`,
        diff(state.ir, proposed),
        "",
        "Nothing is enforced until you approve it. Run this, then click Apply in the dialog that opens:",
        `  ${cli} policy confirm ${next.proposalId}`,
        `Discard it with: ${cli} policy cancel ${next.proposalId}`,
        `It expires at ${next.expiresAt}.`,
      ].join("\n"),
    };
  };

  switch (command.cmd) {
    case "list": {
      const lines = [`Policy v${state.version}${existsSync(file) ? "" : " (built-in default, no policy.json yet)"}. Tools no rule matches: ${state.ir.defaults.decision}`];
      lines.push(...(state.ir.statements.length ? state.ir.statements.map((s) => `  ${describe(s)}`) : ["  (no rules)"]));
      if (pending) lines.push("", `Staged: ${pending.proposalId} (${pending.reason}), expires ${pending.expiresAt}`);
      return { code: 0, output: lines.join("\n") };
    }
    case "view":
      return { code: 0, output: JSON.stringify(fileBody(state), null, 2) };
    case "add": {
      let n = nextIdNumber(state.ir.statements);
      const added = command.rules.map((r) => statement(`policy${n++}`, r));
      return stage([...state.ir.statements, ...added], state.ir.defaults.decision, `add ${command.rules.map((r) => `${WORDS[r.effect]} ${r.tool}`).join(", ")}`);
    }
    case "remove":
      if (!state.ir.statements.some((s) => s.id === command.id)) return { code: 1, output: `No rule with id ${command.id}. See armorantigravity policy list.` };
      return stage(state.ir.statements.filter((s) => s.id !== command.id), state.ir.defaults.decision, `remove ${command.id}`);
    case "reset": {
      const ir = normalize(DEFAULT_POLICY_SOURCE);
      return stage(ir.statements, ir.defaults.decision, "reset to the default policy");
    }
    case "default":
      return stage(state.ir.statements.filter((s) => !isCatchAll(s)), command.decision, `default ${command.decision}`);
    case "template": {
      const t = TEMPLATES[command.name];
      if (!t) return { code: 1, output: `Unknown template ${command.name}. Available: ${Object.keys(TEMPLATES).join(", ")}` };
      return stage(t.rules.map((r, i) => statement(`policy${i + 1}`, r)), t.decision, `template ${command.name}`);
    }
    case "cancel":
      if (!pending) return { code: 0, output: "No staged policy change to cancel." };
      if (command.id && command.id !== pending.proposalId) return { code: 1, output: `The staged proposal is ${pending.proposalId}, not ${command.id}.` };
      unlinkSync(pendingFile);
      return { code: 0, output: `Discarded proposal ${pending.proposalId}.` };
    case "confirm": {
      if (!pending) return { code: 1, output: "No staged policy change to confirm. Stage one with add, remove, reset, default or template." };
      if (command.id && command.id !== pending.proposalId) return { code: 1, output: `The staged proposal is ${pending.proposalId}, not ${command.id}.` };
      const proposed = normalize(pending.proposed);
      const stale =
        Date.parse(pending.expiresAt) <= ctx.now ? "expired"
        : pending.baseVersion !== state.version || pending.baseHash !== state.hash ? "is out of date: policy.json changed after it was staged"
        : pending.proposalHash !== canonicalPolicyHash(proposed) ? "failed its integrity check"
        : null;
      if (stale) {
        unlinkSync(pendingFile);
        return { code: 1, output: `Proposal ${pending.proposalId} ${stale}. Stage the change again.` };
      }
      const preload = Object.keys(ctx.env).find((name) => PRELOAD_VAR.test(name) && ctx.env[name]);
      if (preload) return { code: 1, output: `Not applied: ${preload} is set, so this process may not be running ArmorIQ's own code. Unset it and run confirm again.` };
      const changes = diff(state.ir, proposed);
      const text = [
        `Apply this change to your local ArmorIQ policy (${file})?`,
        "",
        `Proposal ${visible(pending.proposalId)}: ${visible(pending.reason)}`,
        `Staged by: ${pending.stagedBy === "terminal" ? "a terminal session" : "an agent or script (no terminal)"}`,
        "",
        `Changes from the current policy v${state.version} to v${state.version + 1}:`,
        changes,
        "",
        "Your ArmorIQ workspace policy still applies: for every call the stricter of the two wins.",
      ].join("\n");
      let answer: string;
      try {
        answer = ctx.dialog(text);
      } catch {
        answer = "cancel";
      }
      if (answer === "unavailable") {
        return { code: 1, output: `Applying a policy change needs your approval in a system dialog, and none can be shown here (no desktop session). Nothing was changed. Make the change in the ArmorIQ Tools dashboard instead: ${DASHBOARD}` };
      }
      if (answer !== "apply") return { code: 1, output: `Not applied: the dialog was cancelled or closed. Nothing was changed; ${pending.proposalId} is still staged.` };
      const now = loadState(file);
      if (now.hash !== state.hash || now.version !== state.version) return { code: 1, output: "Not applied: policy.json changed while the dialog was open. Stage the change again." };
      const next: State = { ...state, version: state.version + 1, ir: proposed };
      writeJson(file, fileBody(next));
      if (existsSync(pendingFile)) unlinkSync(pendingFile);
      return { code: 0, output: `Policy updated to v${next.version}: ${pending.reason}\n${changes}\nThe running daemon picks it up within a second.` };
    }
  }
}

function normalize(raw: unknown): PolicyIr {
  return normalizePolicyIr(raw, ANTIGRAVITY_TOOLS.native);
}

function loadState(file: string): State {
  let raw: unknown = DEFAULT_POLICY_SOURCE;
  if (existsSync(file)) {
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      throw new Error(`${file} is not valid JSON (${String(error)}); fix or delete it first.`);
    }
    const compiled = compileAntigravityPolicy(raw);
    if (!compiled.ok) throw new Error(`${file} does not compile (${compiled.error}); fix or delete it first.`);
  }
  const outer = isObject(raw) ? raw : {};
  const body = isObject(outer.policy) ? outer.policy : outer;
  const flag = body.intentRequired ?? outer.intentRequired;
  const ir = normalize(body);
  return { version: typeof outer.version === "number" ? outer.version : 0, intentRequired: typeof flag === "boolean" ? flag : undefined, ir, hash: canonicalPolicyHash(ir) };
}

function fileBody(state: State): Record<string, unknown> {
  return { version: state.version, ...(state.intentRequired === undefined ? {} : { intentRequired: state.intentRequired }), policy: state.ir };
}

function readPending(file: string): Pending | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isObject(raw) && typeof raw.proposalId === "string" ? (raw as Pending) : null;
  } catch {
    return null;
  }
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

function statement(id: string, rule: Rule): Statement {
  return {
    id,
    effect: rule.effect,
    principal: { type: "agent", id: "claude-code" },
    action: { type: "tool", eq: rule.tool },
    resource: { type: "workspace", scope: "current" },
    conditions: [],
  };
}

function nextIdNumber(statements: readonly Statement[]): number {
  return Math.max(0, ...statements.map((s) => Number(/^policy(\d+)$/.exec(s.id)?.[1] ?? 0))) + 1;
}

function isCatchAll(s: Statement): boolean {
  return s.action.type === "tool" && s.action.eq === "*" && s.conditions.length === 0;
}

function describe(s: Statement): string {
  const target = s.action.eq ?? s.action.in?.join(", ") ?? "*";
  const kind = s.action.type === "tool" ? "" : `${s.action.type} `;
  return `${s.id}: ${WORDS[s.effect]} ${kind}${target}${s.conditions.length ? " (with conditions)" : ""}`;
}

function detail(s: Statement): string {
  const scope = s.principal.type === "agent" && s.resource.type === "workspace" && s.resource.scope === "current" ? "" : ` for ${s.principal.type} ${s.principal.id} on ${s.resource.type} ${s.resource.scope}`;
  return `${describe(s).replace(" (with conditions)", "")}${scope}${s.conditions.length ? ` when ${JSON.stringify(s.conditions)}` : ""}`;
}

function diff(before: PolicyIr, after: PolicyIr): string {
  const was = new Set(before.statements.map(detail));
  const now = new Set(after.statements.map(detail));
  const lines = [...[...was].filter((l) => !now.has(l)).map((l) => `- ${visible(l)}`), ...[...now].filter((l) => !was.has(l)).map((l) => `+ ${visible(l)}`)];
  if (before.defaults.decision !== after.defaults.decision) lines.push(`  unmatched tools: ${before.defaults.decision} -> ${after.defaults.decision}`);
  return lines.length ? lines.join("\n") : "  (no rule changes)";
}

function visible(text: string): string {
  return text.replace(/[^\x20-\x7e]/gu, (c) => `\\u{${(c.codePointAt(0) ?? 0).toString(16)}}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
