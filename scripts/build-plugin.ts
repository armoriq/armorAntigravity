import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

const REPO = path.resolve(import.meta.dir, "..");
const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"] as const;
const SHARED = ["cli.js", "agd.js"] as const;
const PLUGIN_ZIP = "armoriq-antigravity-plugin.zip";

const { values } = parseArgs({
  options: { from: { type: "string" }, out: { type: "string" }, target: { type: "string", multiple: true } },
  strict: true,
});
const from = path.resolve(values.from ?? path.join(REPO, "dist", "release"));
const out = path.resolve(values.out ?? path.join(REPO, "dist", "plugin"));
const targets = values.target ?? [...PLATFORMS];
for (const t of targets) if (!(PLATFORMS as readonly string[]).includes(t)) fail(`unknown target ${t}; expected one of ${PLATFORMS.join(", ")}`);

const root = path.join(out, "armoriq");
rmSync(out, { recursive: true, force: true });
mkdirSync(root, { recursive: true });
cpSync(path.join(REPO, "plugin"), root, { recursive: true });
mkdirSync(path.join(root, "rules"));
cpSync(path.join(REPO, "packages", "mcp", "rules", "armoriq.md"), path.join(root, "rules", "armoriq.md"));

const manifestPath = path.join(root, "plugin.json");
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
manifest.version = (JSON.parse(readFileSync(path.join(REPO, "packages", "daemon", "package.json"), "utf8")) as { version: string }).version;
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

const scripts = path.join(root, "scripts");
for (const [i, platform] of targets.entries()) {
  const archive = path.join(from, `armorantigravity-${platform}.tar.gz`);
  if (!existsSync(archive)) fail(`missing ${archive}; run scripts/build-release.ts first`);
  const dir = path.join(scripts, platform);
  mkdirSync(dir);
  run(["tar", "-xzf", archive, "-C", dir, "agd-hook"]);
  if (i === 0) run(["tar", "-xzf", archive, "-C", scripts, ...SHARED]);
  writeFileSync(path.join(dir, "armoriq-agd"), '#!/bin/sh\nexec "$(dirname "$0")/../armoriq-agd" "$@"\n');
  chmodSync(path.join(dir, "armoriq-agd"), 0o755);
  chmodSync(path.join(dir, "agd-hook"), 0o755);
}

run(["zip", "-qrX", path.join(out, PLUGIN_ZIP), "."], root);
console.log(`built ${path.join(out, PLUGIN_ZIP)} (${manifest.version}, ${targets.join(", ")})`);

function run(cmd: string[], cwd = REPO): void {
  const result = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) fail(`${cmd.join(" ")} exited with ${result.exitCode}`);
}

function fail(message: string): never {
  console.error(`build-plugin: ${message}`);
  process.exit(1);
}
