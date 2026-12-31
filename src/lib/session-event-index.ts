/**
 * The `start` and `end` events of the usage log, without reading all of it.
 *
 * Most of a long log is skill events. The first read keeps the start/end lines
 * in the cache dir, with the byte offset they reach; later reads take those and
 * parse only what was appended since.
 *
 * The index is disposable and is only ever written from a full read, so an error
 * cannot build up in it. Any doubt about it (other file, shorter, changed bytes,
 * damaged index) means a full read. The log itself is never written.
 *
 * Known limit: a same-length edit in the middle of the log, followed by an
 * append, is seen only if it touches a sampled block. The next full read, at the
 * latest after `MAX_TAIL` new bytes, corrects it.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import type { SessionEvent } from "./analytics";
import { cacheDir } from "./config-paths";

/** A log below this size is simply read. */
const MIN_INDEXED = 1024 * 1024;
/** After this many new bytes the index is made anew. */
const MAX_TAIL = 1024 * 1024;

/** Cheap test before parsing; `isSessionEvent` decides. */
const SESSION_LINE = /"event"\s*:\s*"(?:start|end)"/;

interface IndexHeader {
  path: string;
  dev: string;
  ino: string;
  /** Size and times of the log when it was read. */
  size: number;
  mtime: string;
  ctime: string;
  /** The indexed lines end here, just after a newline. */
  offset: number;
  fingerprint: string;
}

/** Raise the number when the format or the choice of lines changes. */
export function sessionEventIndexPath(logPath: string): string {
  const id = createHash("sha256").update(logPath).digest("hex").slice(0, 16);
  return join(cacheDir(), `session-events-v1-${id}.jsonl`);
}

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

/** Parsed start/end events of whole lines, and their text for the index. */
function parseLines(text: string): { events: SessionEvent[]; lines: string[] } {
  const events: SessionEvent[] = [];
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    if (!SESSION_LINE.test(line)) continue;
    try {
      const event = JSON.parse(line) as SessionEvent;
      if (event.event !== "start" && event.event !== "end") continue;
      events.push(event);
      lines.push(line);
    } catch { /* skip malformed */ }
  }
  return { events, lines };
}

/** Hash of the first and last bytes before `offset` and of blocks spread between them. */
function fingerprint(offset: number, read: (position: number, length: number) => Buffer): string {
  const block = 4096;
  const end = 65_536;
  const hash = createHash("sha256");
  for (let i = 0; i < 16; i++) hash.update(read(Math.floor(((offset - end - block) * i) / 15), block));
  return hash.update(read(offset - end, end)).digest("hex");
}

function readExactly(fd: number, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const count = readSync(fd, buffer, done, length - done, position + done);
    if (count === 0) throw new Error("log became shorter while it was read");
    done += count;
  }
  return buffer;
}

function identity(fd: number, path: string): Omit<IndexHeader, "offset" | "fingerprint"> {
  const s = fstatSync(fd, { bigint: true });
  return {
    path, dev: String(s.dev), ino: String(s.ino), size: Number(s.size),
    mtime: String(s.mtimeNs), ctime: String(s.ctimeNs),
  };
}

/** Index plus the new end of the log, or `undefined` when anything does not fit. */
function readIndexed(fd: number, path: string): SessionEvent[] | undefined {
  try {
    const now = identity(fd, path);
    if (now.size < MIN_INDEXED) return undefined;
    // Three parts: hash of the rest, header, JSON array of events.
    const file = readFileSync(sessionEventIndexPath(path));
    const first = file.indexOf(10);
    if (first < 0 || file.toString("latin1", 0, first) !== sha256(file.subarray(first + 1))) return undefined;
    const second = file.indexOf(10, first + 1);
    const was = JSON.parse(file.toString("utf8", first + 1, second)) as IndexHeader;

    if (was.path !== now.path || was.dev !== now.dev || was.ino !== now.ino) return undefined;
    if (now.size < was.size || now.size - was.offset > MAX_TAIL) return undefined;
    // Touched but not longer: edited in place.
    if (now.size === was.size && (now.mtime !== was.mtime || now.ctime !== was.ctime)) return undefined;
    if (fingerprint(was.offset, (at, length) => readExactly(fd, at, length)) !== was.fingerprint) return undefined;

    const events = JSON.parse(file.toString("utf8", second + 1)) as SessionEvent[];
    const tail = readExactly(fd, was.offset, now.size - was.offset).toString("utf8");
    return events.concat(parseLines(tail).events);
  } catch {
    return undefined; // no index, damaged, or the log changed meanwhile
  }
}

/** Best-effort. Processes that write at once each put a complete file in place. */
function writeIndex(header: IndexHeader, lines: string[]): void {
  const path = sessionEventIndexPath(header.path);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const body = `${JSON.stringify(header)}\n[${lines.join(",\n")}]\n`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temporary, `${sha256(body)}\n${body}`, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } catch {
    // Read-only or full disk: the next launch reads the whole log again.
    try { rmSync(temporary, { force: true }); } catch { /* nothing to remove */ }
  }
}

/** Drop the copy of events whose log was purged or trimmed. */
export function removeSessionEventIndex(logPath: string): void {
  try { rmSync(sessionEventIndexPath(logPath), { force: true }); } catch { /* best-effort */ }
}

/** All `start` and `end` events of the log at `path`, in file order. Throws when it cannot be read. */
export function readIndexedSessionEvents(path: string): SessionEvent[] {
  const fd = openSync(path, "r");
  try {
    const indexed = readIndexed(fd, path);
    if (indexed) return indexed;

    const before = identity(fd, path);
    const log = readFileSync(fd);
    // An unfinished last line stays outside the index: it may still grow.
    const offset = log.lastIndexOf(10) + 1;
    const { events, lines } = parseLines(log.toString("utf8", 0, offset));
    if (offset < MIN_INDEXED) removeSessionEventIndex(path);
    else {
      writeIndex({
        ...before,
        size: log.length,
        offset,
        fingerprint: fingerprint(offset, (at, length) => log.subarray(at, at + length)),
      }, lines);
    }
    return events.concat(parseLines(log.toString("utf8", offset)).events);
  } finally {
    closeSync(fd);
  }
}
