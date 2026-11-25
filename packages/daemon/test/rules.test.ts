import { expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rulesFileText } from "@armorantigravity/intent";
import { resolvePaths } from "../src/paths.ts";
import { syncRules } from "../src/rules.ts";

const shipped = readFileSync(path.join(import.meta.dir, "..", "..", "mcp", "rules", "armoriq.md"), "utf8");
const quiet = { info() {}, warn() {}, error() {} };
const fileIn = () => path.join(mkdtempSync(path.join(tmpdir(), "agd-rules-")), "armoriq.md");

test("the enforce text is the rules file the installer ships", () => {
  expect(rulesFileText("enforce")).toBe(shipped);
});

test("the installed rule asks for a plan in every mode, and an older install is brought up to date", () => {
  expect(rulesFileText("monitor")).toBe(shipped);
  const file = fileIn();
  const older = shipped.replace("ArmorIQ intent capture", "ArmorIQ intent enforcement");
  for (const legacy of [older, "---\ntrigger: always_on\n---\n\nArmorIQ intent enforcement is not blocking tool calls right now, so no intent plan is needed.\n"]) {
    writeFileSync(file, legacy, { mode: 0o644 });
    syncRules(file, "monitor", quiet);
    expect(readFileSync(file, "utf8")).toBe(shipped);
    expect(statSync(file).mode & 0o777).toBe(0o644);
  }
  syncRules(file, "enforce", quiet);
  expect(readFileSync(file, "utf8")).toBe(shipped);
});

test("a rules file the installer did not write is left alone, and none is created", () => {
  const own = fileIn();
  writeFileSync(own, "my own rule\n");
  syncRules(own, "monitor", quiet);
  expect(readFileSync(own, "utf8")).toBe("my own rule\n");

  const missing = fileIn();
  syncRules(missing, "monitor", quiet);
  expect(existsSync(missing)).toBe(false);
});

test("a symlinked rules file keeps its link and the target follows the mode", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "agd-rules-"));
  const target = path.join(dir, "dotfiles-armoriq.md");
  const link = path.join(dir, "armoriq.md");
  writeFileSync(target, shipped.replace("ArmorIQ intent capture", "ArmorIQ intent enforcement"));
  symlinkSync(target, link);

  syncRules(link, "monitor", quiet);
  expect(lstatSync(link).isSymbolicLink()).toBe(true);
  expect(readFileSync(target, "utf8")).toBe(shipped);
});

test("a daemon under ARMORIQ_HOME, a dev or test one, leaves the real rule alone", () => {
  expect(resolvePaths({ ARMORIQ_HOME: "/tmp/sandbox-armoriq" }).rulesFile).toBeNull();
  expect(resolvePaths({}).rulesFile).toEndWith(path.join(".gemini", "config", "rules", "armoriq.md"));
});
