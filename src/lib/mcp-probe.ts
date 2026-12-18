/**
 * Liveness probing for stdio MCP servers.
 *
 * The old check ran `which <command>` and called it a day. That passes for every
 * wrapper-launched server — `bash -lc '… exec …/python -m x'` probes as `bash`,
 * `npx …` probes as `npx` — so a server whose real interpreter is missing, or
 * which starts and then dies on missing config, still reported green. A dead
 * secret-mcp sat in eight profiles for weeks that way.
 *
 * So we do what the client does: spawn the server and speak MCP to it. A server
 * that answers `initialize` is genuinely up; anything else gets a reason string
 * the caller can show.
 *
 * Memory measurement (Linux only): after `tools/list` answers, we sample the
 * child's whole process tree via `/proc` (PSS from `smaps_rollup`, fallback to
 * RSS from `status`). Non-Linux or unreadable `/proc` → `memory` stays undefined.
 */

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type ProbeStatus = "up" | "down" | "unknown";

export interface ProbeResult {
  id: string;
  status: ProbeStatus;
  latency_ms?: number;
  /** Tool count from `tools/list`. Absent when the server answered
   *  `initialize` but not `tools/list` within the budget. */
  tools?: number;
  /** Why it is down/unknown. Absent when up. */
  reason?: string;
  /** Memory footprint of the server's process tree (Linux only). */
  memory?: { pssBytes: number; rssBytes: number; processes: number };
}

export interface McpServerConfig {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
}

/** Internal: result of a /proc tree walk. Exported for tests. */
export interface ProcMemSum {
  pssBytes: number;
  rssBytes: number;
  processes: number;
}

/** Base path for /proc — injectable for tests. */
let procRoot = "/proc";

/** Set a custom /proc root (for tests). Returns a restore function. */
export function __testSetProcRoot(newRoot: string): () => void {
  const old = procRoot;
  procRoot = newRoot;
  return () => { procRoot = old; };
}

function procJoin(...parts: string[]): string {
  return join(procRoot, ...parts);
}

/**
 * Read PSS and RSS (in bytes) for a single pid from /proc/<pid>/smaps_rollup.
 * Falls back to VmRSS from /proc/<pid>/status if smaps_rollup is unreadable.
 * Returns null if neither file can be read.
 * @param procRootOverride Optional override for /proc root (tests).
 */
export function readProcMem(pid: number, procRootOverride?: string): { pss: number; rss: number } | null {
  if (process.platform !== "linux") return null;
  const root = procRootOverride ?? procRoot;
  const smapsPath = join(root, String(pid), "smaps_rollup");
  try {
    const text = readFileSync(smapsPath, "utf8");
    let pssKb = 0;
    let rssKb = 0;
    for (const line of text.split("\n")) {
      if (line.startsWith("Pss:")) pssKb = parseInt(line.split(/\s+/)[1] ?? "0", 10);
      else if (line.startsWith("Rss:")) rssKb = parseInt(line.split(/\s+/)[1] ?? "0", 10);
    }
    if (pssKb > 0 || rssKb > 0) return { pss: pssKb * 1024, rss: rssKb * 1024 };
  } catch {
    // fall through to status fallback
  }
  // Fallback: /proc/<pid>/status → VmRSS (kB)
  const statusPath = join(root, String(pid), "status");
  try {
    const text = readFileSync(statusPath, "utf8");
    for (const line of text.split("\n")) {
      if (line.startsWith("VmRSS:")) {
        const rssKb = parseInt(line.split(/\s+/)[1] ?? "0", 10);
        if (rssKb > 0) return { pss: 0, rss: rssKb * 1024 };
      }
    }
  } catch {
    // unreadable
  }
  return null;
}

/**
 * Walk the process tree rooted at `rootPid` via /proc/<pid>/stat ppid field.
 * Sums PSS/RSS across all descendants (including root). Linux-only.
 * Returns null on non-Linux or if /proc cannot be read.
 * @param procRootOverride Optional override for /proc root (tests).
 */
export function sumProcTreeMem(rootPid: number, procRootOverride?: string): ProcMemSum | null {
  if (process.platform !== "linux") return null;
  const root = procRootOverride ?? procRoot;
  const children: number[] = [rootPid];
  const seen = new Set<number>(children);
  // Build child map by scanning /proc once
  const childMap = new Map<number, number[]>();
  try {
    for (const entry of readdirSync(root)) {
      const pid = parseInt(entry, 10);
      if (!Number.isInteger(pid) || pid <= 0) continue;
      try {
        const statText = readFileSync(join(root, String(pid), "stat"), "utf8");
        // stat format: pid (comm) state ppid ...
        const parenClose = statText.indexOf(")");
        if (parenClose === -1) continue;
        const rest = statText.slice(parenClose + 1).trim().split(/\s+/);
        const ppid = parseInt(rest[1] ?? "0", 10);
        if (ppid > 0) {
          const arr = childMap.get(ppid);
          if (arr) arr.push(pid);
          else childMap.set(ppid, [pid]);
        }
      } catch {
        // process vanished or unreadable; ignore
      }
    }
  } catch {
    return null;
  }
  // BFS from root
  for (let i = 0; i < children.length; i++) {
    const kids = childMap.get(children[i]);
    if (kids) for (const k of kids) if (!seen.has(k)) { seen.add(k); children.push(k); }
  }
  // Sum memory
  let pssBytes = 0;
  let rssBytes = 0;
  let processes = 0;
  for (const pid of children) {
    const mem = readProcMem(pid, root);
    if (mem) {
      // No PSS (smaps_rollup unreadable): count its RSS, an upper bound.
      pssBytes += mem.pss || mem.rss;
      rssBytes += mem.rss;
      processes++;
    }
  }
  if (processes === 0) return null;
  return { pssBytes, rssBytes, processes };
}

/** Wrappers that hide the real executable somewhere in their arguments. */
const WRAPPERS = new Set(["bash", "sh", "zsh", "env", "npx", "bunx", "uv", "uvx", "docker"]);

/**
 * Find an absolute path in the argv that points at something missing.
 *
 * Purely a diagnostic aid: it turns "server did not respond" into "the
 * interpreter it execs is a dangling symlink", which is the difference between
 * a report someone acts on and one they ignore. Only absolute paths are
 * considered — anything resolved via PATH is the spawn's problem, not ours.
 */
export function findMissingExecutable(config: McpServerConfig): string | null {
  const command = config.command ?? "";
  const base = command.split("/").pop() ?? command;

  if (command.startsWith("/") && !existsSync(command)) return command;
  if (!WRAPPERS.has(base)) return null;

  // Wrapper: the real binary is somewhere in the args, possibly inside a
  // quoted shell string. Pull out absolute-looking paths and test each.
  const haystack = (config.args ?? []).join(" ");
  const candidates = haystack.match(/\/(?:[\w.@+-]+\/)+[\w.@+-]+/g) ?? [];
  for (const candidate of candidates) {
    // `existsSync` follows symlinks, so a dangling link reports false — which
    // is exactly the case we are hunting.
    if (candidate.includes("/bin/") || /\/(python[\d.]*|node|bun|deno)$/.test(candidate)) {
      if (!existsSync(candidate)) return candidate;
    }
  }
  return null;
}

interface JsonRpcResponse {
  id?: number;
  result?: { tools?: unknown[] };
  error?: { message?: string };
}

/**
 * Spawn the server and run the MCP handshake.
 *
 * Resolves `up` as soon as `initialize` comes back; `tools/list` is then given
 * whatever remains of the budget, because the tool count is nice to have and
 * not worth failing a healthy server over.
 */
export async function probeServer(
  id: string,
  config: McpServerConfig | null,
  timeoutMs = 8000,
  options: { sampleMemory?: boolean } = {},
): Promise<ProbeResult> {
  if (!config?.command) {
    return { id, status: "unknown", reason: "no command in MCP config" };
  }

  const missing = findMissingExecutable(config);
  const started = Date.now();

  return new Promise<ProbeResult>((resolve) => {
    let settled = false;
    const finish = (result: Omit<ProbeResult, "id" | "latency_ms">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killTree(child);
      liveProbes.delete(child);
      // Latency is the time to the tools/list answer, not including the
      // memory-sample wait that may follow it.
      resolve({ id, latency_ms: (answeredAt ?? Date.now()) - started, ...result });
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(config.command!, config.args ?? [], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...(config.env ?? {}) },
        // Own process group, so the probe can kill what wrappers (npx, uvx,
        // bash -lc) started too, not only the wrapper itself.
        detached: process.platform !== "win32",
      });
      trackProbe(child);
    } catch (err) {
      return resolve({
        id,
        status: "down",
        latency_ms: Date.now() - started,
        reason: missing ? `missing executable: ${missing}` : String(err),
      });
    }

    // Set once tools/list answered: the server is up even if it then exits
    // or errors while the memory sample is pending.
    let toolsAnswered: number | undefined;
    let answeredAt: number | undefined;
    // First memory sample, taken the moment tools/list answers: kept if the
    // server exits or the timeout fires before the later, settled sample.
    let earlyMemory: ProbeResult["memory"];
    const upResult = () => ({ status: "up" as const, tools: toolsAnswered, memory: earlyMemory });
    const timer = setTimeout(() => {
      if (toolsAnswered !== undefined) return finish(upResult());
      finish({
        status: "down",
        reason: missing
          ? `missing executable: ${missing}`
          : `no MCP response within ${timeoutMs}ms`,
      });
    }, timeoutMs);

    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      // Keep only the tail — a crashing server can be very chatty.
      stderr = (stderr + String(chunk)).slice(-2000);
    });

    child.on("error", (err) => {
      finish({
        status: "down",
        reason: missing ? `missing executable: ${missing}` : err.message,
      });
    });

    child.on("exit", (code) => {
      if (toolsAnswered !== undefined) return finish(upResult());
      const detail = stderr.trim().split("\n").pop() ?? "";
      finish({
        status: "down",
        reason: missing
          ? `missing executable: ${missing}`
          : `exited with code ${code}${detail ? `: ${detail}` : ""}`,
      });
    });

    let initialized = false;
    let buffer = "";
    child.stdout?.on("data", (chunk) => {
      buffer += String(chunk);
      // MCP's stdio transport is newline-delimited JSON-RPC.
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg: JsonRpcResponse;
        try {
          msg = JSON.parse(line);
        } catch {
          continue; // banner noise on stdout — not fatal
        }
        if (msg.error && toolsAnswered === undefined) {
          finish({ status: "down", reason: msg.error.message ?? "MCP error" });
          return;
        }
        if (msg.id === 1 && !initialized) {
          initialized = true;
          send(child, { jsonrpc: "2.0", method: "notifications/initialized" });
          send(child, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
          continue;
        }
        if (msg.id === 2) {
          toolsAnswered = msg.result?.tools?.length ?? 0;
          answeredAt = Date.now();
          if (!options.sampleMemory || !child.pid) {
            finish(upResult());
            return;
          }
          earlyMemory = sumProcTreeMem(child.pid) ?? undefined;
          // Servers allocate lazily: sample again after ~1.5 s, within the timeout.
          const waitMs = Math.min(1500, Math.max(0, timeoutMs - (answeredAt - started) - 50));
          setTimeout(() => {
            const settledMemory = child.pid ? sumProcTreeMem(child.pid) : null;
            finish({ ...upResult(), memory: settledMemory ?? earlyMemory });
          }, waitMs);
          return;
        }
      }
    });

    send(child, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "cue-mcps-health", version: "1" },
      },
    });
  });
}

/**
 * Probed servers run in their own process group, so a Ctrl-C to cue no longer
 * reaches them. Track the live ones and kill their groups if cue is stopped.
 */
const liveProbes = new Set<ReturnType<typeof spawn>>();
let exitHooksInstalled = false;
function trackProbe(child: ReturnType<typeof spawn>): void {
  liveProbes.add(child);
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;
  const killAll = () => {
    for (const probe of liveProbes) killTree(probe);
    liveProbes.clear();
  };
  process.once("exit", killAll);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      killAll();
      process.kill(process.pid, signal);
    });
  }
}

/** Kill the server and everything it started (its process group on POSIX). */
function killTree(child: ReturnType<typeof spawn>): void {
  if (child.pid && process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch {
      // group already gone, or never formed: fall back to the child alone
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // already exited
  }
}

function send(child: ReturnType<typeof spawn>, payload: unknown): void {
  try {
    child.stdin?.write(JSON.stringify(payload) + "\n");
  } catch {
    // Server already gone; the exit handler reports it.
  }
}
