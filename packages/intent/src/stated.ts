import { BUILTIN_MCP_SERVERS, mcpPart, resolveMcpCall, type McpTarget } from "@armorantigravity/adapter";
import { FILE_PATH_ARGUMENTS, planFromStated, planHashOf, type BuiltPlan, type StatedStep } from "@armoriq/sdk-dev/plugin";
import { coercePlanArgs, isPlainObject, mcpPlanName, planToolName, tryJson } from "./plan.ts";
import type { Draft, PlanStep } from "./types.ts";

export const BUILTIN_SERVER = "antigravity";

export const BUILTIN_ARGS: Readonly<Record<string, readonly string[]>> = {
  run_command: ["CommandLine", "Cwd", "IsDaemon", "RunPersistent", "WaitMsBeforeAsync"],
  write_to_file: ["CodeContent", "Content", "Description", "Overwrite", "Path", "TargetFile"],
  replace_file_content: ["Path", "Replacement", "ReplacementChunks", "Target", "TargetFile"],
  view_file: ["AbsolutePath", "Path"],
  search_web: ["query"],
  invoke_subagent: ["Subagents"],
  send_message: ["Message", "Recipient"],
};

export const PATH_ARGUMENTS: ReadonlySet<string> = new Set([...FILE_PATH_ARGUMENTS, "TargetFile", "Path", "AbsolutePath"]);

const FIX_PATH = "File paths must match the plan exactly. Use the planned path, or call register_intent_plan with the exact path, then retry.";

const UI_ARGS: ReadonlySet<string> = new Set(["toolAction", "toolSummary"]);
const BINDINGS: readonly string[] = ["lit", "free", "deferred"];
const FREE = { free: null };

export type CallScope = { readonly mcp: string; readonly tool: string; readonly arguments: Record<string, unknown> };
export type StatedResult = { readonly stated: StatedStep; readonly local: PlanStep; readonly problems: readonly string[] };
export type ParsePlanResult = { readonly ok: true; readonly plan: Draft } | { readonly ok: false; readonly error: string };

function bindingOf(value: unknown): string | null {
  if (!isPlainObject(value)) return null;
  const keys = Object.keys(value);
  return keys.length === 1 && BINDINGS.includes(keys[0] ?? "") ? (keys[0] ?? null) : null;
}

function statedArguments(at: string, given: Record<string, unknown>) {
  const args: Record<string, unknown> = {};
  const params: Record<string, unknown> = {};
  const problems: string[] = [];
  for (const [name, value] of Object.entries(given)) {
    const kind = bindingOf(value);
    const raw = kind === "lit" && isPlainObject(value) ? value.lit : kind === null ? value : undefined;
    if (raw !== undefined) params[name] = raw;
    if (!PATH_ARGUMENTS.has(name)) args[name] = FREE;
    else if (typeof raw === "string" && raw !== "") args[name] = { lit: raw };
    else if ((kind === "free" || kind === "deferred") && FILE_PATH_ARGUMENTS.has(name)) args[name] = value;
    else {
      problems.push(`${at}: "${name}" is a file path and must be its exact value, a non-empty string.`);
      args[name] = { lit: raw ?? null };
    }
  }
  return { args, params, problems };
}

function mcpTarget(entry: Record<string, unknown>, given: string, known: ReadonlySet<string>): { target: McpTarget; resolved: boolean } | null {
  const named = given.replace(/^mcp(?=[_(])/i, "mcp");
  const mcp = typeof entry.mcp === "string" ? entry.mcp.trim() : "";
  if (mcp && mcp !== BUILTIN_SERVER) {
    const folded = /^mcp[_(]/.test(named) ? resolveMcpCall(named, {}, new Set([mcp])) : null;
    const tool = folded && mcpPart(folded.target.server) === mcpPart(mcp) ? folded.target.tool : given;
    return { target: { server: mcp, tool }, resolved: true };
  }
  if (!/^mcp[_(]/.test(named)) return null;
  const r = resolveMcpCall(named, {}, known);
  if (!r) return { target: { server: given, tool: given }, resolved: false };
  const explicit = !named.startsWith("mcp_") || named.startsWith("mcp__");
  return { target: r.target, resolved: explicit || known.has(r.target.server) || BUILTIN_MCP_SERVERS.includes(r.target.server) };
}

export function toStated(entry: Record<string, unknown>, index: number, action: string, known: ReadonlySet<string>): StatedResult {
  const named = (typeof entry.tool === "string" && entry.tool.trim() ? entry.tool : action).trim();
  const mcp = mcpTarget(entry, named, known);
  const tool = mcp ? mcp.target.tool : planToolName(named);
  const problems: string[] = [];
  if (mcp && !mcp.resolved) {
    problems.push(`Step ${index + 1} (${named}): ArmorIQ does not know which MCP server this name belongs to; name the server in mcp, as {"mcp": "<server>", "tool": "<tool>", "arguments": {...}}.`);
  }
  const raw = entry.arguments !== undefined ? tryJson(entry.arguments) : isPlainObject(entry.metadata) ? entry.metadata.inputs : undefined;
  const given = isPlainObject(raw) ? raw : undefined;
  const local: PlanStep = { action, tool: mcp ? mcpPlanName(mcp.target.server, tool) : tool };
  if (!given) return { stated: { mcp: mcp?.target.server ?? BUILTIN_SERVER, tool }, local, problems };
  const { args, params, problems: argProblems } = statedArguments(`Step ${index + 1} (${tool})`, given);
  if (!mcp) for (const name of BUILTIN_ARGS[tool] ?? []) if (!PATH_ARGUMENTS.has(name)) args[name] ??= FREE;
  const paths = Object.entries(params).filter(([name]) => PATH_ARGUMENTS.has(name));
  if (!mcp && new Set(paths.map(([, value]) => JSON.stringify(value))).size > 1) {
    const named = paths.map(([name, value]) => `${name} ${JSON.stringify(value)}`).join(", ");
    argProblems.push(`Step ${index + 1} (${tool}): states two different file paths (${named}). A ${tool} call has one target path; state it once.`);
  }
  return {
    stated: { mcp: mcp?.target.server ?? BUILTIN_SERVER, tool, arguments: args },
    local: Object.keys(params).length ? { ...local, params } : local,
    problems: [...problems, ...argProblems],
  };
}

export function callScope(name: string, rawArgs: unknown, known: ReadonlySet<string> = new Set()): CallScope {
  const strip = (args: Readonly<Record<string, unknown>>) => Object.fromEntries(Object.entries(args).filter(([k]) => !UI_ARGS.has(k)));
  const mcp = resolveMcpCall(name, rawArgs, known);
  if (mcp) return { mcp: mcp.target.server, tool: mcp.target.tool, arguments: strip(mcp.args) };
  return { mcp: BUILTIN_SERVER, tool: planToolName(name), arguments: strip(isPlainObject(rawArgs) ? rawArgs : {}) };
}

function pathsOf<T>(args: Readonly<Record<string, T>> | undefined): Record<string, T> {
  return Object.fromEntries(Object.entries(args ?? {}).filter(([name]) => PATH_ARGUMENTS.has(name)));
}

function litOf(binding: object | undefined): string | undefined {
  return binding && "lit" in binding ? JSON.stringify(binding.lit) : undefined;
}

function namedPaths(paths: readonly (readonly [string, unknown])[]): string {
  return paths.map(([name, value]) => `${name} ${JSON.stringify(value)}`).join(", ");
}

function notPlanned(scope: CallScope, name: string, planned: readonly string[]): string {
  const said = `${scope.tool} ${name} ${JSON.stringify(scope.arguments[name])}`;
  if (planned.length === 0) return `${said} is not in the plan, which states no ${name} for ${scope.tool}. ${FIX_PATH}`;
  if (planned.length === 1) return `${said} is not the plan's exact path ${planned[0]}. ${FIX_PATH}`;
  return `${said} is not one of the plan's exact paths for ${scope.tool}: ${planned.join(", ")}. ${FIX_PATH}`;
}

export function pathDrift(stated: BuiltPlan, scope: CallScope, stepIndex: number): string | null {
  const step = stated.steps[stepIndex];
  if (!step) return null;
  const sent = Object.entries(pathsOf(scope.arguments));
  if (step.mcp !== BUILTIN_SERVER) {
    for (const [name, value] of sent) {
      const binding: object | undefined = step.arguments[name];
      const lit = litOf(binding);
      if (!binding || (lit !== undefined && lit !== JSON.stringify(value))) return notPlanned(scope, name, lit === undefined ? [] : [lit]);
    }
    return null;
  }
  const [first] = sent;
  if (!first) return null;
  if (new Set(sent.map(([, value]) => JSON.stringify(value))).size > 1) return `${scope.tool} sends two different file paths (${namedPaths(sent)}). ${FIX_PATH}`;
  const steps = stated.steps.filter((s) => s.mcp === step.mcp && s.tool === step.tool);
  const planned = [...new Set(steps.flatMap((s) => Object.values(pathsOf(s.arguments)).flatMap((b: object) => litOf(b) ?? [])))];
  return planned.includes(JSON.stringify(first[1])) ? null : notPlanned(scope, first[0], planned);
}

export function parsePlan(raw: unknown, revision: number, messageId: string, known: ReadonlySet<string> = new Set()): ParsePlanResult {
  const args = coercePlanArgs(raw);
  if (!isPlainObject(args)) return { ok: false, error: "plan must be an object with goal and steps" };
  if (typeof args.goal !== "string" || !args.goal.trim()) return { ok: false, error: "goal: a one-line summary is required" };
  if (!Array.isArray(args.steps) || args.steps.length === 0) {
    return { ok: false, error: "steps: a non-empty array of {tool, mcp?, arguments} is required" };
  }
  const stated: StatedStep[] = [];
  const steps: PlanStep[] = [];
  const problems: string[] = [];
  for (const [idx, entry] of args.steps.entries()) {
    if (!isPlainObject(entry)) return { ok: false, error: `steps[${idx}] must be an object` };
    const action = typeof entry.action === "string" ? entry.action : typeof entry.tool === "string" ? entry.tool : "";
    if (!action.trim()) return { ok: false, error: `steps[${idx}].tool is required (a tool name such as run_command or write_to_file)` };
    if (entry.metadata !== undefined && !isPlainObject(entry.metadata)) return { ok: false, error: `steps[${idx}].metadata must be an object` };
    const step = toStated(entry, idx, action, known);
    stated.push(step.stated);
    steps.push(step.local);
    problems.push(...step.problems);
  }
  const built = planFromStated(args.goal, stated);
  if (!built.ok) problems.push(...built.problems);
  if (!built.ok || problems.length) return { ok: false, error: problems.join("\n") };
  return { ok: true, plan: { hash: planHashOf(built.plan), goal: args.goal, steps, stated: built.plan, revision, registeredInMessage: messageId } };
}
