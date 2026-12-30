import { describe, expect, test } from "bun:test";
import { conversationKey } from "../src/types.ts";
import { harness } from "./helpers.ts";

const REF = { surface: "app" as const, conversationId: "conv-1" };
const KEY = conversationKey(REF);

async function setup() {
  let clock = Date.now();
  const h = harness({ now: () => clock, idleAfterStopMs: 1000 });
  await h.tools.handle(REF, "register_intent_plan", { goal: "g", steps: [{ tool: "run_command", arguments: {} }] });
  const cycle = async () => {
    h.pump.kick();
    await Bun.sleep(5);
    await h.settled();
  };
  return {
    ...h,
    get revokes() {
      return h.revokes().map((r) => ({ planId: r.planId, reason: r.reason, cascade: r.cascade }));
    },
    cycle,
    advance: (ms: number) => (clock += ms),
  };
}

describe("token pump", () => {
  test("after a Stop, the idle timeout counts from the last hook and then revokes and clears the plan", async () => {
    const s = await setup();
    await s.cycle();
    s.advance(5000);
    await s.cycle();
    expect(s.revokes).toEqual([]);
    s.pump.noteStop(KEY);
    s.advance(500);
    s.registry.open(REF);
    s.advance(900);
    await s.cycle();
    expect(s.revokes).toEqual([]);
    s.advance(200);
    await s.cycle();
    expect(s.revokes).toEqual([{ planId: "plan-1", reason: "antigravity conversation idle", cascade: true }]);
    expect(s.registry.get(KEY)?.plan).toBeNull();
  });

  test("a subagent calling tools after the parent's Stop keeps the parent's plan alive", async () => {
    const s = await setup();
    const child = { surface: "app" as const, conversationId: "child-1" };
    s.registry.link(child, REF);
    s.pump.noteStop(KEY);
    s.advance(800);
    s.registry.open(child);
    s.advance(800);
    await s.cycle();
    expect(s.revokes).toEqual([]);
    expect(s.registry.get(KEY)?.plan?.goal).toBe("g");
    s.advance(300);
    await s.cycle();
    expect(s.revokes).toEqual([{ planId: "plan-1", reason: "antigravity conversation idle", cascade: true }]);
  });

  test("shutdown revokes every live plan", async () => {
    const s = await setup();
    await s.pump.stop();
    expect(s.revokes).toEqual([{ planId: "plan-1", reason: "armoriq-agd shutting down", cascade: true }]);
  });
});
