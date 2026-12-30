import { describe, expect, test } from "bun:test";
import { planCheckOf } from "@armoriq/sdk-dev";
import { deniedToolsOf } from "../src/backend-lists.ts";

const requested = ["run_command", "write_to_file", "view_file"];

describe("deniedToolsOf", () => {
  test("a check that did not validate still denies every tool it lists", () => {
    const planCheck = planCheckOf({
      validated: false,
      requested_tools: requested,
      allowed_tools: [],
      denied_tools: requested,
      held_tools: [],
      denied_reasons: requested.map((t) => `${t}: agent_unresolved`),
      default_enforcement_action: "block",
      reason: "agent_unresolved",
    });
    expect([...deniedToolsOf(planCheck)].sort()).toEqual(["run_command", "view_file", "write_to_file"]);
  });

  test("an org with no active policy lists nothing", () => {
    const planCheck = planCheckOf({ validated: false, requested_tools: requested, allowed_tools: requested, denied_tools: [], held_tools: [], reason: "no_active_policy" });
    expect(deniedToolsOf(planCheck).size).toBe(0);
  });

  test("held tools are not denied", () => {
    const planCheck = planCheckOf({ validated: true, allowed_tools: ["view_file", "write_to_file"], denied_tools: ["run_command"], held_tools: ["write_to_file"] });
    expect([...deniedToolsOf(planCheck)]).toEqual(["run_command"]);
  });

  test("no plan check denies nothing, and each name is kept as sent and in its canonical form", () => {
    expect(deniedToolsOf(undefined).size).toBe(0);
    expect([...deniedToolsOf(planCheckOf({ denied_tools: ["Bash", 7, null] }))].sort()).toEqual(["Bash", "run_command"]);
  });
});
