import { describe, expect, test } from "bun:test";
import { createUsageClient, parseSessionState } from "../src/io/backend-usage.ts";
import { repoOf, sessionTitle, toStepUsage } from "../src/usage/source.ts";
import { edgesFor, login, stubBackend, uploads } from "./support.ts";

const ROOT = "conv-root-7f3a";

describe("usage client", () => {
  const batch = { generation: "0b9f6c56-3d0e-4c4e-9c55-2f1f4c6b8a10", batchId: "1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f", snapshots: [], calls: [], sessions: [{ sessionId: ROOT, title: "Refactor auth", titleSource: "antigravity-session-title", titleUpdatedAt: new Date(0).toISOString() }] };

  test("a login origin with no paired proxy keeps usage for later instead of refusing it", async () => {
    const up = uploads(() => null, edgesFor(undefined, () => undefined));
    const client = await createUsageClient(login("http://127.0.0.1:9"), up);
    expect(await client.initialize()).toMatchObject({ ok: false, retryable: true });
    expect(await client.send(batch)).toMatchObject({ ok: false, retryable: true });
    expect(await client.reportRun("not-a-uuid", { mode: "history", sequence: 1, phase: "discovering", discovered: 0 })).toMatchObject({ ok: false, retryable: false });
    expect(up.reports).toEqual([]);
  });

  test("usage goes to the proxy, a rejected key is held and a relogin refusal asks for relogin", async () => {
    const answers = [{ status: 401, body: { code: "key_rejected" } }, { status: 403, body: { error: "relogin_required", reason: "this key was replaced" } }];
    const backend = stubBackend({ "POST /v1/usage/batch": () => answers.shift() ?? { status: 500 } });
    const origin = stubBackend({});
    try {
      const up = uploads(() => null, edgesFor(undefined, () => backend.url));
      const client = await createUsageClient(login(origin.url), up);
      expect(await client.send(batch)).toMatchObject({ ok: false, status: 401, retryable: true });
      expect(await client.send(batch)).toMatchObject({ ok: false, status: 403, retryable: true, relogin: true });
      expect(up.reports).toEqual([{ status: 401, body: expect.anything() }, { status: 403, body: { error: "relogin_required" } }]);
      expect(origin.requests).toEqual([]);
      expect(backend.requests.length).toBeGreaterThan(0);
      expect(backend.requests.map((r) => r.headers.get("x-api-key"))).toEqual(backend.requests.map(() => login(origin.url).apiKey));
    } finally {
      backend.stop();
      origin.stop();
    }
  });

  test("a session file that does not parse yields an empty state instead of throwing", () => {
    expect(parseSessionState(null)).toEqual({ steps: [] });
    expect(parseSessionState({ steps: [{ sessionId: 1 }], sentCalls: ["a", 2] })).toEqual({ steps: [] });
  });
});

describe("usage source helpers", () => {
  test("a subagent call is filed under the root and keyed by the child", () => {
    const step = toStepUsage(ROOT, "conv-child", { key: "k1", model: "gemini-3.8-flash", at: 5, inputTokens: 3, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }, "");
    expect(step).toMatchObject({ sessionId: ROOT, messageId: "conv-child", partId: "k1" });
    expect(toStepUsage(ROOT, ROOT, { key: "k0", model: "m", at: 5, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 9 }, "")).toBeNull();
  });

  test("repo is the workspace path, never a bare /", () => {
    expect(repoOf(["/Users/dev/repo"])).toBe("/Users/dev/repo");
    expect(repoOf(["/"])).toBe("");
    expect(repoOf([])).toBe("");
  });

  test("titles skip placeholders and carry the antigravity source", () => {
    expect(sessionTitle(ROOT, { text: "  New conversation ", at: 0 })).toBeNull();
    expect(sessionTitle(ROOT, { text: "Refactor   auth", at: 0 })).toEqual({ sessionId: ROOT, title: "Refactor auth", titleSource: "antigravity-session-title", titleUpdatedAt: new Date(0).toISOString() });
  });
});
