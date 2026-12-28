import type { AuditRow, Log } from "@armorantigravity/core";
import { readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const OUTBOX_FILE = /^\d+-[0-9a-f]+\.jsonl$/;

type Line = { t?: unknown; id?: unknown; v?: unknown; ids?: unknown };

function pendingRows(text: string): Array<[string, AuditRow]> {
  const live = new Map<string, AuditRow>();
  for (const raw of text.split("\n")) {
    if (!raw) continue;
    let line: Line;
    try {
      line = JSON.parse(raw) as Line;
    } catch {
      continue;
    }
    if (line.t === "a" && typeof line.id === "string" && typeof line.v === "object" && line.v !== null) {
      live.delete(line.id);
      live.set(line.id, line.v as AuditRow);
    } else if (line.t === "k" && Array.isArray(line.ids)) {
      for (const id of line.ids) if (typeof id === "string") live.delete(id);
    }
  }
  return [...live.entries()];
}

export function migrateAuditOutbox(dataDir: string, append: (row: AuditRow) => void, log: Log): number {
  const root = path.join(dataDir, "outbox", "audit");
  let names: string[];
  try {
    names = readdirSync(root).filter((name) => OUTBOX_FILE.test(name)).sort();
  } catch {
    return 0;
  }
  let moved = 0;
  let skipped = 0;
  for (const name of names) {
    const file = path.join(root, name);
    const left: string[] = [];
    for (const [id, row] of pendingRows(readFileSync(file, "utf8"))) {
      try {
        append(row);
        moved += 1;
      } catch (error) {
        skipped += 1;
        left.push(JSON.stringify({ t: "a", id, v: row }));
        log.warn("old outbox audit row not moved; it stays for the next start", { error: String(error), tool: row.tool });
      }
    }
    try {
      if (left.length === 0) rmSync(file, { force: true });
      else {
        writeFileSync(`${file}.tmp`, `${left.join("\n")}\n`);
        renameSync(`${file}.tmp`, file);
      }
    } catch (error) {
      log.error("old outbox file not updated after the move", { error: String(error), file: name });
    }
  }
  if (moved || skipped) log.info("audit rows moved from the old outbox into the login's audit queue", { rows: moved, skipped, files: names.length });
  return moved;
}
