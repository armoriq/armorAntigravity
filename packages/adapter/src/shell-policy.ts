import path from "node:path";
import type { CompiledPolicy, CoreToolCall, PolicyEffect } from "./core-contract.ts";
import { inlineCode, wordPattern } from "./guard.ts";
import { hasBraceList, isShellWithScript, parseShell, segmentText, type ShellSegment } from "./shell.ts";

export const KNOWN_PROGRAMS = new Set([
  "git", "gh", "rm", "rmdir", "mv", "cp", "ln", "chmod", "chown", "sudo", "su", "dd", "kill", "pkill", "killall", "shutdown", "reboot",
  "curl", "wget", "ssh", "scp", "sftp", "rsync", "nc", "nmap", "netstat", "lsof", "ss", "open", "osascript",
  "npm", "npx", "yarn", "pnpm", "bun", "node", "deno", "python", "python3", "pip", "pip3", "uv", "ruby", "gem", "go", "cargo", "make",
  "docker", "podman", "kubectl", "helm", "terraform", "gcloud", "aws", "az", "firebase", "vercel", "brew", "apt", "apt-get",
  "psql", "mysql", "sqlite3", "redis-cli", "awk", "sed", "cat", "find", "grep", "head", "tail", "less", "jq", "ls", "tree", "tar", "zip", "unzip",
  "sh", "bash", "zsh",
]);

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);

function unreadable(seg: ShellSegment): boolean {
  const word = seg.argv[0] ?? "";
  if (/[$`*?[]/.test(word) || hasBraceList(word) || word.includes("{}")) return true;
  const reads = SHELLS.has(path.basename(word).toLowerCase()) && !isShellWithScript(seg.argv) && !seg.argv.slice(1).some((w) => !w.startsWith("-"));
  return reads && seg.input && !seg.heredoc;
}

function programReadings(seg: ShellSegment): (readonly string[])[] {
  const byName = (argv: readonly string[]) => (argv.length ? [path.basename(argv[0] ?? "").toLowerCase(), ...argv.slice(1)] : argv);
  const forms = [seg.argv, seg.raw, ...seg.steps];
  const out = [...forms, ...forms.map(byName)];
  if (unreadable(seg)) {
    let pattern: RegExp | null = null;
    try {
      const word = seg.argv[0] ?? "";
      pattern = /\$\(|`/.test(word) || SHELLS.has(path.basename(word).toLowerCase()) ? null : wordPattern(path.basename(word));
    } catch {}
    for (const p of KNOWN_PROGRAMS) if (!pattern || pattern.test(p)) out.push([p, ...seg.argv.slice(1)]);
  }
  for (const code of inlineCode(seg.argv)) {
    for (const p of KNOWN_PROGRAMS) if (new RegExp(`(^|[^\\w.$-])${escape(p)}(?=$|[\\s"',;)\\]])`).test(code)) out.push([p]);
  }
  return out;
}

export const SEVERITY: Record<PolicyEffect, number> = { permit: 0, require_approval: 1, forbid: 2 };

// The core judges a shell call on its first program. This judges every
// segment `parseShell` finds as its own call and keeps the most severe result,
// the way the core already treats each file of a multi-file edit.
export function segmentedPolicy(
  policy: CompiledPolicy,
  options: { isShell: (call: CoreToolCall) => boolean; home: string },
): CompiledPolicy {
  return {
    hash: policy.hash,
    intentRequired: policy.intentRequired,
    evaluate(call) {
      const whole = policy.evaluate(call);
      const command = call.args.command;
      if (whole.effect === "forbid" || !options.isShell(call) || typeof command !== "string") return whole;
      const workdir = typeof call.args.workdir === "string" ? call.args.workdir : null;
      const parsed = parseShell(command, { cwd: workdir, home: options.home });
      // The lexer is narrower than bash, so a line it cannot split may still
      // run; its later segments are unknown, so a person decides.
      if (!parsed.ok) {
        return whole.effect === "permit"
          ? { effect: "require_approval", ruleId: "shell-unparsed", reason: "ArmorIQ could not split this command into its parts to check each one" }
          : whole;
      }
      // Each segment is judged as the program it runs and, when a wrapper
      // such as sudo or xargs fronts it, as written, so rules on either apply.
      const texts = new Set(parsed.segments.flatMap((seg) => programReadings(seg).map((argv) => segmentText({ ...seg, argv }))));
      let worst = whole;
      for (const text of texts) {
        if (!text) continue;
        const v = policy.evaluate({ ...call, args: { ...call.args, command: text } });
        if (SEVERITY[v.effect] > SEVERITY[worst.effect]) worst = v;
        if (v.effect === "forbid") break;
      }
      return worst;
    },
  };
}
