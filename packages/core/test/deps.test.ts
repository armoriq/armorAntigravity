import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..", "..", "..");
const PACKAGES = join(ROOT, "packages");
const DIRS = ["src", "test", "scripts", "e2e"];
const OLD_SDK_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)["']@armoriq\/sdk(?!-dev)(?:["'/])/m;
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;

function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : files(path);
    return SOURCE.test(entry.name) ? [path] : [];
  });
}

const packages = readdirSync(PACKAGES, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);

describe("@armoriq/sdk 0.8 stays confined to the CLI login", () => {
  test("only packages/cli/src/login.ts imports it", () => {
    const importers = packages
      .flatMap((name) => DIRS.flatMap((dir) => files(join(PACKAGES, name, dir))))
      .filter((path) => OLD_SDK_IMPORT.test(readFileSync(path, "utf8")))
      .map((path) => relative(ROOT, path));
    expect(importers).toEqual(["packages/cli/src/login.ts"]);
  });

  test("only packages/cli depends on it", () => {
    const dependents = packages.filter((name) => {
      const manifest = join(PACKAGES, name, "package.json");
      if (!existsSync(manifest)) return false;
      const pkg = JSON.parse(readFileSync(manifest, "utf8")) as Record<string, Record<string, string> | undefined>;
      return ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].some((field) => pkg[field]?.["@armoriq/sdk"] !== undefined);
    });
    expect(dependents).toEqual(["cli"]);
  });

  test("the scan catches every import form and skips sdk-dev", () => {
    const q = String.fromCharCode(34);
    const name = ["@armoriq", "sdk"].join("/");
    expect(
      [
        `import { x } from ${q}${name}${q};`,
        `import type { T } from '${name}';`,
        `const m = await import(${q}${name}/dist/cli/index.js${q});`,
        `import ${q}${name}${q};`,
        `import { y } from ${q}${name}-dev/plugin${q};`,
        `const s = ${q}${name}-dev${q};`,
      ].map((line) => OLD_SDK_IMPORT.test(line)),
    ).toEqual([true, true, true, true, false, false]);
  });
});
