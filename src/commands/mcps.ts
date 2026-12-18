/**
 * `cue mcps` — manage MCP servers in profiles.
 *
 * Subcommands:
 *   list [--json]       — MCPs in active profile
 *   available [--json]  — all MCPs NOT in active profile
 *   search <query>      — search the official MCP Registry
 *   add <id>            — add MCP to active profile
 *   remove <id>         — remove MCP from active profile
 *   health [--json]     — ping each MCP in active profile
 *   measure [--all]     — spawn each MCP, measure RAM, cache results
 */

import { existsSync, readFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { findMissingExecutable, probeServer } from "../lib/mcp-probe";
import type { McpServerConfig, ProbeResult } from "../lib/mcp-probe";
import { loadProfile } from "../lib/profile-loader";
import { resolveActiveProfile } from "../lib/cwd-resolver";
import { repoRoot } from "../lib/repo-root";
import { loadMcpMemory, saveMcpMemory, type McpMemoryEntry } from "../lib/mcp-memory";
import { loadMcpRegistry } from "../lib/runtime-install";

const PROFILES_DIR = process.env.CUE_PROFILES_DIR ?? join(repoRoot(), "profiles");
const MCP_CONFIGS_DIR = join(repoRoot(), "resources", "mcps", "configs");
const MCP_DOCS_DIR = join(repoRoot(), "resources", "mcps", "mcps");

/**
 * Every MCP server config a Claude launch can see, resolved exactly as the
 * launch does (`loadMcpRegistry`: runtime snapshot, curated registry wins).
 */
async function loadAllMcpConfigs(): Promise<Map<string, Record<string, unknown>>> {
  const registry = await loadMcpRegistry("claude-code");
  return new Map(Object.entries(registry) as unknown as [string, Record<string, unknown>][]);
}

/**
 * Substitute ${VAR} placeholders in a config object using profile.env and process.env.
 * Mirrors the materializer's substitution logic (shallow copy, strings only).
 */
function substituteConfig(
  config: Record<string, unknown>,
  profileEnv: Record<string, string>,
): Record<string, unknown> {
  const PLACEHOLDER_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
  const processEnv = process.env;

  function substituteString(value: string): string {
    return value.replace(PLACEHOLDER_RE, (_match, name: string) => {
      if (Object.prototype.hasOwnProperty.call(profileEnv, name)) return profileEnv[name]!;
      const fromProc = processEnv[name];
      if (fromProc !== undefined) return fromProc;
      return _match; // left in place; resolveMcpLaunchConfig refuses to spawn it
    });
  }

  function substituteDeep(value: unknown): unknown {
    if (typeof value === "string") return substituteString(value);
    if (Array.isArray(value)) return value.map(substituteDeep);
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = substituteDeep(v);
      }
      return out;
    }
    return value;
  }

  return substituteDeep(config) as Record<string, unknown>;
}

/**
 * Resolve a server's launch config for probing.
 * - Loads from the union of claude/codex sanitized registries.
 * - Substitutes ${VAR} from profile.env and process.env.
 * - Returns null for remote (http/url) servers (they don't spawn).
 * - Returns McpServerConfig for stdio servers.
 */
async function resolveMcpLaunchConfig(id: string): Promise<McpServerConfig | null | "remote" | { missingEnv: string }> {
  const allConfigs = await loadAllMcpConfigs();
  const raw = allConfigs.get(id);
  if (!raw) return null;

  // Check for remote servers (http/sse/url)
  if (typeof raw.url === "string" && raw.url.length > 0) return "remote";
  if (typeof raw.type === "string" && (raw.type === "http" || raw.type === "sse")) return "remote";

  const profileName = await resolveActiveProfile().catch(() => null);
  let profileEnv: Record<string, string> = {};
  if (profileName) {
    try {
      const profile = await loadProfile(profileName);
      profileEnv = profile.env ?? {};
    } catch { /* ignore */ }
  }

  const substituted = substituteConfig(raw, profileEnv);

  const command = typeof substituted.command === "string" ? substituted.command : undefined;
  const args = Array.isArray(substituted.args)
    ? substituted.args.filter((a): a is string => typeof a === "string")
    : undefined;
  const env: Record<string, string> = {};
  if (substituted.env && typeof substituted.env === "object") {
    for (const [k, v] of Object.entries(substituted.env)) {
      if (typeof v === "string") env[k] = v;
    }
  }

  if (!command) return null;
  const unresolved = JSON.stringify({ command, args, env }).match(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/);
  if (unresolved) return { missingEnv: unresolved[1]! };
  return { command, args, env };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function loadAllMcpIds(): string[] {
  const ids = new Set<string>();
  for (const file of ["claude.sanitized.json", "claude_runtime.sanitized.json", "codex.sanitized.json"]) {
    try {
      const raw = JSON.parse(readFileSync(join(MCP_CONFIGS_DIR, file), "utf8"));
      if (raw.servers) for (const id of Object.keys(raw.servers)) ids.add(id);
    } catch { /* file may not exist */ }
  }
  return [...ids].sort();
}

function getMcpDescription(id: string): string {
  try {
    const readme = readFileSync(join(MCP_DOCS_DIR, id, "README.md"), "utf8");
    const firstLine = readme.split("\n").find(l => l.trim() && !l.startsWith("#"));
    return firstLine?.trim().slice(0, 100) ?? "";
  } catch {
    return "";
  }
}

async function getActiveProfileName(): Promise<string | null> {
  try {
    return await resolveActiveProfile();
  } catch {
    return null;
  }
}

async function getActiveProfileMcpIds(): Promise<string[]> {
  const name = await getActiveProfileName();
  if (!name) return [];
  try {
    const profile = await loadProfile(name);
    return profile.mcps.map(m => typeof m === "string" ? m : m.id);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Subcommands
// ---------------------------------------------------------------------------

async function cmdList(json: boolean): Promise<number> {
  const ids = await getActiveProfileMcpIds();
  const results = ids.map(id => ({ id, description: getMcpDescription(id) }));

  if (json) {
    process.stdout.write(JSON.stringify(results, null, 2) + "\n");
  } else {
    const profileName = await getActiveProfileName();
    process.stdout.write(`MCPs in profile "${profileName}" (${results.length}):\n\n`);
    for (const r of results) {
      process.stdout.write(`  ${r.id}${r.description ? "  — " + r.description : ""}\n`);
    }
  }
  return 0;
}

async function cmdAvailable(json: boolean): Promise<number> {
  const allIds = loadAllMcpIds();
  const activeIds = new Set(await getActiveProfileMcpIds());
  const available = allIds.filter(id => !activeIds.has(id));
  const results = available.map(id => ({ id, description: getMcpDescription(id) }));

  if (json) {
    process.stdout.write(JSON.stringify(results, null, 2) + "\n");
  } else {
    process.stdout.write(`Available MCPs not in active profile (${results.length}):\n\n`);
    for (const r of results) {
      process.stdout.write(`  ${r.id}${r.description ? "  — " + r.description : ""}\n`);
    }
  }
  return 0;
}

async function cmdAdd(id: string): Promise<number> {
  const profileName = await getActiveProfileName();
  if (!profileName) {
    process.stderr.write("No active profile.\n");
    return 1;
  }

  const allIds = loadAllMcpIds();
  if (!allIds.includes(id)) {
    process.stderr.write(`MCP "${id}" not found in registry. Available: ${allIds.join(", ")}\n`);
    return 1;
  }

  const yamlPath = join(PROFILES_DIR, profileName, "profile.yaml");
  let content = await readFile(yamlPath, "utf8");

  if (content.includes(`- ${id}`)) {
    process.stderr.write(`MCP "${id}" already in profile "${profileName}"\n`);
    return 0;
  }

  if (content.includes("mcps:")) {
    const lines = content.split("\n");
    const mcpsIdx = lines.findIndex(l => l.match(/^mcps:/));
    let insertIdx = mcpsIdx + 1;
    while (insertIdx < lines.length && lines[insertIdx]?.match(/^\s+-\s/)) insertIdx++;
    lines.splice(insertIdx, 0, `  - ${id}`);
    content = lines.join("\n");
  } else {
    content = content.trimEnd() + `\nmcps:\n  - ${id}\n`;
  }

  await writeFile(yamlPath, content);
  process.stdout.write(`Added MCP "${id}" to profile "${profileName}"\n`);
  return 0;
}

async function cmdRemove(id: string): Promise<number> {
  const profileName = await getActiveProfileName();
  if (!profileName) {
    process.stderr.write("No active profile.\n");
    return 1;
  }

  const yamlPath = join(PROFILES_DIR, profileName, "profile.yaml");
  const content = await readFile(yamlPath, "utf8");
  const lines = content.split("\n");
  const filtered = lines.filter(l => !l.match(new RegExp(`^\\s+-\\s+${id}\\s*$`)));

  if (filtered.length === lines.length) {
    process.stderr.write(`MCP "${id}" not found in profile "${profileName}"\n`);
    return 1;
  }

  await writeFile(yamlPath, filtered.join("\n"));
  process.stdout.write(`Removed MCP "${id}" from profile "${profileName}"\n`);
  return 0;
}

async function cmdHealth(json: boolean, shallow: boolean): Promise<number> {
  const ids = await getActiveProfileMcpIds();

  // Probe concurrently — each one spends most of its time waiting on a child
  // process, and a profile with a dozen servers would otherwise take a minute.
  const results: ProbeResult[] = await Promise.all(
    ids.map((id) => {
      const config = loadMcpConfig(id) as McpServerConfig | null;
      if (shallow) return Promise.resolve(shallowCheck(id, config));
      return probeServer(id, config);
    }),
  );

  if (json) {
    process.stdout.write(JSON.stringify(results, null, 2) + "\n");
    return results.some(r => r.status === "down") ? 1 : 0;
  }

  const mode = shallow ? " — shallow" : "";
  process.stdout.write(`MCP Health Check (${results.length} servers${mode}):\n\n`);
  for (const r of results) {
    const icon = r.status === "up" ? "✅" : r.status === "down" ? "❌" : "❓";
    const lat = r.latency_ms !== undefined ? ` (${r.latency_ms}ms` : "";
    const tools = r.tools !== undefined ? `, ${r.tools} tools)` : lat ? ")" : "";
    const why = r.reason ? `\n      ${r.reason}` : "";
    process.stdout.write(`  ${icon} ${r.id}${lat}${tools}${why}\n`);
  }

  const dead = results.filter(r => r.status === "down");
  if (dead.length > 0) {
    process.stdout.write(
      `\n${dead.length} server(s) down. Remove one with:  cue mcps remove <id>\n`,
    );
  }
  return dead.length > 0 ? 1 : 0;
}

const REMOTE_REASON = "remote server (http/sse/url)";

async function cmdMeasure(all: boolean, json: boolean): Promise<number> {
  // Determine which MCP ids to measure
  let ids: string[];
  if (all) {
    // Case-insensitive dedupe: the cache is keyed by lowercased id.
    const known = new Map<string, string>();
    for (const id of [...(await loadAllMcpConfigs()).keys(), ...(await getActiveProfileMcpIds())]) {
      if (!known.has(id.toLowerCase())) known.set(id.toLowerCase(), id);
    }
    ids = [...known.values()].sort((a, b) => a.localeCompare(b));
  } else {
    ids = await getActiveProfileMcpIds();
  }

  if (ids.length === 0) {
    process.stdout.write(json ? "[]\n" : "No MCP servers to measure.\n");
    return 0;
  }

  process.stdout.write(json ? "" : `Measuring ${ids.length} MCP server(s) one at a time...\n`);

  // One at a time: servers running side by side share library pages, which
  // splits PSS between them, and a dozen at once can push a busy machine into OOM.
  const concurrency = 1;
  const timeoutMs = 20000;
  const results: ProbeResult[] = [];

  for (let i = 0; i < ids.length; i += concurrency) {
    const batch = ids.slice(i, i + concurrency);
    const batchResults = await Promise.all(
      batch.map(async (id) => {
        const launchConfig = await resolveMcpLaunchConfig(id);
        if (launchConfig === "remote") {
          return {
            id,
            status: "unknown" as const,
            latency_ms: 0,
            tools: 0,
            reason: REMOTE_REASON,
          };
        }
        if (launchConfig && "missingEnv" in launchConfig) {
          return {
            id,
            status: "unknown" as const,
            reason: `missing env: ${launchConfig.missingEnv}`,
          };
        }
        if (!launchConfig) {
          return {
            id,
            status: "unknown" as const,
            reason: "no launch config found",
          };
        }
        return probeServer(id, launchConfig, timeoutMs, { sampleMemory: true });
      }),
    );
    results.push(...batchResults);
  }

  // Build cache entries
  const cacheEntries = new Map<string, McpMemoryEntry>();
  const now = new Date().toISOString();

  for (const r of results) {
    const kind = r.reason === REMOTE_REASON ? "remote" : "stdio";
    const entry: McpMemoryEntry = {
      pssBytes: r.memory?.pssBytes,
      rssBytes: r.memory?.rssBytes,
      processes: r.memory?.processes,
      startupMs: r.latency_ms,
      tools: r.tools,
      kind,
      status: r.status,
      reason: r.reason,
      measuredAt: now,
    };
    cacheEntries.set(r.id.toLowerCase(), entry);
  }

  // A server that answered but whose memory could not be read this time
  // keeps its last measured footprint, with this run's status and a note
  // saying where the figure comes from. A server that is now down, remote or
  // unconfigured is stored as it is: the picker must not show a stale size.
  const previous = loadMcpMemory();
  for (const [key, entry] of cacheEntries) {
    const before = previous.get(key);
    if (
      entry.status === "up" &&
      entry.kind === "stdio" &&
      !(entry.pssBytes || entry.rssBytes) &&
      before?.status === "up" &&
      (before.pssBytes || before.rssBytes)
    ) {
      const note = `memory not readable now; figure from ${before.measuredAt}`;
      cacheEntries.set(key, {
        ...entry,
        pssBytes: before.pssBytes,
        rssBytes: before.rssBytes,
        processes: before.processes,
        reason: note,
      });
      const r = results.find((x) => x.id.toLowerCase() === key);
      if (r) r.reason = note;
    }
  }

  // Save to cache
  saveMcpMemory(cacheEntries);

  if (json) {
    const output = Object.fromEntries(cacheEntries);
    process.stdout.write(JSON.stringify(output, null, 2) + "\n");
    return results.some((r) => r.status === "down") ? 1 : 0;
  }

  // Print detailed table sorted by PSS desc (up servers first)
  const sorted = [...results].sort((a, b) => {
    const aUp = a.status === "up";
    const bUp = b.status === "up";
    if (aUp !== bUp) return bUp ? 1 : -1;
    const aPss = cacheEntries.get(a.id.toLowerCase())?.pssBytes ?? 0;
    const bPss = cacheEntries.get(b.id.toLowerCase())?.pssBytes ?? 0;
    return bPss - aPss;
  });

  process.stdout.write("\n");
  process.stdout.write(
    "  ID                    STATUS   PSS        RSS        PROCS  STARTUP  TOOLS  REASON\n",
  );
  process.stdout.write(
    "  ────────────────────────────────────────────────────────────────────────────────\n",
  );

  let totalPss = 0;
  for (const r of sorted) {
    const entry = cacheEntries.get(r.id.toLowerCase());
    const pssStr = entry?.pssBytes !== undefined ? formatBytes(entry.pssBytes) : "—";
    const rssStr = entry?.rssBytes !== undefined ? formatBytes(entry.rssBytes) : "—";
    const procsStr = entry?.processes !== undefined ? String(entry.processes) : "—";
    const startupStr = r.latency_ms !== undefined ? `${r.latency_ms}ms` : "—";
    const toolsStr = r.tools !== undefined ? String(r.tools) : "—";
    const statusIcon = r.status === "up" ? "✅" : r.status === "down" ? "❌" : "❓";
    const reasonStr = r.reason ? ` ${r.reason}` : "";

    process.stdout.write(
      `  ${r.id.padEnd(22)} ${statusIcon}  ${pssStr.padStart(10)} ${rssStr.padStart(10)} ${procsStr.padStart(5)}  ${startupStr.padStart(7)}  ${toolsStr.padStart(5)}${reasonStr}\n`,
    );

    if (r.status === "up" && entry?.pssBytes) totalPss += entry.pssBytes;
  }

  process.stdout.write(
    "  ────────────────────────────────────────────────────────────────────────────────\n",
  );
  process.stdout.write(`  Total PSS (up): ${formatBytes(totalPss)}\n`);

  return results.some((r) => r.status === "down") ? 1 : 0;
}

function formatBytes(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  if (mib < 10) return `${mib.toFixed(1)}M`;
  return `${Math.round(mib)}M`;
}

/**
 * The pre-existing check, kept behind `--shallow` for when spawning every
 * server is too slow (a hot loop, CI). It only answers "does an executable by
 * this name exist", so it cannot see a server that starts and then dies —
 * hence `findMissingExecutable`, which at least catches a broken interpreter
 * hiding inside a wrapper's arguments.
 */
function shallowCheck(id: string, config: McpServerConfig | null): ProbeResult {
  if (!config?.command) return { id, status: "unknown", reason: "no command in MCP config" };

  const missing = findMissingExecutable(config);
  if (missing) return { id, status: "down", reason: `missing executable: ${missing}` };

  const expanded = config.command.replace(/^~/, process.env.HOME ?? "~");
  if (existsSync(expanded)) return { id, status: "up" };

  const found = spawnSync("which", [expanded.split("/").pop() ?? expanded], {
    encoding: "utf8",
    timeout: 2000,
  });
  return found.status === 0
    ? { id, status: "up" }
    : { id, status: "down", reason: `not on PATH: ${config.command}` };
}

function loadMcpConfig(id: string): Record<string, unknown> | null {
  for (const file of ["claude_runtime.sanitized.json", "claude.sanitized.json"]) {
    try {
      const raw = JSON.parse(readFileSync(join(MCP_CONFIGS_DIR, file), "utf8"));
      if (raw.servers?.[id]) return raw.servers[id];
    } catch { /* skip */ }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export async function run(args: string[]): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    process.stdout.write(`cue mcps — manage MCP servers in profiles

Usage: cue mcps <subcommand> [args]

Subcommands:
  list              MCPs in active profile
  available         MCPs NOT in active profile
  search <query>    Search the official MCP Registry without installing anything
  add <id>          Add MCP to active profile
  remove <id>       Remove MCP from active profile
  health            Spawn each MCP and run the MCP handshake; show status
  measure [--all]   Spawn each MCP one at a time, measure its RAM, cache it for the launcher

Flags:
  --json            Machine-readable output
  --shallow         Only check that the executable exists (fast, less certain)
  --all             For measure: measure all known MCPs, not just active profile
  --limit <n>       Maximum registry search results (1–30, default 10)

Exit code is 1 when any server is down, so CI and hooks can gate on it.

Examples:
  cue mcps search filesystem --json
  cue mcps add coolify
  cue mcps health
  cue mcps health --json
  cue mcps measure
  cue mcps measure --all --json
`);
    return 0;
  }

  const sub = args[0] ?? "list";
  const json = args.includes("--json");
  const shallow = args.includes("--shallow");
  const all = args.includes("--all");
  const rest = args.filter(a => a !== "--json" && a !== "--shallow" && a !== "--all");

  switch (sub) {
    case "search":
      return (await import("./mcps-registry")).searchMcpRegistry(args.slice(1));
    case "list":
      return cmdList(json);
    case "available":
      return cmdAvailable(json);
    case "add":
      return cmdAdd(rest[1] ?? "");
    case "remove":
      return cmdRemove(rest[1] ?? "");
    case "health":
      return cmdHealth(json, shallow);
    case "measure":
      return cmdMeasure(all, json);
    default:
      process.stderr.write(`Unknown subcommand: ${sub}. Use: list, available, search, add, remove, health, measure\n`);
      return 1;
  }
}
