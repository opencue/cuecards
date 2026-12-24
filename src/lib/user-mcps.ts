/**
 * User MCP servers: servers a person adds to cue's catalog without editing the installed package, which every
 * update replaces.
 *
 * `~/.config/cue/mcps.json` uses Claude Code's `.mcp.json` shape: `{ "mcpServers": { "<id>": { … } } }`. An entry
 * only makes the id known; a profile still has to list it under `mcps:`. An entry wins over a shipped one with the
 * same id. Keep secrets as `${VAR}`: the file is copied into runtimes, not a secret store.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "./config-paths";

export type UserMcpServer = Record<string, unknown>;

export function userMcpsPath(): string {
  return join(configDir(), "mcps.json");
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

let warnedPath: string | undefined;

/** Declared servers in Claude Code form. A missing file is empty; a broken one warns once and is ignored. */
export function readUserMcps(path: string = userMcpsPath()): Record<string, UserMcpServer> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  try {
    const servers = (JSON.parse(text) as { mcpServers?: unknown } | null)?.mcpServers;
    if (!isObject(servers)) throw new Error('missing "mcpServers" object');
    return Object.fromEntries(
      Object.entries(servers).filter((entry): entry is [string, UserMcpServer] =>
        isObject(entry[1]) && (typeof entry[1].command === "string" || typeof entry[1].url === "string")),
    );
  } catch (err) {
    if (warnedPath !== path) {
      warnedPath = path;
      process.stderr.write(`[cue] ignoring ${path}: ${err instanceof Error ? err.message : String(err)}\n`);
    }
    return {};
  }
}

/**
 * Codex does not expand `${VAR}`; it takes env var names instead. A reference that is a whole header value, a bearer
 * token, or an env entry named after its own variable is translated. Any other one has no Codex form and stays as is.
 */
export function toCodexMcpServer(server: UserMcpServer): UserMcpServer {
  const { type: _type, headers, env, ...rest } = server;
  const literal: Record<string, unknown> = {};
  const fromEnv: Record<string, string> = {};
  const out: UserMcpServer = { ...rest };
  if (isObject(env)) {
    const forwarded = Object.keys(env).filter((name) => env[name] === `\${${name}}`);
    const fixed = Object.fromEntries(Object.entries(env).filter(([name]) => !forwarded.includes(name)));
    if (forwarded.length > 0) out.env_vars = forwarded;
    if (Object.keys(fixed).length > 0) out.env = fixed;
  }
  if (!isObject(headers)) return out;
  for (const [name, value] of Object.entries(headers)) {
    const ref = typeof value === "string" ? /^(Bearer\s+)?\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value) : null;
    if (ref?.[1] && name.toLowerCase() === "authorization") out.bearer_token_env_var = ref[2];
    else if (ref && !ref[1]) fromEnv[name] = ref[2]!;
    else literal[name] = value;
  }
  if (Object.keys(literal).length > 0) out.http_headers = literal;
  if (Object.keys(fromEnv).length > 0) out.env_http_headers = fromEnv;
  return out;
}

/** The user's servers in the form `agent`'s config expects. */
export function userMcpsFor(agent: "claude" | "codex"): Record<string, UserMcpServer> {
  const servers = readUserMcps();
  return agent === "claude"
    ? servers
    : Object.fromEntries(Object.entries(servers).map(([id, server]) => [id, toCodexMcpServer(server)]));
}
