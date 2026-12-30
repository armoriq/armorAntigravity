import { mapToolCall, type HeldCall, type HoldResolver } from "@armorantigravity/adapter";
import { createSessionStores } from "@armorantigravity/intent";
import { startStandIn, type StandIn } from "@armoriq/sdk-dev/plugin/testing";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createEdges, type ReadyEdge } from "../src/edge.ts";
import { approvedServers, createHoldResolver, type HoldSession } from "../src/hold.ts";

const quiet = { info() {}, warn() {}, error() {} };
const writeArgs = { TargetFile: "/ws/notes.txt", CodeContent: "spike", toolAction: "Writing", toolSummary: "notes" };
const POLICY = 'ArmorIQ policy "no-file-writes" holds write_to_file for approval';

let csrg: StandIn;
let edge: ReadyEdge;
let stores: ReturnType<typeof createSessionStores>;
let signedIn: boolean;
let approvalsDir: string;
let resolve: HoldResolver;

beforeEach(async () => {
  csrg = await startStandIn();
  const ready = createEdges({ product: "armorantigravity", version: "0.0.0" }, { ARMORIQ_PROXY_URL: csrg.url, ARMORIQ_CSRG_URL: csrg.url }).for({ backend: csrg.url, apiKey: "ak_test_hold" });
  if (!ready) throw new Error("no edge for the stand-in");
  edge = ready;
  stores = createSessionStores();
  signedIn = true;
  approvalsDir = path.join(mkdtempSync(path.join(tmpdir(), "agd-hold-")), "approvals");
  resolve = resolver();
});
afterEach(() => {
  csrg.close();
  rmSync(path.dirname(approvalsDir), { recursive: true, force: true });
});

const store = () => stores.for(edge.loginTag, "ide");
const resolver = () =>
  createHoldResolver({
    session: (id): HoldSession | null => (signedIn ? { edge, store: store(), sessionId: id, userEmail: "dev@acme.test" } : null),
    knownServers: () => new Set(["github"]),
    approved: approvedServers(approvalsDir, quiet),
    log: quiet,
  });
const checks = () => csrg.requests.filter((r) => r.route === "check").map((r) => r.body as Record<string, unknown>);

function held(): HeldCall {
  return { conversationId: "conv-1", stepIdx: 3, call: mapToolCall({ name: "write_to_file", args: writeArgs }), rawArgs: writeArgs, policyName: "no-file-writes", ruleId: "v2:p1:write_to_file#0", reason: "requires approval" };
}

test("signed out or no plan keeps the call held and sends no check", async () => {
  signedIn = false;
  expect(await resolve(held())).toEqual({ kind: "hold", ruleId: "v2:p1:write_to_file#0", reason: `${POLICY} (signed out). Sign in to ArmorIQ to request an approval.` });
  signedIn = true;
  expect(await resolve(held())).toEqual({ kind: "hold", ruleId: "v2:p1:write_to_file#0", reason: `${POLICY} (no signed intent plan). Call register_intent_plan, then retry.` });
  expect(checks()).toEqual([]);
});

const mcpArgs = { ServerName: "github", ToolName: "create_issue", Arguments: { title: "x" } };
const review = (conversationId: string): HeldCall => ({
  conversationId,
  stepIdx: 1,
  call: mapToolCall({ name: "call_mcp_tool", args: mcpArgs }),
  rawArgs: mcpArgs,
  policyName: "MCP server review",
  ruleId: "v2:p1:mcp_server.review_required",
  reason: "requires approval",
});
const ALLOW = { kind: "allow", stepIndex: null, paramMismatch: false } as const;

function reviewBackend(): { filing: boolean } {
  const state = { filing: true };
  csrg.answer("check", (r) => {
    const body = r.body as { session_id: string; delegation_id?: string };
    if (state.filing && !body.delegation_id) return { status: 200, body: { allowed: false, enforcementAction: "hold", approval: { delegationId: `req-${body.session_id}` } } };
    return { status: 200, body: { allowed: true, enforcementAction: "allow" } };
  });
  return state;
}

async function activate(id: string): Promise<void> {
  const token = { jwtToken: "jwt-1", planId: "plan-1", planHash: "h", expiresAt: Date.now() / 1000 + 3600, plan: {} };
  await store().update(id, 0, (r) => ({ ...r, state: { kind: "active", plan: {}, token, receivedAt: Date.now(), validitySeconds: 3600 } }));
}

async function confirm(id: string): Promise<void> {
  await activate(id);
  expect(await resolve(review(id))).toMatchObject({ kind: "hold" });
  expect(await resolve(review(id))).toEqual(ALLOW);
}

test("the confirmed review approvals keep 1024 conversations and drop the least recently used", async () => {
  const backend = reviewBackend();
  for (let i = 0; i < 1024; i++) await confirm(`conv-${i}`);
  backend.filing = false;
  expect(await resolve(review("conv-0"))).toEqual(ALLOW);
  backend.filing = true;
  await confirm("conv-1024");
  backend.filing = false;
  expect(await resolve(review("conv-0"))).toEqual(ALLOW);
  expect(await resolve(review("conv-1024"))).toEqual(ALLOW);
  expect(await resolve(review("conv-2"))).toEqual(ALLOW);
  expect(await resolve(review("conv-1"))).toMatchObject({ kind: "hold", reason: expect.stringContaining("(approval not confirmed)") });
}, 60_000);

test("a confirmed review approval survives a daemon restart over the same data dir", async () => {
  const backend = reviewBackend();
  await confirm("conv-1");
  backend.filing = false;
  resolve = resolver();
  expect(await resolve(review("conv-1"))).toEqual(ALLOW);
  approvalsDir = path.join(path.dirname(approvalsDir), "elsewhere");
  resolve = resolver();
  expect(await resolve(review("conv-1"))).toMatchObject({ kind: "hold", reason: expect.stringContaining("(approval not confirmed)") });
});

test("a review request filed before a restart is confirmed by the backend's allow after it, and an allow for a scope never filed stays held", async () => {
  const backend = reviewBackend();
  await activate("conv-1");
  expect(await resolve(review("conv-1"))).toMatchObject({ kind: "hold", reason: expect.stringContaining("Approval request req-conv-1") });
  backend.filing = false;
  stores = createSessionStores();
  resolve = resolver();
  await activate("conv-1");
  await activate("conv-2");
  expect(await resolve(review("conv-2"))).toMatchObject({ kind: "hold", reason: expect.stringContaining("(approval not confirmed)") });
  expect(await resolve(review("conv-1"))).toEqual(ALLOW);
  const other = { ServerName: "github", ToolName: "list_issues", Arguments: { state: "open" } };
  expect(await resolve({ ...review("conv-1"), call: mapToolCall({ name: "call_mcp_tool", args: other }), rawArgs: other })).toEqual(ALLOW);
  stores = createSessionStores();
  resolve = resolver();
  await activate("conv-1");
  expect(await resolve(review("conv-1"))).toEqual(ALLOW);
  expect(JSON.parse(readFileSync(path.join(approvalsDir, `${edge.loginTag}.json`), "utf8"))).toEqual([JSON.stringify(["conv-1", "github"])]);
});
