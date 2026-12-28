import { createPluginEdge } from "@armoriq/sdk-next/plugin";
import { startStandIn, type StandIn, type StandInAnswer, type StandInRequest } from "@armoriq/sdk-next/plugin/testing";
import type { ReadyEdge } from "../../src/policy-v2.ts";

export type { StandInAnswer, StandInRequest };

export function edgesOn(origin: string): (apiKey: string | null) => ReadyEdge | null {
  const edges = new Map<string, ReadyEdge>();
  return (apiKey) => {
    if (!apiKey) return null;
    let ready = edges.get(apiKey);
    if (!ready) {
      const made = createPluginEdge({ loginOrigin: origin, proxyEndpoint: origin, csrgEndpoint: origin, apiKey, client: { product: "armorantigravity", version: "0.1.0" }, monitorAware: true, inProcessHook: false });
      if (made.kind !== "ready") throw new Error("edge not ready");
      ready = made;
      edges.set(apiKey, ready);
    }
    return ready;
  };
}

export async function standInFor(route: Parameters<StandIn["answer"]>[0], reply: (r: StandInRequest) => StandInAnswer) {
  const edge = await startStandIn();
  edge.answer(route, reply);
  return Object.assign(edge, { edgeFor: edgesOn(edge.url), hits: () => edge.requests.filter((r) => r.route === route) });
}
