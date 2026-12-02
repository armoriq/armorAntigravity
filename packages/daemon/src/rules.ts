import { readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { rulesFileText } from "@armorantigravity/intent";
import type { Log } from "./log.ts";

// The installer's markers: only a rules file it wrote is ever rewritten. Older installs open with "enforcement".
const INSTALLED_MARKERS = ["ArmorIQ intent enforcement", "ArmorIQ intent capture"];

// agy reads the rule on every conversation; an older install, including the no-plan Monitor text, is brought up to date.
export function syncRules(file: string, mode: "enforce" | "monitor", log: Log): void {
  let current: string;
  try {
    current = readFileSync(file, "utf8");
  } catch {
    return;
  }
  const next = rulesFileText(mode);
  if (current === next || !INSTALLED_MARKERS.some(marker => current.includes(marker))) return;
  // Through a symlink (dotfile managers) the target is replaced and the link kept.
  let target = file;
  try {
    target = realpathSync(file);
  } catch {}
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, next, { mode: statSync(target).mode & 0o777 });
    renameSync(tmp, target);
  } catch (error) {
    rmSync(tmp, { force: true });
    log.warn("rules file not updated", { file, error: String(error) });
  }
}
