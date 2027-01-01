/**
 * runtime-materializer — produce a per-profile config dir under
 *   ~/.config/cue/runtime/<profile>/{claude,codex}/
 * with content-hash short-circuit and atomic swap.
 *
 * Pure surface; callers inject filesystem and registry dependencies so this
 * module can be tested without touching ~/.claude or ~/.codex.
 */

import { withoutReplacedGuards } from "./replaced-hooks";
import { chmodSync, constants, copyFileSync, existsSync, linkSync, lstatSync, readdirSync, readlinkSync, symlinkSync } from "node:fs";
import { lazyMcpServers } from "./lazy-mcp.ts";
import { createHash, randomUUID } from "node:crypto";
import type { UserSkill } from "./user-skills";
import {
  mkdir,
  rename,
  rm,
  symlink,
  writeFile,
  readFile,
  mkdtemp,
  readdir,
  lstat,
  stat,
  copyFile,
  readlink,
  realpath,
  rmdir,
  unlink,
} from "node:fs/promises";
import {
  dirname,
  join,
  resolve as resolvePath,
  basename,
  isAbsolute,
  sep,
} from "node:path";
import { homedir } from "node:os";

import type {
  AgentKind,
  CodexProfileConfig,
  DeferredSkillEntry,
  ResolvedProfile,
} from "../../profiles/_types";
import { buildCodexConfigToml, reconcileCodexPreferences } from "./codex-config";
import { reconcileCodexHooks } from "./codex-hooks";
import { withContextMode } from "./context-mode";
import { normalizeUvxGitServers } from "./uvx-installer";
import { evaluateCondition } from "./conditional-skills";
import { localSkillsRoot, repoRoot } from "./repo-root";
import { configDir } from "./config-paths";
import { claudeJsonFile, hasLogin, identityAt, isOutdatedCopy, loginDoubt, loginOwner, namedLogin, resolveAccount, sameLogin } from "./credentials-sync";
import { timePhase } from "./launch-timing";
import {
  hasWorkspaces,
  getActiveWorkspace,
  computeOverrides,
} from "./workspaces";
import {
  parseSkillFromDir,
  renderRouter,
  type ParsedSkill,
} from "./skill-router";
import { CODEX_BRIEF_POINTER } from "./project-brief";

// Resolved through repoRoot(), never from import.meta.url: in the npm bundle (dist/cue.js) "two levels up" is
// node_modules, and every profile then silently ran without its commands, hooks, playbooks and personas.
const resourcesDir = (kind: string) => join(repoRoot(), "resources", kind);

/** Char count past which Claude Code warns about (and is slowed by) a memory file. */
const MEMORY_FILE_WARN_CHARS = 40_000;
const RUNTIME_KEY_MAX_BYTES = 120;

/**
 * Keep a logical profile/composite key usable as one filesystem component.
 * Short keys stay unchanged; oversized keys retain a readable prefix plus a
 * stable hash so distinct composites cannot collapse onto the same runtime.
 */
export function runtimePathKey(runtimeKey: string): string {
  if (Buffer.byteLength(runtimeKey, "utf8") <= RUNTIME_KEY_MAX_BYTES) {
    return runtimeKey;
  }

  const suffix = `~${createHash("sha256").update(runtimeKey).digest("hex").slice(0, 16)}`;
  const prefixBudget = RUNTIME_KEY_MAX_BYTES - Buffer.byteLength(suffix, "utf8");
  let prefix = "";
  let prefixBytes = 0;
  for (const char of runtimeKey) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (prefixBytes + charBytes > prefixBudget) break;
    prefix += char;
    prefixBytes += charBytes;
  }
  return `${prefix}${suffix}`;
}

function resolveResourcePath(ref: string, base: string): string {
  return isAbsolute(ref) ? ref : join(base, ref);
}

/** MCP server configuration as stored in the registry. */
export interface McpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface MaterializeInput {
  profile: ResolvedProfile;
  agent: AgentKind;
  runtimeRoot: string;
  /** Runtime dir key — defaults to `profile.name`. Set to `<profile>@<accountTag>`
   *  so two authmux parallel accounts sharing a cue profile get isolated runtimes
   *  (separate `.credentials.json`/`.claude.json`) instead of collapsing into one
   *  Anthropic login. Only the physical runtime path changes; profile identity is
   *  still `profile.name`. */
  runtimeKey?: string;
  /** Map skill id → source dir on disk (caller resolves local/npx/plugin paths). */
  skillSourceLookup: (id: string) => Promise<string>;
  /** Content identity for explicitly managed sources outside the profile YAML. */
  skillSourceFingerprint?: string;
  /** Pre-resolved sanitized MCP registry for this agent. */
  mcpRegistry: Record<string, McpServerConfig>;
  /** Content of ~/.claude/CLAUDE.md (or ~/.codex/AGENTS.md) to append. */
  userClaudeMd: string;
  /** Directory to copy .credentials.json from (e.g. a pre-set CLAUDE_CONFIG_DIR). */
  credentialsSource?: string;
  /** Codex only: path to the base `config.toml` (normally ~/.codex/config.toml)
   *  whose top-level keys, `[features]`, and `[[skills.config]]` the runtime
   *  config inherits. cue redirects CODEX_HOME at the runtime, so without this
   *  the session loses user configuration. Omit to inherit nothing (what tests do). */
  codexBaseConfig?: string;
  /** Codex only: repository skill files to disable unless the profile
   *  enables them. Personal installs are excluded during discovery. */
  codexExternalSkillPaths?: string[];
  /** Skills from `~/.config/cue/user-skills` (lib/user-skills.ts), linked into every profile after its own skills.
   *  A profile skill with the same slug wins. Omit for none (what tests do). */
  userSkills?: UserSkill[];
  /** Lazy-MCP: ids the launcher disabled — removed from the runtime .claude.json
   *  even though the rebuild preserves the old file. Profile.mcps is already
   *  pruned to the kept set; this just evicts the stale keys. */
  disabledMcpIds?: string[];
  /** Test seam for loopback proxy health; production defaults to the HTTP probe. */
  proxyHealthCheck?: (url: string) => Promise<boolean>;
  /** Override the path to context-mode.json. When set, `withContextMode` reads
   *  this path instead of `configDir()/context-mode.json`. Pass a non-existent
   *  path in tests to prevent the user's real installation from leaking into the
   *  test runtime. */
  contextModePath?: string;
}

export interface MaterializeOutput {
  runtimeDir: string;
  rebuilt: boolean;
  hash: string;
}

function agentSubdir(agent: AgentKind): string {
  return agent === "claude-code" ? "claude" : "codex";
}

/** Directory profiles are read from (CUE_PROFILES_DIR override → repo profiles/).
 * Read lazily so tests can point it at a temp dir. */
function profilesDir(): string {
  return process.env.CUE_PROFILES_DIR ?? join(repoRoot(), "profiles");
}

/**
 * Staleness predicate shared with `cue doctor`'s D5 check: a materialized
 * runtime is stale when the profile's source `profile.yaml` OR any resolved
 * skill's `SKILL.md` was modified more recently than the stored `.cue-hash`.
 * Mirror, not duplicate — doctor reports it, launch acts on it (auto-rebuild).
 *
 * The SKILL.md check makes "edit a skill → relaunch → see the change" work:
 * the materialized runtime's own `skills/<slug>` entries are symlinks to the
 * source skill dirs, so lstat'ing `skills/<slug>/SKILL.md` resolves through to
 * the real source file's mtime (only the final path component is treated
 * specially by lstat, and SKILL.md is never itself a symlink). This is
 * automatically scoped to the agent and to any conditional/subset pruning.
 *
 * Returns false when there's no runtime yet (no `.cue-hash`): the content-hash
 * path in materializeRuntime handles a fresh build. Fail-open per entry — a
 * deleted skill source (broken symlink) is skipped, not fatal (the profile.yaml
 * edit that removed it already trips the yaml branch).
 */
export async function isRuntimeStale(
  profileName: string,
  agent: AgentKind,
  runtimeRoot: string,
  runtimeKey: string = profileName,
): Promise<boolean> {
  const runtimeDir = join(
    runtimeRoot,
    runtimePathKey(runtimeKey),
    agentSubdir(agent),
  );
  const hashFile = join(runtimeDir, ".cue-hash");
  let hashMtime: number;
  try {
    hashMtime = (await lstat(hashFile)).mtimeMs;
  } catch {
    return false; // no runtime yet — materializeRuntime's content hash handles it
  }

  // (a) Source profile.yaml newer than the hash. Its own try/catch so a missing
  //     yaml doesn't short-circuit the skill check below.
  try {
    if (
      (await lstat(join(profilesDir(), profileName, "profile.yaml"))).mtimeMs >
      hashMtime
    ) {
      return true;
    }
  } catch {
    /* no source yaml — fall through to the skill check */
  }

  // (b) Any resolved SKILL.md newer than the hash.
  const skillsDir = join(runtimeDir, "skills");
  let slugs: string[];
  try {
    slugs = await readdir(skillsDir);
  } catch {
    return false; // no skills/ dir → nothing more to compare
  }
  for (const slug of slugs) {
    try {
      if ((await lstat(join(skillsDir, slug, "SKILL.md"))).mtimeMs > hashMtime)
        return true;
    } catch {
      /* broken symlink / no SKILL.md under this slug — skip */
    }
  }
  return false;
}

function appliesToAgent(
  scoped: { agents?: AgentKind[] },
  agent: AgentKind,
): boolean {
  if (!scoped.agents || scoped.agents.length === 0) return true;
  return scoped.agents.includes(agent);
}

function sortedJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(sortedJson).join(",") + "]";
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return (
    "{" +
    keys.map((k) => JSON.stringify(k) + ":" + sortedJson(obj[k])).join(",") +
    "}"
  );
}

// Bump when the on-disk runtime layout changes in a way the profile content
// doesn't capture (e.g. flat vs nested skills, new manifest files). Folding it
// into the hash forces every profile to rebuild once on its next launch, so
// layout fixes roll out without a manual `--rematerialize` per profile.
//   v2: flat skill layout + .cue-skills manifest (was nested <category>/<slug>)
//   v3: slimmer CLAUDE.md — drop the duplicate ~/.claude/CLAUDE.md append and
//       default-off the per-session telemetry sections (#65). The generated
//       content shrank but no profile field changed, so without this bump every
//       already-materialized runtime would keep serving its cached 37KB file.
//   v4: Codex config.toml inherits the base config's top-level keys +
//       [features] (reasoning effort, context window, auto-compact). Same
//       situation — generated content changed, no profile field did.
//   v5: Codex profile hooks share hooks.json with installed runtime hooks.
//   v6: Retain runtime approvals, track hook ownership, deduplicate instructions.
//   v7: npm installs link commands, hooks, playbooks, subagents and personas
//       (they were looked up outside the package and skipped).
//   v8: every Claude Code runtime has the cue-msg hook.
const MATERIALIZER_VERSION = 8;

/** The line cue writes into a Claude runtime's CLAUDE.md to load the user's
 *  global ~/.claude/CLAUDE.md, which Claude Code skips once CLAUDE_CONFIG_DIR
 *  is set. Its presence is part of the runtime hash. */
export const USER_CLAUDE_MD_IMPORT = "\n<!-- cue:user-claude-md -->\n@~/.claude/CLAUDE.md\n";

function skillsRootOverride(): string | undefined {
  const root = localSkillsRoot();
  return root === join(repoRoot(), "resources", "skills", "skills") ? undefined : root;
}

function computeHash(
  profile: ResolvedProfile,
  agent: AgentKind,
  extra = "",
  skillSourceFingerprint?: string,
  conditionalSkills?: boolean[],
): string {
  const canonical = sortedJson({
    v: MATERIALIZER_VERSION,
    agent,
    profile,
    extra,
    ...(conditionalSkills === undefined ? {} : { conditionalSkills }),
    ...(skillSourceFingerprint === undefined ? {} : { skillSourceFingerprint }),
    // A linked git worktree may borrow the main checkout's skills tree; flip
    // between borrowed and own tree must rebuild the runtime. Omitted when
    // the own tree is used, so existing hashes stay valid.
    ...(skillsRootOverride() === undefined ? {} : { skillsRoot: skillsRootOverride() }),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

async function readPersonaIncludes(profile: ResolvedProfile): Promise<string> {
  const refs = profile.personaIncludes ?? [];
  let text = "";
  const included = new Set<string>();
  for (const ref of refs) {
    const path = isAbsolute(ref)
      ? ref
      : join(resourcesDir("personas"), ref.endsWith(".md") ? ref : `${ref}.md`);
    try {
      const content = (await readFile(path, "utf8")).trim();
      if (content && !included.has(content)) {
        included.add(content);
        text += content + "\n\n";
      }
    } catch {
      // Missing snippet — skip silently. cue validate checks persona_includes
      // refs via checkResourceRefs and will surface missing files there.
    }
  }
  return text;
}

function effectiveCodexOverrides(
  profile: ResolvedProfile,
): CodexProfileConfig | undefined {
  const legacy = profile.codexConfig ?? {};
  const current = (profile as { codex?: CodexProfileConfig }).codex ?? {};
  if (Object.keys(legacy).length === 0 && Object.keys(current).length === 0) {
    return undefined;
  }
  const merged: Record<string, unknown> = { ...legacy, ...current };
  const legacyFeatures = isRecord(legacy.features) ? legacy.features : {};
  const currentFeatures = isRecord(current.features) ? current.features : {};
  if (
    Object.keys(legacyFeatures).length > 0 ||
    Object.keys(currentFeatures).length > 0
  ) {
    merged.features = { ...legacyFeatures, ...currentFeatures };
  }
  return merged as CodexProfileConfig;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether to emit the per-session telemetry sections — `## Skill Usage`,
 * `## Last Session`, `## Common Workflows` — into the materialized memory file.
 *
 * Default OFF. These are usage-analytics / warm-start blocks: they change every
 * time analytics or the last session change, cost ~0.6KB on a heavy profile, and
 * carry no triggering signal (a skill's `description` is what makes it fire, not
 * a hit count). The capability table and `## Available Skills` already name every
 * skill, so dropping these loses no trigger surface — only volatile noise.
 *
 * Opt back in with `CUE_SESSION_TELEMETRY=1|true` (mirrors the file's other
 * default-off knobs like `CUE_TRIGGER_PHRASES`).
 */
export function shouldIncludeSessionTelemetry(
  env: Record<string, string | undefined>,
): boolean {
  return (
    env.CUE_SESSION_TELEMETRY === "1" || env.CUE_SESSION_TELEMETRY === "true"
  );
}

const MATERIALIZE_LOCK_STALE_MS = 600_000;
const MATERIALIZE_LOCK_WAIT_MS = 30_000;
// A live owner is still copying: hundreds of MB of plugins take minutes on a loaded machine.
const MATERIALIZE_LOCK_LIVE_WAIT_MS = 600_000;
const MATERIALIZE_LOCK_NOTICE_MS = 2_000;

async function withMaterializeLock<T>(
  runtimeDir: string,
  action: () => Promise<T>,
): Promise<T> {
  const lockDir = `${runtimeDir}.lock`;
  const ownerFile = join(lockDir, "owner.json");
  const token = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const waitingSince = Date.now();
  // While the lock changes hands its owner is briefly unknown; count that from the last live one.
  let unknownSince = waitingSince;
  let noticed = false;
  await mkdir(dirname(runtimeDir), { recursive: true });

  while (true) {
    let created = false;
    let liveOwner: number | undefined;
    try {
      await mkdir(lockDir);
      created = true;
      await writeFile(ownerFile, JSON.stringify({ pid: process.pid, token }));
      break;
    } catch (error) {
      if (created) {
        await rm(lockDir, { recursive: true, force: true });
        throw error;
      }
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const age = Date.now() - (await lstat(lockDir)).mtimeMs;
        const owner = JSON.parse(await readFile(ownerFile, "utf8")) as {
          pid?: number;
        };
        let ownerAlive = typeof owner.pid === "number";
        if (ownerAlive) {
          try {
            process.kill(owner.pid!, 0);
          } catch (probeError) {
            ownerAlive = (probeError as NodeJS.ErrnoException).code === "EPERM";
          }
        }
        if (ownerAlive) liveOwner = owner.pid;
        if (!ownerAlive && age > 1_000) {
          await rm(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        try {
          const age = Date.now() - (await lstat(lockDir)).mtimeMs;
          if (age > MATERIALIZE_LOCK_STALE_MS) {
            await rm(lockDir, { recursive: true, force: true });
            continue;
          }
        } catch {
          /* lock disappeared between checks */
        }
      }
      const now = Date.now();
      const waited = now - waitingSince;
      if (liveOwner !== undefined) unknownSince = now;
      if (waited >= MATERIALIZE_LOCK_LIVE_WAIT_MS || now - unknownSince >= MATERIALIZE_LOCK_WAIT_MS) {
        throw new Error(
          `Timed out waiting for runtime materialization lock: ${lockDir}` +
            (liveOwner === undefined ? "" : ` (held by running process ${liveOwner}; if that is not cue, delete this directory)`),
        );
      }
      if (!noticed && liveOwner !== undefined && waited >= MATERIALIZE_LOCK_NOTICE_MS) {
        noticed = true;
        process.stderr.write(
          `[cue] another launch (pid ${liveOwner}) is rebuilding this runtime; waiting for it to finish…\n`,
        );
      }
      await timePhase("waiting for another launch", () =>
        new Promise((resolve) => setTimeout(resolve, 25)));
    }
  }

  try {
    return await action();
  } finally {
    try {
      const owner = JSON.parse(await readFile(ownerFile, "utf8")) as {
        token?: string;
      };
      if (owner.token === token)
        await rm(lockDir, { recursive: true, force: true });
    } catch {
      /* a stale-lock recovery already replaced or removed this lock */
    }
  }
}

/**
 * Return `profile.hooks` with the cue-quality-gates Stop hook auto-injected
 * when the profile declares qualityGates but hasn't explicitly listed the
 * hook, and with the cue-msg hook, which takes the messages of `cue msg` in a
 * session that has a mailbox (there are none on Windows). Centralises the
 * invariant so both the symlink phase and buildClaudeSettings stay consistent
 * without duplicating the guard.
 */
function effectiveHookList(profile: ResolvedProfile, agent: AgentKind): string[] {
  const hooks = [...(profile.hooks ?? [])];
  if (
    agent === "claude-code" &&
    (profile.qualityGates ?? []).length > 0 &&
    !hooks.includes("cue-quality-gates.json")
  ) {
    hooks.push("cue-quality-gates.json");
  }
  if (agent === "claude-code" && process.platform !== "win32" && !hooks.includes("cue-msg.json")) {
    hooks.push("cue-msg.json");
  }
  return hooks;
}

// Subdirectory-scoped refs flatten to their basename, so two rules can collide
// (common/security.md and typescript/security.md). The first one wins; any other
// symlink failure is real and propagates.
export async function linkUnlessPresent(src: string, dest: string): Promise<void> {
  try {
    await symlink(src, dest);
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    console.warn(`cue: skipped ${src}: ${basename(dest)} is already linked by an earlier ref`);
  }
}

/**
 * True for a directory that npm replaces on an update. For those seconds a link into it is dead, so an open session's
 * hooks would fail with "No such file or directory" and its guards would not run.
 */
export const isNpmManaged = (dir: string) => /[\\/]node_modules[\\/]/.test(dir);

/** Like linkUnlessPresent, but an own copy that does not depend on the source staying in place. */
export async function copyUnlessPresent(src: string, dest: string): Promise<void> {
  try {
    await copyFile(src, dest, constants.COPYFILE_EXCL);
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    console.warn(`cue: skipped ${src}: ${basename(dest)} is already there from an earlier ref`);
  }
}

const HOOK_SCRIPT_EXTS = [".sh", ".py", ".js", ".mjs", ".ts"] as const;

/** Name and content of the hook or quality gate files a runtime copies, so that a new version of one rebuilds the runtime. */
export async function hookFilesText(refs: string[], dir: string): Promise<string> {
  let text = "";
  for (const ref of refs) {
    const stem = basename(ref).replace(/\.[^.]+$/, "");
    for (const name of [ref, ...HOOK_SCRIPT_EXTS.map((ext) => `${stem}${ext}`)]) {
      const content = await readFile(resolveResourcePath(name, dir), "utf8").catch(() => null);
      if (content !== null) text += `\n${name}\n${content}`;
    }
  }
  return text;
}

/**
 * Symlink a list of resource refs into `targetDir`, appending `ext` when the
 * ref lacks it.  If `companionExts` is given, each ref's companion files
 * (e.g. `.sh` / `.py` next to a hook's `.json`) are symlinked too.
 * An empty `refs` array is a no-op.
 */
async function symlinkResources(
  refs: string[],
  targetDir: string,
  resourceDir: string,
  ext: string,
  companionExts?: readonly string[],
  place: (src: string, dest: string) => Promise<void> = linkUnlessPresent,
): Promise<void> {
  if (refs.length === 0) return;
  await mkdir(targetDir, { recursive: true });
  for (const ref of refs) {
    const fname = ext ? (ref.endsWith(ext) ? ref : `${ref}${ext}`) : ref;
    const src = resolveResourcePath(fname, resourceDir);
    try {
      await lstat(src);
    } catch (e: unknown) {
      // Only skip when the source is genuinely absent; propagate everything
      // else (EPERM, ENOSPC, …) so the caller gets a real error.
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    await place(src, join(targetDir, basename(src)));
    if (companionExts) {
      const stem = basename(ref).replace(/\.[^.]+$/, "");
      for (const compExt of companionExts) {
        if (`${stem}${compExt}` === basename(src)) continue; // the ref itself
        const companion = resolveResourcePath(`${stem}${compExt}`, resourceDir);
        try {
          await lstat(companion);
        } catch (e: unknown) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw e;
        }
        await place(companion, join(targetDir, `${stem}${compExt}`));
      }
    }
  }
}

/**
 * Build and write the CLAUDE.md (or AGENTS.md) memory-file stamp for a
 * materialised runtime.  Extracted from the 921-line materializeRuntimeUnlocked
 * to keep the orchestrator as a thin sequencer.
 */
async function buildMemoryFileStamp(
  tmpDir: string,
  profile: ResolvedProfile,
  agent: AgentKind,
  input: Pick<MaterializeInput, "skillSourceLookup" | "userClaudeMd">,
  personaIncludesText: string,
): Promise<void> {
  const profileRules = profile.rules ?? [];
  const profileCommands = profile.commands ?? [];
  const profileSubagents = profile.subagents ?? [];

  const iconStr = profile.icon ?? "";
  const skillsList = (profile.skills?.local ?? [])
    .map((s) => (typeof s === "string" ? s : s.id))
    .filter((s) => !s.includes("*"));
  const mcpsList = (profile.mcps ?? []).map((m) =>
    typeof m === "string" ? m : m.id,
  );

  let stamp =
    `<!-- cue: profile=${profile.name} icon=${iconStr} -->\n` +
    `# Active Profile: ${iconStr ? iconStr + " " : ""}${profile.name}\n\n` +
    `> ${profile.description}\n\n`;

  // Phase 1: Persona — multi-line role-priming defining who the agent IS.
  // Goes above the mechanical "Your Role" block so it primes interpretation
  // of everything that follows. Profiles without a persona keep the old
  // generic block (backwards-compatible).
  const profilePersona = profile.persona ?? "";

  // persona_includes: shared snippets prepended to the persona. Lets
  // cross-profile policies (Integrity Protocol, voice rules) live in one
  // file in resources/personas/ and fan out via the profile chain.
  const fullPersona = (personaIncludesText + profilePersona).trim();
  if (fullPersona) {
    stamp += `## Your Expertise\n\n${fullPersona}\n\n`;
  }

  // Workspace context — inject active workspace's context into persona
  if (hasWorkspaces(profile.name)) {
    const activeWs = getActiveWorkspace(profile.name);
    if (activeWs) {
      const overrides = computeOverrides(profile.name, activeWs);
      if (overrides?.personaPrefix) {
        stamp += overrides.personaPrefix;
      }
    }
  }

  // Skill router — auto-built capability + trigger tables that prime Claude
  // to reach for skills proactively (capability) and reactively (triggers)
  // instead of freestyling. Parsed from each skill's SKILL.md frontmatter;
  // skills with weak descriptions land in the "Other skills" tail and are
  // flagged by the linter (W6/W7/W8).
  const routerParsed: ParsedSkill[] = [];
  for (const id of skillsList) {
    try {
      const dir = await input.skillSourceLookup(id);
      routerParsed.push(await parseSkillFromDir(id, dir));
    } catch {
      // Skill source not on disk (e.g. plugin skill resolved at runtime) —
      // include a placeholder so it surfaces in "Other skills" rather than
      // silently vanishing.
      const fallbackName = id.split("/").pop() ?? id;
      routerParsed.push({
        id,
        name: fallbackName,
        triggers: [],
        capability: "",
        capabilityExplicit: false,
        whenToInvoke: [],
        notFor: "",
        rawDescription: "",
        quality: "none",
        missing: true,
      });
    }
  }
  const routerOverrides =
    (
      profile as {
        personaRouting?: {
          phrase?: string;
          capability?: string;
          skill: string;
          note?: string;
        }[];
      }
    ).personaRouting ?? [];

  // Telemetry-driven router compaction. Read the same skill-usage data that
  // `cue skill-report` shows; collapse zombies (0 hits in last 30d) into a
  // single compact tail in the rendered router. Saves ~40% of router-block
  // tokens on heavy profiles. Honors `CUE_LEAN=1` to drop zombies entirely.
  // Best-effort: any failure (telemetry off, log unreadable) → render full.
  let zombieIds: string[] = [];
  try {
    const { computeSkillUsage } = await import("./skill-report");
    const usage = computeSkillUsage(profile, { windowDays: 30 });
    zombieIds = usage.filter((u) => u.zombie).map((u) => u.id);
  } catch {
    /* render full router on any failure */
  }
  const lean = process.env.CUE_LEAN === "1" || process.env.CUE_LEAN === "true";
  // Default-on: the trigger-phrases table duplicates each SKILL.md's own
  // frontmatter, and on heavy profiles it pushes the materialized CLAUDE.md
  // past Claude Code's 40KB perf-warning threshold. Opt back in with
  // CUE_TRIGGER_PHRASES=1.
  const omitTriggerPhrases = !(
    process.env.CUE_TRIGGER_PHRASES === "1" ||
    process.env.CUE_TRIGGER_PHRASES === "true"
  );
  // Cap the capability table so heavy profiles (60+ skills) don't blow past
  // Claude Code's 40KB CLAUDE.md perf threshold. Overflow skills stay listed
  // under "Available Skills" and loadable on demand. Override with
  // CUE_MAX_CAPABILITY_ROWS (0 disables the cap).
  const maxCapEnv = Number(process.env.CUE_MAX_CAPABILITY_ROWS);
  const maxCapabilityRows =
    Number.isFinite(maxCapEnv) && maxCapEnv >= 0 ? maxCapEnv : 50;
  const routerBlock = renderRouter(routerParsed, {
    overrides: routerOverrides,
    zombies: zombieIds,
    lean,
    omitTriggerPhrases,
    maxCapabilityRows,
  });
  if (routerBlock) stamp += routerBlock;

  // Role identity — tell Claude what it is
  stamp +=
    `## Your Role\n\n` +
    `You are operating as **${profile.name}** — ${profile.description.toLowerCase()}.\n` +
    `Focus on tasks within this domain. Use the skills loaded in this profile.\n\n`;

  // Skills summary
  if (skillsList.length > 0) {
    stamp += `## Available Skills (${skillsList.length})\n\n`;
    if (skillsList.length <= 20) {
      stamp +=
        skillsList.map((s) => `- \`${s.split("/").pop()}\``).join("\n") + "\n";
    } else {
      // Group by category
      const groups = new Map<string, string[]>();
      for (const s of skillsList) {
        const parts = s.split("/");
        const cat = parts.length > 1 ? parts[0]! : "other";
        const list = groups.get(cat) ?? [];
        list.push(parts.pop()!);
        groups.set(cat, list);
      }
      for (const [cat, skills] of [...groups.entries()].sort()) {
        stamp += `- **${cat}/** (${skills.length}): ${skills.slice(0, 5).join(", ")}${skills.length > 5 ? ` +${skills.length - 5} more` : ""}\n`;
      }
    }
    stamp += "\n";
  }

  // MCPs
  if (mcpsList.length > 0) {
    stamp += `## MCP Servers: ${mcpsList.join(", ")}\n\n`;
  }

  // Per-session telemetry sections (Skill Usage / Last Session / Common
  // Workflows). Default-off: volatile usage/warm-start noise with no triggering
  // value — every skill is already named in the capability table and
  // "## Available Skills". Opt back in with CUE_SESSION_TELEMETRY=1. Skipping
  // the block also skips the analytics/session disk reads below.
  if (shouldIncludeSessionTelemetry(process.env)) {
    // Skill usage analytics — help the model prioritize frequently-used skills
    try {
      const { skillStats } = await import("./analytics");
      const stats = skillStats(profile.name);
      if (stats.length > 0) {
        stamp += `## Skill Usage (last 30 days)\n\n`;
        stamp += `Prioritize these skills — they're the ones actually used:\n`;
        for (const s of stats.slice(0, 8)) {
          stamp += `- \`${s.skill}\` (${s.hits}× used)\n`;
        }
        stamp += "\n";
      }
    } catch {
      /* analytics unavailable — skip */
    }

    // Profile fit monitoring — formerly a ~150-token hardcoded block; now a
    // skill (meta/profile-fit-monitor) loaded on demand. Net per-message cost
    // drops to just the skill's description line in "## Available Skills".

    // #8: Warm-start context — last session summary
    const lastSession = await getLastSessionSummary(profile.name);
    if (lastSession) {
      stamp += `## Last Session\n\n${lastSession}\n\n`;
    }

    // #9: Skill chaining hints — common workflows from usage patterns
    const chains = await getSkillChains(skillsList);
    if (chains) {
      stamp += `## Common Workflows\n\n${chains}\n\n`;
    }
  }

  // Rules — index only. Symlinks live in rules/; Claude reads on demand instead
  // of paying the full token cost every turn.
  if (profileRules.length > 0) {
    stamp +=
      `## Rules (${profileRules.length})\n\n` +
      `Read on demand from \`rules/\`:\n` +
      profileRules
        .map(
          (r) => `- \`rules/${basename(r.endsWith(".md") ? r : `${r}.md`)}\``,
        )
        .join("\n") +
      "\n\n";
  }

  // Commands — list as a quick reference
  if (profileCommands.length > 0) {
    stamp +=
      `## Available Commands\n\n` +
      profileCommands.map((c) => `- /${basename(c, ".md")}`).join("\n") +
      "\n\n";
  }

  // Subagents — a grouped roster of the delegatable specialists in agents/.
  // Claude Code already routes to them natively by each agent's description;
  // this section is the proactive nudge — a quick "who's on the floor" map so
  // the model reaches for a specialist instead of improvising. Names only (the
  // full descriptions Claude Code loads from agents/ would be too costly to
  // repeat every turn). Grouped by the ref's division prefix.
  if (agent === "claude-code" && profileSubagents.length > 0) {
    const groups = new Map<string, string[]>();
    for (const ref of profileSubagents) {
      const slash = ref.indexOf("/");
      const div = slash > 0 ? ref.slice(0, slash) : "general";
      const stem = basename(ref, ".md");
      if (!groups.has(div)) groups.set(div, []);
      groups.get(div)!.push(stem);
    }
    stamp +=
      `## Subagents (${profileSubagents.length})\n\n` +
      `Delegatable specialists in \`agents/\`. **Prefer handing a matching task ` +
      `to one of these via the Task tool over improvising it yourself.** Claude ` +
      `Code routes by each agent's description; this is your quick map of who's ` +
      `on the floor:\n\n`;
    for (const [div, stems] of [...groups.entries()].sort()) {
      stamp += `- **${div}** (${stems.length}): ${stems.join(", ")}\n`;
    }
    stamp += "\n";
  }

  // Playbooks (Phase 2) — proven step-by-step protocols for common tasks.
  // Indexed only; bodies are read on demand when the matching task triggers.
  if ((profile.playbooks ?? []).length > 0) {
    stamp +=
      `## Playbooks (${profile.playbooks.length})\n\n` +
      `Read on demand from \`playbooks/\` when the user's request matches:\n` +
      profile.playbooks
        .map((p: string) => {
          const stem = basename(p, ".md");
          return `- \`playbooks/${stem}.md\` — use when ${stem.replace(/-/g, " ")}`;
        })
        .join("\n") +
      "\n\n" +
      `**Following a playbook beats freestyling.** If a relevant playbook exists, read it first and step through it.\n\n`;
  }

  // Quality gates (Phase 3) — mention so Claude knows what'll be checked at Stop.
  const profileGatesForStamp = profile.qualityGates ?? [];
  if (profileGatesForStamp.length > 0) {
    stamp +=
      `## Quality Gates\n\nBefore claiming this session complete, these checks run at Stop:\n` +
      profileGatesForStamp
        .map((g: string) => `- \`${basename(g)}\``)
        .join("\n") +
      "\n\n" +
      `Don't claim "done" if you haven't met them — they'll fail you publicly.\n\n`;
  }

  // Codex has no `--append-system-prompt`, so the per-directory project brief
  // reaches it through a file named by CUE_PROJECT_BRIEF. This pointer must stay
  // STATIC: the runtime memory file is shared by every directory using this
  // profile, so anything directory-specific here would leak across projects and
  // churn the materialization hash. claude-code gets the brief inline instead.
  if (agent === "codex") {
    stamp += `## Project brief\n\n${CODEX_BRIEF_POINTER}\n\n`;
  }

  stamp += `---\n*generated ${new Date().toISOString()} — do not hand-edit*\n\n`;

  const memoryFileContent = stamp + input.userClaudeMd;
  const memoryFileName = agent === "claude-code" ? "CLAUDE.md" : "AGENTS.md";
  // Size-budget guard: Claude Code warns (and degrades performance) once a
  // memory file crosses ~40k chars. Warn at materialize time — the moment the
  // file is generated — so a bloated profile is caught before the user sees
  // the runtime warning, with a pointer to the usual culprit.
  if (
    agent === "claude-code" &&
    memoryFileContent.length > MEMORY_FILE_WARN_CHARS
  ) {
    const kb = (memoryFileContent.length / 1000).toFixed(1);
    process.stderr.write(
      `[cue] ${memoryFileName} for profile "${profile.name}" is ${kb}k chars ` +
        `(> ${(MEMORY_FILE_WARN_CHARS / 1000).toFixed(0)}k) — large memory files slow the agent ` +
        `and trigger its perf warning. Trim the profile (fewer skills/rules) or the ` +
        `appended user instructions.\n`,
    );
  }
  await writeFile(join(tmpDir, memoryFileName), memoryFileContent);
}

/**
 * Carry Codex durable thread state forward, then atomically swap the staging
 * directory into the live runtime path and sync MCPs.  Extracted from the
 * 921-line materializeRuntimeUnlocked to keep that function as an orchestrator.
 */
async function atomicSwapRuntime(
  runtimeDir: string,
  tmpDir: string,
  agent: AgentKind,
  mcpServers: Record<string, McpServerConfig>,
  effectiveInput: MaterializeInput,
  hasPluginCache: boolean,
): Promise<void> {
  // Codex writes durable thread state directly into CODEX_HOME (sessions/,
  // history.jsonl, thread-store SQLite files, writer locks, etc.). Unlike
  // Claude, it has no credentialsSource overlay, so an atomic rematerialization
  // must carry every non-cue-managed entry forward. Otherwise changing a
  // profile while Codex is running deletes the active rollout and transcript
  // persistence starts failing with "no rollout found for thread id".
  if (agent === "codex") {
    // Read as late as possible, before moving any durable state. An unreadable
    // file must not be mistaken for a first launch.
    const readPrevious = (name: string) => readFile(join(runtimeDir, name), "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      },
    );
    const configPath = join(tmpDir, "config.toml");
    const defaultsFile = ".cue-codex-defaults.json";
    const { config, defaults } = reconcileCodexPreferences(
      await readFile(configPath, "utf8"),
      await readPrevious("config.toml") ?? "",
      await readPrevious(defaultsFile),
    );
    await writeFile(configPath, config, { mode: 0o600 });
    await writeFile(join(tmpDir, defaultsFile), defaults, { mode: 0o600 });
    const managed = new Set([
      defaultsFile,
      ".cue-hash",
      ".cue-skills",
      "AGENTS.md",
      "config.toml",
      "playbooks",
      "rules",
      "skills",
    ]);
    let oldEntries: string[] = [];
    try {
      oldEntries = await readdir(runtimeDir);
    } catch {
      /* first build */
    }
    for (const name of oldEntries) {
      if (managed.has(name)) continue;
      const oldPath = join(runtimeDir, name);
      const newPath = join(tmpDir, name);
      try {
        await lstat(newPath);
        continue; // a freshly generated entry wins
      } catch {
        /* absent in the new runtime — preserve the old one */
      }
      try {
        await rename(oldPath, newPath);
      } catch {
        /* best-effort per entry */
      }
    }
  }

  // 6. Atomic swap: rm -rf old, rename tmp.
  //
  // Preserve session/credential state from the OLD runtime so resume + auth
  // survive across rematerializations:
  //   - .claude.json      → session state, projects list, oauthAccount
  //   - .credentials.json → OAuth tokens (refresh + access)
  //   - backups/          → Claude Code's own .claude.json backup chain
  //   - session-env/      → environment snapshots for sessions still running
  //   - tasks/            → in-flight task state for sessions still running
  //   - sessions/         → what each running Claude Code records about itself; it
  //                         does not write a lost record again, and cue-msg.sh
  //                         reads there whether a session moved to the background
  //   - jobs/, daemon*    → the background sessions and the daemon that runs them.
  //                         Without its files a session cannot move to the
  //                         background any more ("couldn't start in the background")
  //
  // We MOVE these from the old runtime over whatever the overlay step (5)
  // dropped into tmpDir — so a logged-in runtime stays logged in even when
  // ~/.claude.json (the credentialsSource) is in a stale/half-logged-out
  // state. Without this, an authmux account swap or a partial claude write
  // to the source would propagate into every cue-materialized profile.
  //
  // Trade-off: to fresh-bootstrap a profile after deliberately switching
  // accounts at the source, run:
  //   rm ~/.config/cue/runtime/<profile>/claude/.credentials.json
  //   rm ~/.config/cue/runtime/<profile>/claude/.claude.json
  // Next launch will copy current source state.
  // Account-identity guard: runtime dirs are keyed by PROFILE, so two authmux
  // accounts (claude-account1 / claude-account2 with different
  // CLAUDE_CONFIG_DIRs) share the same runtime. When the OLD runtime belongs
  // to a different account than the current credentialsSource, resurrecting
  // its .claude.json/.credentials.json would pair the old account's identity
  // with the new account's tokens (or vice versa) — and the expiresAt
  // comparison below is meaningless across accounts. Skip preservation
  // entirely and let the overlay's source state win.
  let sameAccount = true;
  // The old runtime names no account, and the source's is known.
  let anonymous = false;
  const source = effectiveInput.credentialsSource ? resolveAccount(effectiveInput.credentialsSource) : undefined;
  const doubtful = source?.doubt ?? [];
  // The runtime is its own source: nothing was staged, so its files are the only copy there is.
  const ownSource =
    !!effectiveInput.credentialsSource && sameResolvedPath(effectiveInput.credentialsSource, runtimeDir);
  if (ownSource) {
    sameAccount = true;
  } else if (effectiveInput.credentialsSource && doubtful.length > 0) {
    // It may have been certain at the overlay: stage it again, or the staged login keeps
    // a name that nobody vouches for any more. Without the files, or they would be kept.
    for (const name of [".claude.json", ".config.json", ".credentials.json"]) {
      await rm(join(tmpDir, name), { force: true });
    }
    await overlaySourceState(tmpDir, effectiveInput.credentialsSource, runtimeDir);
    sameAccount = keepsOwnLogin(runtimeDir, doubtful, effectiveInput.credentialsSource);
  } else if (effectiveInput.credentialsSource) {
    const srcUuid =
      loginOwner(effectiveInput.credentialsSource) ??
      (await accountUuidAt(join(effectiveInput.credentialsSource, ".config.json"))) ??
      (await accountUuidAt(claudeJsonFile(effectiveInput.credentialsSource)));
    const stagedUuid = () => loginOwner(tmpDir) ?? identityAt(join(tmpDir, ".claude.json"));
    // The source switched accounts since the overlay: stage the new one, or the old one's
    // login would replace a runtime login that is right. Also when it was in doubt then
    // and is known now: the staged login names nobody.
    const staged = stagedUuid();
    if (srcUuid && staged !== srcUuid && (staged || hasLogin(tmpDir))) {
      await overlaySourceState(tmpDir, effectiveInput.credentialsSource, runtimeDir);
    }
    // 2.1.x keeps the identity in .config.json; older clients in .claude.json.
    const oldConfig = await accountUuidAt(join(runtimeDir, ".config.json"));
    const oldLegacy = await accountUuidAt(join(runtimeDir, ".claude.json"));
    // The login or either file naming another account makes the runtime's tokens doubtful.
    // The staged identity counts too: a login since the overlay may have changed the source.
    // A file beside another `.claude` folder is a hint, and counts only when a login comes with it.
    const hint = source?.hint && hasLogin(tmpDir) ? source.uuid : undefined;
    const sources = [srcUuid ?? hint, stagedUuid(), ...loginDoubt(tmpDir)].filter(Boolean);
    const olds = [loginOwner(runtimeDir), ...loginDoubt(runtimeDir), oldConfig, oldLegacy].filter(Boolean);
    anonymous = !!srcUuid && olds.length === 0;
    if (olds.some((uuid) => sources.some((source) => source !== uuid))) sameAccount = false;
    // Even when the hint agrees, the runtime's name must not pass to the login it hints at.
    // Against the source itself: the staged copy's expiry is already pulled forward.
    if (hint && !srcUuid && olds.length > 0 && !(await outlastsHintedLogin(runtimeDir, effectiveInput.credentialsSource))) {
      sameAccount = false;
    }
  }
  // `.config.json` is Claude Code 2.1.x's user config (session state, oauth
  // account, mcpServers). Dropping it on a rebuild would hand a migrated client
  // a runtime without its state — and the file cue syncs profile MCPs into.
  //
  // `projects` holds the user's session transcripts. Normally it is a symlink
  // into the source config — the overlay recreates that link in tmpDir, and the
  // lstat guard below skips symlinks, so the fresh link still wins. But when the
  // source config has no projects/ of its own, Claude Code creates a REAL
  // directory here, and the swap's `rm -rf` of the old runtime then destroys
  // every transcript in it (observed 2026-09-10: a core@claude5 rebuild took 12
  // sessions / ~130 MB of history with it). Transcripts are neither
  // identity-bound nor regenerable, so a real directory is carried across even
  // when the account changed — there is no identity to mispair.
  //
  // `sessions` too: it names only processes that run, and those still do. Not
  // `jobs` and the daemon: they would list the other account's sessions.
  const preserveFiles = sameAccount
    ? [
        ".claude.json",
        ".claude.json.cue-unused",
        ".config.json",
        ".credentials.json",
        "backups",
        "session-env",
        "tasks",
        "sessions",
        "jobs",
        "daemon",
        "daemon.lock",
        "daemon.log",
        "daemon.status.json",
        "projects",
      ]
    : ["projects", "sessions"];
  // An unnamed login would get the source's name here, and unnamed settings the source's
  // login: the source's pair wins.
  const identityFiles = [".claude.json", ".claude.json.cue-unused", ".config.json", ".credentials.json"];
  // Beside a kept login the doubtful source's nameless `.config.json` would hide the
  // runtime's own `.claude.json`, and with it the account's name.
  if (sameAccount && doubtful.length > 0) await rm(join(tmpDir, ".config.json"), { force: true });
  for (const name of preserveFiles) {
    if (anonymous && identityFiles.includes(name)) continue;
    const oldPath = join(runtimeDir, name);
    const newPath = join(tmpDir, name);
    try {
      const st = await lstat(oldPath);
      if (!(st.isFile() || st.isDirectory())) continue;
      if (name === ".credentials.json") {
        // Freshness guard — fixes "logged-out after relaunch". Anthropic rotates
        // the refresh token on every refresh, so only the copy with the highest
        // expiresAt still holds a live refresh token. Step 5's overlay already
        // placed the freshly-synced SOURCE creds in tmpDir (and
        // resolveClaudeCredentialsSource healed source from the freshest sibling
        // runtime first). Resurrect the OLD runtime's creds ONLY when they are
        // strictly newer than source — otherwise keep source, so a rebuild can't
        // drag a dead, rotated token back into the runtime. When source is
        // half-logged-out its expiresAt is 0/old, so a logged-in runtime still
        // wins and stays logged in (the original intent of this preserve step).
        const oldExp = await credentialsExpiresAt(oldPath);
        const newExp = await credentialsExpiresAt(newPath);
        // In doubt the source's login may be another account's: keep the old pair.
        if (oldExp <= newExp && doubtful.length === 0 && !ownSource) continue; // source as-fresh-or-fresher → keep it
      }
      // Remove whatever overlay put here (likely a symlink for .claude.json
      // or a copy for .credentials.json) so rename can replace it cleanly.
      await rm(newPath, { force: true, recursive: true });
      await rename(oldPath, newPath);
    } catch {
      /* doesn't exist — skip */
    }
  }
  // `rm -rf runtimeDir` followed by rename leaves the live path NONEXISTENT for
  // the whole recursive delete — seconds, on a runtime carrying a plugin cache
  // and a backup chain. A Claude Code session already running against this
  // profile resolves ${CLAUDE_CONFIG_DIR}/hooks/*.sh through that exact path, so
  // every hook firing inside the gap dies with "No such file or directory"
  // (observed 2026-08-03: nine Stop hooks at once, mid-session rematerialize).
  //
  // Move the old tree aside instead. The live path is then unresolvable only
  // between two renames, and the delete runs after the new runtime is already
  // in place. `.old-*` is a SIBLING of the swap target, so it stays on the same
  // filesystem (rename cannot cross devices) and one level below the runtime
  // root that runtime-gc scans — it is never mistaken for a runtime entry.
  const trashDir = `${runtimeDir}.old-${process.pid}-${Date.now().toString(36)}`;
  let trashed = false;
  try {
    await rename(runtimeDir, trashDir);
    trashed = true;
  } catch {
    /* no previous runtime (first materialization) — nothing to move aside */
  }
  await rename(tmpDir, runtimeDir);
  if (trashed) {
    // Staging carried the markers it saw; add those of sessions started since.
    if (hasPluginCache) await carryPluginUsageMarkers(trashDir, runtimeDir, true);
    await rm(trashDir, { recursive: true, force: true }).catch(() => {
      /* the new runtime is already live; a stale .old-* is swept below */
    });
  }
  await sweepStaleSwapDirs(runtimeDir);

  if (agent === "claude-code") {
    await syncMcpsIntoClaudeJson(
      runtimeDir,
      mcpServers,
      effectiveInput.disabledMcpIds,
    );
  }
}

/**
 * Resolve skill source dirs, create flat symlinks in `<tmpDir>/skills/`, write
 * the `.cue-skills` manifest, and enforce the >50%-failure safety guard.
 * Returns the slug→src map (for Codex config) and the deferred-skills list.
 */
async function resolveAndLinkSkills(
  tmpDir: string,
  profile: ResolvedProfile,
  activeSkills: ResolvedProfile["skills"]["local"],
  input: Pick<MaterializeInput, "skillSourceLookup" | "userSkills">,
): Promise<{ slugToSrc: Map<string, string>; deferredSkills: DeferredSkillEntry[] }> {
  // 1. Skills — missing refs are warned + skipped, not fatal. A profile that
  // lists 20 skills and has 1 broken ref shouldn't crash the entire launch.
  // `cue debug` and `cue validate` surface the broken ref clearly so the user
  // can fix it. Behavior matches `cue debug`'s tolerance.
  const skillsDir = join(tmpDir, "skills");
  await mkdir(skillsDir, { recursive: true });
  const skippedSkills: string[] = [];
  const attemptedSkills = activeSkills.length;
  // Skills are linked FLAT — skills/<slug>, not skills/<category>/<slug>.
  // Claude Code (and Codex) only register a personal skill one level deep, by
  // its directory name (skills/<name>/SKILL.md → /<name>); a nested category
  // dir is invisible to that scan. Flattening matches `activate-profile.sh`'s
  // manual installer and lets every profile skill be invoked via the Skill
  // tool — including the slug==category cases (caveman/caveman, github/github,
  // colony/colony) that a nested layout can't expose. smart-loader's dedup no
  // longer reads the dir tree; it reads the `.cue-skills` manifest written
  // below, which preserves the <category>/<slug> identity.
  const loadedSkillIds: string[] = [];
  // Resolve first, link second, so slug collisions resolve by LAST-WINS: when
  // two skills share a slug (e.g. plan/investigate lean vs gstack/investigate
  // full), the later entry wins the flat /<slug> name. Skill lists merge
  // parent→child (core first, profile last), so last-wins = the more-specific
  // profile's choice overrides the inherited one — the standard override rule.
  // The loser is still in the manifest, so smart-loader can surface it.
  const slugToSrc = new Map<string, string>();
  const slugToId = new Map<string, string>();
  const overridden: string[] = [];
  for (const skill of activeSkills) {
    try {
      const src = await input.skillSourceLookup(skill.id);
      loadedSkillIds.push(skill.id);
      const slug = basename(skill.id);
      const prevId = slugToId.get(slug);
      if (prevId !== undefined && prevId !== skill.id) {
        overridden.push(`${slug}: ${prevId} → ${skill.id}`);
      }
      slugToSrc.set(slug, src);
      slugToId.set(slug, skill.id);
    } catch {
      skippedSkills.push(skill.id);
    }
  }
  // User skills (~/.config/cue/user-skills) join every profile; the profile's own skill keeps a shared slug.
  // Taken names, compared case-insensitively (macOS/Windows file systems): the profile's linked AND deferred
  // skills (profile-first, even when the loadout defers one), plus the generated deferred index, which is
  // written (not linked) — a user link there would make that write land in the user's own SKILL.md.
  const taken = new Set<string>([
    "cue-deferred-skills",
    ...[...slugToSrc.keys()],
    ...(profile.deferredSkills ?? []).map((d) => basename(d.id)),
  ].map((s) => s.toLowerCase()));
  for (const { slug, src } of input.userSkills ?? []) {
    if (taken.has(slug.toLowerCase())) continue;
    taken.add(slug.toLowerCase());
    slugToSrc.set(slug, src);
    loadedSkillIds.push(`user/${slug}`);
  }
  for (const [slug, src] of slugToSrc) {
    await symlink(src, join(skillsDir, slug));
  }
  // Project-loadout deferred index: one generated (written, not symlinked)
  // skill standing in for every skill the loadout deferred. Costs a single
  // frontmatter line always-on; the agent invokes it to discover and Read a
  // deferred skill's real SKILL.md. Present in the content hash via
  // profile.deferredSkills, so loadout changes rebuild this file.
  const deferredSkills = profile.deferredSkills ?? [];
  if (deferredSkills.length > 0) {
    const { DEFERRED_INDEX_SLUG, generateDeferredIndexSkill } =
      await import("./lazy-skills");
    const indexDir = join(skillsDir, DEFERRED_INDEX_SLUG);
    // Never write through a link that ended up at this path: drop the link itself (rm does not follow it).
    await rm(indexDir, { recursive: true, force: true });
    await mkdir(indexDir, { recursive: true });
    await writeFile(
      join(indexDir, "SKILL.md"),
      generateDeferredIndexSkill(deferredSkills),
    );
  }
  if (overridden.length > 0) {
    process.stderr.write(
      `[cue] ${overridden.length} skill slug collision(s) resolved last-wins ` +
        `(loser still smart-loadable): ${overridden.join("; ")}\n`,
    );
  }
  // Manifest for smart-loader's --exclude-loaded: the resolved <category>/<slug>
  // ids, decoupled from the (now flat) on-disk layout.
  await writeFile(
    join(tmpDir, ".cue-skills"),
    loadedSkillIds.length > 0 ? `${loadedSkillIds.join("\n")}\n` : "",
  );
  if (skippedSkills.length > 0) {
    process.stderr.write(
      `[cue] skipped ${skippedSkills.length} missing skill(s): ${skippedSkills.slice(0, 5).join(", ")}` +
        (skippedSkills.length > 5
          ? `, +${skippedSkills.length - 5} more`
          : "") +
        ` — run \`cue debug ${profile.name}\` for details\n`,
    );
  }
  // Fail-loud guard: a single broken ref in a 20-skill profile is tolerable
  // (warned above), but if MORE THAN HALF the skills failed to resolve, the
  // materialized runtime is broken — almost always a misconfigured skill
  // source root (e.g. resolveLocalSkill falling back to a stale default when
  // CUE_REPO_ROOT is unset). Silently writing a near-empty CLAUDE.md is worse
  // than crashing. Bypass with CUE_ALLOW_PARTIAL_SKILLS=1 for the rare profile
  // that genuinely expects most skills to be unavailable.
  const allowPartial =
    process.env.CUE_ALLOW_PARTIAL_SKILLS === "1" ||
    process.env.CUE_ALLOW_PARTIAL_SKILLS === "true";
  if (
    !allowPartial &&
    attemptedSkills > 0 &&
    skippedSkills.length / attemptedSkills > 0.5
  ) {
    await rm(tmpDir, { recursive: true, force: true });
    throw new Error(
      `[cue] skill resolution failed: ${skippedSkills.length}/${attemptedSkills} ` +
        `skill(s) for profile "${profile.name}" could not be resolved. The runtime ` +
        `would be broken, so the rebuild was aborted (old runtime left intact). ` +
        `This usually means the skill source root is wrong — check CUE_REPO_ROOT / ` +
        `the skillSourceLookup wiring, then run \`cue debug ${profile.name}\`. ` +
        `Set CUE_ALLOW_PARTIAL_SKILLS=1 to bypass.`,
    );
  }
  return { slugToSrc, deferredSkills };
}

export async function materializeRuntime(
  input: MaterializeInput,
): Promise<MaterializeOutput> {
  input = await withContextMode(input, input.contextModePath);
  const runtimeDir = join(
    input.runtimeRoot,
    runtimePathKey(input.runtimeKey ?? input.profile.name),
    agentSubdir(input.agent),
  );
  return timePhase("rebuild", () => withMaterializeLock(runtimeDir, async () => {
    let unfinished: string | undefined;
    try {
      return await materializeRuntimeUnlocked(input, (stage) => {
        unfinished = stage;
      });
    } catch (error) {
      if (unfinished) await rm(unfinished, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }));
}

/** `onStage` names the directory to delete if the build fails, or undefined once it must be kept. */
async function materializeRuntimeUnlocked(
  input: MaterializeInput,
  onStage: (stage: string | undefined) => void,
): Promise<MaterializeOutput> {
  const { profile, agent, runtimeRoot } = input;
  const runtimeDir = join(
    runtimeRoot,
    runtimePathKey(input.runtimeKey ?? profile.name),
    agentSubdir(agent),
  );
  const plugins = agent === "claude-code" &&
    (!input.credentialsSource || !sameResolvedPath(runtimeDir, input.credentialsSource))
    ? await inspectRuntimePlugins(runtimeDir, input.credentialsSource)
    : undefined;

  // Normalize any `uvx --from git+<repo> <bin>` MCP entries: install the
  // package locally with `uv tool install` and rewrite the entry to call the
  // installed binary. Sidesteps both the MCP-startup cold-download race and
  // the auto-mode classifier's "fetch arbitrary code from URL" block.
  // Idempotent — re-runs detect an existing binary and just rewrite.
  const { normalized: normalizedRegistry, report: uvxReport } =
    normalizeUvxGitServers(input.mcpRegistry);
  const effectiveInput: MaterializeInput = {
    ...input,
    mcpRegistry: normalizedRegistry,
  };
  if (uvxReport.installed.length > 0) {
    process.stderr.write(
      `[cue] installed uvx MCPs: ${uvxReport.installed.join(", ")}\n`,
    );
  }

  // The base Codex config is part of this runtime's content, so it belongs in
  // the hash: edit ~/.codex/config.toml and the next launch must rebuild rather
  // than keep serving a config.toml with the previous knobs.
  const codexBaseText =
    agent === "codex" && effectiveInput.codexBaseConfig
      ? await readFile(effectiveInput.codexBaseConfig, "utf8").catch(() => "")
      : "";
  // Adding or removing a user skill must rebuild the runtime, not keep serving the old skills dir.
  // The resolved SKILL.md too: a link inside the user's skill (e.g. a `current` symlink) can move without the
  // directory path changing, and the Codex disable list is decided by resolved files.
  const userSkillsText = effectiveInput.userSkills?.length
    ? JSON.stringify(await Promise.all(effectiveInput.userSkills.map(async (u) =>
        [u.slug, u.src, await realpath(join(u.src, "SKILL.md")).catch(() => null)])))
    : "";
  // Real targets too: retargeting a `.agents/skills` link changes which outside paths stay disabled
  // (see the realpath check in the Codex config step) without changing the path strings.
  const codexSkillScopeText =
    agent === "codex" && effectiveInput.codexExternalSkillPaths
      ? JSON.stringify(await Promise.all([...effectiveInput.codexExternalSkillPaths].sort()
          .map(async (path) => [path, await realpath(path).catch(() => null)])))
      : "";
  // Collect profile MCP entries once. Codex embeds these in config.toml, so the
  // effective registry must participate in its runtime hash: installing or
  // removing a command must rebuild the file instead of retaining stale MCPs.
  const mcpServers = collectProfileMcps(
    profile,
    agent,
    effectiveInput.mcpRegistry,
  );
  const codexMcpText = agent === "codex" ? sortedJson(mcpServers) : "";
  // Included persona bodies are generated into CLAUDE.md / AGENTS.md, so their
  // source text must participate in the content hash. Otherwise editing a
  // shared policy leaves already-materialized runtimes stale indefinitely.
  const personaIncludesText = await readPersonaIncludes(profile);
  // A condition can change without changing profile YAML. Hash the same
  // decisions we use to link skills, without storing files or env values.
  const cwd = process.cwd();
  const conditionalSkills: boolean[] = [];
  const activeSkills = profile.skills.local.filter((skill) => {
    if (!appliesToAgent(skill, agent)) return false;
    if (!skill.when) return true;
    const enabled = evaluateCondition(skill.when, cwd);
    conditionalSkills.push(enabled);
    return enabled;
  });
  const hash = computeHash(
    profile,
    agent,
    `${codexBaseText}\n${codexSkillScopeText}\n${codexMcpText}\n${personaIncludesText}\n${userSkillsText}` +
      (agent === "codex" ? `\n${effectiveInput.userClaudeMd}` : "") +
      // The @~/.claude/CLAUDE.md import line is cheap to hash and must
      // invalidate warm runtimes built before (or without) it.
      (agent === "claude-code" &&
      effectiveInput.userClaudeMd.includes(USER_CLAUDE_MD_IMPORT)
        ? "\nuser-claude-md-import"
        : "") +
      (agent === "claude-code" && isNpmManaged(resourcesDir("hooks"))
        ? await hookFilesText(effectiveHookList(profile, agent), resourcesDir("hooks")) +
          await hookFilesText(profile.qualityGates ?? [], resourcesDir("quality-gates"))
        : ""),
    effectiveInput.skillSourceFingerprint,
    conditionalSkills.length ? conditionalSkills : undefined,
  );

  // Short-circuit if hash matches.
  try {
    const existing = (
      await readFile(join(runtimeDir, ".cue-hash"), "utf8")
    ).trim();
    if (existing === hash) {
      // Refresh state from credentialsSource even on cache hit so account
      // switches and newly-added source entries are reflected.
      if (effectiveInput.credentialsSource) {
        // Re-merge settings.json from current credentialsSource.
        if (agent === "claude-code") {
          const merged = await buildClaudeSettings(
            profile,
            agent,
            effectiveInput,
            runtimeDir,
            mcpServers,
          );
          await writeFile(join(runtimeDir, "settings.json"), merged + "\n");
        }
        // Re-overlay any source entries that aren't already present (e.g.
        // user added a new sessions/ entry, plugins/, etc.).
        await overlaySourceState(runtimeDir, effectiveInput.credentialsSource);
        // Pre-seed the plugin cache so enabled-plugin hooks find their version
        // dir immediately (avoids the "Plugin directory does not exist" race).
        if (!sameResolvedPath(runtimeDir, effectiveInput.credentialsSource)) {
          if (plugins) await refreshPlugins(plugins);
          else await seedPluginLinks(runtimeDir, effectiveInput.credentialsSource);
        }
      }
      if (agent === "claude-code") {
        await syncMcpsIntoClaudeJson(
          runtimeDir,
          mcpServers,
          effectiveInput.disabledMcpIds,
        );
      }
      return { runtimeDir, rebuilt: false, hash };
    }
  } catch {
    /* not present — fall through to build */
  }

  // Build in a sibling tmp dir, atomic-swap at the end.
  await mkdir(dirname(runtimeDir), { recursive: true });
  const tmpDir = await mkdtemp(`${runtimeDir}.tmp.`);
  onStage(tmpDir);

  // 1. Skills — resolve, link flat, write .cue-skills manifest, enforce guard.
  const { slugToSrc, deferredSkills } = await resolveAndLinkSkills(tmpDir, profile, activeSkills, input);

  // Defensive defaults — older fixtures may not declare these arrays.
  const profileRules = profile.rules ?? [];
  const profileCommands = profile.commands ?? [];
  const profileSubagents = profile.subagents ?? [];
  // Effective hook list: profile-declared hooks PLUS cue-msg and, when the
  // profile declares any qualityGates, the cue-quality-gates Stop hook. Shared helper
  // effectiveHookList() enforces the same invariant in buildClaudeSettings
  // so the symlinked files and settings.json wiring stay consistent.
  const profileHooks = effectiveHookList(profile, agent);

  // 1b. Commands — symlink each <ref>.md into commands/ (Claude reads .claude/commands/*.md)
  // 1b. Commands — symlink each <ref>.md into commands/ (Claude reads .claude/commands/*.md)
  if (agent === "claude-code") {
    await symlinkResources(profileCommands, join(tmpDir, "commands"), resourcesDir("commands"), ".md");
  }

  // 1b2. Subagents — symlink each <ref>.md FLAT into agents/ (Claude reads
  // .claude/agents/*.md and delegates to them via the Task tool). Refs may be
  // division-scoped (e.g. "design/design-ui-designer"); we flatten to the
  // basename since agent file-stems are already globally unique. When a profile
  // declares subagents, the real agents/ dir we create here causes the later
  // overlay step to skip the user's ~/.claude/agents passthrough (existing real
  // dir is left untouched) — the profile's curated set wins, by design.
  if (agent === "claude-code") {
    await symlinkResources(profileSubagents, join(tmpDir, "agents"), resourcesDir("subagents"), ".md");
  }

  // 1c. Rules — symlink into rules/ for on-demand reads.
  await symlinkResources(profileRules, join(tmpDir, "rules"), resourcesDir("rules"), ".md");

  // 1d. Hooks — symlink scripts into hooks/. settings.json wiring happens in buildClaudeSettings.
  // A hook ref points at a `.json` config; its referenced script (e.g. `<stem>.sh`)
  // lives next to it in resources/hooks/ and must be symlinked too, otherwise the
  // Stop/PreToolUse/etc. hook fires `bash $CLAUDE_CONFIG_DIR/hooks/<stem>.sh` and
  // dies with "No such file or directory". An npm install gets copies: see isNpmManaged.
  if (agent === "claude-code") {
    await symlinkResources(
      profileHooks,
      join(tmpDir, "hooks"),
      resourcesDir("hooks"),
      "",
      HOOK_SCRIPT_EXTS,
      isNpmManaged(resourcesDir("hooks")) ? copyUnlessPresent : linkUnlessPresent,
    );
  }

  // 1e. Playbooks (Phase 2) — symlink markdown protocols into playbooks/.
  // Indexed in CLAUDE.md so Claude knows to consult them; bodies lazy-loaded.
  await symlinkResources(profile.playbooks ?? [], join(tmpDir, "playbooks"), resourcesDir("playbooks"), ".md");

  // 1f. Quality gates (Phase 3) — symlink validator scripts into quality-gates/.
  // The Stop hook (cue-quality-gates.sh, see resources/hooks/) iterates this
  // directory and fails the session if any gate exits non-zero.
  // Refs in profile.yaml typically omit the `.sh` extension, so we append it
  // when missing — otherwise resolveResourcePath produces e.g.
  // `.../resources/quality-gates/lint-skill-pass` (no such file) and the
  // lstat fails silently, leaving the gate undeployed at Stop time.
  if (agent === "claude-code") {
    await symlinkResources(profile.qualityGates ?? [], join(tmpDir, "quality-gates"), resourcesDir("quality-gates"), ".sh",
      undefined, isNpmManaged(resourcesDir("quality-gates")) ? copyUnlessPresent : linkUnlessPresent);
  }

  // 2. settings.json (Claude) or config.toml (Codex) — Claude-only first cut.
  // mcpServers was already collected above (used by both code paths).
  if (agent === "claude-code") {
    const merged = await buildClaudeSettings(
      profile,
      agent,
      effectiveInput,
      runtimeDir,
      mcpServers,
    );
    await writeFile(join(tmpDir, "settings.json"), merged + "\n");
  } else {
    // Codex equivalent — config.toml. cue points CODEX_HOME at this runtime, so
    // this file is the ONLY config the session reads: it has to carry the base
    // config's autonomy knobs (reasoning effort, context window, auto-compact,
    // [features]) and its skill overrides or the session silently diverges from
    // the user's canonical Codex setup.
    const overrides = effectiveCodexOverrides(profile) ?? {};
    // Codex matches [[skills.config]] entries by the real file: disabling `repo/.agents/skills/x/SKILL.md` also
    // disables the runtime's `skills/x` link to the same file, even with a later `enabled = true` entry. Keep the
    // disable only for outside skills this runtime does not itself enable.
    const realOf = (path: string) => realpath(path).catch(() => path);
    const enabledReal = new Set(
      await Promise.all([...slugToSrc.values()].map((src) => realOf(join(src, "SKILL.md")))),
    );
    const outsideSkillPaths: string[] = [];
    for (const path of effectiveInput.codexExternalSkillPaths ?? []) {
      if (!enabledReal.has(await realOf(path))) outsideSkillPaths.push(path);
    }
    let config = buildCodexConfigToml({
      baseText: codexBaseText,
      overrides,
      mcpServers,
      disabledSkillPaths: outsideSkillPaths,
      enabledSkillPaths: [
        ...slugToSrc.keys(),
        ...(deferredSkills.length > 0 ? ["cue-deferred-skills"] : []),
      ].map((slug) => join(runtimeDir, "skills", slug, "SKILL.md")),
    });
    const readOptional = (name: string) => readFile(join(runtimeDir, name), "utf8").catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return undefined;
          throw error;
        },
      );
    const ownedRaw = await readOptional(".cue-hooks.json");
    if (overrides.hooks || ownedRaw !== undefined) {
      const { document, owned } = reconcileCodexHooks(await readOptional("hooks.json"), ownedRaw, overrides.hooks);
      await writeFile(
        join(tmpDir, "hooks.json"),
        JSON.stringify(document, null, 2) + "\n",
        { mode: 0o600 },
      );
      await writeFile(join(tmpDir, ".cue-hooks.json"), JSON.stringify(owned, null, 2) + "\n", { mode: 0o600 });
      // The builder emits profile overrides as single-line top-level values.
      config = config.replace(/^hooks = .*\n/m, "");
    }
    await writeFile(join(tmpDir, "config.toml"), config);
  }

  // 3. CLAUDE.md with stamp + role identity
  await buildMemoryFileStamp(tmpDir, profile, agent, input, personaIncludesText);

  // 4. hash (no trailing newline so /^[a-f0-9]{64}$/ matches directly)
  await writeFile(join(tmpDir, ".cue-hash"), hash);

  // 5. Overlay source state: symlink everything from credentialsSource that
  // cue doesn't manage (sessions/, projects/, history.jsonl, .credentials.json,
  // .session-stats.json, plugins/, telemetry/, etc.). This makes the runtime
  // dir look like a fully-onboarded Claude Code config from Claude's
  // perspective, while still letting cue override skills/, settings.json,
  // and CLAUDE.md.
  if (input.credentialsSource) {
    await overlaySourceState(tmpDir, input.credentialsSource, runtimeDir);
    // Pre-seed plugins before activation so enabled hooks can resolve immediately.
    if (!plugins && !sameResolvedPath(runtimeDir, input.credentialsSource)) {
      await seedPluginLinks(tmpDir, input.credentialsSource);
    }
  }
  let hasPluginCache = false;
  if (plugins) {
    hasPluginCache = (await stageRuntimePlugins(plugins, tmpDir)).trees.has("cache");
  }

  // Codex durable state preservation + 6. Atomic swap + post-swap MCP sync
  // The swap moves logins and transcripts into tmpDir, so a failure keeps it.
  onStage(undefined);
  await atomicSwapRuntime(
    runtimeDir, tmpDir, agent, mcpServers, effectiveInput, hasPluginCache,
  );

  return { runtimeDir, rebuilt: true, hash };
}

/**
 * Delete `<runtimeDir>.old-*` leftovers from an earlier swap that was killed
 * between the two renames. Best-effort and never fatal: the runtime it belongs
 * to is already live, so a leftover only wastes disk.
 */
async function sweepStaleSwapDirs(runtimeDir: string): Promise<void> {
  const parent = dirname(runtimeDir);
  const prefix = `${basename(runtimeDir)}.old-`;
  try {
    const names = await readdir(parent);
    await Promise.all(
      names
        .filter((name) => name.startsWith(prefix))
        .map((name) =>
          rm(join(parent, name), { recursive: true, force: true }).catch(
            () => {},
          ),
        ),
    );
  } catch {
    /* parent unreadable — nothing to sweep */
  }
}

/**
 * Read `claudeAiOauth.expiresAt` (ms epoch) from a `.credentials.json`. Returns
 * 0 when the file is missing, unparseable, or carries no expiry — so anything
 * with a real token sorts as fresher in the rebuild preserve comparison.
 */
async function credentialsExpiresAt(path: string): Promise<number> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as {
      claudeAiOauth?: { expiresAt?: number };
    };
    const exp = parsed?.claudeAiOauth?.expiresAt;
    return typeof exp === "number" ? exp : 0;
  } catch {
    return 0;
  }
}

/**
 * Read `oauthAccount.accountUuid` from a `.claude.json` at `path`. Returns
 * undefined when the file is missing, unparseable, or carries no account —
 * callers treat "unknown" as "don't make account-based decisions".
 *
 * Sibling of `readAccountUuid` in credentials-sync.ts (dir-based); keep the
 * schema (`oauthAccount.accountUuid`) in sync if it ever changes.
 */
async function accountUuidAt(path: string): Promise<string | undefined> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as {
      oauthAccount?: { accountUuid?: string };
    };
    return parsed?.oauthAccount?.accountUuid;
  } catch {
    return undefined;
  }
}

/**
 * True when a runtime has a usable login of its own that names no account outside `accounts`.
 * An earlier copy of the doubtful source is not its own once the source has a later login,
 * nor is a copy that got a name before the doubt arose: it takes over the doubt.
 */
function keepsOwnLogin(dir: string, accounts: string[], sourceDir: string): boolean {
  if (loginDoubt(dir).length === 0 && sameLogin(dir, sourceDir)) return false;
  const named = [loginOwner(dir), ...loginDoubt(dir), identityAt(join(dir, ".config.json")), identityAt(join(dir, ".claude.json"))];
  return hasLogin(dir) && !isOutdatedCopy(dir, sourceDir) && named.every((uuid) => !uuid || accounts.includes(uuid));
}

/**
 * True when the login in `dir` stays beside a source login that only a hint names: it is
 * the later one, or the same. Any other would get a name that nobody has checked.
 */
async function outlastsHintedLogin(dir: string, sourceDir: string): Promise<boolean> {
  if (sameLogin(dir, sourceDir)) return true;
  const [own, source] = [dir, sourceDir].map((d) => credentialsExpiresAt(join(d, ".credentials.json")));
  return hasLogin(dir) && (await own!) > (await source!);
}

function collectProfileMcps(
  profile: ResolvedProfile,
  agent: AgentKind,
  registry: Record<string, McpServerConfig>,
): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const m of profile.mcps) {
    if (!appliesToAgent(m, agent)) continue;
    // cwd/env gate — a `when:`-conditioned server only activates when its
    // condition holds, so gated MCPs cost zero schema tokens elsewhere.
    // Mirrors the conditional-skill guard above.
    if (m.when && !evaluateCondition(m.when, process.cwd())) continue;
    const reg = registry[m.id];
    if (reg !== undefined) out[m.id] = reg;
  }
  return agent === "claude-code" ? lazyMcpServers(out, repoRoot()) : out;
}

// Merge the profile's MCPs over whatever a Claude user-config file already
// declares. Lazy-MCP removal: the rebuild preserves the OLD runtime's config
// (session/auth state) and we merge additively onto it — so an MCP the user
// disabled would otherwise linger across launches. Delete exactly the ids the
// launcher disabled (case-insensitive), and only those, so user-added MCPs are
// never touched.
function mergeMcpServers(
  existing: Record<string, unknown>,
  mcpServers: Record<string, McpServerConfig>,
  disabledIds: string[],
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing, ...mcpServers };
  if (disabledIds.length > 0) {
    const drop = new Set(disabledIds.map((id) => id.toLowerCase()));
    // Never evict a key that's part of the current (kept) set — a kept MCP can't
    // also be disabled. Keeps removal strictly to dropped ids.
    const kept = new Set(Object.keys(mcpServers).map((k) => k.toLowerCase()));
    for (const key of Object.keys(merged)) {
      const lower = key.toLowerCase();
      if (drop.has(lower) && !kept.has(lower)) delete merged[key];
    }
  }
  return merged;
}

// Claude Code reads MCP server definitions from its user config's top-level
// `mcpServers` field, not from settings.json. Without this sync, profile MCPs
// declared in profile.yaml never get started.
//
// Two files, because Claude Code moved: up to 2.0 the user config was
// `.claude.json`; since 2.1.x it is `.config.json` in the same directory, and
// when THAT file exists Claude ignores `.claude.json` entirely — `mcpServers`
// included. Syncing only the legacy file therefore silently starts zero
// profile MCPs on a migrated runtime (codegraph / context7 / ego-browser were
// all missing from every session, 2026-09-11). Only ONE of the two may exist:
// with both, Claude prints "Two Claude Code config files exist" on every exit
// (2.1.355). A runtime with a usable `.config.json` therefore gets no
// `.claude.json`; every other runtime gets only that one.
//
// We dereference any symlink first and write a real file in its place so
// per-profile MCP additions don't leak back into a shared account-level
// .claude.json (e.g. multiple cue profiles backed by the same account file).
async function syncMcpsIntoClaudeJson(
  runtimeDir: string,
  mcpServers: Record<string, McpServerConfig>,
  disabledIds: string[] = [],
): Promise<void> {
  const target = join(runtimeDir, ".claude.json");
  if (await syncMcpsIntoConfigJson(runtimeDir, mcpServers, disabledIds)) {
    // Two accounts named: keep both files, or credentials-sync would trust the one left.
    const config = await accountUuidAt(join(runtimeDir, ".config.json"));
    const legacy = await accountUuidAt(target);
    if (!config || !legacy || config === legacy) await retireUnusedClaudeJson(target);
    return;
  }
  let parsed: Record<string, unknown> = {};
  try {
    const raw = await readFile(target, "utf8"); // follows symlink
    parsed = JSON.parse(raw);
  } catch (err) {
    // A missing file (ENOENT) or invalid JSON is fine to start fresh from —
    // claude would also fail to read a corrupt file, so a clean rewrite loses
    // nothing. But a TRANSIENT read error (EMFILE/EACCES on an existing, valid
    // file) must NOT trigger a stub rewrite that wipes session/auth state — bail
    // and leave .claude.json untouched this launch.
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== undefined && code !== "ENOENT") return;
  }
  const existing =
    (parsed.mcpServers as Record<string, unknown> | undefined) ?? {};
  parsed.mcpServers = mergeMcpServers(existing, mcpServers, disabledIds);

  // Replace whatever's there (symlink or stale file) with a real file copy.
  await rm(target, { force: true });
  await writeFile(target, JSON.stringify(parsed, null, 2));
}

// Claude ignores this file next to `.config.json`. A link or an overlay copy
// comes back from the account on each launch, so only the first real file is
// kept aside: it can hold per-profile state from before the move.
async function retireUnusedClaudeJson(target: string): Promise<void> {
  try {
    const aside = `${target}.cue-unused`;
    const keep = (await lstat(target)).isFile() && !(await lstat(aside).catch(() => undefined));
    if (keep) await rename(target, aside);
    else await rm(target, { force: true });
  } catch {
    /* not there, or not removable: the runtime works either way */
  }
}

// The 2.1.x user config. Only ever UPDATED, never created: a runtime without
// one is a pre-2.1 (or not-yet-migrated) client that reads `.claude.json`, and
// an empty `.config.json` would make a newer client ignore that file. Written
// via tmp + rename with the original mode preserved — Claude keeps the file
// read-only (0444) and may re-read it while a session runs, so an in-place
// truncating write is not safe. Resolves to false when there is no usable file.
async function syncMcpsIntoConfigJson(
  runtimeDir: string,
  mcpServers: Record<string, McpServerConfig>,
  disabledIds: string[],
): Promise<boolean> {
  const target = join(runtimeDir, ".config.json");
  let parsed: Record<string, unknown>;
  let mode: number;
  try {
    const [raw, info] = await Promise.all([readFile(target, "utf8"), stat(target)]);
    parsed = JSON.parse(raw);
    mode = info.mode & 0o777;
  } catch {
    // Missing, unreadable or corrupt: leave it alone. A corrupt file is
    // Claude's own to repair; rewriting it from a stub would drop auth state.
    return false;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const rawExisting = parsed.mcpServers;
  const existing =
    rawExisting && typeof rawExisting === "object" && !Array.isArray(rawExisting)
      ? (rawExisting as Record<string, unknown>)
      : {};
  // Only `mcpServers` is touched; every other field is Claude's own state and
  // is carried over as read. (Between the read above and the rename below a
  // concurrently running Claude session could rewrite the file — accepted: the
  // sync runs once per launch and Claude keeps the file read-only.)
  parsed.mcpServers = mergeMcpServers(existing, mcpServers, disabledIds);

  const tmp = `${target}.cue-${process.pid}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(parsed, null, 2), { mode });
    await rename(tmp, target);
  } finally {
    await rm(tmp, { force: true });
  }
  return true;
}

// Build the merged Claude Code settings.json content (string).
// Reads existing settings from credentialsSource (preserves permissions,
// trustedDirectories, skipAutoPermissionPrompt) and overlays the profile's
// plugins + MCPs.
// Files/dirs cue actively manages — never overlay these from the source dir.
// Also includes Claude Code internal per-session dirs (session-env, tasks,
// plugins/data) so the overlay never re-creates a self-referential symlink.
// Bug pattern: if a previous rematerialize left ~/.claude/<dir> as a symlink
// pointing back into runtime/<profile>/claude/<dir>, a subsequent overlay
// would symlink the runtime path back to itself, producing an ELOOP that
// bricks every Bash/Task call until cleared by hand. Caught dirs so far:
// session-env, tasks, plugins/data/<plugin-id>. Adding any Claude Code
// internal write target here is cheap and forward-compatible.
const CUE_MANAGED_ENTRIES = new Set([
  "settings.json",
  "skills",
  "commands",
  "hooks",
  "rules",
  "CLAUDE.md",
  "AGENTS.md",
  ".cue-hash",
  "config.toml",
  // Claude Code internal per-session / plugin-data dirs — never overlay.
  "session-env",
  "tasks",
  "plugins",
]);

function sameResolvedPath(a: string, b: string): boolean {
  return resolvePath(a) === resolvePath(b);
}

/**
 * Overlay state from `sourceDir` into `targetDir` by symlinking every
 * top-level entry that cue doesn't actively manage. This makes the runtime
 * dir behave like a fully-onboarded Claude Code config from Claude's
 * perspective — sessions, projects, history, telemetry markers, plugins,
 * `.session-stats.json`, `.credentials.json`, etc. all surface from the
 * account dir. Token refreshes write back to the source.
 *
 * Existing real files/dirs (cue overrides like settings.json, skills/) are
 * left alone. Existing symlinks are replaced — supports account switching
 * on cache hit, where the previous symlinks point to a different source.
 * Errors per-entry are non-fatal, except a failed Authmux transcript link.
 */
/**
 * @param staggerKey Stable identity for the runtime being built. The fresh path
 *   writes into a tmp dir that is renamed into place afterwards, so `targetDir`
 *   is not the same string across a fresh materialize and a later cache-hit
 *   refresh. Credential staggering must key off the runtime's final location or
 *   the same runtime would land in a different slot on every rebuild.
 */
async function overlaySourceState(
  targetDir: string,
  sourceDir: string,
  staggerKey: string = targetDir,
): Promise<void> {
  const sourceResolved = resolvePath(sourceDir);
  const targetResolved = resolvePath(targetDir);
  const finalResolved = resolvePath(staggerKey);
  if (sourceResolved === targetResolved || sourceResolved === finalResolved) {
    return;
  }

  let entries: string[];
  try {
    entries = await readdir(sourceDir);
  } catch {
    return; // source unreadable; nothing to overlay
  }

  // Legacy home-root .claude.json fallback: older Claude Code put session
  // state at ~/.claude.json (sibling to ~/.claude/), not inside it. If the
  // canonical inside-dir version is missing but the home-root one exists,
  // surface it so the runtime looks fully onboarded — otherwise claude
  // boots into the OAuth flow even with a valid .credentials.json present.
  // Only kicks in for the user's ~/.claude; claudeJsonFile picks between the two files.
  const sourceClaudeJson = claudeJsonFile(sourceDir);
  if (!entries.includes(".claude.json") && existsSync(sourceClaudeJson)) entries.push(".claude.json");

  // Account identity of both sides, resolved ONCE before the loop below can
  // swap `.claude.json` out from under the comparison. Same home-root fallback
  // as the entry list above: with no CLAUDE_CONFIG_DIR, Claude Code keeps
  // `oauthAccount` in `~/.claude.json`, not in `~/.claude/.claude.json`.
  // Read from the very file that is copied below, so a login in between cannot
  // make the two differ.
  const srcNamed =
    loginOwner(sourceDir) ??
    (await accountUuidAt(join(sourceDir, ".config.json"))) ??
    (await accountUuidAt(sourceClaudeJson));
  const { uuid: resolved, doubt: doubtful } = resolveAccount(sourceDir);
  // A file beside another `.claude` folder is a hint only (`resolved` without `srcNamed`):
  // alone it proves no switch; with a login beside it, that login replaces the runtime's.
  const srcAccount = srcNamed ?? (hasLogin(sourceDir) ? resolved : undefined);
  const dstConfig = await accountUuidAt(join(targetDir, ".config.json"));
  const dstLegacy = await accountUuidAt(join(targetDir, ".claude.json"));
  // Of the live runtime, also while a rebuild is staged; read before its login is replaced.
  const known = namedLogin(staggerKey);
  // Unknown on either side → treat as the same account: the expiry comparison
  // below is a no-op when the files agree, and refusing to compare would put us
  // back on the unconditional stamp this guard exists to prevent.
  // In doubt whose login the source holds, a runtime keeps its own; one without
  // gets the login with no account name, so sync cannot carry it to a wrong account.
  const keepOwn = doubtful.length > 0 && keepsOwnLogin(targetDir, doubtful, sourceDir);
  const dstNames = [loginOwner(targetDir), ...loginDoubt(targetDir), dstConfig, dstLegacy].filter(Boolean);
  // A runtime that names no account would pair its login, or the one it gets now,
  // with the wrong name or with none: the source's pair wins.
  const anonymous = !!srcNamed && dstNames.length === 0;
  // Even when the hint agrees, the runtime's name must not pass to the login it hints at.
  const misnames =
    !srcNamed && !!srcAccount && dstNames.length > 0 && !(await outlastsHintedLogin(targetDir, sourceDir));
  const sameAccount =
    doubtful.length > 0
      ? keepOwn
      : !srcAccount || (!anonymous && !misnames && dstNames.every((uuid) => uuid === srcAccount));
  // The tokens below follow the source, so the identity must too: a stale
  // `.config.json` would name the other account, and credentials-sync would then
  // write these tokens into that account's folder. Same trade-off as the
  // `.claude.json` swap below.
  if (!sameAccount) {
    await rm(join(targetDir, ".config.json"), { force: true });
    // What the source lacks is not replaced below, so the other account's file would stay.
    for (const name of [".claude.json", ".credentials.json"]) {
      if (!entries.includes(name)) await rm(join(targetDir, name), { force: true });
    }
  }
  const accountSessionsDir = dirname(sourceResolved);
  const accountSessionsRoot = dirname(accountSessionsDir);
  const authmuxProjects =
    basename(accountSessionsRoot) === ".claude-accounts-sessions"
      ? join(
          dirname(accountSessionsRoot),
          ".claude-accounts",
          basename(accountSessionsDir),
          "projects",
        )
      : undefined;

  for (const name of entries) {
    if (CUE_MANAGED_ENTRIES.has(name)) continue;
    if (keepOwn && [".claude.json", ".config.json", ".credentials.json"].includes(name)) continue;
    const targetPath = join(targetDir, name);
    // The account's `.claude.json` may be the home-root one, not in sourceDir.
    const sourcePath = name === ".claude.json" ? sourceClaudeJson : join(sourceDir, name);
    const isLegacyClaudeJson =
      name === ".claude.json" &&
      (doubtful.length > 0 || sourceDir === join(homedir(), ".claude") || sourcePath !== join(sourceDir, name));

    let existingType: "symlink" | "other" | "missing" = "missing";
    try {
      const st = await lstat(targetPath);
      existingType = st.isSymbolicLink() ? "symlink" : "other";
    } catch {
      /* missing */
    }

    // .claude.json gets the same copy-not-symlink treatment as .credentials.json:
    // claude rewrites it atomically and we want per-profile session state, not
    // a shared one that gets clobbered when 2 profiles run concurrently.
    // In doubt `.config.json` too: the copy goes without its account name.
    const isCopyFile =
      name === ".credentials.json" || isLegacyClaudeJson || (doubtful.length > 0 && name === ".config.json");

    if (existingType === "other" && !isCopyFile) {
      // Account-identity guard: .claude.json starts life as a symlink into the
      // source dir, but Claude Code's atomic rewrite (tmp → rename) replaces it
      // with a local FILE owned by whichever account last logged in here. Since
      // runtime dirs are keyed by profile (not account), a different authmux
      // account launching the same profile used to find its fresh tokens paired
      // with the OLD account's identity — booting into the login flow every time
      // the two accounts alternated on a profile. When the uuids differ, re-seed
      // identity from the source so it follows CLAUDE_CONFIG_DIR.
      //
      // Trade-off: the swap replaces the whole file, so the OLD account's
      // per-profile session state (projects list etc.) in this runtime is
      // discarded — acceptable, since it belongs to a different account.
      if (name === ".claude.json") {
        const srcUuid = await accountUuidAt(sourcePath);
        const dstUuid = await accountUuidAt(targetPath);
        if (!sameAccount && srcUuid !== dstUuid) {
          try {
            // Copy to a sibling tmp + atomic rename — never leaves a window
            // where .claude.json is missing/partial while a concurrent claude
            // process might read or atomically rewrite it.
            const tmp = `${targetPath}.cue-swap.${process.pid}`;
            await copyFile(sourcePath, tmp);
            await rename(tmp, targetPath);
          } catch {
            /* non-fatal — keep existing file */
          }
        }
      }
      continue; // cue override — don't touch
    }

    if (name === "projects" && authmuxProjects) {
      // Authmux creates this absolute link; leave all custom aliases untouched.
      const sourceLink = await readlink(sourcePath).catch(() => undefined);
      if (sourceLink === authmuxProjects) {
        if (
          existingType === "symlink" &&
          (await readlink(targetPath).catch(() => undefined)) === authmuxProjects
        ) {
          continue;
        }
        const staged = `${targetPath}.cue-tmp-${randomUUID()}`;
        try {
          await symlink(authmuxProjects, staged, "dir");
          // Warm launches share this path with live sessions; don't unlink first.
          await rename(staged, targetPath);
        } finally {
          await rm(staged, { force: true }).catch(() => {});
        }
        continue;
      }
    }

    // Freshness guard on the rotated OAuth token. Anthropic rotates the refresh
    // token on every refresh, so only the copy with the highest expiresAt still
    // holds a LIVE one. This overlay runs on every cache-hit launch — and via
    // `cue sync` / `cue install`, which resolve their source with
    // `healFromRuntime: false` — so stamping source over the runtime
    // unconditionally can hand a session a dead token and force a mid-session
    // re-login, across every runtime at once on a bulk sync. Keep whichever side
    // is newer; mirror of the rebuild path's `preserveFiles` guard.
    //
    // Scoped to one account: when the identities differ this is a deliberate
    // account switch, and source must win regardless of expiry.
    if (name === ".credentials.json" && sameAccount) {
      const srcExpiresAt = await credentialsExpiresAt(sourcePath);
      const dstExpiresAt = await credentialsExpiresAt(targetPath);
      if (dstExpiresAt > srcExpiresAt) continue; // runtime holds the live token
    }

    if (
      existingType === "symlink" ||
      (existingType === "other" && isCopyFile)
    ) {
      // Replace if it points elsewhere (e.g. previous account on cache hit).
      try {
        await rm(targetPath, { force: true });
      } catch {
        continue;
      }
    }

    if (isCopyFile) {
      try {
        if (name === ".credentials.json") {
          // Staggered, so this runtime reaches its apparent expiry at a
          // different minute than its siblings and they stop racing for one
          // rotation. See writeStaggeredCopy in credentials-sync.
          const { writeStaggeredCopy } = await import("./credentials-sync");
          await writeStaggeredCopy(sourcePath, targetPath, staggerKey, Date.now(), undefined, known);
        } else if (doubtful.length > 0) {
          const { oauthAccount: _unknown, ...rest } = JSON.parse(await readFile(sourcePath, "utf8"));
          await writeFile(targetPath, JSON.stringify(rest, null, 2), { mode: 0o600 });
        } else {
          await copyFile(sourcePath, targetPath);
        }
      } catch {
        /* skip */
      }
    } else {
      try {
        await symlink(sourcePath, targetPath);
      } catch {
        /* race or permission — skip silently */
      }
    }
  }
}

/**
 * Pre-seed the runtime's plugin cache + marketplace metadata by symlinking them
 * from the real source config (`~/.claude/plugins`). `plugins` is excluded from
 * the generic overlay (CUE_MANAGED_ENTRIES) because Claude writes per-session
 * state under `plugins/data` — symlinking that whole tree risks the ELOOP
 * documented above. But the *downloaded* plugin payload and marketplace
 * metadata are read-mostly and identical across profiles, so sharing them is
 * safe and fixes a real bug:
 *
 *   A fresh per-profile runtime starts with an empty plugin cache. When
 *   settings.json enables a plugin (`enabledPlugins`), its hooks fire on the
 *   first prompt — but Claude hasn't finished downloading the plugin into this
 *   config dir's cache yet, so the hook fails with "Plugin directory does not
 *   exist … run /plugin to reinstall". Symlinking `cache` (and the marketplace
 *   metadata that resolves the enabled version) to the already-downloaded real
 *   tree makes the version dir present from the first moment — no race.
 *
 * Deliberately NOT linked:
 *   - `installed_plugins.json`: Claude rewrites this per-config-dir; symlinking
 *     it risks clobbering the real registry with an empty `{plugins:{}}`.
 *   - `data`: per-plugin writable state; the self-referential ELOOP source.
 */
async function seedPluginLinks(
  targetDir: string,
  sourceDir: string,
  resolved?: ReadonlyMap<string, string>,
): Promise<void> {
  if (sameResolvedPath(targetDir, sourceDir)) return;

  const srcPlugins = join(sourceDir, "plugins");
  try {
    await lstat(srcPlugins);
  } catch {
    return; // source has no plugins tree — nothing to seed
  }
  const pluginsDir = join(targetDir, "plugins");
  await mkdir(pluginsDir, { recursive: true });

  for (const name of ["cache", "marketplaces", "known_marketplaces.json"]) {
    const sourcePath = join(srcPlugins, name);
    try {
      await lstat(sourcePath);
    } catch {
      continue; // not present in source
    }
    const linkTarget = resolved ? resolved.get(name) : sourcePath;
    if (!linkTarget) continue;
    const targetPath = join(pluginsDir, name);
    // Replace whatever's there (Claude's lazy/empty copy or a stale symlink)
    // with a symlink to the real, already-downloaded tree — atomically.
    //
    // A plain rm-then-symlink leaves the path absent for a moment, and
    // re-materializing happens while sessions are live. A hook firing in that
    // window sees exactly the error this function exists to prevent:
    // "Plugin directory does not exist … run /plugin to reinstall". Observed
    // 2026-08-07, a Stop hook against claude-mem@thedotmack. So stage the new
    // link beside the target and rename() it over: same directory, so the swap
    // is atomic and a concurrent reader sees the old entry or the new one,
    // never neither.
    const stagePath = `${targetPath}.cue-tmp-${process.pid}`;
    try {
      await rm(stagePath, { recursive: true, force: true });
      await symlink(linkTarget, stagePath);
      try {
        await rename(stagePath, targetPath);
      } catch {
        // rename refuses to clobber a real directory, and POSIX has no atomic
        // way to replace a directory with a symlink — so this branch keeps the
        // old window. It is the first materialization, when the target is
        // still Claude's lazy empty copy; every later pass finds a symlink and
        // takes the atomic path above, which is the one that was failing hooks.
        await rm(targetPath, { recursive: true, force: true });
        await rename(stagePath, targetPath);
      }
    } catch {
      // Race or permission — leave the existing entry in place rather than
      // removing it, and don't leak the staged link.
      await rm(stagePath, { recursive: true, force: true }).catch(() => {});
    }
  }
}

const PLUGIN_TREES = [["cache", 3], ["marketplaces", 1]] as const;
const MARKETPLACE_REGISTRY = "known_marketplaces.json";
const INSTALLED_PLUGINS = "installed_plugins.json";
const LEGACY_IMPORTS = ".cue-marketplace-imports.json";

function missingPluginPath(error: NodeJS.ErrnoException): undefined {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
  throw error;
}

function pluginRealpath(path: string) {
  return realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ELOOP") return undefined;
    return missingPluginPath(error);
  });
}

function insidePluginPath(parent: string, path: string) {
  return path === parent || path.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

function safePluginLink(slot: string, source: string) {
  return !insidePluginPath(source, slot) && !insidePluginPath(slot, source);
}

async function pluginFile(path: string) {
  const info = await lstat(path).catch(missingPluginPath);
  if (!(info?.isFile() || info?.isSymbolicLink())) return undefined;
  const linked = info.isSymbolicLink();
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (linked && error.code === "ELOOP") return undefined;
    return missingPluginPath(error);
  });
  return { linked, text, inode: info.ino, device: info.dev, changed: info.ctimeMs };
}

function pluginRecord(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) return parsed;
  } catch {
    /* Leave a malformed registry for Claude to repair. */
  }
}

async function pluginChildren(path: string) {
  return (await readdir(path).catch(missingPluginPath)) ?? [];
}

function directoryAt(path: string) {
  return stat(path).then((entry) => entry.isDirectory(), (error: NodeJS.ErrnoException) => {
    if (error.code === "ELOOP") return false;
    return missingPluginPath(error) ?? false;
  });
}

async function hasLocalPluginEntries(path: string, depth: number): Promise<boolean> {
  for (const entry of (await readdir(path, { withFileTypes: true }).catch(missingPluginPath)) ?? []) {
    if (!entry.isSymbolicLink() &&
      (depth === 1 || !entry.isDirectory() ||
        await hasLocalPluginEntries(join(path, entry.name), depth - 1))) return true;
  }
  return false;
}

async function sourceMarketplaces(source: string | undefined, live: string) {
  const text = source
    ? await readFile(join(source, MARKETPLACE_REGISTRY), "utf8").catch(missingPluginPath)
    : undefined;
  const entries = pluginRecord(text);
  if (!entries) return undefined;
  const result: Record<string, unknown> = Object.create(null);
  for (const [name, entry] of Object.entries(entries)) {
    if (!isRecord(entry) || !name || name === "." || name === ".." || basename(name) !== name) continue;
    const original = entry.installLocation;
    const clone = typeof original === "string" && isAbsolute(original) && await directoryAt(original)
      ? original : join(source!, "marketplaces", name);
    const physical = await pluginRealpath(clone);
    const slot = join(live, "marketplaces", name);
    if (physical && (physical === slot || safePluginLink(slot, physical)) && await directoryAt(physical)) {
      result[name] = clone === original ? entry : { ...entry, installLocation: clone };
    }
  }
  return { entries, result };
}

async function inspectRuntimePlugins(runtimeDir: string, sourceDir?: string) {
  const live = join(runtimeDir, "plugins");
  const physicalRuntime = await pluginRealpath(runtimeDir) ??
    join(await pluginRealpath(dirname(runtimeDir)) ?? resolvePath(dirname(runtimeDir)), basename(runtimeDir));
  const physicalLive = join(physicalRuntime, "plugins");
  const physicalRoot = await pluginRealpath(live);
  // Previous cue versions linked the active plugins dir into a sibling.
  // Accept that live link for migration, without looking for sibling archives.
  const legacyDir = physicalRuntime + ".plugin-state";
  const physicalParent = physicalRoot && dirname(physicalRoot);
  const legacyRoot = physicalParent && basename(physicalRoot) === "plugins" &&
    dirname(physicalParent) === dirname(legacyDir) &&
    (physicalParent === legacyDir || physicalParent.startsWith(legacyDir + "-"));
  const foreign = physicalRoot !== undefined && physicalRoot !== physicalLive && !legacyRoot;
  const source = sourceDir ? join(sourceDir, "plugins") : undefined;
  const sourceRoot = source && await pluginRealpath(source);
  const sameSource = sourceRoot === physicalLive;
  const canSeed = (kind: string, incoming: string) =>
    safePluginLink(join(physicalLive, kind), incoming) &&
    (!physicalRoot || safePluginLink(join(physicalRoot, kind), incoming));
  const localFiles = new Set(physicalRoot && !foreign ? await pluginChildren(live) : []);
  const sourceFiles = new Set(sourceRoot ? await pluginChildren(sourceRoot) : []);
  const installed = localFiles.has(INSTALLED_PLUGINS) ? await pluginFile(join(live, INSTALLED_PLUGINS)) : undefined;
  const registry = localFiles.has(MARKETPLACE_REGISTRY) ? await pluginFile(join(live, MARKETPLACE_REGISTRY)) : undefined;
  const installedRecord = installed?.linked ? undefined : pluginRecord(installed?.text)?.plugins;
  const installs = isRecord(installedRecord)
    ? Object.values(installedRecord).flatMap((entries: unknown) => Array.isArray(entries) ? entries : [])
    : [];
  const trees = new Map<string, string>();
  const seeds = new Map<string, string>();
  let cleanup = !physicalRoot && !!(await lstat(live).catch(missingPluginPath))?.isSymbolicLink();
  let retargetMarketplaces = false;
  for (const [kind, depth] of PLUGIN_TREES) {
    const path = join(live, kind);
    const info = localFiles.has(kind) ? await lstat(path).catch(missingPluginPath) : undefined;
    const current = info?.isSymbolicLink() ? await pluginRealpath(path) : undefined;
    const incoming = sourceRoot && sourceFiles.has(kind) ? await pluginRealpath(join(sourceRoot, kind)) : undefined;
    if (incoming && canSeed(kind, incoming)) seeds.set(kind, incoming);
    const backing = current === join(physicalRoot ?? physicalLive, "." + kind + ".cue-local");
    if (info?.isDirectory() || backing) {
      const real = backing ? current! : path;
      if (await hasLocalPluginEntries(real, depth)) trees.set(kind, real);
      // With no source to replace a merged tree, reconcile its leftover links in place.
      if (!incoming && (await pluginChildren(real)).length) cleanup = true;
    }
    if (info?.isSymbolicLink() && !current) cleanup = true;
    if (kind === "marketplaces" && current && incoming && current !== incoming) retargetMarketplaces = true;
    if (incoming && !seeds.has(kind)) cleanup = true;
  }
  const sourceRegistry = sourceRoot && sourceFiles.has(MARKETPLACE_REGISTRY)
    ? await pluginRealpath(join(sourceRoot, MARKETPLACE_REGISTRY)) : undefined;
  if (sourceRegistry && canSeed(MARKETPLACE_REGISTRY, sourceRegistry)) {
    seeds.set(MARKETPLACE_REGISTRY, sourceRegistry);
  }
  if (registry?.linked && registry.text === undefined) cleanup = true;
  const upstream = sourceRegistry ? await sourceMarketplaces(sourceRoot, physicalLive) : undefined;
  const local = registry && !registry.linked && pluginRecord(registry.text);
  const extraRegistration = local === undefined && !!registry && !registry.linked ||
    local && Object.entries(local).some(([name, entry]) =>
      sortedJson(entry) !== sortedJson(upstream?.entries[name]));
  const sourceNeedsCorrection = upstream &&
    sortedJson(upstream.entries) !== sortedJson(upstream.result);
  // Pair an existing marketplace tree with its registry when replacing it
  // with a populated source. The baseline seeding path has no such check.
  const protectedRetarget = retargetMarketplaces &&
    (Object.keys(pluginRecord(registry?.text) ?? {}).length > 0 ||
      Object.keys(upstream?.entries ?? {}).length > 0);
  const preserve = trees.size > 0 || installs.length > 0 || !!extraRegistration ||
    (!!installed && !installed.linked && !pluginRecord(installed.text));
  const reconcile = preserve || cleanup || sourceNeedsCorrection || protectedRetarget ||
    !!(sourceRegistry && !seeds.has(MARKETPLACE_REGISTRY)) ||
    localFiles.has(LEGACY_IMPORTS);
  return { live, physicalLive, physicalRoot, foreign, source, sourceDir, installed, registry, installs,
    trees, seeds, preserve, reconcile, sameSource };
}

type RuntimePlugins = Awaited<ReturnType<typeof inspectRuntimePlugins>>;

async function publishPluginEntry(
  target: string,
  prepare: (staged: string) => Promise<void>,
  unchanged: () => Promise<boolean>,
  emptyDir = false,
): Promise<boolean> {
  const stage = await mkdtemp(target + ".cue-tmp-");
  try {
    const staged = join(stage, "entry");
    await prepare(staged);
    // A Claude write can still land between this reread and rename. The next
    // launch re-derives the registry from the source and surviving local entries
    // with real clones. Cue can't recover metadata overwritten in that window.
    if (!(await unchanged())) return false;
    if (emptyDir) await rmdir(target);
    await rename(staged, target);
    return true;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function syncPluginTree(
  target: string, source: string | undefined, depth: number, retained: ReadonlyMap<string, string>,
  blockedRoot?: string,
): Promise<boolean> {
  const info = await lstat(target).catch(missingPluginPath);
  const incoming = source && await pluginRealpath(source);
  const parent = await realpath(dirname(target));
  const slot = join(parent, basename(target));
  const allowed = incoming && (!blockedRoot || !insidePluginPath(blockedRoot, incoming));
  if (info?.isDirectory() && depth > 0) {
    const children = await pluginChildren(target);
    if (children.length) {
      const upstream = allowed && (incoming === slot || safePluginLink(slot, incoming))
        && await directoryAt(incoming) ? source : undefined;
      for (const name of new Set([...children, ...(upstream ? await pluginChildren(upstream) : [])])) {
        if (!(await syncPluginTree(join(target, name), upstream && join(upstream, name),
          depth - 1, retained, blockedRoot))) return false;
      }
      return true;
    }
  }
  if (info && !info.isSymbolicLink() && !(depth > 0 && info.isDirectory())) return true;
  const current = info?.isSymbolicLink() ? await pluginRealpath(target) : undefined;
  if (current && safePluginLink(slot, current) && depth > 0 &&
    [...retained.keys()].some((path) => path !== target && insidePluginPath(target, path))) {
    // An installed version still uses this branch of a previous cache.
    return true;
  }
  const saved = retained.get(target);
  const next = saved ?? (allowed ? incoming : undefined);
  if (!next || !safePluginLink(slot, next)) {
    if (info?.isSymbolicLink()) await unlink(target);
    return true;
  }
  if (current === next) return true;
  return publishPluginEntry(target, (staged) => symlink(next, staged),
    async () => (await pluginRealpath(saved ?? source!)) === next, info?.isDirectory());
}

async function referencedCacheVersions(state: RuntimePlugins) {
  const retained = new Map<string, string>();
  if (!state.installs.length) return retained;
  const cache = join(state.live, "cache");
  const canonicalCache = await pluginRealpath(cache);
  if (!canonicalCache) return retained;
  for (const install of state.installs) {
    if (!isRecord(install) || typeof install.installPath !== "string" || !isAbsolute(install.installPath)) continue;
    const path = resolvePath(install.installPath);
    // A prior account's absolute install path can still identify a version
    // under the runtime's shared cache. Check that both paths reach it.
    const marker = join("plugins", "cache") + sep;
    const offset = path.lastIndexOf(sep + marker);
    const relative = insidePluginPath(cache, path) ? path.slice(cache.length + 1) :
      insidePluginPath(canonicalCache, path) ? path.slice(canonicalCache.length + 1) :
      offset < 0 ? "" : path.slice(offset + marker.length + 1);
    if (!relative) continue;
    const actual = await pluginRealpath(join(cache, relative));
    if (actual && actual === await pluginRealpath(path) && await directoryAt(actual)) {
      retained.set(relative, actual);
    }
  }
  return retained;
}

async function mergePluginTrees(state: RuntimePlugins, dest: string, staged: boolean) {
  const retained = await referencedCacheVersions(state);
  for (const [kind, depth] of PLUGIN_TREES) {
    const path = join(dest, kind);
    const source = state.source && join(state.source, kind);
    const backing = "." + kind + ".cue-local";
    const backingPath = join(dest, backing);
    const current = await lstat(path).catch(missingPluginPath);
    const localLink = current?.isSymbolicLink() && await readlink(path) === backing &&
      (await lstat(backingPath).catch(missingPluginPath))?.isDirectory();
    const incoming = source && await pluginRealpath(source);
    const existingCache = kind === "cache" && retained.size && !state.trees.has(kind) &&
      incoming !== await pluginRealpath(join(state.live, kind));
    const useBacking = !staged && existingCache && current?.isSymbolicLink() && !localLink;
    if (useBacking) {
      const existing = await lstat(backingPath).catch(missingPluginPath);
      if (existing && !existing.isDirectory()) return false;
    }
    const tree = localLink || useBacking ? backingPath : path;
    const retainedLinks = new Map<string, string>();
    if (kind === "cache") {
      for (const [relative, real] of retained) {
        if (staged && insidePluginPath(state.physicalRoot ?? state.physicalLive, real)) continue;
        const target = join(tree, relative);
        retainedLinks.set(target, real);
        if (existingCache) {
          await mkdir(dirname(target), { recursive: true });
          await syncPluginTree(target, undefined, 0, retainedLinks);
        }
      }
    }
    if (!(await syncPluginTree(tree, source, depth, retainedLinks,
      staged ? state.physicalRoot ?? state.physicalLive : undefined))) return false;
    if (useBacking && !(await publishPluginEntry(path, (entry) => symlink(backing, entry), async () => true))) {
      return false;
    }
  }
  return true;
}

async function mergeMarketplaceRegistry(state: RuntimePlugins, dest: string) {
  const upstream = await sourceMarketplaces(state.source, state.physicalLive);
  const local = pluginRecord(state.registry?.linked ? undefined : state.registry?.text);
  if (!upstream || !local) return;
  const merged = upstream.result;
  const tree = state.trees.get("marketplaces");
  if (tree) {
    for (const [name, entry] of Object.entries(local)) {
      if (!isRecord(entry) || basename(name) !== name || name === "." || name === ".." || !name) continue;
      const location = join(state.live, "marketplaces", name);
      const clone = join(tree, name);
      if (!(await lstat(clone).catch(missingPluginPath))?.isDirectory()) continue;
      // A copied upstream entry can share a name with a different runtime clone.
      // Its original location must identify this clone before we prefer it.
      if (entry.installLocation === location ||
        (typeof entry.installLocation === "string" &&
          await pluginRealpath(entry.installLocation) === await realpath(clone))) {
        merged[name] = { ...entry, installLocation: location };
      }
    }
  }
  const path = join(dest, MARKETPLACE_REGISTRY);
  const snapshot = dest === state.live ? state.registry : undefined;
  if (!snapshot && !Object.keys(merged).length && !state.source) return;
  if (!snapshot?.linked && snapshot?.text && sortedJson(local) === sortedJson(merged)) return;
  await publishPluginEntry(path, (entry) => writeFile(entry, JSON.stringify(merged, null, 2) + "\n"),
    async () => JSON.stringify(await pluginFile(path)) === JSON.stringify(snapshot));
}

export async function linkPluginCache(targetDir: string, sourceDir: string): Promise<void> {
  if (sameResolvedPath(targetDir, sourceDir)) return;
  await refreshPlugins(await inspectRuntimePlugins(targetDir, sourceDir));
}

async function refreshPlugins(state: RuntimePlugins) {
  if (!state.sourceDir || state.foreign || state.sameSource) return;
  if (!state.reconcile) return seedPluginLinks(dirname(state.live), state.sourceDir, state.seeds);
  if (!state.physicalRoot && (await lstat(state.live).catch(missingPluginPath))?.isSymbolicLink()) {
    await unlink(state.live);
  }
  await mkdir(state.live, { recursive: true });
  if (await mergePluginTrees(state, state.live, false)) await mergeMarketplaceRegistry(state, state.live);
  await rm(join(state.live, LEGACY_IMPORTS), { force: true });
}


// Claude Code records each live session as cache/<marketplace>/<plugin>/<version>/.in_use/<pid>,
// so these come and go whenever any session on this runtime starts or exits.
function isPluginUsageMarker(kind: string, path: string) {
  return kind === "cache" && path.split(sep)[3] === ".in_use";
}

// Plugin trees hold tens of thousands of files. The calls below are synchronous because on a busy machine the way
// through the thread pool costs each file many times the call itself: 130 s of a launch that took 146 s.

/** Every path under `tree` that a verbatim copy owns: links are leaves, not followed. */
function pluginTreeEntries(
  tree: string, skip: ReadonlySet<string> = new Set(), parent = "", paths: string[] = [],
): string[] {
  for (const entry of readdirSync(join(tree, parent), { withFileTypes: true })) {
    const path = join(parent, entry.name);
    if (skip.has(path)) continue;
    paths.push(path);
    if (entry.isDirectory()) pluginTreeEntries(tree, skip, path, paths);
  }
  return paths;
}

/**
 * Rebuild the directories of `from` in `to`, with hard links to its files: `from` belongs to the runtime that the new
 * one replaces, so nothing is duplicated for long. A file that cannot be linked is copied, and so is everything
 * without `link`: for a tree that stays.
 */
async function linkPluginTree(
  from: string, to: string, link: boolean, wanted: (path: string) => boolean, parent = "",
): Promise<void> {
  await mkdir(join(to, parent));
  for (const entry of readdirSync(join(from, parent), { withFileTypes: true })) {
    const path = join(parent, entry.name);
    if (!wanted(path)) continue;
    const source = join(from, path);
    const target = join(to, path);
    if (entry.isDirectory()) {
      await linkPluginTree(from, to, link, wanted, path);
    } else if (entry.isSymbolicLink()) {
      symlinkSync(readlinkSync(source), target);
    } else if (!link) {
      copyFileSync(source, target);
    } else {
      try {
        linkSync(source, target);
      } catch {
        copyFileSync(source, target);
      }
    }
  }
  // Last, so that a read-only directory can still be filled.
  chmodSync(join(to, parent), lstatSync(join(from, parent)).mode & 0o7777);
}

const ORPHANED_VERSION_GRACE_MS = 86_400_000;

/** Whether a live process still holds a usage marker in this plugin version. */
async function pluginVersionInUse(version: string) {
  for (const marker of (await readdir(join(version, ".in_use")).catch(missingPluginPath)) ?? []) {
    const pid = Number(marker);
    if (!Number.isInteger(pid) || pid <= 0) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return true;
    }
  }
  return false;
}

/**
 * Cached versions a rebuild can leave behind, as `<marketplace>/<plugin>/<version>`:
 * Claude Code replaced them over a day ago (it writes the time to .orphaned_at),
 * no install refers to them and no live session uses them.
 */
async function unusedPluginVersions(state: RuntimePlugins) {
  const unused = new Set<string>();
  const cache = state.trees.get("cache");
  // Without an install list nothing shows that a version is unneeded.
  if (!cache || !state.installs.length) return unused;
  const installed = [...(await referencedCacheVersions(state)).keys()];
  for (const install of state.installs) {
    if (!isRecord(install) || typeof install.installPath !== "string") return unused;
    const marker = join("plugins", "cache") + sep;
    const path = resolvePath(install.installPath);
    const offset = path.lastIndexOf(sep + marker);
    if (offset >= 0) installed.push(path.slice(offset + marker.length + 1));
  }
  const directories = async (path: string) =>
    ((await readdir(path, { withFileTypes: true }).catch(missingPluginPath)) ?? [])
      .filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  for (const marketplace of await directories(cache)) {
    for (const plugin of await directories(join(cache, marketplace))) {
      for (const version of await directories(join(cache, marketplace, plugin))) {
        const path = join(marketplace, plugin, version);
        const stamp = await readFile(join(cache, path, ".orphaned_at"), "utf8").catch(() => "");
        const orphanedAt = Number(stamp.trim());
        if (!(orphanedAt > 0) || Date.now() - orphanedAt < ORPHANED_VERSION_GRACE_MS) continue;
        if (installed.some((used) => used === path || insidePluginPath(path, used) || insidePluginPath(used, path))) continue;
        if (!(await pluginVersionInUse(join(cache, path)))) unused.add(path);
      }
    }
  }
  return unused;
}

/** False when the trees sit in an archive of an earlier cue, which outlives the runtime. */
function ownsPluginTrees(state: RuntimePlugins) {
  return state.physicalRoot === state.physicalLive;
}

async function pluginStateFingerprint(state: RuntimePlugins, unused: ReadonlySet<string>) {
  // Only rebuilds with local state walk the payload. Metadata catches
  // in-place writes and replacements without reading every file's contents.
  const entries = new Map<string, string>();
  for (const [kind, tree] of state.trees) {
    for (const path of ["", ...pluginTreeEntries(tree, kind === "cache" ? unused : undefined)]) {
      if (isPluginUsageMarker(kind, path)) continue;
      const info = lstatSync(join(tree, path));
      // Creating .in_use moves the times of the version directory holding it.
      const holdsMarkers = kind === "cache" && info.isDirectory() && path.split(sep).length === 3;
      entries.set(join(kind, path), JSON.stringify(holdsMarkers
        ? [info.dev, info.ino, info.mode]
        // Staging links to the files, which moves their ctime.
        : [info.dev, info.ino, info.mode, info.size, info.mtimeMs, info.isFile() && ownsPluginTrees(state) ? 0 : info.ctimeMs]));
    }
  }
  entries.set("plugins directory", JSON.stringify(state.physicalRoot ?? null));
  entries.set(MARKETPLACE_REGISTRY, JSON.stringify(state.registry ?? null));
  entries.set(INSTALLED_PLUGINS, JSON.stringify(state.installed ?? null));
  entries.set("installed plugin versions", JSON.stringify([...await referencedCacheVersions(state)]));
  entries.set("unused plugin versions", JSON.stringify([...unused].sort()));
  return entries;
}

function changedPluginEntry(before: Map<string, string>, after: Map<string, string>) {
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(key) !== after.get(key)) return key;
  }
  return undefined;
}

class PluginStagingConflict extends Error {}

function pluginStateConflict(entry: string) {
  return new PluginStagingConflict(
    `[cue] Plugin state changed while staging (${entry}). Retry the rebuild.`,
  );
}

const PLUGIN_STAGING_ATTEMPTS = 3;

/**
 * Stage plugin state, starting over when a live session changes it mid-copy.
 * Returns the state that was staged, which a retry may have found changed.
 */
async function stageRuntimePlugins(initial: RuntimePlugins, stage: string) {
  let state = initial;
  for (let attempt = 1; ; attempt++) {
    try {
      await stageRuntimePluginsOnce(state, stage);
      return state;
    } catch (error) {
      // A path that vanishes between listing and copying is the same race.
      const raced = error instanceof PluginStagingConflict ||
        (error as NodeJS.ErrnoException).code === "ENOENT";
      if (!raced || attempt === PLUGIN_STAGING_ATTEMPTS) throw error;
      await rm(join(stage, "plugins"), { recursive: true, force: true });
      state = await inspectRuntimePlugins(dirname(state.live), state.sourceDir);
    }
  }
}

/** Replace a link to a directory with a real directory that links to its entries. */
async function expandDirectoryLink(path: string) {
  if (!(await lstat(path)).isSymbolicLink()) return;
  const target = await realpath(path);
  const expanded = `${path}.cue-${process.pid}`;
  await mkdir(expanded);
  for (const entry of await readdir(target)) await symlink(join(target, entry), join(expanded, entry));
  await rm(path);
  await rename(expanded, path);
}

/**
 * Carry live sessions' usage markers into the new runtime, so Claude Code still
 * sees those plugin versions as in use. `restoreVersions` also moves over a
 * version staging left behind that a session began using since. Best-effort: a
 * lost marker must not fail a rebuild.
 */
async function carryPluginUsageMarkers(oldRuntime: string, newRuntime: string, restoreVersions = false) {
  const children = (path: string) => readdir(path).catch((): string[] => []);
  const from = join(oldRuntime, "plugins", "cache");
  const to = join(newRuntime, "plugins", "cache");
  const physicalTo = join(await realpath(newRuntime), "plugins", "cache");
  const physicalFrom = join(await realpath(oldRuntime), "plugins", "cache");
  for (const marketplace of await children(from)) {
    for (const plugin of await children(join(from, marketplace))) {
      for (const version of await children(join(from, marketplace, plugin))) {
        const path = join(marketplace, plugin, version);
        const markers = await children(join(from, path, ".in_use"));
        if (!markers.length) continue;
        const staged = await realpath(join(to, path)).catch(() => "") === join(physicalTo, path);
        // Only the runtime's own copy may move: a linked one belongs to another account's cache.
        if (restoreVersions && !staged && await realpath(join(from, path)).catch(() => "") === join(physicalFrom, path) &&
          await pluginVersionInUse(join(from, path))) {
          try {
            // Without this version, staging may have linked it or its parents to the source cache.
            for (const parent of [to, join(to, marketplace), join(to, marketplace, plugin)]) {
              await mkdir(parent, { recursive: true });
              await expandDirectoryLink(parent);
            }
            if ((await lstat(join(to, path)).catch(() => undefined))?.isSymbolicLink()) await rm(join(to, path));
            await rename(join(from, path), join(to, path));
          } catch { /* best-effort, see above */ }
          continue;
        }
        // A version linked from elsewhere keeps its markers there.
        if (!staged) continue;
        await mkdir(join(to, path, ".in_use"), { recursive: true }).catch(() => undefined);
        for (const marker of markers) {
          await copyFile(join(from, path, ".in_use", marker), join(to, path, ".in_use", marker)).catch(() => {});
        }
      }
    }
  }
}

async function stageRuntimePluginsOnce(state: RuntimePlugins, stage: string) {
  if (!state.preserve && (!state.sourceDir || state.sameSource)) return;
  if (!state.reconcile) {
    if (state.sourceDir) await seedPluginLinks(stage, state.sourceDir, state.seeds);
    return;
  }
  const unused = await unusedPluginVersions(state);
  const original = state.preserve
    ? await timePhase("plugin checks", () => pluginStateFingerprint(state, unused)) : undefined;
  const dest = join(stage, "plugins");
  await mkdir(dest, { recursive: true });
  for (const [kind, tree] of state.trees) {
    await timePhase("plugin copy", () => linkPluginTree(tree, join(dest, kind), ownsPluginTrees(state), (entry) =>
      !isPluginUsageMarker(kind, entry) && !(kind === "cache" && unused.has(entry))));
    // Both fingerprints miss a file that existed only during the copy.
    for (const path of pluginTreeEntries(join(dest, kind))) {
      const entry = join(kind, path);
      if (original && !original.has(entry)) throw pluginStateConflict(entry);
    }
  }
  if (state.installed && !state.installed.linked) {
    await copyFile(join(state.live, INSTALLED_PLUGINS), join(dest, INSTALLED_PLUGINS));
  }
  if (state.registry && !state.registry.linked && !pluginRecord(state.registry.text)) {
    await copyFile(join(state.live, MARKETPLACE_REGISTRY), join(dest, MARKETPLACE_REGISTRY));
  }
  if (!(await mergePluginTrees(state, dest, true))) {
    throw new PluginStagingConflict("[cue] Plugin source changed while staging. Retry the rebuild.");
  }
  await mergeMarketplaceRegistry(state, dest);
  if (state.trees.has("cache")) await carryPluginUsageMarkers(dirname(state.live), stage);
  // Keep this check last: a plugin write during any step above must restage.
  if (original !== undefined) {
    const current = await inspectRuntimePlugins(dirname(state.live), state.sourceDir);
    const changed = changedPluginEntry(original, await timePhase("plugin checks", async () =>
      pluginStateFingerprint(current, await unusedPluginVersions(current))));
    if (changed !== undefined) throw pluginStateConflict(changed);
  }
}

/**
 * Parse a loopback proxy URL. Returns a URL only for loopback hosts
 * (127.0.0.1 / ::1 / localhost) — those are the ones we health-gate; any other
 * host is treated as a managed remote and left alone.
 */
function parseLoopbackProxyUrl(rawUrl: string): URL | null {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname;
    if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost")
      return null;
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u;
  } catch {
    return null;
  }
}

/**
 * Whether a proxy base URL should be applied to settings.json. Non-loopback
 * URLs are always "reachable" (not gated — assumed deliberately managed). A
 * loopback URL is reachable only if its HTTP `/health` endpoint returns 2xx
 * within `timeoutMs`. A raw TCP connect is not enough: a saturated proxy may
 * accept sockets while timing out or returning 503 to Claude traffic.
 */
async function isProxyReachable(
  rawUrl: string,
  timeoutMs = 400,
): Promise<boolean> {
  const baseUrl = parseLoopbackProxyUrl(rawUrl);
  if (!baseUrl) return true;
  const healthUrl = new URL("/health", baseUrl);
  // Loaded on demand: the bundle hoists static node: imports, and node:http
  // pulls in undici on every cue command.
  const client = healthUrl.protocol === "https:"
    ? await import("node:https")
    : await import("node:http");
  return await new Promise<boolean>((resolveProbe) => {
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      resolveProbe(ok);
    };
    const req = client.get(healthUrl, (res) => {
      res.resume();
      finish((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      finish(false);
    });
    req.once("error", () => finish(false));
  });
}

async function buildClaudeSettings(
  profile: ResolvedProfile,
  agent: AgentKind,
  input: MaterializeInput,
  runtimeDir: string,
  mcpServers: Record<string, McpServerConfig>,
): Promise<string> {
  const enabledPlugins: Record<string, true> = {};
  for (const plugin of profile.plugins) {
    if (!appliesToAgent(plugin, agent)) continue;
    enabledPlugins[plugin.id] = true;
  }
  let baseSettings: Record<string, unknown> = {};
  if (input.credentialsSource) {
    try {
      const raw = await readFile(
        join(input.credentialsSource, "settings.json"),
        "utf8",
      );
      baseSettings = JSON.parse(raw);
    } catch {
      /* no existing settings — start fresh */
    }
  }
  const profileLocalSettings = await readClaudeProfileLocalSettings(runtimeDir);

  // Merge profile hooks. A hook ref points to a JSON file with shape
  // { hooks: { PreToolUse: [...], ... } } — same shape Claude Code expects.
  // Multiple hook files concat their event arrays under each lifecycle key.
  let mergedHooks: Record<string, unknown[]> = {};
  const baseHooks =
    (baseSettings.hooks as Record<string, unknown[]> | undefined) ?? {};
  for (const [k, v] of Object.entries(baseHooks)) {
    mergedHooks[k] = Array.isArray(v) ? [...v] : [];
  }
  // Auto-inject cue's own hooks. effectiveHookList() centralises this logic so both the
  // symlink phase and settings.json wiring stay consistent.
  const declaredHooks = effectiveHookList(profile, agent);
  for (const ref of declaredHooks) {
    const src = resolveResourcePath(ref, resourcesDir("hooks"));
    try {
      const raw = await readFile(src, "utf8");
      const parsed = JSON.parse(raw) as { hooks?: Record<string, unknown[]> };
      for (const [event, entries] of Object.entries(parsed.hooks ?? {})) {
        if (!Array.isArray(entries)) continue;
        mergedHooks[event] = [...(mergedHooks[event] ?? []), ...entries];
      }
    } catch {
      /* missing or malformed — skip */
    }
  }

  // Dedupe entries per event by JSON signature — keeps the first occurrence.
  // Closes the case where a previous rematerialize wrote cue's hooks to the
  // runtime settings.json, then this rematerialize reads them back as
  // baseSettings (line ~691) AND re-appends from declaredHooks below, silently
  // 2× hooks per rematerialize cycle. Dedupe at the end is cheap and removes
  // the symptom regardless of where dups came in.
  for (const event of Object.keys(mergedHooks)) {
    const seen = new Set<string>();
    mergedHooks[event] = mergedHooks[event]!.filter((entry) => {
      const sig = JSON.stringify(entry);
      if (seen.has(sig)) return false;
      seen.add(sig);
      return true;
    });
  }

  // Only for a profile that brings the script itself: behind an inherited entry it may be missing.
  if (mergedHooks.PreToolUse && declaredHooks.some((ref) => basename(ref) === "bash-guards.json")) {
    mergedHooks.PreToolUse = withoutReplacedGuards(mergedHooks.PreToolUse);
  }

  const settings: Record<string, unknown> = {
    ...baseSettings,
    // Claude's /auto-mode-setup writes environment-specific trust context to
    // the profile runtime, not the global credentials source. Carry that one
    // Claude-managed field across both cache-hit refreshes and full rebuilds.
    ...profileLocalSettings,
    // MCPs are profile-scoped — do NOT merge baseSettings.mcpServers in.
    // Otherwise every MCP registered in the user's source ~/.claude/settings.json
    // (or ~/.claude-accounts/<acct>/settings.json) leaks into every profile's
    // runtime, defeating profile isolation. Profiles like `cybersecurity` that
    // declare `mcps: []` would otherwise show whatever the user has globally.
    mcpServers,
    // Same reasoning for plugins: profile is the source of truth. `enabledPlugins`
    // controls Claude Code's plugin marketplace toggles per-profile; merging from
    // baseSettings would re-enable marketing plugins inside a backend profile.
    enabledPlugins,
  };
  if (Object.keys(mergedHooks).length > 0) {
    settings.hooks = mergedHooks;
  }
  const sharedAutoMode = await readSharedAutoMode();
  if (sharedAutoMode) {
    settings.autoMode = mergeAutoMode(settings.autoMode, sharedAutoMode);
  }

  // The status line (HUD) is a per-user UI setting, not profile- or
  // account-scoped. Accounts under ~/.claude-accounts/<acct>/ often have no
  // settings.json (or one without statusLine), so a runtime built from them
  // silently loses the HUD. Fall back to the user's global ~/.claude one.
  if (agent === "claude-code" && settings.statusLine == null) {
    try {
      const globalRaw = await readFile(
        join(process.env.HOME || homedir(), ".claude", "settings.json"),
        "utf8",
      );
      const globalStatusLine = (JSON.parse(globalRaw) as { statusLine?: unknown })
        .statusLine;
      if (globalStatusLine !== undefined) settings.statusLine = globalStatusLine;
    } catch {
      /* no global settings — keep Claude Code's default status line */
    }
  }

  // Surface an allowlisted subset of profile.env into settings.json `env` so
  // Claude Code's cost/runtime knobs actually reach the session. profile.env is
  // otherwise consumed only for MCP-placeholder substitution (mcp-materializer)
  // and never reaches the agent process. We allowlist deliberately: profile.env
  // also holds secret references like "${AWS_SECRET_ACCESS_KEY}" that must NOT
  // be written into settings.json. Gated to claude-code (these keys are
  // Claude-Code-specific; codex uses its own config). Set in `core` so it fans
  // out to every inheriting profile — e.g. CLAUDE_CODE_SUBAGENT_MODEL pins
  // subagents to Sonnet, ~50-60% cheaper than Opus on file-read/grep/review.
  if (agent === "claude-code") {
    // Allowlist of Claude-Code cost/runtime knobs that may flow from profile.env
    // into settings.json. To surface a new one, append its key here.
    const CLAUDE_RUNTIME_ENV_KEYS = [
      "CLAUDE_CODE_SUBAGENT_MODEL", // run Task/Agent subagents on a cheaper model
      "ANTHROPIC_BASE_URL", // route Claude traffic through a local proxy (e.g. the headroom compression wrap). Health-gated below: a loopback URL is dropped when the proxy isn't answering, so a dead proxy falls back to direct Anthropic instead of bricking Claude.
    ];
    // Preserve any account-level env from credentialsSource (spread in via
    // baseSettings above); profile-declared keys overlay it (profile is more
    // specific). Skip unset values and unresolved placeholders — the `${`
    // check is deliberately conservative: any "${...}"-shaped value is treated
    // as an unresolved secret reference and dropped, never written out.
    const runtimeEnv: Record<string, string> = {
      ...((settings.env as Record<string, string> | undefined) ?? {}),
    };
    for (const key of CLAUDE_RUNTIME_ENV_KEYS) {
      const val = profile.env?.[key];
      if (typeof val !== "string" || val.length === 0 || val.includes("${")) {
        continue;
      }
      // Health-gate the proxy wrap. ANTHROPIC_BASE_URL pointed at an unreachable
      // local proxy would make Claude unable to reach Anthropic at all. Only
      // surface it when a loopback proxy actually answers; otherwise drop it
      // (fail-open to direct Anthropic) and warn. Non-loopback URLs are not
      // gated — they're assumed to be a deliberately-managed remote endpoint.
      const proxyHealthCheck = input.proxyHealthCheck ?? isProxyReachable;
      if (key === "ANTHROPIC_BASE_URL" && !(await proxyHealthCheck(val))) {
        console.warn(
          `[cue] ANTHROPIC_BASE_URL=${val} is unreachable — dropping the proxy ` +
            `wrap for profile "${profile.name}"; Claude will talk to Anthropic ` +
            `directly. Start the proxy (e.g. \`systemctl --user start headroom-proxy\`) ` +
            `to enable compression.`,
        );
        continue;
      }
      runtimeEnv[key] = val;
    }
    if (Object.keys(runtimeEnv).length > 0) {
      settings.env = runtimeEnv;
    }
  }

  return JSON.stringify(settings, null, 2);
}

const AUTO_MODE_LIST_KEYS = ["allow", "soft_deny", "hard_deny", "environment"] as const;
type AutoModeLists = Partial<Record<(typeof AUTO_MODE_LIST_KEYS)[number], string[]>>;

/** Auto-mode entries shared by every profile: `configDir()/auto-mode.json`,
 *  shaped like Claude's `autoMode` (allow / soft_deny / hard_deny / environment).
 *  A profile runtime's own autoMode replaces the credentials source's, so
 *  without this a rule had to be copied into each runtime by hand. */
async function readSharedAutoMode(): Promise<AutoModeLists | null> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(configDir(), "auto-mode.json"), "utf8"));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const shared: AutoModeLists = {};
  for (const key of AUTO_MODE_LIST_KEYS) {
    const list = (parsed as Record<string, unknown>)[key];
    if (Array.isArray(list)) {
      shared[key] = list.filter((entry): entry is string => typeof entry === "string");
    }
  }
  return shared;
}

/** Append shared entries the profile's list lacks. A list the profile does not
 *  have yet starts with "$defaults" so Claude's built-in rules are kept. */
function mergeAutoMode(current: unknown, shared: AutoModeLists): Record<string, unknown> {
  const merged: Record<string, unknown> =
    current !== null && typeof current === "object" && !Array.isArray(current)
      ? { ...(current as Record<string, unknown>) }
      : {};
  for (const key of AUTO_MODE_LIST_KEYS) {
    const extra = shared[key];
    if (!extra || extra.length === 0) continue;
    const existing = merged[key];
    const list: unknown[] = Array.isArray(existing) ? [...existing] : ["$defaults"];
    for (const entry of extra) {
      if (!list.includes(entry)) list.push(entry);
    }
    merged[key] = list;
  }
  return merged;
}

async function readClaudeProfileLocalSettings(
  runtimeDir: string,
): Promise<Record<string, unknown>> {
  try {
    const parsed = JSON.parse(
      await readFile(join(runtimeDir, "settings.json"), "utf8"),
    ) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const settings = parsed as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(settings, "autoMode")) {
      return { autoMode: settings.autoMode };
    }
  } catch {
    /* first build or malformed old settings — use credentials source only */
  }
  return {};
}

// ---------------------------------------------------------------------------
// #8: Warm-start — summarize last session for this profile
// ---------------------------------------------------------------------------

export async function getLastSessionSummary(
  profileName: string,
  projectsDir = join(homedir(), ".claude", "projects"),
): Promise<string | null> {
  try {
    // Check projectsDir exists
    const projectEntries = await readdir(projectsDir).catch(() => null);
    if (!projectEntries) return null;

    // Find the most recent session jsonl in the cwd-based project dir
    const cwdKey = process.cwd().replace(/\//g, "-");
    const candidates = projectEntries
      .filter((d) => d.includes(cwdKey.slice(1, 30)))
      .map((d) => join(projectsDir, d));
    let projectDir: string | undefined;
    for (const c of candidates) {
      const entries = await readdir(c).catch(() => null);
      if (entries !== null) { projectDir = c; break; }
    }

    if (!projectDir) return null;

    // Find most recent .jsonl (limit scan to avoid slow stat on large dirs)
    const allFiles = (await readdir(projectDir)).filter((f) => f.endsWith(".jsonl"));
    if (allFiles.length === 0) return null;

    // Sort by name (includes timestamp) — take last 3 only
    const recent = allFiles.sort().slice(-3);
    const sessions = await Promise.all(
      recent.map(async (f) => ({ name: f, mtime: (await stat(join(projectDir!, f))).mtimeMs })),
    );
    sessions.sort((a, b) => b.mtime - a.mtime);

    const lastFile = join(projectDir, sessions[0]!.name);
    const lastMtime = new Date(sessions[0]!.mtime);
    const ago = formatTimeAgo(lastMtime);

    // Extract a quick summary: last few assistant messages.
    // Read the last ~8 KB and slice to the last 50 newline-terminated records
    // — avoids the blocking spawnSync("tail", ...) subprocess.
    const raw = await readFile(lastFile, "utf8").catch(() => null);
    if (!raw) return null;
    const lines = raw.split("\n").filter(Boolean).slice(-50);
    const summaryParts: string[] = [];

    for (const line of lines.reverse()) {
      try {
        const msg = JSON.parse(line);
        if (msg.type === "assistant" && msg.message?.content) {
          const text = Array.isArray(msg.message.content)
            ? (msg.message.content.find((c: any) => c.type === "text")?.text ??
              "")
            : typeof msg.message.content === "string"
              ? msg.message.content
              : "";
          if (text.length > 20) {
            // Take first sentence
            const sentence = text.split(/[.!?\n]/)[0]?.trim();
            if (sentence && sentence.length > 10) summaryParts.push(sentence);
          }
        }
      } catch {}
      if (summaryParts.length >= 3) break;
    }

    if (summaryParts.length === 0) return null;

    return `Last session (${ago}): ${summaryParts.reverse().join(". ")}.`;
  } catch {
    return null;
  }
}

function formatTimeAgo(date: Date): string {
  const diff = Date.now() - date.getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

// ---------------------------------------------------------------------------
// #9: Skill chaining — detect common skill sequences from usage
// ---------------------------------------------------------------------------

export async function getSkillChains(
  skillsList: string[],
  projectsDir = join(homedir(), ".claude", "projects"),
): Promise<string | null> {
  try {
    const projectEntries = await readdir(projectsDir).catch(() => null);
    if (!projectEntries) return null;

    // Scan recent sessions for skill co-occurrence using async file reads
    // instead of a blocking grep subprocess. Mirrors the original grep -roh
    // behaviour: check both files directly in projectsDir and one level deep
    // inside subdirectories.
    const slugs = new Set(skillsList.map((s) => s.split("/").pop() ?? s));
    const SKILL_RE = /skills\/([a-z][a-z0-9-]*)\/SKILL\.md/g;
    const skillCounts = new Map<string, number>();

    async function scanFileForSkills(filePath: string): Promise<void> {
      const content = await readFile(filePath, "utf8").catch(() => "");
      for (const m of content.matchAll(SKILL_RE)) {
        const slug = m[1]!;
        if (slugs.has(slug)) {
          skillCounts.set(slug, (skillCounts.get(slug) ?? 0) + 1);
        }
      }
    }

    for (const entry of projectEntries) {
      const entryPath = join(projectsDir, entry);
      const subEntries = await readdir(entryPath).catch(() => null);
      if (subEntries === null) {
        // It's a file — scan it directly (mirrors grep -roh recursion depth 1)
        await scanFileForSkills(entryPath);
      } else {
        // It's a directory — scan all files inside
        for (const f of subEntries) {
          await scanFileForSkills(join(entryPath, f));
        }
      }
    }

    // We can't easily get per-file grouping, so use a simpler heuristic:
    // just find which skills from THIS profile are most commonly used together.
    const topSkills = [...skillCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([s]) => s);

    if (topSkills.length < 2) return null;

    // Build a simple chain from the top skills
    return (
      `Based on your usage patterns, common skill sequences:\n` +
      `- ${topSkills.slice(0, 3).join(" → ")}\n` +
      (topSkills.length > 3 ? `- ${topSkills.slice(2, 5).join(" → ")}\n` : "")
    );
  } catch {
    return null;
  }
}
