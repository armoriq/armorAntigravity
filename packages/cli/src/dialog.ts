import { spawnSync, type SpawnSyncReturns } from "node:child_process";

export type DialogAnswer = "apply" | "cancel" | "unavailable";
export type ConfirmDialog = (text: string) => DialogAnswer;
type Spawn = (cmd: string, args: readonly string[], opts: { stdio: ["ignore", "pipe", "pipe"]; encoding: "utf8"; timeout: number; env: Record<string, string> }) => SpawnSyncReturns<string>;

const TITLE = "ArmorIQ policy change";
const TIMEOUT_S = 120;
const APPLESCRIPT = [
  "on run argv",
  `set answer to display dialog (item 1 of argv) with title "${TITLE}" buttons {"Cancel", "Apply"} default button "Cancel" cancel button "Cancel" with icon caution giving up after ${TIMEOUT_S}`,
  'if gave up of answer then return "cancel"',
  'if button returned of answer is "Apply" then return "apply"',
  'return "cancel"',
  "end run",
];

const LINUX_SESSION = ["DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];

export function dialogEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Record<string, string> {
  const out: Record<string, string> = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8" };
  if (env.HOME) out.HOME = env.HOME;
  if (platform === "linux") for (const key of LINUX_SESSION) if (env[key]) out[key] = env[key];
  return out;
}

export function nativeConfirmDialog(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, spawn: Spawn = spawnSync as Spawn): ConfirmDialog {
  const run = (cmd: string, args: readonly string[]) => spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: (TIMEOUT_S + 10) * 1000, env: dialogEnv(env, platform) });
  return (text) => {
    if (env.SSH_CONNECTION || env.SSH_TTY) return "unavailable";
    if (platform === "darwin") {
      const r = run("/usr/bin/osascript", [...APPLESCRIPT.flatMap((line) => ["-e", line]), text]);
      if (r.error) return "unavailable";
      if (r.status === 0) return r.stdout.trim() === "apply" ? "apply" : "cancel";
      return /-128\b/.test(r.stderr) ? "cancel" : "unavailable";
    }
    if (platform !== "linux" || !(env.DISPLAY || env.WAYLAND_DISPLAY)) return "unavailable";
    const tools: [string, string[]][] = [
      ["/usr/bin/zenity", ["--question", "--no-markup", `--title=${TITLE}`, "--ok-label=Apply", "--cancel-label=Cancel", "--default-cancel", `--timeout=${TIMEOUT_S}`, "--width=640", `--text=${text}`]],
      ["/usr/bin/kdialog", ["--title", TITLE, "--warningyesno", text, "--yes-label", "Apply", "--no-label", "Cancel"]],
    ];
    for (const [cmd, args] of tools) {
      const r = run(cmd, args);
      if (r.error && (r.error as NodeJS.ErrnoException).code === "ENOENT") continue;
      if (r.error) return "cancel";
      return r.status === 0 ? "apply" : r.status === 1 || r.status === 5 ? "cancel" : "unavailable";
    }
    return "unavailable";
  };
}
