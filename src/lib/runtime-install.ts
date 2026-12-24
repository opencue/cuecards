/**
 * Shared profile-runtime preparation helpers.
 *
 * `launch` and `install` both need the same boring setup: wildcard expansion,
 * MCP registry loading, user memory reads, and the materializeRuntime call.
 * Keeping it here avoids the installer drifting from the hot launch path.
 */

import { readUserSkills } from "./user-skills";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import { homedir } from "node:os";

import type { AgentKind, ResolvedProfile } from "../../profiles/_types";
import { canonicalCodexConfigPath, canonicalCodexHome } from "./codex-config";
import { configDir } from "./config-paths";
import { debug } from "./debug-log";
import {
  filterUnavailableMcpServers,
  type CommandAvailabilityOptions,
} from "./mcp-availability";
import { authmuxAccountTag, formatNpxDegraded } from "./launch-format";
import { resolveNpxSkillSources, withNpxSkills } from "./npx-skill-sources";
import { listAllSkillIds, createLocalSkillResolver } from "./resolver-local";
import {
  materializeRuntime,
  runtimePathKey,
  USER_CLAUDE_MD_IMPORT,
  type McpServerConfig,
  type MaterializeOutput,
} from "./runtime-materializer";
import { userMcpsFor } from "./user-mcps";

export type RuntimeAgent = Extract<AgentKind, "claude-code" | "codex">;

export const RUNTIME_AGENTS: RuntimeAgent[] = ["claude-code", "codex"];

export interface LoadMcpRegistryOptions {
  root?: string;
  availability?: CommandAvailabilityOptions;
}

export function isRuntimeAgent(
  agent: AgentKind | string,
): agent is RuntimeAgent {
  return agent === "claude-code" || agent === "codex";
}

export function runtimeAgentSubdir(agent: RuntimeAgent): "claude" | "codex" {
  return agent === "claude-code" ? "claude" : "codex";
}

export function runtimeDirFor(
  profileName: string,
  agent: RuntimeAgent,
  runtimeRoot = join(configDir(), "runtime"),
): string {
  return join(
    runtimeRoot,
    runtimePathKey(profileName),
    runtimeAgentSubdir(agent),
  );
}

export function isCueManagedClaudeRuntimeDir(
  dir: string | undefined,
  runtimeRoot = join(configDir(), "runtime"),
): boolean {
  if (!dir) return false;
  const resolved = resolve(dir);
  const root = resolve(runtimeRoot);
  return basename(resolved) === "claude" && resolved.startsWith(root + sep);
}

export async function expandSkillWildcards(
  profile: ResolvedProfile,
): Promise<void> {
  if (!profile.skills.local.some((s) => s.id === "*/*")) return;
  const allIds = await listAllSkillIds();
  const wildcard = profile.skills.local.find((s) => s.id === "*/*")!;
  const existing = new Set(
    profile.skills.local.filter((s) => s.id !== "*/*").map((s) => s.id),
  );
  profile.skills.local = [
    ...profile.skills.local.filter((s) => s.id !== "*/*"),
    ...allIds
      .filter((id) => !existing.has(id))
      .map((id) => ({ ...wildcard, id })),
  ];
}

export async function loadMcpRegistry(
  agent: RuntimeAgent,
  options: LoadMcpRegistryOptions = {},
): Promise<Record<string, McpServerConfig>> {
  const root =
    options.root ??
    (process.env.CUE_REPO_ROOT ??
      process.env.SOUL_REPO_ROOT ??
      resolve(import.meta.dirname, "..", ".."));
  const files =
    agent === "claude-code"
      ? ["claude_runtime.sanitized.json", "claude.sanitized.json"]
      : ["codex.sanitized.json"];

  const merged: Record<string, McpServerConfig> = {};
  for (const file of files) {
    try {
      const text = await readFile(
        join(root, "resources", "mcps", "configs", file),
        "utf8",
      );
      const raw = JSON.parse(text) as {
        servers?: Record<string, McpServerConfig>;
      };
      for (const [id, config] of Object.entries(raw.servers ?? {})) {
        if (!(id in merged)) merged[id] = config;
      }
    } catch {
      // Missing registries are tolerated; validate/doctor report broken refs.
    }
  }

  // The curated master registry wins over the runtime snapshot.
  const master =
    agent === "claude-code" ? "claude.sanitized.json" : "codex.sanitized.json";
  try {
    const text = await readFile(
      join(root, "resources", "mcps", "configs", master),
      "utf8",
    );
    const raw = JSON.parse(text) as {
      servers?: Record<string, McpServerConfig>;
    };
    for (const [id, config] of Object.entries(raw.servers ?? {})) {
      merged[id] = config;
    }
  } catch (err) {
    debug("runtime-install:master-config", err);
  }

  // The user's own ~/.config/cue/mcps.json wins; a caller with its own root gets only that root.
  if (options.root === undefined) {
    Object.assign(merged, userMcpsFor(agent === "claude-code" ? "claude" : "codex"));
  }

  const available = filterUnavailableMcpServers(
    merged,
    options.availability,
  );
  const skipped = Object.keys(merged).filter((id) => !(id in available));
  if (skipped.length > 0) {
    debug("runtime-install:unavailable-mcps", { agent, skipped });
  }
  return available;
}

/** CUE_APPEND_USER_CLAUDEMD=1 inlines the file instead of importing it. */
export function forceInlineUserClaudeMd(env: Record<string, string | undefined> = process.env): boolean {
  const force = env.CUE_APPEND_USER_CLAUDEMD;
  return force === "1" || force === "true";
}

export async function readUserAgentMemory(
  agent: RuntimeAgent,
): Promise<string> {
  const path =
    agent === "claude-code"
      ? join(homedir(), ".claude", "CLAUDE.md")
      : join(canonicalCodexHome(), "AGENTS.md");
  // Same representation as `cue launch`, so an installed runtime stays warm.
  if (agent === "claude-code" && !forceInlineUserClaudeMd()) {
    return existsSync(path) ? USER_CLAUDE_MD_IMPORT : "";
  }
  try {
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

/**
 * True when `dir` is the very directory a materialization is about to replace.
 *
 * Sourcing the overlay from there rebuilds a runtime out of itself:
 * `overlaySourceState()` links each unmanaged entry to `<runtimeDir>/<name>`,
 * then the atomic tmp→runtimeDir rename leaves every one of those links
 * pointing at its own path. Observed 2026-08-07 on a live profile: 69
 * self-referential symlinks (`sessions/`, `projects/`, `history.jsonl`, …),
 * all unreadable, and a runtime that reported "Not logged in" until the next
 * launch rewrote `.credentials.json`.
 *
 * Deliberately an exact-path test, not "is it anywhere under the runtime
 * tree". cue points `CLAUDE_CONFIG_DIR` at the runtime dir on every launch, so
 * a nested launch always inherits *a* runtime path — but only the one whose
 * key matches this launch's is the self-overlay. Under an authmux account the
 * inherited source is `<runtime>/<profile>@account2/claude` while this launch
 * writes `<runtime>/<profile>/claude` (`authmuxAccountTag()` returns undefined
 * for a runtime path), and that overlay is both harmless and the only thing
 * carrying account2's credentials into the child. Rejecting it would silently
 * hand the nested agent account1's token.
 */
export function isSelfOverlaySource(
  dir: string,
  runtimeDir: string | undefined,
): boolean {
  if (!runtimeDir) return false;
  return resolve(dir) === resolve(runtimeDir);
}

/**
 * The lasting account folder behind a session-scoped Claude config folder, or
 * undefined when `dir` is not session-scoped.
 *
 * `cue sync` and `cue install` build runtimes that outlive the session they are
 * run from. Inside a session CLAUDE_CONFIG_DIR is a cue runtime
 * (`runtime/<profile>[@<account>]/claude`) or an authmux session copy
 * (`~/.claude-accounts-sessions/<account>/<id>`), which authmux deletes when the
 * session ends. Linking a runtime to either leaves broken links behind.
 */
export function lastingClaudeSource(
  dir: string,
  homeDir: string = homedir(),
  runtimeRoot: string = join(configDir(), "runtime"),
): string | undefined {
  const resolved = resolve(dir);
  let account: string | undefined;
  if (resolved.startsWith(join(homeDir, ".claude-accounts-sessions") + sep)) {
    account = authmuxAccountTag(resolved, homeDir);
  } else if (resolved.startsWith(resolve(runtimeRoot) + sep)) {
    const key = resolved.slice(resolve(runtimeRoot).length + 1).split(sep)[0]!;
    account = key.includes("@") ? key.slice(key.lastIndexOf("@") + 1) : undefined;
  } else {
    return undefined;
  }
  const lasting = account
    ? join(homeDir, ".claude-accounts", account)
    : join(homeDir, ".claude");
  // Not its .credentials.json: macOS keeps the login in the Keychain.
  return existsSync(lasting) ? lasting : undefined;
}

export interface PickClaudeCredentialsSourceOptions {
  /**
   * The runtime dir this launch will write, when the caller knows it. Guards
   * against {@link isSelfOverlaySource}; omitted by callers that are not
   * rebuilding a runtime, who then keep the plain `CLAUDE_CONFIG_DIR` answer.
   */
  runtimeDir?: string;
}

export async function pickClaudeCredentialsSource(
  options: PickClaudeCredentialsSourceOptions = {},
): Promise<string> {
  // An explicit CLAUDE_CONFIG_DIR wins — that is how authmux hands cue a
  // per-account config — unless it names the exact dir this launch is about to
  // rebuild. Falling through then reaches a source outside that dir.
  const envConfigDir = process.env.CLAUDE_CONFIG_DIR;
  if (envConfigDir && !isSelfOverlaySource(envConfigDir, options.runtimeDir))
    return envConfigDir;

  const homeClaude = join(homedir(), ".claude");
  if (existsSync(join(homeClaude, ".credentials.json"))) return homeClaude;

  try {
    const { spawnSync } = await import("node:child_process");
    const { statSync } = await import("node:fs");
    const res = spawnSync("authmux", ["parallel", "--list", "--json"], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.status === 0 && res.stdout) {
      const parsed = JSON.parse(res.stdout) as {
        data?: { profiles?: Array<{ name: string; configDir: string }> };
      };
      const profiles = parsed?.data?.profiles ?? [];
      const withMtime = profiles
        .map((p) => {
          const credsPath = join(p.configDir, ".credentials.json");
          let mtime = 0;
          try {
            mtime = statSync(credsPath).mtimeMs;
          } catch {
            /* missing */
          }
          return { ...p, mtime };
        })
        .filter((p) => p.mtime > 0)
        .sort((a, b) => b.mtime - a.mtime);
      const pick = withMtime[0];
      if (pick) {
        process.stderr.write(
          `▸ cue: inheriting auth from authmux profile "${pick.name}"\n`,
        );
        return pick.configDir;
      }
    }
  } catch {
    // authmux not installed or query failed.
  }

  return homeClaude;
}

export async function resolveClaudeCredentialsSource(
  options: {
    healFromRuntime?: boolean;
    runtimeDir?: string;
    /** For runtimes that outlive this session: see {@link lastingClaudeSource}. */
    lasting?: boolean;
    /** Injectable for tests. */
    homeDir?: string;
  } = {},
): Promise<string> {
  // Before the pick: its self-overlay fallback would lose the session's account.
  const sessionDir = options.lasting ? process.env.CLAUDE_CONFIG_DIR : undefined;
  const picked =
    (sessionDir && lastingClaudeSource(sessionDir, options.homeDir)) ||
    (await pickClaudeCredentialsSource({ runtimeDir: options.runtimeDir }));
  if (!options.healFromRuntime) return picked;

  try {
    const { syncFreshestToSource } = await import("./credentials-sync");
    const result = await syncFreshestToSource(
      picked,
      join(configDir(), "runtime"),
    );
    if (result.synced) {
      process.stderr.write(
        `▸ cue: refreshed source credentials from a sibling runtime (rotated refresh-token healed)\n`,
      );
    }
  } catch (err) {
    debug("runtime-install:runtime-heal", err);
  }
  return picked;
}

export interface PrepareRuntimeOptions {
  profile: ResolvedProfile;
  agent: RuntimeAgent;
  userMemory?: string;
  credentialsSource?: string;
  /**
   * Write the runtime under this on-disk key instead of `profile.name`. Lets a
   * caller (e.g. `cue sync`) rebuild a composite/aliased runtime dir whose key
   * differs from the resolved profile's own name. Defaults to `profile.name`.
   */
  runtimeKey?: string;
}

export async function prepareRuntime(
  options: PrepareRuntimeOptions,
): Promise<MaterializeOutput> {
  // Same npx skills as `cue launch`; without them a rebuild drops every skill that comes from a remote repo.
  const npxSkills = await resolveNpxSkillSources(options.profile, {
    agent: options.agent,
    onDegraded: (failures) => {
      for (const line of formatNpxDegraded(failures, { detailed: true })) process.stderr.write(`${line}\n`);
    },
  });
  const resolveLocalSkill = createLocalSkillResolver();
  return materializeRuntime({
    profile: withNpxSkills(options.profile, npxSkills),
    agent: options.agent,
    // Same user skills as `cue launch`, so a sync/install rebuild does not drop their links.
    userSkills: readUserSkills(options.profile.userSkills),
    runtimeRoot: join(configDir(), "runtime"),
    runtimeKey: options.runtimeKey,
    skillSourceLookup: (id) => {
      const path = npxSkills.get(id);
      return path ? Promise.resolve(path) : resolveLocalSkill(id);
    },
    mcpRegistry: await loadMcpRegistry(options.agent),
    userClaudeMd:
      options.userMemory ?? (await readUserAgentMemory(options.agent)),
    credentialsSource: options.credentialsSource,
    codexBaseConfig: canonicalCodexConfigPath(),
  });
}
