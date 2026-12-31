/**
 * Skill-resolution journal — a local record of how far library skills moved
 * through the surfaced → loaded → invoked → completed funnel.
 *
 * Modeled on `combo-history.ts`: written directly, no consent gate, no hook.
 * It deliberately does NOT go through `analytics.jsonl`, which `recordEvent`
 * gates on `cue telemetry enable` — promotion suggestions ("you've reached for
 * this skill 3× in this repo, keep it") must work out of the box, and a user
 * who declined telemetry has declined *sending* data, not remembering their own
 * directory.
 *
 * The journal is read-only input to a suggestion. Nothing here ever edits a
 * profile or a loadout; that stays a `cue loadout keep` the user runs.
 *
 * All writes are best-effort — a failed append never fails a resolution.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { configDir } from "./config-paths";

/** Mirrors `comboHistoryPath()` — same config dir, same XDG handling. */
export function resolveJournalPath(): string {
  return join(configDir(), "skill-resolve.jsonl");
}

/** Journal size above which it gets compacted. */
const MAX_JOURNAL_BYTES = 1 * 1024 * 1024; // 1 MB

/** Compaction shrinks to this, so it doesn't rerun on every append. */
const COMPACTED_JOURNAL_BYTES = MAX_JOURNAL_BYTES / 2;

/** A compaction lock older than this belongs to a dead process. */
const STALE_LOCK_MS = 60_000;

/** True once the journal directory has been created in this process. */
let journalDirEnsured = false;

export type SkillResolutionStage = "surfaced" | "loaded" | "invoked" | "completed";

export interface ResolveRecord {
  ts: string;
  /** Canonical skill id, e.g. "deployment/coolify". */
  id: string;
  cwd: string;
  profile: string;
  /** Observable point reached in the skill-resolution funnel. */
  stage: SkillResolutionStage;
  /** Which tier produced the hit — lets us tell cheap matches from LLM ones. */
  tier?: 1 | 2 | 3;
  score?: number;
  /** Observations this row stands for; set by compaction. Absent means 1. */
  n?: number;
}

/** Append one funnel observation. Never throws. */
export function recordResolve(rec: ResolveRecord): void {
  try {
    const path = resolveJournalPath();
    if (!journalDirEnsured) {
      mkdirSync(configDir(), { recursive: true });
      journalDirEnsured = true;
      // Once per process, so appends stay a single write.
      if (existsSync(path) && statSync(path).size > MAX_JOURNAL_BYTES) compactJournal(path);
    }
    appendFileSync(path, `${JSON.stringify(rec)}\n`);
  } catch {
    /* best-effort */
  }
}

function parseRow(line: string): ResolveRecord | null {
  try {
    const rec = JSON.parse(line) as ResolveRecord | null;
    return rec && typeof rec.id === "string" && rec.id ? rec : null;
  } catch {
    return null; // a torn line shouldn't discard the rest of the journal
  }
}

function weight(rec: ResolveRecord): number {
  return Number.isSafeInteger(rec.n) && rec.n! > 0 ? rec.n! : 1;
}

/**
 * Fold rows into one total per (skill, directory, stage). Each total is written
 * as up to PROMOTION_THRESHOLD rows: `smart-loader-suggest.sh` counts lines, and
 * must still see that the threshold was reached. If that's still too big, the
 * surfaced/loaded totals go first, then the longest-unused ones.
 */
function compactRows(raw: string): string {
  const totals = new Map<string, { rec: ResolveRecord; n: number }>();
  for (const line of raw.split("\n")) {
    const rec = parseRow(line);
    if (!rec) continue;
    // Legacy rows without a stage are surfaced hits; they stay uncounted.
    const stage = rec.stage ?? "surfaced";
    const key = JSON.stringify([rec.id, rec.cwd, stage]);
    const prior = totals.get(key);
    const ts = prior && String(prior.rec.ts) > String(rec.ts) ? prior.rec.ts : rec.ts;
    totals.set(key, {
      rec: { ts, id: rec.id, cwd: rec.cwd, profile: rec.profile, stage },
      n: (prior?.n ?? 0) + weight(rec),
    });
  }

  const used = (r: ResolveRecord) => (r.stage === "invoked" || r.stage === "completed" ? 1 : 0);
  const ranked = [...totals.values()].sort(
    (a, b) => used(b.rec) - used(a.rec) || String(b.rec.ts).localeCompare(String(a.rec.ts)),
  );

  const blocks: string[] = [];
  let bytes = 0;
  for (const { rec, n } of ranked) {
    const rows = Math.min(n, PROMOTION_THRESHOLD);
    const one = `${JSON.stringify(rec)}\n`;
    const block =
      one.repeat(rows - 1) +
      (n > rows ? `${JSON.stringify({ ...rec, n: n - rows + 1 })}\n` : one);
    bytes += Buffer.byteLength(block);
    if (bytes > COMPACTED_JOURNAL_BYTES) break;
    blocks.push(block);
  }
  // Most important last: the hook only reads the tail.
  return blocks.reverse().join("");
}

/** Shrink an oversized journal in place, keeping the counts. Never throws. */
function compactJournal(journal: string): void {
  let lock = "";
  let tmp = "";
  try {
    const path = realpathSync(journal); // rename must not replace a symlink
    const lockPath = `${path}.lock`;
    try {
      if (Date.now() - statSync(lockPath).mtimeMs > STALE_LOCK_MS) rmSync(lockPath, { force: true });
    } catch {
      /* no lock */
    }
    writeFileSync(lockPath, "", { flag: "wx" }); // throws if someone else compacts
    lock = lockPath;

    const before = readFileSync(path);
    if (before.length <= MAX_JOURNAL_BYTES) return;
    const end = before.lastIndexOf("\n") + 1;
    tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, compactRows(before.toString("utf8", 0, end)));
    // Carry over what was appended meanwhile, and any unfinished last line.
    appendFileSync(tmp, readFileSync(path).subarray(end));
    renameSync(tmp, path);
  } catch {
    /* best-effort */
  } finally {
    if (tmp) rmSync(tmp, { force: true });
    if (lock) rmSync(lock, { force: true });
  }
}

/**
 * Count prior funnel observations per skill id, optionally scoped to one
 * directory. Actual invocations are the default promotion signal.
 *
 * Scoping to cwd is the point: "you keep reaching for the Coolify skill in
 * THIS repo" is an actionable signal; the same count spread across twelve
 * unrelated projects is not.
 */
export function resolveCounts(
  opts: { cwd?: string; stages?: ReadonlySet<SkillResolutionStage> } = {},
): Map<string, number> {
  const counts = new Map<string, number>();
  const stages = opts.stages ?? new Set<SkillResolutionStage>(["invoked"]);
  const path = resolveJournalPath();
  if (!existsSync(path)) return counts;

  // Over the limit: compact first. If that fails, the full read below still counts.
  try {
    if (statSync(path).size > MAX_JOURNAL_BYTES) compactJournal(path);
  } catch {
    return counts;
  }

  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return counts;
  }

  for (const line of raw.split("\n")) {
    const rec = parseRow(line);
    if (!rec) continue;
    if (opts.cwd && rec.cwd !== opts.cwd) continue;
    // Legacy rows predate funnel stages and represent surfaced resolver hits.
    // They must not silently count as real usage.
    if (!rec.stage || !stages.has(rec.stage)) continue;
    counts.set(rec.id, (counts.get(rec.id) ?? 0) + weight(rec));
  }
  return counts;
}

/** Invocations in this directory before we suggest making the skill permanent. */
export const PROMOTION_THRESHOLD = 3;
