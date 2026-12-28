import type { AuditRow } from "@armorantigravity/core";

export const ROW_BYTES = 3_800;
const MARK = "...[truncated]";
const MIN_KEEP = 32;
const FREE_TEXT = ["error_message", "would_be_reason"] as const;

type Holder = Record<string, unknown> | unknown[];
type Leaf = { holder: Holder; key: string | number; value: string };

function leaves(value: unknown, out: Leaf[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => (typeof item === "string" ? out.push({ holder: value, key: i, value: item }) : leaves(item, out)));
  } else if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "string") out.push({ holder: value as Record<string, unknown>, key, value: item });
      else leaves(item, out);
    }
  }
}

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function set(leaf: Leaf, value: string): void {
  if (Array.isArray(leaf.holder)) leaf.holder[leaf.key as number] = value;
  else leaf.holder[leaf.key as string] = value;
}

function cutLongest(row: AuditRow & Record<string, unknown>, limit: number): boolean {
  const found: Leaf[] = [];
  leaves(row.input, found);
  leaves(row.output, found);
  for (const key of FREE_TEXT) if (typeof row[key] === "string") found.push({ holder: row, key, value: row[key] as string });
  const longest = found.filter((l) => l.value.length > MIN_KEEP + MARK.length).sort((a, b) => size(b.value) - size(a.value))[0];
  if (!longest) return false;
  const over = size(row) - limit;
  const bytesPerChar = Math.max(1, (size(longest.value) - 2) / longest.value.length);
  const keep = Math.max(MIN_KEEP, Math.min(Math.floor(longest.value.length / 2), longest.value.length - Math.ceil(over / bytesPerChar) - MARK.length));
  set(longest, `${longest.value.slice(0, keep)}${MARK}`);
  return true;
}

function collapse(value: Record<string, unknown>): Record<string, unknown> {
  const kept = Object.fromEntries(Object.entries(value).filter(([key, item]) => key.startsWith("_antigravity_") && typeof item !== "object"));
  return { ...kept, _armoriq_truncated_bytes: size(value) };
}

export function fitRow(row: AuditRow, limit = ROW_BYTES): AuditRow | null {
  if (size(row) <= limit) return row;
  const copy = structuredClone(row) as AuditRow & Record<string, unknown>;
  while (size(copy) > limit) {
    if (cutLongest(copy, limit)) continue;
    if (!("_armoriq_truncated_bytes" in copy.input)) {
      copy.input = collapse(copy.input);
      if (copy.output) copy.output = collapse(copy.output);
      continue;
    }
    return null;
  }
  return copy;
}
