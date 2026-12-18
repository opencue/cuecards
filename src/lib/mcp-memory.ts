/**
 * MCP memory measurement cache.
 *
 * Persists per-server memory footprints (PSS/RSS) so `cue mcps measure`
 * doesn't need to re-spawn servers on every invocation. Keys are lowercased
 * server ids. File lives at `$XDG_CONFIG_HOME/cue/mcp-memory.json` (or
 * `~/.config/cue/mcp-memory.json`).
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "./config-paths";

/** A single cached memory measurement for an MCP server. */
export interface McpMemoryEntry {
  /** Proportional Set Size — preferred metric (shared pages divided). */
  pssBytes?: number;
  /** Resident Set Size — fallback when PSS unavailable. */
  rssBytes?: number;
  /** Number of processes in the tree (root + descendants). */
  processes?: number;
  /** Time from spawn to `initialize` response (ms). */
  startupMs?: number;
  /** Tool count from `tools/list`. */
  tools?: number;
  /** Transport kind. */
  kind: "stdio" | "remote";
  /** Last probe status. */
  status: "up" | "down" | "unknown";
  /** Reason when status is down/unknown. */
  reason?: string;
  /** ISO timestamp of the measurement. */
  measuredAt: string;
}

/** Path to the memory cache file. */
export function memoryCachePath(): string {
  return join(configDir(), "mcp-memory.json");
}

/**
 * Load the memory cache from disk.
 * Keys are lowercased. Missing or corrupt file → empty Map.
 * Synchronous, fast, never throws.
 */
export function loadMcpMemory(): Map<string, McpMemoryEntry> {
  const path = memoryCachePath();
  if (!existsSync(path)) return new Map();
  try {
    const text = readFileSync(path, "utf8");
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return new Map();
    }
    const map = new Map<string, McpMemoryEntry>();
    for (const [key, value] of Object.entries(parsed)) {
      if (value && typeof value === "object") {
        map.set(key.toLowerCase(), value as McpMemoryEntry);
      }
    }
    return map;
  } catch {
    return new Map();
  }
}

/**
 * Save the memory cache to disk.
 * Merges `entries` into any existing file (keys lowercased), writes pretty JSON.
 * Synchronous, never throws (errors are swallowed — cache is best-effort).
 */
export function saveMcpMemory(entries: Map<string, McpMemoryEntry>): void {
  const path = memoryCachePath();
  let existing: Record<string, McpMemoryEntry> = {};
  if (existsSync(path)) {
    try {
      existing = JSON.parse(readFileSync(path, "utf8")) as Record<string, McpMemoryEntry>;
    } catch {
      existing = {};
    }
  }
  const merged: Record<string, McpMemoryEntry> = {};
  for (const [key, value] of Object.entries(existing ?? {})) merged[key.toLowerCase()] = value;
  for (const [key, value] of entries) {
    merged[key.toLowerCase()] = value;
  }
  try {
    mkdirSync(configDir(), { recursive: true });
    writeFileSync(path, JSON.stringify(merged, null, 2) + "\n", "utf8");
  } catch {
    // best-effort cache; ignore write errors
  }
}

/**
 * Format a memory entry for human-readable display.
 * - PSS preferred, else RSS, in MiB rounded (one decimal if < 10 MiB).
 * - "remote" for kind remote.
 * - "down" if status down.
 * - "?" if undefined.
 */
export function formatMemory(entry: McpMemoryEntry | undefined): string {
  if (!entry) return "?";
  if (entry.kind === "remote") return "remote";
  if (entry.status === "down") return "down";
  // `||`, not `??`: a PSS of 0 means "unreadable", so fall back to RSS.
  const bytes = entry.pssBytes || entry.rssBytes;
  if (bytes === undefined || bytes === 0) return "?";
  const mib = bytes / (1024 * 1024);
  if (mib < 10) return `~${mib.toFixed(1)} MB`;
  return `~${Math.round(mib)} MB`;
}
