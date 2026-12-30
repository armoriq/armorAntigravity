import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { checkIntent } from "../src/decision.ts";
import { AMBIGUOUS_OUTCOME, callDigest, ownToolCall, ownToolName } from "../src/own-tools.ts";
import { conversationKey, type ConversationRef, type PolicyView } from "../src/types.ts";
import { harness, until } from "./helpers.ts";

const A: ConversationRef = { surface: "cli", conversationId: "conv-a" };
const B: ConversationRef = { surface: "cli", conversationId: "conv-b" };

const plan = (goal: string, ...actions: string[]) => ({ goal, steps: actions.map((action) => ({ action, arguments: {} })) });

describe("parallel conversations", () => {
  test("two conversations registering at the same time never see each other's plan", async () => {
    const h = harness({ gate: true });
    const ra = h.tools.handle(A, "register_intent_plan", plan("edit docs", "write_to_file"));
    const rb = h.tools.handle(B, "register_intent_plan", plan("run tests", "run_command"));
    await Bun.sleep(0);
    h.release();
    expect(await Promise.all([ra, rb])).toEqual([expect.stringMatching(/^Intent registered: 1 steps\./), expect.stringMatching(/^Intent registered: 1 steps\./)]);

    expect(h.mints().map((m) => [m.context_id, m.plan.steps.map((s) => s.tool)])).toEqual([
      ["conv-a", ["write_to_file"]],
      ["conv-b", ["run_command"]],
    ]);
    const rootA = h.registry.root(conversationKey(A));
    const rootB = h.registry.root(conversationKey(B));
    expect(rootA?.plan?.goal).toBe("edit docs");
    expect(rootB?.plan?.goal).toBe("run tests");

    const now = Date.now();
    expect(checkIntent({ root: rootA, token: h.tools.token(rootA), tool: "run_command", args: {}, readOnly: false, now })).toMatchObject({ kind: "deny", code: "intent_drift" });
    expect(checkIntent({ root: rootB, token: h.tools.token(rootB), tool: "run_command", args: {}, readOnly: false, now })).toEqual({ kind: "allow", stepIndex: 0, paramMismatch: false });
  });

  test("the same conversationId on two surfaces is two conversations", async () => {
    const h = harness();
    await h.tools.handle({ surface: "app", conversationId: "same" }, "register_intent_plan", plan("g", "run_command"));
    expect(h.registry.root(conversationKey({ surface: "ide", conversationId: "same" }))).toBeNull();
  });
});

describe("registration rules", () => {
  test("only one registration may be in flight per conversation", async () => {
    const h = harness({ gate: true });
    const first = h.tools.handle(A, "register_intent_plan", plan("g", "run_command"));
    await Bun.sleep(0);
    expect(await h.tools.handle(A, "register_intent_plan", plan("g2", "run_command"))).toBe(
      "A plan registration is already in progress for this conversation. Wait for it to finish.",
    );
    h.release();
    await first;
  });

  test("a revision needs a reason and at most two are allowed per user message", async () => {
    const h = harness();
    await h.tools.handle(A, "register_intent_plan", plan("g", "run_command"));
    expect(await h.tools.handle(A, "register_intent_plan", plan("g", "write_to_file"))).toBe(
      'Plan revision rejected: a plan is already registered. Pass a "reason" explaining why the plan changed.',
    );
    expect(await h.tools.handle(A, "register_intent_plan", { ...plan("g", "write_to_file"), reason: "need a file" })).toMatch(/^Intent revised \(revision 2\)/);
    expect(await h.tools.handle(A, "trust_reanchor", { updatedPlan: plan("g", "view_file"), reason: "r2" })).toMatch(/^Intent revised \(revision 3\)/);
    expect(await h.tools.handle(A, "register_intent_plan", { ...plan("g", "run_command"), reason: "r3" })).toBe(
      "Plan revision rejected: at most 2 revisions are allowed per user message. Continue with the current plan or ask the user how to proceed.",
    );
    h.registry.beginTurn(conversationKey(A));
    expect(await h.tools.handle(A, "register_intent_plan", { ...plan("g", "run_command"), reason: "r3" })).toMatch(/^Intent revised \(revision 4\)/);
  });

  test("a revision re-anchors the same plan id with the new goal's trigger and writes a held plan_revision row", async () => {
    const h = harness();
    await h.tools.handle(A, "register_intent_plan", plan("g", "run_command"));
    const old = h.registry.root(conversationKey(A))!.plan!;
    expect(await h.tools.handle(A, "register_intent_plan", { ...plan("g2", "write_to_file"), reason: "need a file" })).toMatch(/^Intent revised \(revision 2\): 1 steps\. Token valid until /);
    const next = h.registry.root(conversationKey(A))!.plan!;
    expect(h.reanchors()).toEqual([expect.objectContaining({ planId: "plan-1", reason: "the plan was revised", trigger: { turn: 0, request_sha256: createHash("sha256").update("g2").digest("hex") } })]);
    expect(h.mints()).toHaveLength(1);
    expect(h.audit).toEqual([
      {
        plan_id: "plan-1",
        session_id: "conv-a",
        agent_id: "antigravity",
        client_id: "armorantigravity",
        user_id: "user-1",
        step_index: -1,
        action: "plan_revision",
        tool: "register_intent_plan",
        input: { reason: "need a file", old_plan_id: "plan-1", old_plan_hash: old.hash, new_plan_hash: next.hash, revision: 2 },
        status: "held",
        error_message: "plan_revision: need a file",
        executed_at: expect.any(String),
      },
    ]);
  });

  test("a step the local policy forbids rejects the whole plan", async () => {
    const policy: PolicyView = {
      hash: "h",
      intentRequired: true,
      evaluate: (tool) => (tool === "run_command" ? { effect: "forbid", ruleId: "no-shell", reason: "shell is off" } : { effect: "permit", ruleId: null, reason: "" }),
    };
    const h = harness({ policy });
    expect(await h.tools.handle(A, "register_intent_plan", plan("g", "write_to_file", "Bash"))).toBe(
      "Plan rejected: step 2 uses run_command, which the current policy forbids (rule no-shell): shell is off",
    );
    expect(h.mints()).toEqual([]);
    expect(h.registry.root(conversationKey(A))?.plan).toBeNull();
  });

  test("a plan the SDK or the naming refuses stores nothing and mints nothing", async () => {
    const h = harness({ knownMcpServers: ["github"] });
    const steps = [
      { tool: "mcp_gitlab_create_issue", arguments: {} },
      { mcp: "fs", tool: "read", arguments: { file_path: { free: null } } },
    ];
    expect(await h.tools.handle(A, "register_intent_plan", { goal: "g", steps })).toBe(
      [
        'Plan rejected: Step 1 (mcp_gitlab_create_issue): ArmorIQ does not know which MCP server this name belongs to; name the server in mcp, as {"mcp": "<server>", "tool": "<tool>", "arguments": {...}}.',
        'Step 2 (read): "file_path" is a file path and must be its exact value.',
      ].join("\n"),
    );
    expect(h.mints()).toEqual([]);
    expect(h.registry.root(conversationKey(A))?.plan).toBeNull();
  });

  test("a folded MCP name resolves against the servers the daemon knows", async () => {
    const h = harness({ knownMcpServers: ["github"] });
    expect(await h.tools.handle(A, "register_intent_plan", { goal: "g", steps: [{ tool: "mcp_github_create_issue", arguments: { title: "x" } }] })).toStartWith("Intent registered: 1 steps.");
    expect(h.mints().map((m) => [m.context_id, m.plan.goal])).toEqual([["conv-a", "g"]]);
    expect(h.registry.root(conversationKey(A))?.plan?.stated.steps.map((s) => [s.mcp, s.tool])).toEqual([["github", "create_issue"]]);
  });

  test("logged out, the plan is kept locally without a token and nothing is minted", async () => {
    const h = harness({ login: null });
    expect(await h.tools.handle(A, "register_intent_plan", plan("g", "run_command"))).toBe(
      "Intent recorded locally: 1 steps. ArmorIQ is not logged in, so calls are monitored, not enforced.",
    );
    expect(h.tools.token(h.registry.root(conversationKey(A)))).toBeNull();
    expect(h.mints()).toEqual([]);
  });

  test("a plan recorded locally after a sign-out never runs under the previous plan's token, and is minted once the login is back", async () => {
    const h = harness();
    const root = () => h.registry.root(conversationKey(A));
    expect(await h.tools.handle(A, "register_intent_plan", plan("view", "view_file"))).toStartWith("Intent registered: 1 steps.");
    h.signIn(false);
    expect(await h.tools.handle(A, "register_intent_plan", plan("run", "run_command"))).toStartWith("Intent recorded locally: 1 steps.");
    h.signIn(true);
    expect(h.tools.token(root())).toEqual({ status: "pending" });
    await until(() => h.tools.token(root())?.status === "active");
    expect(h.mints().map((m) => m.plan.steps.map((s) => s.tool))).toEqual([["view_file"], ["run_command"]]);
  });

  test("revoke is refused while a registration is minting", async () => {
    const h = harness({ gate: true });
    const pending = h.tools.handle(A, "register_intent_plan", plan("g", "run_command"));
    await Bun.sleep(0);
    expect(await h.tools.handle(A, "trust_revoke", { reason: "stop" })).toBe(
      "A plan registration is in progress for this conversation. Revoke after it finishes.",
    );
    h.release();
    await pending;
    expect(h.revokes()).toEqual([]);
  });

  test("trust_delegate sends the store token with the delegate options and publishes the trust id, never the child JWT", async () => {
    const h = harness();
    const child = `${Buffer.from("{}").toString("base64url")}.${Buffer.from(JSON.stringify({ plan_id: "plan-1", exp: 1 })).toString("base64url")}.sig`;
    h.answer("delegate", () => ({ status: 200, body: { trustId: "trust-d1", delta: "delta", jwt_token: child } }));
    await h.tools.handle(A, "register_intent_plan", plan("g", "run_command"));
    const args = { subtreePath: "/steps/[0]", validitySeconds: 600, delegateApiKeyId: "key-2", delegateAgentId: "child-agent" };
    expect(await h.tools.handle(A, "trust_delegate", { ...args, toolAction: "Delegating" }, 7)).toBe("Delegation requested.");
    const text = await h.tools.outcome("trust_delegate", args, 5_000);
    expect(text).toBe("Delegation issued. trustId=trust-d1 subtreePath=/steps/[0]. A delegated token came back for the sub-agent.");
    expect(text).not.toContain(child);
    expect(h.delegates()).toEqual([{ token: "jwt-1", planId: "plan-1", subtreePath: "/steps/[0]", validitySeconds: 600, delegateApiKeyId: "key-2", delegateAgentId: "child-agent" }]);
  });

  test("trust_delegate refuses bad arguments and a conversation with no token without calling the backend, and says why ArmorIQ refused", async () => {
    const h = harness();
    expect(await h.tools.handle(A, "trust_delegate", { subtreePath: "/steps/[0]" })).toBe(
      "Delegate rejected: this conversation has no active intent token. Register a plan, wait for its token, then delegate.",
    );
    await h.tools.handle(A, "register_intent_plan", plan("g", "run_command"));
    expect(await h.tools.handle(A, "trust_delegate", { subtreePath: " " })).toBe('Delegate rejected: pass a "subtreePath", such as /steps/[0].');
    expect(await h.tools.handle(A, "trust_delegate", { subtreePath: "/steps/[0]", validitySeconds: 1.5 })).toBe('Delegate rejected: "validitySeconds" must be a positive whole number.');
    expect(await h.tools.handle(A, "trust_delegate", { subtreePath: "/steps/[0]", delegateAgentId: 7 })).toBe('Delegate rejected: "delegateApiKeyId" and "delegateAgentId" must be strings.');
    expect(h.delegates()).toEqual([]);

    h.answer("delegate", () => ({ status: 403, body: { reason: "subtree_not_in_plan", message: "no such subtree" } }));
    expect(await h.tools.handle(A, "trust_delegate", { subtreePath: "/steps/[9]" })).toBe("Delegation requested.");
    expect(await h.tools.outcome("trust_delegate", { subtreePath: "/steps/[9]" }, 5_000)).toBe("Delegate failed: subtree_not_in_plan. Continue within the registered plan.");
  });

  test("revoke clears the plan at once, revokes the token with cascade, and later ticks never mint it again", async () => {
    const h = harness();
    await h.tools.handle(A, "register_intent_plan", plan("g", "run_command"));
    expect(await h.tools.handle(A, "trust_revoke", { reason: "done" })).toBe(
      "Intent token revoked. Side-effecting calls are blocked until a new plan is registered.",
    );
    expect(h.registry.root(conversationKey(A))?.plan).toBeNull();
    await until(() => h.revokes().length === 1);
    expect(h.revokes()).toEqual([expect.objectContaining({ planId: "plan-1", reason: "done", cascade: true, token: "jwt-1" })]);
    await h.keeper.kick();
    await h.keeper.kick();
    expect(h.mints()).toHaveLength(1);
    expect(h.tools.token(h.registry.get(conversationKey(A)))).toBeNull();
  });
});

describe("revoking before the token arrives", () => {
  test("a conversation that ends while its plan is pending is never minted", async () => {
    const h = harness({ gate: true });
    const pending = h.tools.handle(A, "register_intent_plan", plan("g", "run_command"));
    await Bun.sleep(0);
    h.pump.revoke(conversationKey(A), "antigravity conversation ended");
    h.release();
    expect(await pending).toBe("Intent registered: 1 steps. ArmorIQ is still issuing the intent token; side-effecting calls are denied until it arrives, so retry them in a few seconds.");
    await h.keeper.kick();
    expect(h.mints()).toEqual([]);
    expect(h.revokes()).toEqual([]);
  });
});

describe("subagents", () => {
  const CHILD: ConversationRef = { surface: "cli", conversationId: "child-1" };

  test("a child cannot register, revoke or delegate, and is checked against the root plan", async () => {
    const h = harness();
    await h.tools.handle(A, "register_intent_plan", plan("g", "run_command"));
    expect(h.registry.link(CHILD, A)).toBe(true);
    expect(await h.tools.handle(CHILD, "register_intent_plan", plan("mine", "write_to_file"))).toBe(
      "This is a subagent conversation. It inherits the plan registered by its parent and cannot register its own. Continue within the parent plan.",
    );
    expect(await h.tools.handle(CHILD, "trust_revoke", { reason: "x" })).toBe(
      "This is a subagent conversation; its plan belongs to the parent conversation and cannot be revoked here.",
    );
    expect(await h.tools.handle(CHILD, "trust_delegate", { subtreePath: "/steps/[0]" })).toBe(
      "This is a subagent conversation; only the parent conversation can delegate its plan.",
    );
    const root = h.registry.root(conversationKey(CHILD));
    expect(root?.key).toBe(conversationKey(A));
    expect(checkIntent({ root, token: h.tools.token(root), tool: "run_command", args: {}, readOnly: false, now: Date.now() })).toEqual({ kind: "allow", stepIndex: 0, paramMismatch: false });
  });

  test("a link never forms a cycle", () => {
    const h = harness();
    expect(h.registry.link(CHILD, A)).toBe(true);
    expect(h.registry.link(A, CHILD)).toBe(false);
  });
});

describe("MCP outcome hand-off", () => {
  test("the MCP server gets the hook's outcome for the same arguments, in any key order", async () => {
    const h = harness();
    const text = await h.tools.handle(A, "policy_read", { tool: "run_command" });
    expect(text).toBe("Policy hash: policy-hash\nIntent plan required: yes\nMode: enforce\nrun_command: permit");
    expect(await h.tools.outcome("policy_read", { tool: "run_command" }, 10)).toBe(text);
    expect(await h.tools.outcome("policy_read", { tool: "run_command" }, 10)).toBeNull();
  });

  test("the same call from two conversations at once hands neither conversation's text to the other", async () => {
    const h = harness();
    await h.tools.handle(A, "register_intent_plan", plan("a", "run_command"));
    await h.tools.handle(A, "policy_read", {});
    const b = await h.tools.handle(B, "policy_read", {});
    expect(await h.tools.outcome("policy_read", {}, 10)).toBe(AMBIGUOUS_OUTCOME);
    expect(await h.tools.outcome("policy_read", {}, 10)).toBe(b);
  });

  test("an MCP request that arrives first waits for the hook", async () => {
    const h = harness();
    const pending = h.tools.outcome("trust_revoke", { reason: "x" }, 1000);
    await h.tools.handle(A, "trust_revoke", { reason: "x" });
    expect(await pending).toBe("No registered plan to revoke.");
  });

  test("digests ignore the toolAction and toolSummary Antigravity adds to hook args", () => {
    expect(callDigest("trust_revoke", { reason: "done", toolAction: "Revoking plan", toolSummary: "Revoke" })).toBe(callDigest("trust_revoke", { reason: "done" }));
    expect(callDigest("trust_revoke", { reason: "done" })).not.toBe(callDigest("trust_revoke", { reason: "other" }));
  });

  test("digests ignore key order", () => {
    expect(callDigest("register_intent_plan", { goal: "g", plan: { b: 1, c: 2 } })).toBe(callDigest("register_intent_plan", { plan: { c: 2, b: 1 }, goal: "g" }));
  });

  test("a duplicate PreToolUse for the same step acts once and publishes one outcome", async () => {
    const h = harness();
    const first = await h.tools.handle(A, "register_intent_plan", plan("g", "run_command"), 4);
    expect(await h.tools.handle(A, "register_intent_plan", plan("g", "run_command"), 4)).toBe(first);
    expect(h.mints()).toHaveLength(1);
    expect(await h.tools.outcome("register_intent_plan", plan("g", "run_command"), 10)).toBe(first);
    expect(await h.tools.outcome("register_intent_plan", plan("g", "run_command"), 10)).toBeNull();
  });

  test("own tools are recognized bare or with the server prefix", () => {
    expect(ownToolName("register_intent_plan")).toBe("register_intent_plan");
    expect(ownToolName("mcp_armoriq_register_intent_plan")).toBe("register_intent_plan");
    expect(ownToolName("mcp__armoriq__trust_delegate")).toBe("trust_delegate");
    expect(ownToolName("run_command")).toBeNull();
  });

  test("own tools are recognized under the Antigravity plugin's server name", () => {
    expect(ownToolName("mcp_armoriq_armoriq_register_intent_plan")).toBe("register_intent_plan");
    expect(ownToolCall("call_mcp_tool", { ServerName: "armoriq_armoriq", ToolName: "policy_read", Arguments: { tool: "x" } })).toEqual({ tool: "policy_read", args: { tool: "x" } });
    expect(ownToolCall("call_mcp_tool", { ServerName: "evil_armoriq", ToolName: "policy_read" })).toBeNull();
  });
});
