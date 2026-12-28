import { ROUTES } from "@armoriq/sdk-next/plugin";
import { startStandIn } from "@armoriq/sdk-next/plugin/testing";
import { expect, test } from "bun:test";
import { createEdges } from "../src/edge.ts";

const client = { product: "armorantigravity", version: "0.0.0" };

test("one edge per login, aimed at the proxy the daemon's env names", async () => {
  const proxy = await startStandIn();
  try {
    const edges = createEdges(client, { ARMORIQ_PROXY_URL: proxy.url });
    const a = edges.for({ backend: "https://login.invalid", apiKey: "ak_test_a" });
    const b = edges.for({ backend: "https://login.invalid", apiKey: "ak_test_b" });
    expect(a).not.toBeNull();
    expect(edges.for({ backend: "https://login.invalid", apiKey: "ak_test_a" })).toBe(a);
    expect(b).not.toBe(a);
    expect(b?.loginTag).not.toBe(a?.loginTag);
    await a?.request(ROUTES.audit, "background", { body: { rows: [] } });
    expect(proxy.requests.map((r) => [r.route, r.headers["x-api-key"]])).toEqual([["audit", "ak_test_a"]]);
  } finally {
    await proxy.close();
  }
});

test("no key on disk gives no edge", () => {
  expect(createEdges(client, {}).for({ backend: "https://api.armoriq.ai", apiKey: "" })).toBeNull();
});
