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

test("an edge the SDK refuses to build is reported as a problem, not as signed out", () => {
  const edges = createEdges(client, {});
  const login = { backend: "https://api.armoriq.ai", apiKey: "ak_test_1" };
  const previous = process.env.PROXY_ENDPOINT;
  process.env.PROXY_ENDPOINT = "https://old-name.invalid";
  try {
    expect(edges.for(login)).toBeNull();
    expect(edges.problem(login)).toContain("ARMORIQ_PROXY_URL");
  } finally {
    if (previous === undefined) delete process.env.PROXY_ENDPOINT;
    else process.env.PROXY_ENDPOINT = previous;
  }
});
