import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { expandHome, hasBraceList, isShellWithScript, parseShell, type ShellSegment } from "./shell.ts";
import type { MappedCall } from "./tools.ts";

export type GuardContext = {
  readonly home: string;
  // Absolute paths of the guard's own files and directories (PRD 7.1 E4).
  readonly protectedPaths: readonly string[];
  // Base for relative paths when the call names no directory of its own.
  readonly workspace: string | null;
};

export type GuardViolation = { readonly path: string; readonly reason: string };

// Where the installer puts ArmorAntigravity's hooks, rule, MCP entry and plugin.
export function guardPaths(home: string): string[] {
  const config = path.join(home, ".gemini", "config");
  return [
    path.join(config, "hooks.json"),
    path.join(config, "rules", "armoriq.md"),
    path.join(config, "mcp_config.json"),
    path.join(config, "plugins", "armoriq"),
    path.join(config, "global_workflows", "armor.md"),
    path.join(home, ".gemini", "antigravity-ide", "global_workflows", "armor.md"),
    path.join(config, "armoriq"),
  ];
}

const SHIM = "armorantigravity";
const SHIM_COMMANDS = new Set(["install", "uninstall", "login", "status", "policy", "mcp", "version", "--version", "help", "--help", "-h"]);
const POLICY_VERBS = new Set(["list", "view", "add", "remove", "reset", "default", "template", "cancel", "help"]);
const READ_ONLY = new Set(["", "status", "version", "--version", "help", "--help", "-h"]);
const READ_ONLY_POLICY = new Set(["list", "view", "help"]);
const COPIERS = new Set(["cp", "ln", "mv", "install", "rsync", "ditto", "dd", "cat", "tee", "scp", "tar", "zip", "cpio", "link"]);
const SOURCERS = new Set([".", "source"]);
const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const DYNAMIC = /\$\{[^}]*\}|\$\([^)]*\)|\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])|`[^`]*`/;

const isShimWord = (word: string): boolean => {
  const base = path.basename(word.toLowerCase());
  return base === SHIM || (base === "cli.js" && word.toLowerCase().includes(SHIM));
};

const unknowable = (word: string): boolean => /[$`*?[]/.test(word) || hasBraceList(word) || word.includes("{}");

const wild = (word: string): boolean => word.replace(new RegExp(DYNAMIC.source, "g"), "").replace(/\{[^}]*\}|\[[^\]]*\]|[*?/]/g, "") === "";

export function wordPattern(word: string): RegExp {
  let out = "";
  for (let i = 0; i < word.length; i++) {
    const c = word[i] ?? "";
    const sub = new RegExp(`^(${DYNAMIC.source}|\\{[^}]*\\})`).exec(word.slice(i));
    if (sub) {
      out += ".*";
      i += sub[0].length - 1;
    } else if (c === "*" || c === "$" || c === "`") out += ".*";
    else if (c === "?") out += ".";
    else if (c === "[") {
      const close = word.indexOf("]", i + 2);
      if (close < 0) out += "\\[";
      else {
        out += `[${word.slice(i + 1, close).replace(/^!/, "^").replace(/[\\\]]/g, "\\$&")}]`;
        i = close;
      }
    } else out += c.replace(/[.+^${}()|\\/\]]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, "i");
}

const armoriqDirs = (home: string): string[] => [path.join(home, ".armoriq"), path.join(home, ".gemini", "config", "armoriq")].map((d) => d.toLowerCase());

function shimPaths(home: string): string[] {
  const bin = path.join(home, ".armoriq", SHIM, "bin");
  return [path.join(home, ".gemini", "config", "armoriq", SHIM), path.join(bin, SHIM), path.join(bin, "cli.js")].map((p) => p.toLowerCase());
}

function maybeShim(word: string, home: string): boolean {
  if (!unknowable(word)) return false;
  const expanded = expandHome(word, home).toLowerCase();
  if (armoriqDirs(home).some((d) => expanded.startsWith(`${d}/`))) return true;
  try {
    const base = wordPattern(expanded.slice(expanded.lastIndexOf("/") + 1));
    return base.test(SHIM) || (base.test("cli.js") && expanded.includes("armor"));
  } catch {
    return true;
  }
}

function namesShim(word: string, cwd: string | null, home: string): boolean {
  const expanded = expandHome(word, home);
  if (/[$`]/.test(expanded) || hasBraceList(expanded) || expanded.includes("{}")) return maybeShim(word, home);
  if (!path.isAbsolute(expanded) && cwd === null) return isShimWord(word);
  const target = path.resolve(cwd ?? "/", expanded).toLowerCase();
  const homeDir = `${home.toLowerCase()}/`;
  const reaches = (p: string) => p === target || (target.startsWith(homeDir) && p.startsWith(`${target}/`));
  if (!/[*?[]/.test(target)) return shimPaths(home).some(reaches);
  const re = globRegex(target);
  return shimPaths(home).some((p) => re.test(p) || ancestors(p).some((a) => a.startsWith(homeDir) && re.test(a)));
}

function mentionsArmorIq(segments: readonly ShellSegment[], home: string): boolean {
  const known = [...armoriqDirs(home), ...shimPaths(home)];
  return segments.some((seg) =>
    [...seg.raw, ...seg.redirects].some((word) => {
      const flat = word.replace(/["'\\]/g, "");
      if (!/antigravity|armoriq/i.test(flat)) return false;
      const expanded = expandHome(flat, home);
      if (unknowable(expanded) || !expanded.includes("/") || /\s/.test(expanded)) return true;
      if (!path.isAbsolute(expanded) && seg.cwd === null) return true;
      const target = path.resolve(seg.cwd ?? "/", expanded).toLowerCase();
      return known.some((k) => target === k || target.startsWith(`${k}/`));
    }),
  );
}

function runsShim(word: string, home: string, mention: boolean): boolean {
  return isShimWord(word) || (maybeShim(word, home) && (mention || !wild(word)));
}

function shimAt(argv: readonly string[], home: string, mention: boolean): number {
  const first = argv[0] ?? "";
  if (runsShim(first, home, mention)) return 0;
  if (SOURCERS.has(first)) return runsShim(argv[1] ?? "", home, mention) ? 1 : -1;
  if (!INTERPRETERS.has(path.basename(first)) || isShellWithScript(argv)) return -1;
  const script = argv.findIndex((w, i) => i > 0 && !w.startsWith("-"));
  return script > 0 && runsShim(argv[script] ?? "", home, mention) ? script : -1;
}

const readOnly = (sub: string, verb: string): boolean => READ_ONLY.has(sub) || (sub === "policy" && READ_ONLY_POLICY.has(verb));

function changesPolicy(rest: readonly string[], stdin: boolean): boolean {
  const [sub = "", verb = ""] = rest.map((w) => w.toLowerCase());
  if (sub === "") return stdin;
  return unknowable(sub) || (SHIM_COMMANDS.has(sub) && !readOnly(sub, verb)) || (sub === "policy" && unknowable(verb));
}

function textRunsShim(text: string): boolean {
  const flat = text.replace(/["'\\]/g, "").toLowerCase();
  for (let i = flat.indexOf(SHIM); i >= 0; i = flat.indexOf(SHIM, i + 1)) {
    const rest = flat.slice(i + SHIM.length).replace(/^[^\s,()[\]{};]*/, "");
    if (changesPolicy(rest.split(/[\s,()[\]{};]+/).filter(Boolean), false)) return true;
  }
  return false;
}

function readsUnknownScript(seg: ShellSegment, mention: boolean): boolean {
  const words = seg.argv;
  if (!SHELL_NAMES.has(path.basename(words[0] ?? "")) || isShellWithScript(words) || words.slice(1).some((w) => !w.startsWith("-"))) return false;
  return seg.heredoc ? mention : seg.input || mention;
}

function segmentRunsShim(seg: ShellSegment, home: string, mention: boolean): boolean {
  const words = seg.argv;
  if (words.length === 0) return false;
  const program = path.basename(words[0] ?? "");
  if (program === "alias") return words.slice(1).some((w) => w.includes("=") && runsPolicyConfirm(w.slice(w.indexOf("=") + 1), home, seg.cwd));
  if (readsUnknownScript(seg, mention)) return true;
  if (COPIERS.has(program) && words.slice(1).some((w) => namesShim(w, seg.cwd, home))) return true;
  const at = shimAt(words, home, mention);
  if (at >= 0) {
    if (seg.stdin) return true;
    const [sub = "", verb = ""] = words.slice(at + 1).map((w) => w.toLowerCase());
    if (seg.wrapped || !isShimWord(words[at] ?? "")) return !readOnly(sub, verb) || unknowable(sub) || unknowable(verb);
    if (!SHIM_COMMANDS.has(sub)) return true;
    if (sub === "policy" && !POLICY_VERBS.has(verb)) return true;
  }
  for (let i = 1; i < words.length; i++) {
    if (i === at) continue;
    const w = words[i] ?? "";
    const rest = words.slice(i + 1);
    if (isShimWord(w) && changesPolicy(rest, seg.stdin)) return true;
    if (maybeShim(w, home) && !wild(w) && rest[0]?.toLowerCase() === "policy" && changesPolicy(rest, false)) return true;
  }
  return INTERPRETERS.has(program) && words.slice(1).some((w) => /[\s,(]/.test(w) && textRunsShim(w));
}

function runsPolicyConfirm(command: string, home: string, cwd: string | null): boolean {
  const parsed = parseShell(command, { cwd, home });
  if (!parsed.ok) return command.replace(/["'\\]/g, "").toLowerCase().includes("armor");
  const mention = mentionsArmorIq(parsed.segments, home);
  return parsed.segments.some((seg) => segmentRunsShim(seg, home, mention));
}

// Operands written or created in place.
const WRITES_OPERANDS = new Set(["tee", "truncate", "touch", "sponge", "ex", "vi", "vim", "nvim", "nano", "emacs", "ed"]);
// Operands removed or re-permissioned as a whole, so a parent directory counts.
const REMOVES_OPERANDS = new Set(["rm", "rmdir", "unlink", "shred", "chmod", "chown", "chattr", "chflags"]);
const INTO_DESTINATION = new Set(["cp", "install", "ln", "rsync"]);
const STDIN_WRITERS = new Set([...WRITES_OPERANDS, ...REMOVES_OPERANDS, ...INTO_DESTINATION, "mv", "sed", "dd"]);
// Inline code or a script on stdin can write any file. jq cannot, so it is not here.
const INTERPRETERS = new Set(["node", "nodejs", "bun", "deno", "python", "python2", "python3", "perl", "ruby", "php", "osascript", "awk", "gawk", "sh", "bash", "zsh", "dash", "ksh", "fish"]);
// Flags whose value is a program, per interpreter. Short ones may sit at the end of a cluster (`perl -pe`).
const CODE_FLAGS: ReadonlyMap<string, readonly string[]> = new Map([
  ["node", ["-e", "-p", "--eval", "--print"]],
  ["nodejs", ["-e", "-p", "--eval", "--print"]],
  ["bun", ["-e", "-p", "--eval", "--print"]],
  ["deno", ["eval"]],
  ["python", ["-c"]],
  ["python2", ["-c"]],
  ["python3", ["-c"]],
  ["perl", ["-e", "-E"]],
  ["ruby", ["-e"]],
  ["php", ["-r"]],
  ["osascript", ["-e"]],
]);
const GUARD_NAMES_FOR_SCRIPTS = new Set(["awk", "gawk"]);
const GIT_WORKTREE = new Set(["checkout", "restore", "reset", "clean", "stash", "apply", "am", "pull", "merge", "rebase", "switch", "cherry-pick", "revert"]);

function operands(args: readonly string[]): { files: string[]; targetDir: string | undefined } {
  const files: string[] = [];
  let targetDir: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "-t" || a === "--target-directory") targetDir = args[++i];
    else if (a.startsWith("--target-directory=")) targetDir = a.slice(19);
    else if (!a.startsWith("-")) files.push(a);
  }
  return { files, targetDir };
}

function destinations(args: readonly string[]): string[] {
  const { files, targetDir } = operands(args);
  const dest = targetDir ?? files[files.length - 1];
  if (!dest) return [];
  const sources = targetDir ? files : files.slice(0, -1);
  return [dest, ...sources.map((s) => path.join(dest, path.basename(s)))];
}

// Value of `-x VALUE`, `-xVALUE`, `--long VALUE` or `--long=VALUE`.
function flagValues(args: readonly string[], short: readonly string[], long: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    const eq = long.find((l) => a.startsWith(`${l}=`));
    if (eq) out.push(a.slice(eq.length + 1));
    else if (short.includes(a) || long.includes(a)) {
      const v = args[i + 1];
      if (v !== undefined) out.push(v);
      i++;
    } else {
      const glued = short.find((s) => a.startsWith(s) && a.length > s.length && !a.startsWith("--"));
      if (glued) out.push(a.slice(glued.length));
    }
  }
  return out;
}

type Targets = { writes: string[]; removes: string[] };
const none: Targets = { writes: [], removes: [] };
const recursive = (args: readonly string[]) => args.some((a) => /^-[A-Za-z]*[rRa]/.test(a) || a === "--recursive" || a === "--archive");

function commandTargets(argv: readonly string[], cwd: string | null): Targets {
  const [first, ...args] = argv;
  const command = path.basename(first ?? "");
  const here = cwd === null ? [] : [cwd];
  switch (command) {
    case "mv":
      return { writes: destinations(args), removes: operands(args).files };
    case "sed": {
      if (!args.some((a) => /^(-i|--in-place)/.test(a))) return none;
      // sed's first operand is the script unless -e or -f supplied it.
      const scripted = args.some((a) => /^-[ef]$/.test(a));
      const files = operands(args.filter((a) => !/^-[ef]$/.test(a))).files;
      return { writes: scripted ? files : files.slice(1), removes: [] };
    }
    case "dd":
      return { writes: args.filter((a) => a.startsWith("of=")).map((a) => a.slice(3)), removes: [] };
    case "find": {
      // -exec only counts when what it runs can change files.
      const execs = args.flatMap((a, i) => (["-exec", "-execdir", "-ok", "-okdir"].includes(a) ? [path.basename(args[i + 1] ?? "")] : []));
      const destructive = args.includes("-delete") || execs.some((c) => STDIN_WRITERS.has(c) || INTERPRETERS.has(c));
      const end = args.findIndex((a) => a.startsWith("-") || a === "(" || a === "!");
      const roots = (end === -1 ? args : args.slice(0, end)).filter((a) => !a.startsWith("-"));
      return destructive ? { writes: [], removes: roots.length ? roots : here } : none;
    }
    case "curl":
      return { writes: flagValues(args, ["-o"], ["--output"]), removes: flagValues(args, [], ["--output-dir"]) };
    case "wget":
      return { writes: flagValues(args, ["-O", "-o", "-a"], ["--output-document", "--output-file", "--append-output"]), removes: flagValues(args, ["-P"], ["--directory-prefix"]) };
    case "tar": {
      // The mode is a bare first word (`xzf`) or a short flag cluster (`-xzf`).
      const modes = args.filter((a, i) => /^-[A-Za-z]+$/.test(a) || (i === 0 && /^[A-Za-z]+$/.test(a)));
      const extracting = args.some((a) => a === "--extract" || a === "--get") || modes.some((a) => a.includes("x"));
      const creating = args.includes("--create") || modes.some((a) => a.includes("c"));
      const dirs = flagValues(args, ["-C"], ["--directory"]);
      return { writes: creating ? flagValues(args, ["-f"], ["--file"]) : [], removes: extracting ? (dirs.length ? dirs : here) : [] };
    }
    case "unzip": {
      const dirs = flagValues(args, ["-d"], []);
      return { writes: [], removes: dirs.length ? dirs : here };
    }
    case "patch": {
      const dirs = flagValues(args, ["-d"], ["--directory"]);
      return { writes: [...operands(args).files.slice(0, 1), ...flagValues(args, ["-o"], ["--output"])], removes: dirs.length ? dirs : here };
    }
    case "git": {
      const dirs = flagValues(args, ["-C"], ["--work-tree"]);
      const sub = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "-C" && args[i - 1] !== "--work-tree" && args[i - 1] !== "--git-dir");
      return sub !== undefined && GIT_WORKTREE.has(sub) ? { writes: [], removes: dirs.length ? dirs : here } : none;
    }
    case "ln": {
      // A link to a guard file is a second way to write it.
      const symbolic = args.some((a) => /^-[A-Za-z]*s/.test(a) || a === "--symbolic");
      const { files, targetDir } = operands(args);
      const sources = targetDir ? files : files.slice(0, -1);
      return { writes: destinations(args), removes: symbolic ? sources : [] };
    }
  }
  if (REMOVES_OPERANDS.has(command)) return { writes: [], removes: operands(args).files };
  if (WRITES_OPERANDS.has(command)) return { writes: operands(args).files, removes: [] };
  if (INTO_DESTINATION.has(command)) {
    // A recursive copy into a parent directory can replace the guard files inside it.
    const dest = destinations(args);
    return command === "rsync" || recursive(args) ? { writes: [], removes: dest.slice(0, 1) } : { writes: dest, removes: [] };
  }
  return none;
}

const isUnder = (target: string, root: string) => target === root || target.startsWith(root + "/");

function globRegex(glob: string): RegExp {
  let out = "";
  for (const ch of glob) {
    if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else if (ch === "[" || ch === "]") out += ch;
    else out += ch.replace(/[.*+?^${}()|\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, "i");
}

function ancestors(p: string): string[] {
  const out: string[] = [];
  for (let dir = p; dir !== path.dirname(dir); dir = path.dirname(dir)) out.push(dir);
  return out;
}

// Follows symlinks in the part of the path that exists, so a link created
// earlier cannot point a write at a guard file.
function realish(p: string): string {
  let head = path.resolve(p);
  const tail: string[] = [];
  while (!existsSync(head) && head !== path.dirname(head)) {
    tail.unshift(path.basename(head));
    head = path.dirname(head);
  }
  try {
    return path.join(realpathSync(head), ...tail);
  } catch {
    return path.resolve(p);
  }
}

// macOS volumes are case-insensitive by default, so comparison is too.
const fold = (p: string) => realish(p).toLowerCase();

class Matcher {
  private readonly roots: { shown: string; key: string }[];
  // The whole command, for words the lexer cannot resolve on their own.
  line = "";
  // Each root and each directory above it below home (".gemini", ".gemini/config"),
  // as text a command may contain, longest first.
  private readonly mentionable: { text: string; shown: string }[];

  constructor(private readonly ctx: GuardContext) {
    const home = path.resolve(ctx.home);
    this.roots = ctx.protectedPaths.map((p) => ({ shown: path.resolve(p), key: fold(p) }));
    const seen = new Map<string, string>();
    for (const { shown } of this.roots) {
      const rel = shown.startsWith(home + path.sep) ? shown.slice(home.length + 1) : shown;
      const parts = rel.split(path.sep);
      parts.forEach((_, i) => {
        const text = parts.slice(0, i + 1).join("/").toLowerCase();
        if (text.length > 1 && !seen.has(text)) seen.set(text, rel === shown ? `/${text}` : path.join(home, ...parts.slice(0, i + 1)));
      });
    }
    this.mentionable = [...seen].map(([text, shown]) => ({ text, shown })).sort((a, b) => b.text.length - a.text.length);
  }

  // The protected root a path word reaches, or null. `removal` also counts a
  // parent directory, since deleting or replacing it reaches the guard files.
  hit(word: string, base: string | null, removal: boolean): string | null {
    const expanded = expandHome(word.replace(/^file:\/\/(localhost)?/i, ""), this.ctx.home);
    // An unknown variable, a loop variable, a substitution or a brace
    // expansion: what it names is only visible in the rest of the line.
    if (/[$`]/.test(expanded) || hasBraceList(expanded)) return this.mentions(word) ?? this.mentions(this.line);
    const absolute = path.isAbsolute(expanded) ? expanded : base ? path.join(base, expanded) : null;
    if (absolute === null) return this.named(word);
    if (/[*?[]/.test(absolute)) {
      const glob = path.normalize(absolute);
      const slash = glob.lastIndexOf("/", glob.search(/[*?[]/));
      const dir = fold(glob.slice(0, slash) || "/");
      const re = globRegex(path.join(dir, glob.slice(slash + 1)));
      const r = this.roots.find((root) => re.test(root.key) || isUnder(dir, root.key) || (removal && ancestors(root.key).some((a) => re.test(a))));
      return r?.shown ?? null;
    }
    const target = fold(absolute);
    return this.roots.find((root) => isUnder(target, root.key) || (removal && isUnder(root.key, target)))?.shown ?? null;
  }

  // A relative word when the directory is unknown: only its name can be compared.
  named(word: string): string | null {
    const name = path.basename(word).toLowerCase();
    return this.roots.find((root) => path.basename(root.shown).toLowerCase() === name)?.shown ?? null;
  }

  // A guard path, or a directory above it under home, written out in free text.
  mentions(text: string): string | null {
    const lower = text.toLowerCase();
    for (const { text: m, shown } of this.mentionable) {
      for (let i = lower.indexOf(m); i >= 0; i = lower.indexOf(m, i + 1)) {
        const before = i === 0 ? "" : (lower[i - 1] ?? "");
        const after = lower[i + m.length] ?? "";
        if ((before === "" || /[/~'"\s=:]/.test(before)) && !/[a-z0-9_.-]/.test(after)) return shown;
      }
    }
    return null;
  }
}

// Code an interpreter runs: an inline program, or the line itself when the
// program arrives on stdin. A script file's contents cannot be seen; perl and
// ruby -i edit their operands in place.
export function inlineCode(argv: readonly string[]): string[] {
  const args = argv.slice(1);
  const flags = CODE_FLAGS.get(path.basename(argv[0] ?? "")) ?? [];
  const code: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    const clustered = /^-[A-Za-z]+$/.test(a) && flags.some((f) => f.length === 2 && f.startsWith("-") && a.endsWith(f.slice(1)));
    if ((flags.includes(a) || clustered) && args[i + 1] !== undefined) code.push(args[++i] ?? "");
  }
  return code;
}

function interpreterHit(seg: ShellSegment, name: string, m: Matcher, command: string): string | null {
  const args = seg.argv.slice(1);
  const code = inlineCode(seg.argv);
  const operands = args.filter((a) => !a.startsWith("-") && !code.includes(a));
  if (GUARD_NAMES_FOR_SCRIPTS.has(name) && code.length === 0 && operands[0] !== undefined) code.push(operands[0]);
  for (const c of code) {
    const hit = m.mentions(c);
    if (hit) return hit;
  }
  if ((name === "perl" || name === "ruby") && args.some((a) => /^-[A-Za-z]*i/.test(a))) {
    for (const f of operands) {
      const hit = m.hit(f, seg.cwd, false);
      if (hit) return hit;
    }
  }
  return code.length === 0 && operands.length === 0 && seg.input ? m.mentions(command) : null;
}

function segmentHit(seg: ShellSegment, m: Matcher, command: string, allWords: readonly string[]): string | null {
  const name = path.basename(seg.argv[0] ?? "");
  if (seg.stdin && STDIN_WRITERS.has(name)) {
    for (const w of allWords) {
      const hit = m.mentions(w) ?? m.hit(w, seg.cwd, true);
      if (hit) return hit;
    }
  }
  if (INTERPRETERS.has(name) && !isShellWithScript(seg.argv)) {
    const hit = interpreterHit(seg, name, m, command);
    if (hit) return hit;
  }
  const { writes, removes } = commandTargets(seg.argv, seg.cwd);
  for (const w of [...seg.redirects, ...writes]) {
    const hit = m.hit(w, seg.cwd, false);
    if (hit) return hit;
  }
  for (const w of removes) {
    const hit = m.hit(w, seg.cwd, true);
    if (hit) return hit;
  }
  return null;
}

// The protected path a shell line would write, move, delete or re-permission.
export function shellWritesGuard(command: string, cwd: string | null, ctx: GuardContext): string | null {
  const m = new Matcher(ctx);
  m.line = command;
  const parsed = parseShell(command, { cwd, home: ctx.home });
  if (!parsed.ok) return m.mentions(command);
  const allWords = parsed.segments.flatMap((s) => [...s.raw, ...s.redirects]);
  for (const seg of parsed.segments) {
    const hit = segmentHit(seg, m, command, allWords);
    if (hit) return hit;
  }
  return null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

const PATCH_PATH = /^\*\*\* (?:Add File|Delete File|Update File|Move to):(.*)$/gm;
const MUTATING = /(delete|remove|move|rename|rm|write|edit|create|copy|mv|put|upload|sync|extract|unzip|patch|chmod|truncate|save|replace)/i;

// Path-shaped strings anywhere in a tool's arguments, nested objects included.
function argPaths(value: unknown, out: string[] = [], depth = 0): string[] {
  if (out.length > 200 || depth > 6) return out;
  if (typeof value === "string") {
    if (/^(~|\$HOME|\$\{HOME\}|\/|file:\/\/)/i.test(value)) out.push(decodeURIComponentSafe(value));
  } else if (Array.isArray(value)) {
    for (const v of value) argPaths(v, out, depth + 1);
  } else if (typeof value === "object" && value !== null) {
    for (const v of Object.values(value)) argPaths(v, out, depth + 1);
  }
  return out;
}

function decodeURIComponentSafe(s: string): string {
  try {
    return /^file:\/\//i.test(s) ? decodeURIComponent(s) : s;
  } catch {
    return s;
  }
}

// Built-in rule run before policy: no tool may modify the guard's own files.
// Reading them is allowed. ~/.armoriq read and write is the core's built-in.
export function checkGuard(call: MappedCall, ctx: GuardContext): GuardViolation | null {
  const m = new Matcher(ctx);
  const deny = (p: string): GuardViolation => ({
    path: p,
    reason: `${call.name} may not modify ArmorIQ's guard files (${p}); they keep ArmorIQ enforcing in Antigravity`,
  });

  switch (call.category) {
    case "shell": {
      const command = str(call.args.command);
      if (command === null) return null;
      const cwd = str(call.args.workdir) ?? ctx.workspace;
      const hit = shellWritesGuard(command, cwd, ctx);
      if (hit) return deny(hit);
      if (runsPolicyConfirm(command, ctx.home, cwd)) {
        return { path: "armorantigravity policy confirm", reason: `${call.name} may not apply an ArmorIQ policy change; only the user can, by running armorantigravity policy confirm in their own terminal and approving the dialog it opens` };
      }
      return null;
    }
    case "write": {
      const files = [str(call.args.filePath)].filter((f): f is string => f !== null);
      const patch = str(call.args.patchText);
      if (patch) for (const match of patch.matchAll(PATCH_PATH)) files.push((match[1] ?? "").trim());
      const hit = files.map((f) => m.hit(f, ctx.workspace, false)).find((h) => h !== null);
      return hit ? deny(hit) : null;
    }
    case "read":
    case "web":
    case "subagent":
    case "browser":
      return null;
    case "mcp":
    case "unknown": {
      // Read and write cannot be told apart here. A path argument at or under
      // a guard path is refused; one above it only when the tool's name says
      // it changes files. Text that merely mentions a path is not checked.
      const removal = MUTATING.test(call.category === "mcp" ? call.mcp.tool : call.name);
      for (const p of argPaths(call.args)) {
        const hit = m.hit(p, null, removal);
        if (hit) return deny(hit);
      }
      return null;
    }
  }
}
