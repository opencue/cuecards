import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { configDir } from "./config-paths";
import { loadMcpMemory, saveMcpMemory, formatMemory, McpMemoryEntry, memoryCachePath } from "./mcp-memory";

// Test uses a temp config dir by overriding XDG_CONFIG_HOME
const TEST_ROOT = join(tmpdir(), `cue-mcp-memory-test-${Date.now()}`);
const ORIGINAL_XDG = process.env.XDG_CONFIG_HOME;

beforeEach(() => {
  process.env.XDG_CONFIG_HOME = TEST_ROOT;
  mkdirSync(configDir(), { recursive: true });
});

afterEach(() => {
  if (ORIGINAL_XDG === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = ORIGINAL_XDG;
  rmSync(TEST_ROOT, { recursive: true, force: true });
});

describe("mcp-memory cache", () => {
  test("memoryCachePath returns correct path under configDir", () => {
    expect(memoryCachePath()).toBe(join(configDir(), "mcp-memory.json"));
  });

  test("loadMcpMemory returns empty Map when file missing", () => {
    const map = loadMcpMemory();
    expect(map).toBeInstanceOf(Map);
    expect(map.size).toBe(0);
  });

  test("loadMcpMemory returns empty Map on corrupt JSON", () => {
    writeFileSync(memoryCachePath(), "not json", "utf8");
    const map = loadMcpMemory();
    expect(map.size).toBe(0);
  });

  test("loadMcpMemory returns empty Map on non-object JSON", () => {
    writeFileSync(memoryCachePath(), "[]", "utf8");
    const map = loadMcpMemory();
    expect(map.size).toBe(0);
  });

  test("saveMcpMemory writes pretty JSON with lowercased keys", () => {
    const entries = new Map<string, McpMemoryEntry>([
      ["Supabase", { kind: "stdio", status: "up", measuredAt: "2026-01-01T00:00:00Z", pssBytes: 50 * 1024 * 1024 }],
      ["CODEGRAPH", { kind: "stdio", status: "up", measuredAt: "2026-01-01T00:00:00Z", rssBytes: 80 * 1024 * 1024 }],
    ]);
    saveMcpMemory(entries);

    const raw = JSON.parse(require("node:fs").readFileSync(memoryCachePath(), "utf8"));
    expect(raw.supabase).toBeDefined();
    expect(raw.codegraph).toBeDefined();
    expect(raw.Supabase).toBeUndefined();
    expect(raw.CODEGRAPH).toBeUndefined();
  });

  test("saveMcpMemory merges with existing file", () => {
    // Pre-seed
    writeFileSync(memoryCachePath(), JSON.stringify({ existing: { kind: "stdio", status: "up", measuredAt: "2026-01-01T00:00:00Z" } }), "utf8");

    const entries = new Map<string, McpMemoryEntry>([
      ["newone", { kind: "stdio", status: "up", measuredAt: "2026-01-02T00:00:00Z" }],
    ]);
    saveMcpMemory(entries);

    const raw = JSON.parse(require("node:fs").readFileSync(memoryCachePath(), "utf8"));
    expect(raw.existing).toBeDefined();
    expect(raw.newone).toBeDefined();
  });

  test("formatMemory: PSS preferred, MiB rounded, <10MB one decimal", () => {
    const entry: McpMemoryEntry = { kind: "stdio", status: "up", measuredAt: "2026-01-01T00:00:00Z", pssBytes: 85 * 1024 * 1024 };
    expect(formatMemory(entry)).toBe("~85 MB");

    const entry2: McpMemoryEntry = { kind: "stdio", status: "up", measuredAt: "2026-01-01T00:00:00Z", pssBytes: 9.5 * 1024 * 1024 };
    expect(formatMemory(entry2)).toBe("~9.5 MB");

    const entry3: McpMemoryEntry = { kind: "stdio", status: "up", measuredAt: "2026-01-01T00:00:00Z", pssBytes: 5.2 * 1024 * 1024 };
    expect(formatMemory(entry3)).toBe("~5.2 MB");
  });

  test("formatMemory: falls back to RSS when PSS unavailable", () => {
    const entry: McpMemoryEntry = { kind: "stdio", status: "up", measuredAt: "2026-01-01T00:00:00Z", rssBytes: 120 * 1024 * 1024 };
    expect(formatMemory(entry)).toBe("~120 MB");
  });

  test("formatMemory: 'remote' for kind remote", () => {
    const entry: McpMemoryEntry = { kind: "remote", status: "unknown", measuredAt: "2026-01-01T00:00:00Z" };
    expect(formatMemory(entry)).toBe("remote");
  });

  test("formatMemory: 'down' for status down", () => {
    const entry: McpMemoryEntry = { kind: "stdio", status: "down", measuredAt: "2026-01-01T00:00:00Z", reason: "timeout" };
    expect(formatMemory(entry)).toBe("down");
  });

  test("formatMemory: '?' for undefined entry", () => {
    expect(formatMemory(undefined)).toBe("?");
  });

  test("formatMemory: '?' for entry with no memory data", () => {
    const entry: McpMemoryEntry = { kind: "stdio", status: "up", measuredAt: "2026-01-01T00:00:00Z" };
    expect(formatMemory(entry)).toBe("?");
  });
  test("formatMemory falls back to RSS when PSS is 0 (unreadable)", () => {
    expect(formatMemory({ kind: "stdio", status: "up", pssBytes: 0, rssBytes: 50 * 1024 * 1024, measuredAt: "x" })).toBe("~50 MB");
  });
});
