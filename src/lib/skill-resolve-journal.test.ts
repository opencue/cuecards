import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import {
  PROMOTION_THRESHOLD,
  recordResolve,
  resolveCounts,
  resolveJournalPath,
  type SkillResolutionStage,
} from "./skill-resolve-journal";

// The journal lives under XDG_CONFIG_HOME, so pointing that at a temp dir
// redirects both the writer and the reader without stubbing either.
const home = mkdtempSync(join(tmpdir(), "cue-journal-"));
const originalXdg = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = home;

afterAll(() => {
  if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = originalXdg;
  rmSync(home, { recursive: true, force: true });
});

const rec = (id: string, cwd: string, stage: SkillResolutionStage = "invoked") => ({
  ts: "2026-07-26T00:00:00.000Z",
  id,
  cwd,
  profile: "core",
  tier: 2 as const,
  score: 12,
  stage,
});

beforeEach(() => {
  // recordResolve creates the parent dir itself; the reset has to as well.
  mkdirSync(dirname(resolveJournalPath()), { recursive: true });
  writeFileSync(resolveJournalPath(), "");
});

describe("resolveJournalPath", () => {
  test("honors XDG_CONFIG_HOME", () => {
    expect(resolveJournalPath()).toBe(join(home, "cue", "skill-resolve.jsonl"));
  });
});

describe("recordResolve / resolveCounts", () => {
  test("counts repeat resolutions of the same skill", () => {
    recordResolve(rec("deployment/coolify", "/repo/a"));
    recordResolve(rec("deployment/coolify", "/repo/a"));
    expect(resolveCounts().get("deployment/coolify")).toBe(2);
  });

  test("scopes counts to a directory — the same skill elsewhere doesn't count", () => {
    recordResolve(rec("deployment/coolify", "/repo/a"));
    recordResolve(rec("deployment/coolify", "/repo/b"));
    recordResolve(rec("deployment/coolify", "/repo/b"));

    expect(resolveCounts({ cwd: "/repo/a" }).get("deployment/coolify")).toBe(1);
    expect(resolveCounts({ cwd: "/repo/b" }).get("deployment/coolify")).toBe(2);
    expect(resolveCounts().get("deployment/coolify")).toBe(3);
  });

  test("tracks distinct skills separately", () => {
    recordResolve(rec("a/one", "/repo"));
    recordResolve(rec("b/two", "/repo"));
    const counts = resolveCounts({ cwd: "/repo" });
    expect(counts.get("a/one")).toBe(1);
    expect(counts.get("b/two")).toBe(1);
  });

  test("promotion counts only invoked records", () => {
    recordResolve(rec("deployment/coolify", "/repo", "surfaced"));
    recordResolve(rec("deployment/coolify", "/repo", "loaded"));
    recordResolve(rec("deployment/coolify", "/repo", "completed"));
    recordResolve(rec("deployment/coolify", "/repo", "invoked"));
    writeFileSync(
      resolveJournalPath(),
      `${JSON.stringify({ ...rec("deployment/coolify", "/repo"), stage: undefined })}\n`,
      { flag: "a" },
    );

    expect(resolveCounts({ cwd: "/repo" }).get("deployment/coolify")).toBe(1);
  });

  test("a torn line doesn't discard the rest of the journal", () => {
    recordResolve(rec("a/one", "/repo"));
    writeFileSync(resolveJournalPath(), `${JSON.stringify(rec("a/one", "/repo"))}\n{"id":"broke\n`, { flag: "a" });
    recordResolve(rec("a/one", "/repo"));
    expect(resolveCounts({ cwd: "/repo" }).get("a/one")).toBe(3);
  });

  test("a missing journal reads as empty rather than throwing", () => {
    rmSync(resolveJournalPath(), { force: true });
    expect(resolveCounts().size).toBe(0);
  });

  test("reaching the promotion threshold is what the suggestion keys off", () => {
    for (let i = 0; i < PROMOTION_THRESHOLD; i++) recordResolve(rec("deployment/coolify", "/repo"));
    expect(resolveCounts({ cwd: "/repo" }).get("deployment/coolify")).toBeGreaterThanOrEqual(PROMOTION_THRESHOLD);
  });
});

describe("journal above 1 MiB", () => {
  const MIB = 1024 * 1024;
  const row = (r: object) => `${JSON.stringify(r)}\n`;
  const fill = (extra = "") => {
    const surfaced = row(rec("noise/skill", "/repo", "surfaced"));
    writeFileSync(
      resolveJournalPath(),
      row(rec("a/one", "/repo")).repeat(7) +
        row({ ...rec("a/one", "/repo"), stage: undefined }) +
        surfaced.repeat(Math.ceil(MIB / surfaced.length)) +
        extra,
    );
  };

  test("still counts, and is compacted without losing counts", () => {
    fill();
    expect(resolveCounts({ cwd: "/repo" }).get("a/one")).toBe(7);
    expect(statSync(resolveJournalPath()).size).toBeLessThan(2048);
    expect(resolveCounts({ cwd: "/repo" }).get("a/one")).toBe(7);
    expect(existsSync(`${resolveJournalPath()}.lock`)).toBe(false);
    // smart-loader-suggest.sh counts lines: the threshold must survive.
    const lines = readFileSync(resolveJournalPath(), "utf8").split("\n");
    expect(lines.filter((l) => l.includes('"id":"a/one"') && l.includes('"invoked"'))).toHaveLength(
      PROMOTION_THRESHOLD,
    );
  });

  test("keeps an unfinished last line", () => {
    fill('{"id":"a/on');
    resolveCounts();
    expect(readFileSync(resolveJournalPath(), "utf8")).toEndWith('\n{"id":"a/on');
  });

  test("stays bounded with many directories, keeping invocations", () => {
    let raw = row(rec("a/one", "/repo"));
    for (let i = 0; raw.length <= MIB; i++) raw += row(rec("b/two", `/dir/${i}`, "surfaced"));
    writeFileSync(resolveJournalPath(), raw);
    expect(resolveCounts({ cwd: "/repo" }).get("a/one")).toBe(1);
    expect(statSync(resolveJournalPath()).size).toBeLessThanOrEqual(MIB / 2);
  });

  test("a held lock still counts; a stale one is taken over", () => {
    const lock = `${resolveJournalPath()}.lock`;
    fill();
    writeFileSync(lock, "");
    expect(resolveCounts({ cwd: "/repo" }).get("a/one")).toBe(7);
    expect(statSync(resolveJournalPath()).size).toBeGreaterThan(MIB);
    utimesSync(lock, new Date(0), new Date(0));
    expect(resolveCounts({ cwd: "/repo" }).get("a/one")).toBe(7);
    expect(statSync(resolveJournalPath()).size).toBeLessThan(MIB);
  });
});
