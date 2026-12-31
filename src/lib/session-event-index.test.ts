import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync, writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { computeStats, readEvents, readSessionEvents, type SessionEvent } from "./analytics";
import { readIndexedSessionEvents, sessionEventIndexPath } from "./session-event-index";

const saved = { config: process.env.XDG_CONFIG_HOME, cache: process.env.XDG_CACHE_HOME };
let scratch: string;
let log: string;

/** Mixed log: start/end, skill events, look-alikes, about 2% invalid lines, multi-byte text. */
function makeLog(rows: number, seed = 0): string {
  const out: string[] = [];
  for (let i = seed; i < seed + rows; i++) {
    const ts = new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString();
    const profile = ["core", "bäckend", "日本+vite", "🚀"][i % 4];
    if (i % 50 === 7) out.push(`{"ts":"${ts}","event":"start","profile":"bro`);
    else if (i % 50 === 9) out.push("");
    else if (i % 6 === 0) out.push(JSON.stringify({ ts, event: "start", profile, cwd: `/r/${i % 9}`, session_id: `s${i}` }));
    else if (i % 6 === 1) out.push(`{ "ts": "${ts}", "event" : "end", "profile": "${profile}", "cwd": "/r/${i % 9}", "duration_s": ${i % 900} }`);
    else if (i % 6 === 2) out.push(JSON.stringify({ ts, event: "skill_gap", signals: [{ event: "start" }], profile }));
    else out.push(JSON.stringify({ ts, event: "skill_hit", profile, skill: `ünï/${i}`, cwd: `/r/${i % 9}`, session_id: `s${i}` }));
  }
  return `${out.join("\n")}\n`;
}
const BIG = makeLog(12_000); // about 1.4 MB, above the size from which a log is indexed

/** What the index must equal: read everything, parse everything. */
function plainRead(path = log): SessionEvent[] {
  return readFileSync(path, "utf8").split("\n").flatMap((line) => {
    try {
      const e = JSON.parse(line) as SessionEvent;
      return e.event === "start" || e.event === "end" ? [e] : [];
    } catch { return []; }
  });
}

const MARKER = "only-in-the-index";
/** Put a marker into a valid index: a result with it came from the index, one without did not. */
function markIndex(): void {
  const path = sessionEventIndexPath(log);
  const [, header, ...rest] = readFileSync(path, "utf8").split("\n");
  const events = JSON.parse(rest.join("\n")) as SessionEvent[];
  const body = `${header}\n${JSON.stringify([{ ts: "2026", event: "start", profile: MARKER }, ...events])}\n`;
  writeFileSync(path, `${createHash("sha256").update(body).digest("hex")}\n${body}`);
}
function build(content: string | Buffer = BIG): void {
  writeFileSync(log, content);
  expect(readIndexedSessionEvents(log)).toEqual(plainRead());
  markIndex();
}
function expectFromIndex(): void {
  const [first, ...rest] = readIndexedSessionEvents(log);
  expect(first?.profile).toBe(MARKER);
  expect(rest).toEqual(plainRead());
}
function expectFullRead(): void {
  expect(readIndexedSessionEvents(log)).toEqual(plainRead());
}
function overwrite(position: number, bytes: string): void {
  const fd = openSync(log, "r+");
  writeSync(fd, Buffer.from(bytes), 0, Buffer.byteLength(bytes), position);
  closeSync(fd);
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "cue-event-index-"));
  process.env.XDG_CONFIG_HOME = join(scratch, "config");
  process.env.XDG_CACHE_HOME = join(scratch, "cache");
  mkdirSync(join(scratch, "config", "cue"), { recursive: true });
  log = join(scratch, "config", "cue", "analytics.jsonl");
});
afterEach(() => {
  for (const [name, value] of [["XDG_CONFIG_HOME", saved.config], ["XDG_CACHE_HOME", saved.cache]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(scratch, { recursive: true, force: true });
});

describe("reading on from the index", () => {
  test("an unchanged and a longer log use it", () => {
    build();
    expectFromIndex();
    for (let i = 0; i < 3; i++) {
      appendFileSync(log, makeLog(200, 12_000 + i * 200));
      expectFromIndex();
    }
  });

  test("a partial last line counts once, when it is complete", () => {
    const line = JSON.stringify({ ts: "2026-05-01T00:00:00Z", event: "start", profile: "日本🚀" });
    const bytes = Buffer.from(line);
    // Cut inside the four bytes of the rocket.
    const cut = bytes.indexOf(Buffer.from("🚀")) + 2;
    build(Buffer.concat([Buffer.from(BIG), bytes.subarray(0, cut)]));
    expectFromIndex();
    appendFileSync(log, bytes.subarray(cut));
    expectFromIndex(); // valid JSON, no newline yet: a full read counts it too
    expect(readIndexedSessionEvents(log).at(-1)?.profile).toBe("日本🚀");
    appendFileSync(log, `\n${line}\n`);
    expectFromIndex();
  });

  test("a complete last line without a newline is not counted twice", () => {
    build(BIG + JSON.stringify({ ts: "2026-05-01T00:00:00Z", event: "end", profile: "x", duration_s: 1 }));
    expectFromIndex();
    appendFileSync(log, "\n");
    expectFromIndex();
  });

  test("much new text makes a new index", () => {
    build();
    const before = readFileSync(sessionEventIndexPath(log), "utf8");
    appendFileSync(log, makeLog(12_000, 12_000));
    expectFullRead();
    expect(readFileSync(sessionEventIndexPath(log), "utf8")).not.toBe(before);
    markIndex();
    expectFromIndex();
  });
});

describe("any doubt means a full read", () => {
  const changes: Record<string, () => void> = {
    "replaced by another file, longer": () => {
      writeFileSync(`${log}.new`, makeLog(13_000, 50_000));
      renameSync(`${log}.new`, log);
    },
    "replaced by an identical copy": () => {
      copyFileSync(log, `${log}.new`);
      renameSync(`${log}.new`, log);
    },
    "rotated, new log small": () => {
      renameSync(log, `${log}.1`);
      writeFileSync(log, makeLog(100, 90_000));
    },
    "truncated": () => truncateSync(log, 1_200_000),
    "trimmed in place, then grown past the old size": () => {
      writeFileSync(log, BIG.split("\n").slice(-6000).join("\n"));
      appendFileSync(log, makeLog(7000, 12_000));
    },
    "one line removed in the middle, then grown": () => {
      const lines = BIG.split("\n");
      lines.splice(6000, 1);
      writeFileSync(log, lines.join("\n") + makeLog(100, 12_000));
    },
    "same length edit in the middle": () => {
      const at = Buffer.from(BIG).indexOf('"profile":"core"', 700_000);
      overwrite(at, '"profile":"c0re"');
      utimesSync(log, new Date(), new Date(Date.now() + 5000));
    },
    "same length edit, old mtime restored": () => {
      const { atime, mtime } = statSync(log);
      Bun.sleepSync(20);
      overwrite(Buffer.from(BIG).indexOf('"profile":"core"', 700_000), '"profile":"c0re"');
      utimesSync(log, atime, mtime);
    },
    "same length edit near the end, then grown": () => {
      const at = Buffer.from(BIG).lastIndexOf('"profile":"core"');
      overwrite(at, '"profile":"c0re"');
      appendFileSync(log, makeLog(10, 12_000));
    },
  };
  for (const [name, change] of Object.entries(changes)) {
    test(`log ${name}`, () => {
      build();
      change();
      expectFullRead();
      expectFullRead(); // and the state it leaves behind is right too
    });
  }

  const damage: Record<string, (text: string) => string> = {
    empty: () => "",
    "cut short": (t) => t.slice(0, t.length / 2),
    "one byte changed": (t) => t.replace('"profile":"core"', '"profile":"c0re"'),
    "other offset": (t) => t.replace(/"offset":\d/, '"offset":9'),
    "not an index": () => "null\nnull\nnull\n",
  };
  for (const [name, change] of Object.entries(damage)) {
    test(`index ${name}`, () => {
      build();
      const path = sessionEventIndexPath(log);
      writeFileSync(path, change(readFileSync(path, "utf8")));
      expectFullRead();
      markIndex(); // it was made anew
      expectFromIndex();
    });
  }
});

test("a cache dir that cannot be written changes nothing", () => {
  // A file in its place: refuses root as well, unlike a mode.
  writeFileSync(join(scratch, "cache"), "");
  writeFileSync(log, BIG);
  expectFullRead();
  appendFileSync(log, makeLog(50, 12_000));
  expectFullRead();
});

test("a small log gets no index, and a purged log loses its copy", () => {
  writeFileSync(log, makeLog(100));
  expect(readSessionEvents()).toEqual(plainRead());
  expect(existsSync(sessionEventIndexPath(log))).toBe(false);
  build();
  rmSync(log);
  expect(readSessionEvents()).toEqual([]);
  expect(existsSync(sessionEventIndexPath(log))).toBe(false);
});

test("processes that read and write at once all get whole results", async () => {
  writeFileSync(log, BIG);
  const code = `
    const { readIndexedSessionEvents: read, sessionEventIndexPath: at } = await import(${JSON.stringify(join(import.meta.dir, "session-event-index.ts"))});
    const { rmSync, appendFileSync } = await import("node:fs");
    const log = ${JSON.stringify(log)};
    for (let i = 0; i < 15; i++) {
      if (i % 3 === 0) rmSync(at(log), { force: true });
      appendFileSync(log, JSON.stringify({ ts: "2026-06-01T00:00:00Z", event: "start", profile: "p" + process.pid + "é" }) + "\\n");
      const mine = read(log).filter((e) => e.profile === "p" + process.pid + "é").length;
      if (mine !== i + 1) { console.error(mine, i + 1); process.exit(1); }
    }`;
  const codes = await Promise.all([1, 2, 3, 4].map(() => new Promise((resolve) => {
    spawn(process.execPath, ["-e", code], { stdio: ["ignore", "inherit", "inherit"] }).on("exit", resolve);
  })));
  expect(codes).toEqual([0, 0, 0, 0]);
  expectFullRead();
  expect(readdirSync(join(scratch, "cache", "cue")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
});

test("public readers: `since`, own array, and a changed XDG_CONFIG_HOME", () => {
  const since = new Date("2026-01-05T00:00:00Z");
  const isSession = (e: SessionEvent): boolean => e.event === "start" || e.event === "end";
  const check = (): void => {
    expect(readSessionEvents()).toEqual(plainRead());
    expect(readSessionEvents(since)).toEqual(readEvents(since).filter(isSession));
    expect(readSessionEvents(since).length).toBeLessThan(readSessionEvents().length);
  };
  writeFileSync(log, BIG);
  check();
  readSessionEvents().length = 0; // a caller's own array
  appendFileSync(log, makeLog(100, 12_000));
  check();
  const starts = plainRead().filter((e) => e.event === "start");
  expect(computeStats().reduce((n, s) => n + s.sessions, 0)).toBe(starts.length);

  const first = log;
  process.env.XDG_CONFIG_HOME = join(scratch, "other");
  log = join(scratch, "other", "cue", "analytics.jsonl");
  mkdirSync(join(scratch, "other", "cue"), { recursive: true });
  writeFileSync(log, makeLog(13_000, 1_000));
  check();
  process.env.XDG_CONFIG_HOME = join(scratch, "config");
  log = first;
  check();
});
