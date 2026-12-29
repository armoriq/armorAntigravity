import type { AuditRow } from "@armorantigravity/core";
import { auditQueue, type AuditQueue } from "@armoriq/sdk-next/plugin";
import { setTimeout as sleep } from "node:timers/promises";
import type { EvidenceDeps, ReadyEdge } from "../context.ts";
import { fitRow } from "../io/fit-row.ts";
import { migrateAuditOutbox } from "../io/outbox-migration.ts";

export interface AuditPump {
  readonly name: "audit";
  enqueue(row: AuditRow): void;
  start(): void;
  kick(): void;
  stop(): Promise<void>;
}

export type PumpTiming = { intervalMs: number; minBackoffMs: number; maxBackoffMs: number; stopBudgetMs: number };
export const DEFAULT_TIMING: PumpTiming = { intervalMs: 5_000, minBackoffMs: 5_000, maxBackoffMs: 600_000, stopBudgetMs: 2_000 };

const retryAfterOf = (error: unknown): number | undefined => {
  const value = (error as { retryAfterMs?: unknown } | null)?.retryAfterMs;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
};

export const BATCH_ROWS = 25;

export function createAuditPump(deps: EvidenceDeps & { timing?: Partial<PumpTiming> }): AuditPump {
  const { uploads, log, dataDir } = deps;
  const timing = { ...DEFAULT_TIMING, ...deps.timing };
  const queues = new Map<string, AuditQueue>();
  let interval: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | null = null;
  let again = false;
  let stopped = false;
  let failures = 0;
  let blockedUntil = 0;
  let migrated = false;

  function queueFor(edge: ReadyEdge): AuditQueue {
    let queue = queues.get(edge.loginTag);
    if (!queue) {
      queue = auditQueue(edge, dataDir, { batchRows: BATCH_ROWS });
      queues.set(edge.loginTag, queue);
    }
    return queue;
  }

  function queueOf(login: ReturnType<typeof uploads.login>): AuditQueue | null {
    const edge = login ? uploads.edge(login) : null;
    return edge ? queueFor(edge) : null;
  }

  function migrateOnce(queue: AuditQueue): void {
    if (migrated) return;
    migrated = true;
    try {
      migrateAuditOutbox(dataDir, (row) => {
        const fitted = fitRow(row);
        if (!fitted) throw new Error("row does not fit the audit queue's line cap");
        queue.append(fitted);
      }, log);
    } catch (error) {
      log.error("old audit outbox not moved", { error: String(error) });
    }
  }

  function backoff(retryAfterMs: number | undefined): void {
    failures += 1;
    const ceiling = Math.min(timing.maxBackoffMs, timing.minBackoffMs * 2 ** (failures - 1));
    const jittered = ceiling / 2 + Math.random() * (ceiling / 2);
    blockedUntil = Date.now() + Math.max(jittered, Math.min(retryAfterMs ?? 0, timing.maxBackoffMs));
  }

  async function cycle(): Promise<void> {
    while (!stopped) {
      if (Date.now() < blockedUntil) return;
      again = false;
      const login = uploads.login();
      const queue = queueOf(login);
      if (!login || !queue) return;
      migrateOnce(queue);
      let result: Awaited<ReturnType<AuditQueue["drainOnce"]>>;
      try {
        result = await queue.drainOnce();
      } catch (error) {
        uploads.outcome(login, error);
        backoff(retryAfterOf(error));
        log.warn("audit send failed, backing off", { reason: String(error), untilMs: blockedUntil - Date.now() });
        return;
      }
      if (result.status === "held") {
        blockedUntil = Date.now() + Math.min(result.retryAfterMs, timing.maxBackoffMs);
        log.warn("audit send held by the edge", { retryAfterMs: result.retryAfterMs });
        return;
      }
      if (result.status !== "sent") {
        if (result.status === "idle" && again) continue;
        return;
      }
      uploads.outcome(login, { status: 200 });
      failures = 0;
      if (result.quarantined) log.warn("audit rows quarantined", { count: result.quarantined });
      if (result.requeued) return;
    }
  }

  function kick(): void {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = cycle()
      .catch((error) => log.error("audit pump failed", { error: String(error) }))
      .finally(() => {
        running = null;
      });
  }

  return {
    name: "audit",
    enqueue(row) {
      const queue = queueOf(uploads.rowLogin());
      if (!queue) return;
      const fitted = fitRow(row);
      if (!fitted) {
        log.error("audit row too large to queue", { tool: row.tool });
        return;
      }
      try {
        queue.append(fitted);
      } catch (error) {
        log.error("audit row not queued", { error: String(error), tool: row.tool });
      }
    },
    start() {
      if (interval || stopped) return;
      interval = setInterval(kick, timing.intervalMs);
      interval.unref?.();
      kick();
    },
    kick,
    async stop() {
      if (stopped) return;
      clearInterval(interval);
      await Promise.race([(running ?? Promise.resolve()).then(cycle).catch(() => {}), sleep(timing.stopBudgetMs, undefined, { ref: false })]);
      stopped = true;
    },
  };
}
