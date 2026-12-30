import { describe, expect, test } from "bun:test";
import { checkIntent, denyReason, intentAuditRow, policySpanResult, type IntentVerdict } from "../src/decision.ts";
import type { Conversation } from "../src/registry.ts";
import { conversationKey, type Plan, type Token } from "../src/types.ts";

const NOW = 1_000_000;

const plan: Plan = {
  hash: "h",
  goal: "fix the build",
  steps: [{ action: "run_command", tool: "run_command" }],
  stated: { version: "2", goal: "fix the build", steps: [] },
  revision: 1,
  registeredInMessage: "turn-1",
};

const active = (over: Partial<Extract<Token, { status: "active" }>> = {}): Token => ({
  status: "active",
  jwt: "j",
  expiresAt: NOW + 60_000,
  planId: "plan-9",
  deniedTools: new Set(),
  ...over,
});

type Root = Conversation & { token: Token | null };

function conv(id: string, over: Partial<Root> = {}): Root {
  const ref = { surface: "cli" as const, conversationId: id };
  return { key: conversationKey(ref), ref, parent: null, plan, token: active(), stepCursor: 0, turn: 1, revisionsThisTurn: 0, lastActivity: NOW, ...over };
}

const check = (root: Root | null, tool: string, readOnly = false) => checkIntent({ root, token: root?.token ?? null, tool, args: {}, readOnly, now: NOW });

describe("checkIntent order", () => {
  test("read-only tools skip the plan but honour the backend's lists", () => {
    expect(check(conv("c", { plan: null, token: null }), "view_file", true)).toEqual({ kind: "allow", stepIndex: null, paramMismatch: false });
    expect(check(conv("c", { token: active({ deniedTools: new Set(["view_file"]) }) }), "view_file", true)).toEqual({
      kind: "deny",
      code: "backend_denied_tool",
      reason: "ArmorIQ denied view_file for this plan",
    });
  });

  test("a refused token denies before the plan is looked at", () => {
    expect(check(conv("c", { token: { status: "refused", code: "billing_blocked" } }), "run_command")).toEqual({
      kind: "deny",
      code: "billing_blocked",
      reason: "the ArmorIQ subscription is inactive or over quota",
    });
  });

  test("missing plan, expired token, drift, then backend lists", () => {
    expect(check(conv("c", { plan: null, token: null }), "run_command")).toMatchObject({ code: "intent_plan_missing" });
    expect(check(conv("c", { token: active({ expiresAt: NOW }) }), "run_command")).toMatchObject({ code: "intent_token_expired" });
    expect(check(conv("c"), "write_to_file")).toEqual({
      kind: "deny",
      code: "intent_drift",
      reason: "write_to_file not in plan. Call register_intent_plan with the full updated plan, including this step, and a reason, then retry.",
    });
    expect(check(conv("c", { token: active({ deniedTools: new Set(["run_command"]) }) }), "run_command")).toEqual({
      kind: "deny",
      code: "backend_denied_tool",
      reason: "ArmorIQ denied run_command for this plan",
    });
  });

  test("a plan whose token is still being issued denies with intent_token_pending", () => {
    expect(check(conv("c", { token: { status: "pending" } }), "run_command")).toEqual({
      kind: "deny",
      code: "intent_token_pending",
      reason: "ArmorIQ is issuing the token for this plan; retry in a few seconds",
    });
    expect(check(conv("c", { token: { status: "pending" } }), "view_file", true)).toEqual({ kind: "allow", stepIndex: null, paramMismatch: false });
  });

  test("a refused plan denies with intent_plan_refused and the server's path and message", () => {
    expect(check(conv("c", { token: { status: "refused", code: "plan_refused", detail: "steps[0].arguments.path: must be a non-empty string" } }), "run_command")).toEqual({
      kind: "deny",
      code: "intent_plan_refused",
      reason:
        "ArmorIQ refused the intent plan (steps[0].arguments.path: must be a non-empty string). Call register_intent_plan with the full updated plan, including this step, and a reason, then retry.",
    });
    expect(check(conv("c", { token: { status: "refused", code: "plan_too_large" } }), "run_command")).toEqual({
      kind: "deny",
      code: "intent_plan_refused",
      reason: "ArmorIQ refused the intent plan (plan too large). Call register_intent_plan with the full updated plan, including this step, and a reason, then retry.",
    });
  });
});

describe("drift output", () => {
  const drift = check(conv("c"), "write_to_file");
  if (drift.kind !== "deny") throw new Error("expected deny");

  test("the hook reason carries a suggested register_intent_plan payload without Antigravity's UI labels", () => {
    const reason = denyReason(drift, { plan, tool: "write_to_file", args: { TargetFile: "src/a.ts", CodeContent: "x".repeat(500), toolAction: "Writing file", toolSummary: "Write a.ts" } });
    expect(reason).toBe(
      [
        "ArmorIQ blocked this call [intent_drift]: write_to_file not in plan. Call register_intent_plan with the full updated plan, including this step, and a reason, then retry.",
        "",
        "To unblock: call register_intent_plan with this JSON:",
        "```json",
        JSON.stringify(
          {
            goal: "fix the build",
            steps: [{ action: "run_command" }, { action: "write_to_file", description: "Use write_to_file to fix the build", metadata: { inputs: { TargetFile: "src/a.ts" } } }],
            reason: "Add write_to_file, which the registered plan does not cover",
          },
          null,
          2,
        ),
        "```",
      ].join("\n"),
    );
  });

  test("the audit row is blocked, step -1, without plan_id, with the child id for a subagent", () => {
    const root = conv("root");
    const child = conv("kid", { parent: root.key, plan: null, token: null });
    expect(intentAuditRow({ verdict: drift, conversation: child, root, tool: "write_to_file", input: { TargetFile: "a" }, userId: "u", at: NOW })).toEqual({
      session_id: "root",
      agent_id: "antigravity",
      client_id: "armorantigravity",
      user_id: "u",
      step_index: -1,
      action: "write_to_file",
      tool: "write_to_file",
      input: { TargetFile: "a", _antigravity_session: "kid" },
      status: "blocked",
      error_message:
        "intent_drift: write_to_file not in plan. Call register_intent_plan with the full updated plan, including this step, and a reason, then retry.",
      executed_at: new Date(NOW).toISOString(),
    });
  });

  test("an expired-token row keeps plan_id", () => {
    const expired: IntentVerdict = { kind: "deny", code: "intent_token_expired", reason: "r" };
    const root = conv("root");
    expect(intentAuditRow({ verdict: expired, conversation: root, root, planId: "plan-9", tool: "run_command", input: {}, userId: null, at: NOW }).plan_id).toBe("plan-9");
  });

  test("policy span results", () => {
    expect(policySpanResult(drift)).toEqual({ decision: "block", policyReasonCode: "intent_drift" });
    expect(policySpanResult({ kind: "allow", stepIndex: 0, paramMismatch: true })).toEqual({ decision: "allow", policyReasonCode: "intent_param_mismatch" });
  });
});
