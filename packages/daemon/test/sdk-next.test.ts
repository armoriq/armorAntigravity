import { describe, expect, test } from "bun:test";
import oldSdk from "@armoriq/sdk/package.json" with { type: "json" };
import nextSdk from "@armoriq/sdk-next/package.json" with { type: "json" };

describe("SDK 1.1 beside 0.8", () => {
  test("the alias resolves to 1.1.1 or later while @armoriq/sdk stays on 0.8", () => {
    const [major, minor, patch] = nextSdk.version.split(".").map(Number);
    expect(nextSdk.name).toBe("@armoriq/sdk");
    expect(major! * 1e6 + minor! * 1e3 + patch!).toBeGreaterThanOrEqual(1_001_001);
    expect(oldSdk.version.startsWith("0.8.")).toBe(true);
  });

  test("the plugin module loads with the exports the move relies on", async () => {
    const plugin = await import("@armoriq/sdk-next/plugin");
    for (const name of ["createPluginEdge", "bundleStore", "auditQueue", "postureFrom", "tick", "checkHeldCall", "delegate", "usageClient", "ROUTES"]) {
      expect(plugin).toHaveProperty(name);
    }
  });
});
