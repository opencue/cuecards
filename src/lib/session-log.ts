/**
 * One parse of the session log per process.
 *
 * The picker asks for this log four times (usage counts and pair affinity, each
 * for everywhere and for this repository). Rows are shared: do not change them.
 */
import { readFileSync, statSync } from "node:fs";

/** One line of `session-log.jsonl`. Older rows lack some of the fields. */
export interface SessionLogRow {
  ts: string;
  cwd: string;
  profile: string;
  session_id: string;
}

let cached: { key: string; rows: SessionLogRow[] } | undefined;

/**
 * Every row that names a profile, in file order; blank and malformed lines are
 * skipped. A missing file has no rows; one that cannot be read throws.
 */
export function readSessionLogRows(path: string): readonly SessionLogRow[] {
  let key: string;
  try {
    const s = statSync(path);
    key = JSON.stringify([path, s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs]);
  } catch {
    return [];
  }
  if (cached?.key === key) return cached.rows;
  const rows: SessionLogRow[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as SessionLogRow;
      if (row.profile) rows.push(row);
    } catch { /* skip malformed */ }
  }
  cached = { key, rows };
  return rows;
}
