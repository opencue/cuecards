/**
 * Builder for the Codex runtime `config.toml`.
 *
 * cue points `CODEX_HOME` at the per-profile runtime dir, so
 * `$CODEX_HOME/config.toml` is the ONLY config a cue-launched Codex reads — the
 * canonical `~/.codex/config.toml` is invisible to it. Writing just
 * `[mcp_servers.*]` there (the original behavior) therefore dropped every
 * autonomy knob the user had configured: `model`, `model_reasoning_effort`,
 * `model_context_window`, `model_auto_compact_token_limit`, `[features]`. The
 * observable symptom was Codex sessions running at the model's default
 * reasoning effort instead of the configured one, which makes turns much
 * shorter than the equivalent Claude session.
 *
 * The file is rebuilt from three layers, last wins:
 *   1. base — top-level scalars, `[features]`, and `[[skills.config]]` from
 *      the user's persistent `$CODEX_HOME/config.toml`
 *   2. the profile's `codex:` block (per-profile override)
 *   3. cue-owned `[mcp_servers.*]` — never inherited, cue owns MCP wiring
 *
 * Base values are carried as their VERBATIM TOML source text, so we never have
 * to round-trip Codex's value types (dates, floats, multi-line arrays, inline
 * tables) through a parser we'd have to keep in step with Codex.
 */

import {
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
  type Dirent,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix, relative, resolve, sep, win32 } from "node:path";

import type { CodexProfileConfig, CodexScalar } from "../../profiles/_types";
import { configDir } from "./config-paths";

export type { CodexProfileConfig, CodexScalar };

export interface CanonicalCodexHomeOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  runtimeRoot?: string;
  platform?: NodeJS.Platform;
}

function isInsideRuntime(
  candidate: string,
  runtimeRoot: string,
  platform: NodeJS.Platform,
): boolean {
  const pathApi = platform === "win32" ? win32 : posix;
  let root = pathApi.resolve(runtimeRoot);
  let path = pathApi.resolve(candidate);
  if (platform === "win32") {
    root = root.toLowerCase();
    path = path.toLowerCase();
  }
  const rel = pathApi.relative(root, path);
  return rel === "" || (
    rel !== ".." &&
    !rel.startsWith(`..${pathApi.sep}`) &&
    !pathApi.isAbsolute(rel)
  );
}

/**
 * The user's persistent Codex home.
 *
 * Honor an explicit `CODEX_HOME` so installs that keep credentials outside
 * `~/.codex` continue using the same account. A cue-managed runtime is never a
 * persistent source: nested launches inherit that temporary `CODEX_HOME`, so
 * accepting it would make generated state inherit from itself. The outer
 * launch carries the original home in `CUE_CANONICAL_CODEX_HOME` for that case.
 */
export function canonicalCodexHome(
  options: CanonicalCodexHomeOptions = {},
): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const pathApi = platform === "win32" ? win32 : posix;
  const fallback = pathApi.join(options.homeDir ?? homedir(), ".codex");
  const configured = env.CODEX_HOME?.trim();
  if (!configured) return fallback;

  const runtimeRoot = options.runtimeRoot ?? join(configDir(), "runtime");
  if (!isInsideRuntime(configured, runtimeRoot, platform)) return configured;

  const preserved = env.CUE_CANONICAL_CODEX_HOME?.trim();
  return preserved && !isInsideRuntime(preserved, runtimeRoot, platform)
    ? preserved
    : fallback;
}

/** The user's own `config.toml` — the base a runtime config inherits from. */
export function canonicalCodexConfigPath(
  options: CanonicalCodexHomeOptions = {},
): string {
  const pathApi = (options.platform ?? process.platform) === "win32" ? win32 : posix;
  return pathApi.join(canonicalCodexHome(options), "config.toml");
}

/** The user's persistent Codex authentication file. */
export function canonicalCodexAuthPath(
  options: CanonicalCodexHomeOptions = {},
): string {
  const pathApi = (options.platform ?? process.platform) === "win32" ? win32 : posix;
  return pathApi.join(canonicalCodexHome(options), "auth.json");
}

/** Inheritable slice of a base `config.toml`: raw value text, keyed by key. */
export interface BaseCodexConfig {
  top: Record<string, string>;
  features: Record<string, string>;
  /** Scalars of the `[skills]` table, e.g. `include_instructions` (without it Codex sends no skill list). */
  skills: Record<string, string>;
  /** Verbatim `[[skills.config]]` blocks from the user's canonical config. */
  skillsConfig: string[];
}

const KEY_VALUE = /^\s*([A-Za-z0-9_.\-"']+)\s*=\s*(.*)$/;
const TABLE_HEADER = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?/;
const SKILLS_CONFIG_HEADER = /^\s*\[\[\s*skills\.config\s*\]\]\s*(?:#.*)?$/;

/** Preserve Codex-written approvals in this runtime only, never from the base config.
 * Copy table blocks verbatim: do not manufacture approvals or migrate hook hashes.
 */
export function extractRuntimeCodexState(text: string): string {
  return readRuntimeState(text).approvals;
}

/** Match ASCII preference names written with TOML basic-key escapes.
 * The original lines, including values and comments, are never rewritten. */
function preferenceKeys(line: string) {
  if (!line.includes("\\")) return line;
  return line.replace(/"(?:[^"\\]|\\.)*"(?=\s*[=.\]])/g, (key) =>
    key.replace(/\\(?:u([\da-fA-F]{4})|U([\da-fA-F]{8})|.)/g, (escape, short, long) => {
      const code = Number.parseInt(short ?? long, 16);
      return code < 128 && /\w/.test(String.fromCharCode(code)) ? String.fromCharCode(code) : escape;
    }));
}

function readRuntimeState(text: string) {
  const choices = new Map<string, { line: number; value: string | undefined }>();
  const lines = text.split("\n");
  let section = "";
  let screenReader: string | undefined;
  let tuiHeader: number | undefined;
  let tuiInline: { index: number; empty: boolean } | undefined;
  const blocks: string[] = [];
  const localTable = /^\s*\[\s*(?:projects\s*(?:\.|\])|hooks\s*\.\s*state\s*(?:\.|\]))/;
  let block: string[] = [];
  let copying = false;
  let quote = "";
  let depth = 0;
  const flush = () => {
    while (block.at(-1)?.trim() === "") block.pop();
    if (block.length > 0) blocks.push(block.join("\n"));
    block = [];
  };
  for (const [index, raw] of lines.entries()) {
    const line = preferenceKeys(raw.replace(/\r$/, ""));
    if (!quote && depth === 0) {
      const header = TABLE_HEADER.exec(line);
      if (header) {
        section = header[1]!;
        if (/^(["']?)tui\1$/.test(section)) {
          if (/^\s*\[\[/.test(line)) screenReader = "";
          else tuiHeader = index;
        } else if (/^(["']?)tui\1\s*\.\s*(["']?)screen_reader_detection_done\2\s*(?:\.|$)/.test(section)) {
          // A subtable (including an array of tables) also owns this key.
          screenReader = "";
        }
        flush();
        copying = localTable.test(line);
      } else if (!section) {
        // Only single-line IDs written by Codex. Never replay arbitrary
        // runtime TOML (in particular hooks, MCPs or security settings).
        const choice = /^\s*(["']?)(model|model_reasoning_effort)\1\s*=\s*(.*)$/.exec(line);
        if (choice) {
          const value = /^(["'])([\w.:@/+~-]+)\1\s*(?:#.*)?$/.exec(choice[3]!)?.[2];
          choices.set(choice[2]!, { line: index, value });
        }
        const tui = /^\s*(["']?)tui\1\s*=\s*(.*)$/.exec(line);
        if (tui) {
          const value = readInlineValue(tui[2]!);
          // Don't splice an inline table we couldn't parse safely.
          if (value && typeof value === "object" && !Array.isArray(value)) {
            tuiInline = { index, empty: Object.keys(value).length === 0 };
            const flag = value.screen_reader_detection_done;
            screenReader = flag === undefined || typeof flag === "string" ? flag : "";
          } else screenReader = "";
        }
      }
      if (!section || /^(["']?)tui\1$/.test(section)) {
        const field = section ? line : line.replace(/^\s*(["']?)tui\1\s*\.\s*/, "");
        if (section || field !== line) {
          const done = /^\s*(["']?)screen_reader_detection_done\1\s*([=.].*)$/.exec(field);
          if (done) screenReader = /^=\s*(true|false)\s*(?:#.*)?$/.exec(done[2]!)?.[1] ?? "";
        }
      }
    }
    if (copying) block.push(raw);
    // Lexical boundaries only, not a TOML reserializer. In particular a
    // table-looking line inside a multiline string is never an approval.
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (quote) {
        if (quote[0] === '"' && ch === "\\") { i++; continue; }
        if (line.startsWith(quote, i)) {
          i += quote.length - 1;
          if (quote.length === 3) while (line[i + 1] === quote[0]) i++;
          quote = "";
        }
      } else if (ch === "#") break;
      else if (ch === '"' || ch === "'") {
        quote = line.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
        i += quote.length - 1;
      } else if (ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") depth--;
    }
    if (quote.length === 1 || depth < 0) throw new TypeError("Invalid runtime Codex TOML boundaries");
  }
  if (quote || depth !== 0) throw new TypeError("Unterminated runtime Codex TOML value");
  flush();
  const approvals = blocks.length > 0 ? blocks.join("\n\n") + "\n" : "";
  return { lines, choices, screenReader, tuiHeader, tuiInline, approvals };
}

/** Rebuild from cue's inputs, retaining a local selection only while the
 * generated model/effort pair is unchanged. Record the defaults, NOT the
 * selected values, so the second rebuild behaves just like the first. */
export function reconcileCodexPreferences(generated: string, previous: string, baseline?: string) {
  const fresh = readRuntimeState(generated);
  // Absent (null) and unsupported (false) must never be treated as the same
  // default. An unrecognised representation leaves the generated pair intact.
  const pair = (state: typeof fresh) => ["model", "model_reasoning_effort"].map((key) => {
    const choice = state.choices.get(key);
    return choice ? choice.value ?? false : null;
  });
  const values = pair(fresh);
  const defaults = JSON.stringify({ version: 2, values });
  let local: ReturnType<typeof readRuntimeState>;
  try {
    local = readRuntimeState(previous);
  } catch {
    // A crash mid-write must not prevent the next launch.
    return { config: generated, defaults };
  }
  // Pre-upgrade runtimes have no baseline. Adopt their selections once;
  // never infer an override from unrelated state in an unconfigured profile.
  const added: string[] = [];
  // The unversioned pair encoded absent AND unsupported as null. Only
  // migrate it when both generated IDs were unambiguous.
  const unchanged = baseline === undefined
    ? fresh.choices.size > 0
    : baseline === defaults || (!values.includes(null) && baseline === JSON.stringify(values));
  if (unchanged && !values.includes(false) && !pair(local).includes(false)) {
    for (const [key, { value }] of local.choices) {
      const entry = fresh.choices.get(key);
      if (!value || (entry && (!entry.value || entry.value === value))) continue;
      const line = key + " = " + tomlValue(value);
      if (entry) fresh.lines[entry.line] = line;
      else added.push(line);
    }
  }
  if ((local.screenReader === "true" || local.screenReader === "false") && fresh.screenReader === undefined) {
    const setting = "screen_reader_detection_done = " + local.screenReader;
    if (fresh.tuiHeader !== undefined) fresh.lines.splice(fresh.tuiHeader + 1, 0, setting);
    else if (fresh.tuiInline !== undefined) {
      const { index, empty } = fresh.tuiInline;
      fresh.lines[index] = fresh.lines[index]!.replace(/\{\s*/, (open) => open + setting + (empty ? "" : ", "));
    } else added.push("tui." + setting);
  }
  let config = [...added, ...fresh.lines].join("\n");
  if (local.approvals) config += "\n" + local.approvals;
  return { config, defaults };
}

/** Keep user-authored skill enablement blocks without round-tripping TOML. */
function extractSkillsConfigBlocks(text: string): string[] {
  const lines = text.split("\n");
  const blocks: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!SKILLS_CONFIG_HEADER.test(lines[i]!)) continue;
    const block = [lines[i]!.trimEnd()];
    while (i + 1 < lines.length && !TABLE_HEADER.test(lines[i + 1]!)) {
      block.push(lines[++i]!.trimEnd());
    }
    while (block.at(-1) === "") block.pop();
    blocks.push(block.join("\n"));
  }
  return blocks;
}

/**
 * Net bracket/brace depth a line adds, ignoring quoted spans and `#` comments.
 * Used to pull multi-line arrays and inline tables in whole.
 */
function structuralDepth(text: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "#") break;
    if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") depth--;
  }
  return depth;
}

/**
 * Extract the inheritable slice of a `config.toml`: top-level keys (everything
 * before the first table header), `[features]`, `[skills]` scalars, and `[[skills.config]]`. Every
 * other table is dropped on purpose — `[mcp_servers.*]` stays cue-owned, and
 * the rest (`[projects.*]`, `[model_providers.*]`, …) is machine-local state we
 * don't want fanned out into every profile runtime.
 */
/**
 * Minimal structural reader for TOML inline values (`{ a = true, b = { c = 1 }, config = [{ … }] }`, arrays, strings,
 * booleans, numbers). Leaves are kept as their raw TOML text so they render back verbatim. Returns undefined on
 * anything it does not understand, so the caller can fall back instead of guessing.
 */
type InlineValue = string | InlineValue[] | { [key: string]: InlineValue };
function readInlineValue(text: string): InlineValue | undefined {
  let i = 0;
  // Whitespace, newlines and `# comments` (allowed between multi-line array entries).
  const ws = () => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i]!)) i++;
      if (text[i] !== "#") return;
      while (i < text.length && text[i] !== "\n") i++;
    }
  };
  const value = (): InlineValue | undefined => {
    ws();
    const ch = text[i];
    if (ch === "{") {
      i++;
      const obj: { [key: string]: InlineValue } = Object.create(null);
      ws();
      if (text[i] === "}") { i++; return obj; }
      for (;;) {
        ws();
        // A key is one or more dot-separated parts, bare or quoted (`bundled.enabled`, `"odd key"`). Quoted parts
        // keep their quotes unless they are bare-safe, so they render back as valid TOML.
        const parts: string[] = [];
        for (;;) {
          ws();
          const km = /^(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([A-Za-z0-9_-]+))/.exec(text.slice(i));
          if (!km) return undefined;
          i += km[0].length;
          const raw = km[1] ?? km[2] ?? km[3]!;
          parts.push(km[3] !== undefined || /^[A-Za-z0-9_-]+$/.test(raw) ? raw : km[0]);
          ws();
          if (text[i] !== ".") break;
          i++;
        }
        if (text[i] !== "=") return undefined;
        i++;
        const v = value();
        if (v === undefined) return undefined;
        let target = obj;
        for (const part of parts.slice(0, -1)) {
          const next = target[part];
          if (!next || typeof next !== "object" || Array.isArray(next)) target[part] = Object.create(null);
          target = target[part] as { [key: string]: InlineValue };
        }
        target[parts.at(-1)!] = v;
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; return obj; }
        return undefined;
      }
    }
    if (ch === "[") {
      i++;
      const arr: InlineValue[] = [];
      for (;;) {
        ws();
        if (text[i] === "]") { i++; return arr; }
        const v = value();
        if (v === undefined) return undefined;
        arr.push(v);
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; return arr; }
        return undefined;
      }
    }
    const lm = /^("(?:[^"\\]|\\.)*"|'[^']*'|true|false|[-+]?[0-9][0-9_.eE+:TZ-]*)/.exec(text.slice(i));
    if (!lm) return undefined;
    i += lm[0].length;
    return lm[0];
  };
  const out = value();
  ws();
  if (i < text.length && text[i] !== "#") return undefined;
  return out;
}

/** Flatten a `[skills]` value into dotted keys (`bundled.enabled`) and `[[skills.config]]` blocks for `config` arrays. */
function addSkillsValue(
  prefix: string,
  value: InlineValue,
  skills: Record<string, string>,
  blocks: string[],
): void {
  if (prefix === "config") {
    if (!Array.isArray(value)) return;
    for (const entry of value) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const lines = ["[[skills.config]]"];
      for (const [k, v] of Object.entries(entry)) if (typeof v === "string") lines.push(`${k} = ${v}`);
      blocks.push(lines.join("\n"));
    }
    return;
  }
  if (typeof value === "string" || Array.isArray(value)) {
    skills[prefix] = typeof value === "string" ? value : renderInline(value);
    return;
  }
  for (const [k, v] of Object.entries(value)) addSkillsValue(prefix ? `${prefix}.${k}` : k, v, skills, blocks);
}

function renderInline(value: InlineValue): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return `[${value.map(renderInline).join(", ")}]`;
  return `{ ${Object.entries(value).map(([k, v]) => `${k} = ${renderInline(v)}`).join(", ")} }`;
}

export function parseBaseCodexConfig(text: string): BaseCodexConfig {
  const top: Record<string, string> = {};
  const features: Record<string, string> = {};
  const skills: Record<string, string> = {};
  const extraSkillsConfig: string[] = [];
  const skillsConfig = extractSkillsConfigBlocks(text);
  const lines = text.split("\n");
  let table: string | null = null; // null = top-level region

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;

    const header = TABLE_HEADER.exec(line);
    if (header) {
      table = header[1]!;
      continue;
    }
    if (table !== null && table !== "features" && table !== "skills" && !(table.startsWith("skills.") && table !== "skills.config")) continue;

    const kv = KEY_VALUE.exec(line);
    if (!kv) continue;
    const key = kv[1]!.replace(/^["']|["']$/g, "");
    let value = kv[2]!.trim();

    // Pull continuation lines while the value has an unclosed [ or {.
    let depth = structuralDepth(value);
    while (depth > 0 && i + 1 < lines.length) {
      const next = lines[++i]!;
      value += "\n" + next;
      depth += structuralDepth(next);
    }
    // `skills.include_instructions = true` (dotted, top level) is the same setting as `[skills] include_instructions`.
    const dotted = table === null && key.startsWith("skills.") ? key.slice("skills.".length) : null;
    // Every spelling of the skills table — `[skills]`, `[skills.sub]`, top-level `skills.x = …`, inline
    // `skills = { … }` — lands in ONE map rendered as one `[skills]` table; `config` arrays become
    // `[[skills.config]]` blocks. Two spellings side by side would declare `skills` twice (invalid TOML).
    const skillsPrefix =
      table === "skills" ? "" :
      table !== null && table.startsWith("skills.") && table !== "skills.config" ? table.slice("skills.".length) :
      table === null && key === "skills" ? "" :
      dotted !== null ? null : undefined;
    if (skillsPrefix !== undefined) {
      const name = skillsPrefix === null ? dotted! : table === null && key === "skills" ? "" : skillsPrefix ? `${skillsPrefix}.${key}` : key;
      const parsedValue = readInlineValue(value);
      if (parsedValue !== undefined) addSkillsValue(name, parsedValue, skills, extraSkillsConfig);
      continue;
    }
    if (table === "features") features[key] = value;
    else top[key] = value;
  }
  return { top, features, skills, skillsConfig: [...skillsConfig, ...extraSkillsConfig] };
}

export interface DiscoverCodexSkillFilesInput {
  cwd: string;
  /** Directory containing the resolving `.cue.profile`; normally the repo root. */
  pinDir: string;
  homeDir?: string;
}

const SKILL_SCAN_SKIP_DIRS = new Set(["node_modules"]);

function collectSkillFiles(root: string, output: Set<string>): void {
  const stack = [root];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let realDir: string;
    try {
      realDir = realpathSync(dir);
    } catch {
      continue;
    }
    if (visited.has(realDir)) continue;
    visited.add(realDir);

    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && !SKILL_SCAN_SKIP_DIRS.has(entry.name)) {
          stack.push(path);
        }
        continue;
      }
      if (entry.isSymbolicLink()) {
        try {
          if (statSync(path).isDirectory()) {
            if (!entry.name.startsWith(".") && !SKILL_SCAN_SKIP_DIRS.has(entry.name)) {
              stack.push(path);
            }
            continue;
          }
        } catch {
          continue;
        }
      }
      if (entry.name === "SKILL.md") {
        try {
          const info = lstatSync(path);
          if (info.isFile() || info.isSymbolicLink()) {
            output.add(resolve(path));
          }
        } catch {
          /* raced with an install/uninstall — ignore this entry */
        }
      }
    }
  }
}

/**
 * Discover repository skills Codex would load outside the selected profile.
 *
 * Personal installs in `$HOME/.agents/skills` belong to Codex. Leave them to
 * native discovery and the user's own enabled/disabled rules. Codex matches
 * rules by real file, so disabling a repository alias would disable them too.
 */
export function discoverCodexSkillFiles(input: DiscoverCodexSkillFilesInput): string[] {
  const output = new Set<string>();

  const cwd = resolve(input.cwd);
  const pinDir = resolve(input.pinDir);
  const rel = relative(pinDir, cwd);
  const pinContainsCwd = rel === "" || (!rel.startsWith(`..${sep}`) && rel !== "..");
  let dir = cwd;
  for (;;) {
    collectSkillFiles(join(dir, ".agents", "skills"), output);
    if (!pinContainsCwd || dir === pinDir) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  if (!output.size) return [];
  const personal = new Set<string>();
  collectSkillFiles(join(input.homeDir ?? homedir(), ".agents", "skills"), personal);
  const realOf = (path: string) => {
    try {
      return realpathSync(path);
    } catch {
      return path; // disappeared during discovery
    }
  };
  const installed = new Set([...personal].map(realOf));
  return [...output].filter((path) => !installed.has(realOf(path))).sort();
}

/** Render a JS value as TOML source. */
export function tomlValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return String(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(", ")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([key, nested]) => `${JSON.stringify(key)} = ${tomlValue(nested)}`);
    return `{ ${entries.join(", ")} }`;
  }
  throw new TypeError(`Unsupported TOML value: ${String(value)}`);
}

export interface BuildCodexConfigInput {
  /** Raw text of the base `config.toml` to inherit from. Omit for none. */
  baseText?: string;
  /** The profile's `codex:` block — wins over the base, key by key. */
  overrides?: CodexProfileConfig;
  /** cue-owned MCP servers, rendered as `[mcp_servers.<id>]` tables. */
  mcpServers: Record<string, unknown>;
  /** Auto-discovered user/repo skills excluded from this cue profile. */
  disabledSkillPaths?: string[];
  /** Materialized cue profile skills, emitted last so they win over base disables. */
  enabledSkillPaths?: string[];
}

/**
 * Compose the runtime `config.toml`. Top-level keys are emitted first (TOML
 * requires it — anything after a table header belongs to that table), then
 * `[features]`, skill enablement, then the MCP tables.
 */
export function buildCodexConfigToml(input: BuildCodexConfigInput): string {
  const base = input.baseText
    ? parseBaseCodexConfig(input.baseText)
    : { top: {}, features: {}, skills: {}, skillsConfig: [] };
  const overrides = input.overrides ?? {};

  const top = new Map<string, string>(Object.entries(base.top));
  const features = new Map<string, string>(Object.entries(base.features));
  const skills = new Map<string, string>(Object.entries(base.skills));
  const overrideSkillsConfig: string[] = [];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    // `codex: { skills: { include_instructions: true } }` is the `[skills]` table. Rendered as a top-level inline
    // table it would collide with the `[[skills.config]]` entries below and make the whole file invalid TOML.
    // Profiles must use `skills: {…}` (the schema rejects `skills.*` keys, whose precedence against the table
    // form is ambiguous across inheritance); a programmatic dotted key still lands in the same table.
    if (key.startsWith("skills.")) {
      const flat: Record<string, string> = {};
      const parsedValue = readInlineValue(tomlValue(value));
      if (parsedValue !== undefined) addSkillsValue(key.slice("skills.".length), parsedValue, flat, overrideSkillsConfig);
      for (const [k, v] of Object.entries(flat)) skills.set(k, v);
      continue;
    }
    if (key === "skills" && value && typeof value === "object" && !Array.isArray(value)) {
      const flat: Record<string, string> = {};
      const parsedValue = readInlineValue(tomlValue(value));
      if (parsedValue !== undefined) addSkillsValue("", parsedValue, flat, overrideSkillsConfig);
      for (const [k, v] of Object.entries(flat)) skills.set(k, v);
      continue;
    }
    if (key === "features") {
      for (const [flag, on] of Object.entries(value as Record<string, boolean>)) {
        features.set(flag, tomlValue(on));
      }
      continue;
    }
    top.set(key, tomlValue(value));
  }

  const out: string[] = [];
  for (const [key, value] of top) out.push(`${key} = ${value}`);
  if (top.size > 0) out.push("");
  if (features.size > 0) {
    out.push("[features]");
    for (const [key, value] of features) out.push(`${key} = ${value}`);
    out.push("");
  }
  if (skills.size > 0) {
    out.push("[skills]");
    for (const [key, value] of skills) out.push(`${key} = ${value}`);
    out.push("");
  }
  for (const block of [...base.skillsConfig, ...overrideSkillsConfig]) {
    out.push(block, "");
  }
  const enabledSkillPaths = new Set(input.enabledSkillPaths ?? []);
  const appendSkillConfig = (path: string, enabled: boolean): void => {
    out.push("[[skills.config]]", `path = ${tomlValue(path)}`, `enabled = ${enabled}`, "");
  };
  for (const path of [...new Set(input.disabledSkillPaths ?? [])].sort()) {
    if (!enabledSkillPaths.has(path)) appendSkillConfig(path, false);
  }
  for (const path of [...enabledSkillPaths].sort()) appendSkillConfig(path, true);
  for (const [id, val] of Object.entries(input.mcpServers)) {
    out.push(`[mcp_servers.${id}]`);
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out.push(`${k} = ${tomlValue(v)}`);
    }
    out.push("");
  }
  return out.join("\n");
}
