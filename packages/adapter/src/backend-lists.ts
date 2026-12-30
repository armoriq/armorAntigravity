import type { PlanCheck } from "@armoriq/sdk-dev";
import { canonicalToolName, type MapOptions } from "./tools.ts";

export function deniedToolsOf(planCheck: PlanCheck | undefined, options: MapOptions = {}): ReadonlySet<string> {
  return new Set((planCheck?.deniedTools ?? []).flatMap((n) => [n, canonicalToolName(n, options)]));
}
