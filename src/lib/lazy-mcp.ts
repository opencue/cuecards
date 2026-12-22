/**
 * Lazy MCP servers: `bin/cue-mcp-lazy` stands in for a stdio server and starts it on the first real call.
 *
 * Every session used to keep one process per MCP server alive, called or not (about 70 MB each). Only servers known to
 * be safe are wrapped: they do nothing for a session until it calls them. context-mode is not one of them, because its
 * hooks check that the server is running.
 *
 * CUE_LAZY_MCP=0 turns it off; CUE_LAZY_MCP=id,id replaces the list.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { McpServerConfig } from "./runtime-materializer.ts";

/** Server id -> extra proxy arguments. codegraph describes itself differently per indexed project. */
const LAZY_SERVERS: Record<string, string[]> = {
  codegraph: ["--scope", ".codegraph"],
  context7: [],
  "ego-browser": [],
};

export interface LazyMcpOptions {
  setting?: string;
  platform?: string;
  /** Python 3 executable; null = none found. */
  python?: string | null;
}

let foundPython: string | null | undefined;

/** The proxy needs Python 3.8; an older one would break every wrapped server. */
export function findPython(paths = ["/usr/bin/python3", "/opt/homebrew/bin/python3", "/usr/local/bin/python3"]): string | null {
  return paths.find((path) => existsSync(path) &&
    // Never run the macOS stub: it opens an installer.
    !(process.platform === "darwin" && path === "/usr/bin/python3") &&
    spawnSync(path, ["-IS", "-c", "import sys; sys.exit(sys.version_info < (3, 8))"], { timeout: 5000 }).status === 0) ?? null;
}

export function lazyMcpServers(
  servers: Record<string, McpServerConfig>,
  repoRoot: string,
  options: LazyMcpOptions = {},
): Record<string, McpServerConfig> {
  const setting = (options.setting ?? process.env.CUE_LAZY_MCP ?? "").trim();
  if (["0", "off", "false"].includes(setting.toLowerCase())) return servers;
  // On macOS /usr/bin/python3 may be a stub that opens an installer, so only a real one counts there.
  const platform = options.platform ?? process.platform;
  const python = options.python === undefined ? (foundPython ??= findPython()) : options.python;
  const proxy = join(repoRoot, "bin", "cue-mcp-lazy");
  if (platform === "win32" || !python || (platform === "darwin" && python === "/usr/bin/python3") || !existsSync(proxy)) {
    return servers;
  }
  const chosen = ["", "1", "on", "true"].includes(setting.toLowerCase())
    ? Object.keys(LAZY_SERVERS)
    : setting.split(",").map((id) => id.trim());
  return Object.fromEntries(Object.entries(servers).map(([id, server]) => {
    // Remote (http) servers have no command and no local process.
    if (!chosen.includes(id) || !server.command) return [id, server];
    // A server may describe itself differently with another key or setting; only a hash reaches the command line.
    const env = Object.entries(server.env ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
    const key = env.length ? ["--key", createHash("sha256").update(JSON.stringify(env)).digest("hex").slice(0, 16)] : [];
    // -I -S: no site packages, so it starts fast and stays small.
    return [id, { ...server, command: python, args: ["-IS", proxy, ...(LAZY_SERVERS[id] ?? []), ...key, "--", server.command, ...(server.args ?? [])] }];
  }));
}
