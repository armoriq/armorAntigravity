import { describe, expect, test } from "bun:test";
import devSdk from "@armoriq/sdk-dev/package.json" with { type: "json" };

describe("@armoriq/sdk-dev", () => {
  test("resolves to the 1.3.0 dev channel build", () => {
    expect(devSdk.name).toBe("@armoriq/sdk-dev");
    expect(devSdk.version).toBe("1.3.0");
  });

  test("the plugin module loads with the exports the move relies on", async () => {
    const plugin = await import("@armoriq/sdk-dev/plugin");
    for (const name of ["createPluginEdge", "bundleStore", "auditQueue", "postureFrom", "tick", "checkHeldCall", "delegate", "usageClient", "ROUTES"]) {
      expect(plugin).toHaveProperty(name);
    }
  });
});
