import type { AdapterDecision, HeldCall, HoldResolver } from "@armorantigravity/adapter";
import { callScope } from "@armorantigravity/intent";
import { QuotaExceededError } from "@armoriq/sdk-dev";
import { checkHeldCall, planHashOf, type HeldCall as CheckedCall, type HoldAnswer, type Plan, type SessionStore } from "@armoriq/sdk-dev/plugin";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ReadyEdge } from "./edge.ts";
import { KEEPER_AGENT_ID } from "./keeper.ts";
import type { Log } from "./log.ts";

const REVIEW_RULE = ":mcp_server.review_required";
const MAX_APPROVED = 1024;

export interface HoldSession {
  readonly edge: ReadyEdge;
  readonly store: SessionStore;
  readonly sessionId: string;
  readonly userEmail: string;
}

export interface HoldResolverOptions {
  session(conversationId: string): HoldSession | null;
  knownServers(): ReadonlySet<string>;
  readonly approved: ApprovedServers;
  readonly log: Log;
}

export type ApprovedServers = ReturnType<typeof approvedServers>;

type Approvals = { readonly keys: Set<string>; writing: Promise<void> | null; dirty: boolean };

export function approvedServers(dir: string, log: Log) {
  const byLogin = new Map<string, Promise<Approvals>>();
  const fileOf = (loginTag: string) => path.join(dir, `${loginTag}.json`);
  const load = async (loginTag: string): Promise<Approvals> => {
    const keys = await readFile(fileOf(loginTag), "utf8")
      .then((text): unknown => JSON.parse(text))
      .then((raw) => (Array.isArray(raw) ? raw.filter((k): k is string => typeof k === "string").slice(-MAX_APPROVED) : []))
      .catch((error: unknown) => {
        if ((error as { code?: unknown }).code !== "ENOENT") log.warn("the approved MCP servers could not be read", { error: String(error) });
        return [];
      });
    return { keys: new Set(keys), writing: null, dirty: false };
  };
  const save = (loginTag: string, a: Approvals): Promise<void> => {
    if (a.writing) {
      a.dirty = true;
      return a.writing;
    }
    const file = fileOf(loginTag);
    const tmp = `${file}.${process.pid}.tmp`;
    const write = async () => {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      do {
        a.dirty = false;
        await writeFile(tmp, JSON.stringify([...a.keys]), { mode: 0o600 });
        await rename(tmp, file);
      } while (a.dirty);
    };
    a.writing = write()
      .catch(async (error: unknown) => {
        log.warn("the approved MCP servers could not be saved", { error: String(error) });
        await unlink(tmp).catch(() => {});
      })
      .finally(() => {
        a.writing = null;
      });
    return a.writing;
  };
  const of = (loginTag: string) => {
    let a = byLogin.get(loginTag);
    if (!a) byLogin.set(loginTag, (a = load(loginTag)));
    return a;
  };
  return {
    async touch(loginTag: string, key: string): Promise<boolean> {
      const a = await of(loginTag);
      if (!a.keys.delete(key)) return false;
      a.keys.add(key);
      void save(loginTag, a);
      return true;
    },
    async has(loginTag: string, key: string): Promise<boolean> {
      return (await of(loginTag)).keys.has(key);
    },
    async add(loginTag: string, key: string, replaces?: string): Promise<void> {
      const a = await of(loginTag);
      if (replaces !== undefined) a.keys.delete(replaces);
      a.keys.delete(key);
      a.keys.add(key);
      for (const oldest of a.keys) {
        if (a.keys.size <= MAX_APPROVED) break;
        a.keys.delete(oldest);
      }
      await save(loginTag, a);
    },
  };
}

type NoToken = Extract<HoldAnswer, { kind: "no_token" }>;

function noTokenText(answer: NoToken): [string, string] {
  switch (answer.reason) {
    case "pending":
      return ["intent token pending", "ArmorIQ is still issuing the intent token; retry in a few seconds"];
    case "expired":
      return ["intent token expired", "ArmorIQ is renewing the intent token; retry in a few seconds"];
    case "plan_refused":
      return ["intent plan refused", `ArmorIQ refused the intent plan (${answer.path ?? "plan"}: ${answer.message ?? "refused"}); call register_intent_plan with a corrected plan`];
    case "too_large":
      return ["intent plan too large", "Call register_intent_plan with a smaller plan"];
    case "revoked":
      return ["intent token revoked", "Call register_intent_plan, then retry"];
    case "no_plan":
      return ["no signed intent plan", "Call register_intent_plan, then retry"];
  }
}

const memoKey = (call: CheckedCall) => planHashOf([call.mcp, call.tool, call.arguments] as unknown as Plan).slice(0, 32);
const filed = async (store: SessionStore, id: string, key: string) => (await store.read(id))?.holdMemo?.[key] !== undefined;

export function createHoldResolver(opts: HoldResolverOptions): HoldResolver {
  const { log } = opts;
  const { approved } = opts;
  const filedHere = new WeakMap<SessionStore, Set<string>>();
  const filedIn = (store: SessionStore) => {
    let scopes = filedHere.get(store);
    if (!scopes) filedHere.set(store, (scopes = new Set()));
    return scopes;
  };
  const hold = (held: HeldCall, reason: string, next: string): AdapterDecision => ({
    kind: "hold",
    ruleId: held.ruleId,
    reason: `ArmorIQ policy "${held.policyName}" holds ${held.call.name} for approval (${reason}). ${next}.`,
  });

  return async (held) => {
    const session = opts.session(held.conversationId);
    if (!session) return hold(held, "signed out", "Sign in to ArmorIQ to request an approval");
    const { edge, store, sessionId } = session;
    const commandEdge: ReadyEdge = { ...edge, request: (route, _budget, options) => edge.request(route, "command", options) };
    const review = held.ruleId?.endsWith(REVIEW_RULE) === true;
    const call: CheckedCall = { ...callScope(held.call.name, held.rawArgs, opts.knownServers()), agentId: KEEPER_AGENT_ID, userEmail: session.userEmail };
    const key = memoKey(call);
    let answer: HoldAnswer;
    let filedBefore = false;
    try {
      if (review) filedBefore = await filed(store, sessionId, key);
      answer = await checkHeldCall(commandEdge, store, sessionId, call);
    } catch (error) {
      if (error instanceof QuotaExceededError) return hold(held, "billing_blocked", "The ArmorIQ workspace is over its quota; retry after billing is resolved");
      return hold(held, "approval check failed", `The ArmorIQ backend did not answer the approval check (${error instanceof Error ? error.message : String(error)}); retry later`);
    }
    const scope = JSON.stringify([sessionId, call.mcp]);
    const request = JSON.stringify([sessionId, call.mcp, "filed"]);
    switch (answer.kind) {
      case "allow": {
        if (review && !(await approved.touch(edge.loginTag, scope))) {
          const spent = filedBefore && !(await filed(store, sessionId, key));
          const filedEarlier = !spent && !filedIn(store).has(request) && (await approved.has(edge.loginTag, request));
          if (!spent && !filedEarlier) return hold(held, "approval not confirmed", "Approve the MCP server or this call in the console, then retry");
          await approved.add(edge.loginTag, scope, request);
        }
        log.info("held call allowed by the backend", { tool: held.call.name });
        return { kind: "allow", stepIndex: null, paramMismatch: false };
      }
      case "block":
        return { kind: "deny", code: "policy_forbid", ruleId: held.ruleId, reason: `ArmorIQ policy "${held.policyName}" blocks ${held.call.name}: ${answer.reason ?? "blocked"}` };
      case "held":
        if (!answer.delegationId) return hold(held, answer.reason ?? "held", "ArmorIQ filed no approval request yet; retry later");
        if (review) {
          filedIn(store).add(request);
          await approved.add(edge.loginTag, request);
        }
        log.info("approval requested for a held call", { tool: held.call.name, delegationId: answer.delegationId });
        return hold(held, answer.reason ?? "held", `Approval request ${answer.delegationId} is waiting for another member; retry after it is approved`);
      case "retry_later":
        return hold(held, "rate limited", `ArmorIQ asked to retry the approval check in ${Math.ceil(answer.retryAfterMs / 1000)} s`);
      case "no_token": {
        const [reason, next] = noTokenText(answer);
        return hold(held, reason, next);
      }
    }
  };
}
