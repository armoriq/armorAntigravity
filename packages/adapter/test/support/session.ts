import { parsePlan, type Session, type SessionID, type Token } from "@armorantigravity/core";
import { ANTIGRAVITY_TOOLS, createCoreDecide } from "../../src/product.ts";

export type TokenFixture = { readonly pending: true } | { readonly deniedTools: ReadonlySet<string> };

export const OWN_TOOLS = new Set(["register_intent_plan", "trust_reanchor", "trust_revoke", "policy_read", "trust_delegate"]);

function isSessionId(id: string): id is SessionID {
  return id.length > 0;
}

// A root session as the intent registry leaves it after register_intent_plan
// and a successful mint: plan registered through core parsePlan, token live.
export function registeredSession(opts: {
  id: string;
  steps: readonly string[] | null;
  token?: TokenFixture;
  now: number;
}): Session {
  if (!isSessionId(opts.id)) throw new Error("empty session id");
  let plan: Session["plan"] = null;
  if (opts.steps) {
    const parsed = parsePlan({ goal: "fix the cart total", steps: opts.steps.map((action) => ({ action })) }, 0, "msg-1", ANTIGRAVITY_TOOLS);
    if (!parsed.ok) throw new Error(parsed.error);
    plan = { ...parsed.plan, id: "plan-1" };
  }
  const fixture = opts.token ?? { deniedTools: new Set<string>() };
  const token: Token | null = !opts.steps
    ? null
    : "pending" in fixture
      ? { status: "pending" }
      : { status: "active", jwt: "jwt", expiresAt: opts.now + 3_600_000, planId: "plan-1", deniedTools: fixture.deniedTools };
  return { id: opts.id, parentId: null, mode: "enforce", plan, token, stepCursor: 0, revisionsThisMessage: 0, currentMessageId: "msg-1" };
}

export function coreDecide(opts: { home: string; steps: readonly string[] | null; token?: TokenFixture; now: number }) {
  return createCoreDecide({
    sessions: (id) => {
      const s = registeredSession({ id, steps: opts.steps, ...(opts.token ? { token: opts.token } : {}), now: opts.now });
      return { session: s, root: s };
    },
    builtin: { armoriqDir: `${opts.home}/.armoriq`, ownTools: OWN_TOOLS, shadowedTools: new Set() },
  });
}
