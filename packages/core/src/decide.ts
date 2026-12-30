import { checkBuiltin, type BuiltinContext } from "./builtin-rules.ts";
import { checkCall } from "./intent.ts";
import type { ToolVocabulary } from "./product.ts";
import type { CompiledPolicy, Decision, Session, ToolCall } from "./types.ts";

export type DecideInput = {
  policy: CompiledPolicy;
  session: Session;
  root: Session;
  call: ToolCall;
  now: number;
  builtin: BuiltinContext;
  tools: ToolVocabulary;
};

const RECOVER =
  "Call register_intent_plan with the full updated plan, including this step, and a reason, then retry.";

function deny(code: Extract<Decision, { kind: "deny" }>["code"], reason: string, ruleId: string | null = null): Decision {
  return { kind: "deny", code, reason, ruleId };
}

// Order: builtin rules, policy, then plan and token (memory checks only). Pure.
// A child session is checked against its root's plan and token. `token.expiresAt`
// and `now` are epoch milliseconds.
export function decide(input: DecideInput): Decision {
  const { policy, session, root, call, now, builtin, tools } = input;

  const builtinDecision = checkBuiltin(call, builtin, tools);
  if (builtinDecision) return builtinDecision;

  // The plugin's own tools are how a plan gets registered; gating them on a
  // plan, or on a default-deny policy, would deadlock the session.
  if (builtin.ownTools.has(call.tool)) return { kind: "allow", stepIndex: null, paramMismatch: false };

  const verdict = policy.evaluate(call);
  if (verdict.effect === "forbid") return deny("policy_forbid", verdict.reason, verdict.ruleId);
  const policyHold: Decision | null =
    verdict.effect === "require_approval" ? { kind: "hold", ruleId: verdict.ruleId, reason: verdict.reason } : null;

  if (session.mode === "monitor" || !policy.intentRequired) {
    return policyHold ?? { kind: "allow", stepIndex: null, paramMismatch: false };
  }

  const token = root.token;
  // Read-only tools need no plan, but the backend's veto on a live token still applies.
  if (tools.readOnly.has(call.tool)) {
    if (token?.status === "active" && now < token.expiresAt && token.deniedTools.has(call.tool)) {
      return deny("backend_denied_tool", `ArmorIQ denied ${call.tool} for this plan`);
    }
    return policyHold ?? { kind: "allow", stepIndex: null, paramMismatch: false };
  }

  if (token?.status === "refused" && token.code === "account_revoked") {
    return deny("account_revoked", "the ArmorIQ API key was revoked; run `armoriq login` again");
  }
  if (token?.status === "refused" && token.code === "billing_blocked") {
    return deny("billing_blocked", "the ArmorIQ subscription is inactive or over quota");
  }

  const plan = root.plan;
  if (!plan) {
    return deny(
      "intent_plan_missing",
      `no intent plan is registered for this session. Call register_intent_plan with your goal and the tools you will use (including ${call.tool}), then retry.`,
    );
  }
  if (!token) {
    return deny("intent_plan_missing", `the intent plan has no token. ${RECOVER}`);
  }
  if (token.status === "pending") {
    return deny("intent_token_pending", "ArmorIQ is issuing the token for this plan; retry in a few seconds");
  }
  if (token.status === "refused") {
    const detail = token.code === "plan_too_large" ? "plan too large" : (token.detail ?? "plan refused");
    return deny("intent_plan_refused", `ArmorIQ refused the intent plan (${detail}). ${RECOVER}`);
  }
  if (now >= token.expiresAt) {
    return deny("intent_token_expired", `the intent token expired. ${RECOVER}`);
  }

  const check = checkCall(plan, call, root.stepCursor, tools);
  if (!check.inPlan) return deny("intent_drift", `${call.tool} not in plan. ${RECOVER}`);

  const step = check.stepIndex === null ? undefined : plan.steps[check.stepIndex];
  const named = (set: ReadonlySet<string>) => set.has(call.tool) || (step !== undefined && (set.has(step.action) || set.has(step.tool)));
  if (named(token.deniedTools)) {
    return deny("backend_denied_tool", `ArmorIQ denied ${call.tool} for this plan`);
  }
  if (policyHold) return policyHold;

  return { kind: "allow", stepIndex: check.stepIndex, paramMismatch: check.paramMismatch };
}
