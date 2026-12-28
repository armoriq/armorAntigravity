import { createPluginEdge, type ClientIdentity, type PluginEdge } from "@armoriq/sdk-next/plugin";
import type { Login } from "./auth.ts";
import type { Env } from "./paths.ts";

export type ReadyEdge = Extract<PluginEdge, { kind: "ready" }>;

export interface Edges {
  for(login: Pick<Login, "backend" | "apiKey">): ReadyEdge | null;
}

export function createEdges(client: ClientIdentity, env: Env): Edges {
  const edges = new Map<string, PluginEdge>();
  const proxyEndpoint = env.ARMORIQ_PROXY_URL?.trim() || undefined;
  const csrgEndpoint = env.ARMORIQ_CSRG_URL?.trim() || undefined;
  return {
    for(login) {
      const key = `${login.backend}\n${login.apiKey}`;
      let edge = edges.get(key);
      if (!edge) {
        edge = createPluginEdge({ loginOrigin: login.backend, apiKey: login.apiKey || null, client, monitorAware: true, inProcessHook: false, ...(proxyEndpoint ? { proxyEndpoint } : {}), ...(csrgEndpoint ? { csrgEndpoint } : {}) });
        edges.set(key, edge);
      }
      return edge.kind === "ready" ? edge : null;
    },
  };
}
