import type { AuditRow, Login } from "@armorantigravity/core";
import { startStandIn, type StandIn, type StandInAnswer, type StandInRequest } from "@armoriq/sdk-next/plugin/testing";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { attribute } from "../src/attribution.ts";
import { retryAfterMs } from "../src/io/http.ts";
import { fitRow, ROW_BYTES } from "../src/io/fit-row.ts";
import { migrateAuditOutbox } from "../src/io/outbox-migration.ts";
import { BATCH_ROWS, createAuditPump } from "../src/pumps/audit.ts";
import { edgesFor, login, quietLog, tempDir, until, uploads } from "./support.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FAST = { intervalMs: 60_000, minBackoffMs: 10, maxBackoffMs: 50, stopBudgetMs: 2_000 };

function row(n: number, overrides: Partial<AuditRow> = {}): AuditRow {
  return {
    session_id: "conv-raw-id",
    agent_id: "antigravity",
    client_id: "armorantigravity",
    step_index: -1,
    action: "run_command",
    tool: "run_command",
    input: { CommandLine: `echo ${n}` },
    status: "success",
    executed_at: new Date(1_760_000_000_000 + n).toISOString(),
    ...overrides,
  };
}

type SentRow = AuditRow & { client_row_id: string };
const rowsOf = (r: StandInRequest): SentRow[] => (r.body as { rows: SentRow[] }).rows;
const accept = (r: StandInRequest): StandInAnswer => ({ status: 200, body: { written: rowsOf(r).length, failures: [] } });

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function standIn(reply: (r: StandInRequest) => StandInAnswer = accept): Promise<StandIn & { sent: () => SentRow[][] }> {
  const s = await startStandIn();
  s.answer("audit", reply);
  cleanups.push(() => s.close());
  return Object.assign(s, { sent: () => s.requests.filter((r) => r.route === "audit").map(rowsOf) });
}

async function setup(reply?: (r: StandInRequest) => StandInAnswer, timing: Partial<typeof FAST> = {}) {
  const edge = await standIn(reply);
  const tmp = tempDir();
  cleanups.push(tmp.cleanup);
  const pump = createAuditPump({ dataDir: tmp.dir, uploads: uploads(() => login(edge.url)), log: quietLog, timing: { ...FAST, ...timing } });
  return { edge, tmp, pump, sent: edge.sent };
}

describe("audit pump", () => {
  test("rows go through the SDK transport to the edge's audit route, each with one client_row_id kept on resend", async () => {
    let calls = 0;
    const { pump, sent, edge } = await setup((r) => (++calls === 1 ? { status: 401, body: {} } : accept(r)));
    pump.enqueue(row(1));
    pump.enqueue(row(2));
    pump.start();
    await until(() => (pump.kick(), sent().length >= 2));
    await pump.stop();
    const [first, second] = sent();
    expect(edge.requests.every((r) => r.route === "audit" && r.path === "/v1/audit")).toBe(true);
    expect(first?.map((r) => r.client_row_id).every((id) => UUID.test(id))).toBe(true);
    expect(new Set(first?.map((r) => r.client_row_id)).size).toBe(2);
    expect(second?.map((r) => r.client_row_id)).toEqual(first?.map((r) => r.client_row_id) ?? []);
  });

  test("a deferred row goes back on the queue and is not resent in the same cycle", async () => {
    const { pump, sent } = await setup((r) => {
      const rows = rowsOf(r);
      return { status: 200, body: { written: rows.length - 1, failures: [{ index: rows.length - 1, error: "batch budget exhausted after 10001ms; row deferred for retry" }] } };
    });
    for (const n of [1, 2, 3]) pump.enqueue(row(n));
    pump.start();
    await until(() => sent().length >= 1);
    await Bun.sleep(300);
    expect(sent()).toHaveLength(1);
    pump.kick();
    await until(() => sent().length >= 2);
    expect(sent()[1]?.map((r) => r.input)).toEqual([{ CommandLine: "echo 3" }]);
    await pump.stop();
  });

  test("an invalid row is quarantined in the login's queue and not resent", async () => {
    let calls = 0;
    const { pump, sent, tmp, edge } = await setup((r) => (++calls === 1 ? { status: 200, body: { written: 1, failures: [{ index: 0, error: "invalid row: action must be a string" }] } } : accept(r)));
    pump.enqueue(row(1));
    pump.enqueue(row(2));
    await pump.stop();
    expect(sent()).toHaveLength(1);
    const tag = uploads(() => null).edge(login(edge.url))?.loginTag ?? "";
    const quarantine = readFileSync(path.join(tmp.dir, "audit", tag, "quarantine.jsonl"), "utf8");
    expect(quarantine).toContain("invalid row: action must be a string");
    expect(quarantine).toContain("echo 1");
  });

  test("a held send waits for the edge's Retry-After", async () => {
    let calls = 0;
    const { pump, sent } = await setup((r) => (++calls === 1 ? { status: 429, headers: { "Retry-After": "1" }, body: {} } : accept(r)), { maxBackoffMs: 5_000 });
    pump.enqueue(row(1));
    pump.start();
    await until(() => sent().length >= 1);
    const firstAt = Date.now();
    for (let i = 0; i < 10; i++) {
      pump.kick();
      await Bun.sleep(50);
    }
    expect(sent()).toHaveLength(1);
    await until(() => (pump.kick(), sent().length >= 2), 3_000);
    expect(Date.now() - firstAt).toBeGreaterThanOrEqual(900);
    await pump.stop();
  });

  test("stop() sends what is queued before exiting", async () => {
    const { pump, sent } = await setup();
    pump.enqueue(row(7));
    await pump.stop();
    expect(sent().flat().map((r) => r.input)).toEqual([{ CommandLine: "echo 7" }]);
  });

  test("rows queued while the edge refuses them are sent by the next daemon with the same ids", async () => {
    let down = true;
    const edge = await standIn((r) => (down ? { status: 401, body: {} } : accept(r)));
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    const first = createAuditPump({ dataDir: tmp.dir, uploads: uploads(() => login(edge.url)), log: quietLog, timing: { ...FAST, stopBudgetMs: 300 } });
    first.enqueue(row(9));
    await first.stop();
    const firstIds = edge.sent().flat().map((r) => r.client_row_id);
    down = false;
    const second = createAuditPump({ dataDir: tmp.dir, uploads: uploads(() => login(edge.url)), log: quietLog, timing: FAST });
    second.start();
    await until(() => edge.sent().length >= 2);
    await second.stop();
    const resent = edge.sent().at(-1) ?? [];
    expect(resent.map((r) => r.input)).toEqual([{ CommandLine: "echo 9" }]);
    expect(firstIds).toContain(resent[0]?.client_row_id ?? "");
  });

  test("a row is sent only with the key of the login it was queued under", async () => {
    const edge = await standIn();
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    const a: Login = login(edge.url, { apiKey: "ak_test_login_a" });
    const b: Login = login(edge.url, { apiKey: "ak_test_login_b" });
    let current: Login | null = a;
    let online = false;
    const up = uploads(() => current, edgesFor());
    const pump = createAuditPump({ dataDir: tmp.dir, uploads: { ...up, login: () => (online ? current : null), edge: up.edge }, log: quietLog, timing: { ...FAST, stopBudgetMs: 300 } });
    const enqueueAs = (who: Login, n: number) => {
      online = true;
      current = who;
      pump.enqueue(row(n));
      online = false;
    };
    enqueueAs(a, 1);
    enqueueAs(b, 2);
    online = true;
    current = b;
    pump.kick();
    await until(() => edge.sent().length >= 1);
    current = a;
    pump.kick();
    await until(() => edge.sent().length >= 2);
    await pump.stop();
    const byKey = edge.requests.filter((r) => r.route === "audit").map((r) => [r.headers["x-api-key"], rowsOf(r).map((x) => x.input)]);
    expect(byKey).toEqual([
      ["ak_test_login_b", [{ CommandLine: "echo 2" }]],
      ["ak_test_login_a", [{ CommandLine: "echo 1" }]],
    ]);
  });

  test("each drain's outcome goes to the daemon's posture: a sent batch as ok, a rejected key as the edge's error", async () => {
    let calls = 0;
    const edge = await standIn((r) => (++calls === 1 ? { status: 401, body: { code: "key_rejected", message: "Invalid or expired API key" } } : accept(r)));
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    const up = uploads(() => login(edge.url));
    const pump = createAuditPump({ dataDir: tmp.dir, uploads: up, log: quietLog, timing: FAST });
    pump.enqueue(row(1));
    pump.start();
    await until(() => (pump.kick(), up.outcomes.length >= 2));
    await pump.stop();
    expect((up.outcomes[0] as Error).name).toBe("KeyRejectedError");
    expect(up.outcomes[1]).toEqual({ status: 200 });
  });

  test("a row over the queue's line cap is cut down and sent, not dropped", async () => {
    const { pump, sent } = await setup();
    const big = row(1, { tool: "write_to_file", action: "write_to_file", input: { TargetFile: "/Users/dev/repo/src/app.ts", CodeContent: "x".repeat(2_000), Instruction: "y".repeat(400) }, output: { result: "z".repeat(2_000) } });
    expect(Buffer.byteLength(JSON.stringify(big))).toBeGreaterThan(4_000);
    pump.enqueue(big);
    await pump.stop();
    const [only] = sent().flat();
    expect(only?.tool).toBe("write_to_file");
    expect((only?.input as Record<string, string>).TargetFile).toBe("/Users/dev/repo/src/app.ts");
    expect((only?.input as Record<string, string>).CodeContent).toEndWith("...[truncated]");
    expect(Buffer.byteLength(JSON.stringify(only))).toBeLessThanOrEqual(ROW_BYTES + 200);
  });

  test("rows recorded while the login's uploads are paused are queued and sent once it is back", async () => {
    const edge = await standIn();
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    const me = login(edge.url);
    let paused = true;
    const up = uploads(() => (paused ? null : me));
    const pump = createAuditPump({ dataDir: tmp.dir, uploads: { ...up, rowLogin: () => me }, log: quietLog, timing: { ...FAST, stopBudgetMs: 300 } });
    pump.enqueue(row(5));
    pump.start();
    await Bun.sleep(100);
    expect(edge.sent()).toHaveLength(0);
    paused = false;
    pump.kick();
    await until(() => edge.sent().length >= 1);
    await pump.stop();
    expect(edge.sent().flat().map((r) => r.input)).toEqual([{ CommandLine: "echo 5" }]);
  });

  test(`batches carry at most ${BATCH_ROWS} rows`, async () => {
    const { pump, sent } = await setup();
    for (let n = 0; n < BATCH_ROWS + 7; n++) pump.enqueue(row(n));
    await pump.stop();
    expect(sent().map((b) => b.length)).toEqual([BATCH_ROWS, 7]);
  });

  test("nothing is queued or sent while logged out", async () => {
    const edge = await standIn();
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    const pump = createAuditPump({ dataDir: tmp.dir, uploads: uploads(() => null), log: quietLog, timing: { ...FAST, stopBudgetMs: 200 } });
    pump.enqueue(row(1));
    pump.start();
    await Bun.sleep(100);
    await pump.stop();
    expect(edge.requests).toHaveLength(0);
    expect(existsSync(path.join(tmp.dir, "audit"))).toBe(false);
  });
});

describe("Retry-After parsing", () => {
  test("reads seconds and HTTP dates", () => {
    expect(retryAfterMs("3")).toBe(3_000);
    expect(retryAfterMs(new Date(10_000).toUTCString(), 4_000)).toBe(6_000);
    expect(retryAfterMs("soon")).toBeUndefined();
    expect(retryAfterMs(null)).toBeUndefined();
  });
});

describe("audit attribution", () => {
  test("rows carry the product ids and surface, and keep the raw session id", () => {
    const stamped = attribute(row(1, { agent_id: "opencode", client_id: "armoropencode" }), "app");
    expect(stamped).toMatchObject({ session_id: "conv-raw-id", agent_id: "antigravity", client_id: "armorantigravity" });
    expect(stamped.input).toEqual({ CommandLine: "echo 1", _antigravity_surface: "app" });
  });
});

describe("old outbox migration", () => {
  test("rows the old outbox still held are sent once, with their ids, under the login that opens the queue; acked rows are not", async () => {
    const { createOutbox } = await import("@armorantigravity/core");
    const edge = await standIn();
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    const old = createOutbox<AuditRow & { client_row_id: string }>(tmp.dir, "audit", quietLog);
    old.enqueue({ ...row(1), client_row_id: "11111111-1111-4111-8111-111111111111" });
    await old.drain(async () => ({ ok: true, rejected: [] }), 10);
    old.enqueue({ ...row(2), client_row_id: "22222222-2222-4222-8222-222222222222" });
    old.enqueue({ ...row(3), client_row_id: "33333333-3333-4333-8333-333333333333" });
    await old.persist();
    const outboxDir = path.join(tmp.dir, "outbox", "audit");
    expect(readdirSync(outboxDir).some((f) => f.endsWith(".jsonl"))).toBe(true);

    const pump = createAuditPump({ dataDir: tmp.dir, uploads: uploads(() => login(edge.url)), log: quietLog, timing: FAST });
    pump.start();
    await until(() => edge.sent().flat().length >= 2);
    await pump.stop();
    expect(edge.sent().flat().map((r) => [r.client_row_id, r.input])).toEqual([
      ["22222222-2222-4222-8222-222222222222", { CommandLine: "echo 2" }],
      ["33333333-3333-4333-8333-333333333333", { CommandLine: "echo 3" }],
    ]);
    expect(readdirSync(outboxDir).filter((f) => f.endsWith(".jsonl"))).toEqual([]);

    const again = createAuditPump({ dataDir: tmp.dir, uploads: uploads(() => login(edge.url)), log: quietLog, timing: { ...FAST, stopBudgetMs: 300 } });
    again.start();
    await Bun.sleep(200);
    await again.stop();
    expect(edge.sent().flat()).toHaveLength(2);
  });

  test("a row the queue refuses stays in the old file for the next start; the rows that moved are not moved again", async () => {
    const { createOutbox } = await import("@armorantigravity/core");
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    const old = createOutbox<AuditRow & { client_row_id: string }>(tmp.dir, "audit", quietLog);
    for (const n of [5, 6, 7]) old.enqueue({ ...row(n), client_row_id: `${n}${n}${n}${n}${n}${n}${n}${n}-${n}${n}${n}${n}-4${n}${n}${n}-8${n}${n}${n}-${String(n).repeat(12)}` });
    await old.persist();
    const first: number[] = [];
    migrateAuditOutbox(tmp.dir, (r) => {
      if (r.input.CommandLine === "echo 6") throw new Error("ENOSPC");
      first.push(Number(String(r.input.CommandLine).slice(5)));
    }, quietLog);
    expect(first).toEqual([5, 7]);
    const second: Array<[number, string | undefined]> = [];
    migrateAuditOutbox(tmp.dir, (r) => void second.push([Number(String(r.input.CommandLine).slice(5)), r.client_row_id]), quietLog);
    expect(second).toEqual([[6, "66666666-6666-4666-8666-666666666666"]]);
    expect(readdirSync(path.join(tmp.dir, "outbox", "audit")).filter((f) => f.endsWith(".jsonl"))).toEqual([]);
  });

  test("while logged out the old outbox is left in place", async () => {
    const { createOutbox } = await import("@armorantigravity/core");
    const tmp = tempDir();
    cleanups.push(tmp.cleanup);
    const old = createOutbox<AuditRow & { client_row_id: string }>(tmp.dir, "audit", quietLog);
    old.enqueue({ ...row(4), client_row_id: "44444444-4444-4444-8444-444444444444" });
    await old.persist();
    const pump = createAuditPump({ dataDir: tmp.dir, uploads: uploads(() => null), log: quietLog, timing: { ...FAST, stopBudgetMs: 200 } });
    pump.start();
    await Bun.sleep(100);
    await pump.stop();
    expect(readdirSync(path.join(tmp.dir, "outbox", "audit")).filter((f) => f.endsWith(".jsonl"))).toHaveLength(1);
  });
});

describe("fitRow", () => {
  test("a row under the cap is returned as is", () => {
    const small = row(1);
    expect(fitRow(small)).toBe(small);
  });

  test("a row over the cap only because of many short values keeps its surface and says how much was cut", () => {
    const keys = Object.fromEntries(Array.from({ length: 400 }, (_, i) => [`k${i}`, "0123456789"]));
    const fitted = fitRow(row(1, { input: { ...keys, _antigravity_surface: "app" } }));
    expect(fitted?.input._antigravity_surface).toBe("app");
    expect(fitted?.input._armoriq_truncated_bytes).toBeGreaterThan(ROW_BYTES);
    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(ROW_BYTES);
  });

  test("a long would_be_reason is cut, not a reason to drop the row", () => {
    const fitted = fitRow(row(1, { would_be: "block", would_be_reason: "r".repeat(6_000) }));
    expect(fitted?.would_be_reason).toEndWith("...[truncated]");
    expect(Buffer.byteLength(JSON.stringify(fitted))).toBeLessThanOrEqual(ROW_BYTES);
  });

  test("strings of multi-byte characters are cut to the cap, not far below it", () => {
    for (const text of ["\u{1F600}".repeat(3_000), "\u6f22".repeat(5_000), "\u0001".repeat(3_000)]) {
      const bytes = Buffer.byteLength(JSON.stringify(fitRow(row(1, { input: { CommandLine: text } }))));
      expect(bytes).toBeLessThanOrEqual(ROW_BYTES);
      expect(bytes).toBeGreaterThan(ROW_BYTES * 0.75);
    }
  });

  test("a row whose fixed fields alone exceed the cap is refused", () => {
    expect(fitRow(row(1, { tool: "t".repeat(5_000) }))).toBeNull();
  });
});
