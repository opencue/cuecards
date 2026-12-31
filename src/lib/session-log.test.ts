import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { computeStats } from "./analytics";
import { computeAffinityMap } from "./pair-suggestions";

const saved = process.env.XDG_CONFIG_HOME;
let scratch: string;
let log: string;

function makeLog(rows: number): string {
  const lines = Array.from({ length: rows }, (_, i) =>
    i % 50 === 3 ? '{"ts":"2026-0'
      : i % 50 === 4 ? "  "
      : JSON.stringify({
        ts: new Date(Date.UTC(2026, 0, 1 + i)).toISOString(),
        cwd: `/none/${i % 5}`,
        profile: i % 11 === 0 ? "" : ["core", "a+b", "日本+b", "a + c"][i % 4],
        session_id: `s${i % 400}`,
      }));
  return `${lines.join("\n")}\n`;
}

function use(name: string): void {
  process.env.XDG_CONFIG_HOME = join(scratch, name);
  mkdirSync(join(scratch, name, "cue"), { recursive: true });
  log = join(scratch, name, "cue", "session-log.jsonl");
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "cue-session-log-"));
  use("config");
});
afterEach(() => {
  if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = saved;
  rmSync(scratch, { recursive: true, force: true });
});

test("the picker's four questions parse each line once", () => {
  writeFileSync(log, makeLog(500));
  const parse = spyOn(JSON, "parse");
  try {
    computeStats();
    computeStats({ cwd: "/none/1" });
    computeAffinityMap();
    computeAffinityMap(undefined, { cwd: "/none/1" });
    expect(parse).toHaveBeenCalledTimes(490); // 500 less the blank ones
  } finally {
    parse.mockRestore();
  }
});

test("shared rows give what a plain read gives, also after a change", () => {
  const check = (text: string): void => {
    const scope = { cwd: "/none/1" };
    expect(computeAffinityMap()).toEqual(computeAffinityMap(() => text.split("\n")));
    expect(computeAffinityMap(undefined, scope)).toEqual(computeAffinityMap(() => text.split("\n"), scope));
    const since = new Date("2026-06-01T00:00:00Z");
    for (const from of [undefined, since]) {
      const seen = new Map<string, Set<string>>();
      for (const line of text.split("\n")) {
        try {
          const row = JSON.parse(line) as { ts: string; profile: string; session_id: string };
          if (!row.profile || (from && new Date(row.ts) < from)) continue;
          seen.set(row.profile, (seen.get(row.profile) ?? new Set()).add(row.session_id));
        } catch { /* invalid line */ }
      }
      expect(new Map(computeStats({ since: from }).map((s) => [s.profile, s.sessions])))
        .toEqual(new Map([...seen].map(([profile, ids]) => [profile, ids.size])));
    }
  };
  const text = makeLog(600);
  writeFileSync(log, text);
  check(text);
  const more = '{"ts":"2027-01-01T00:00:00Z","cwd":"/none/1","profile":"neu+b","session_id":"n"}\n';
  appendFileSync(log, more);
  check(text + more);
  use("other");
  writeFileSync(log, more);
  check(more);
  rmSync(log);
  check("");
});
