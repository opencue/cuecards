/**
 * MCP toggle — the launcher step that lets a user disable individual MCP
 * servers before launch.
 *
 * Default-on: every prunable MCP starts CHECKED. The picker is opt-OUT — hit
 * enter to keep them all, or uncheck the ones you don't want this session. Rows
 * carry a reason ("used by skill X" vs "not referenced") so an informed
 * un-check is easy, but nothing is dropped unless the user says so.
 *
 * Rendering: clack's built-in multiselect draws its checkbox with U+25FB/U+25FC
 * squares, which show as BLANKS in many kitty/tmux fonts — so the user can't
 * see what's on or off (the same bug `picker.ts` hit for the profile combiner).
 * We drive @clack/core's MultiSelectPrompt with a custom ASCII frame instead:
 * `[x]`/`[ ]` boxes, bold group headers with counts, and an aligned reason
 * column — matching the profile picker's visual language.
 *
 * Pinned MCPs (used by the agent directly) can't be meaningfully disabled, so
 * they're surfaced in an "Always on" note and always folded back into the result.
 *
 * Returns the set of kept MCP ids (original casing), or `null` if cancelled —
 * the caller treats null as "leave the MCP set unchanged, persist nothing".
 */

import * as p from "@clack/prompts";
import { MultiSelectPrompt } from "@clack/core";
import { styleText } from "node:util";
import { CATEGORY_RULE_COL, displayWidth, windowOptions } from "./picker.ts";
import { clipVisible, fitLine, visibleWidth } from "./picker/ui";

export interface McpPickInput {
  /** Full profile MCP id list (original casing). */
  profileMcpIds: string[];
  /** Lowercased ids that are pinned (always kept). */
  pinned: Set<string>;
  /** Lowercased mcpId -> who needs it. From getNeededMcps(). */
  needed: Map<string, { skills: string[]; source: "explicit" | "implicit" }>;
  /**
   * Lowercased ids to render UNCHECKED initially — the remembered disable-list
   * from a previous review. When provided it takes over the initial checkbox
   * state entirely (both the default-on rule and DEFAULT_OFF_MCPS), so
   * re-opening the picker shows the user's last choice instead of resetting to
   * defaults. Groups/hints are unaffected.
   */
  initialDisabled?: Set<string>;
  /**
   * Optional per-MCP memory info, keyed by LOWERCASED mcp id.
   * - `label`: pre-formatted string (e.g. "~85 MB", "remote", "down", "?")
   * - `bytes`: PSS in bytes when known (used for running totals)
   * When absent, no memory column is rendered (back-compat with existing callers).
   */
  memory?: Map<string, { label: string; bytes?: number }>;
}

const MESSAGE = "MCP servers to load";
const GROUP_LABEL: Record<McpRow["group"], string> = {
  used: "Used by active skills",
  unused: "Not referenced (optional)",
};

/**
 * Curated heavy / niche MCPs that render UNCHECKED in the interactive picker
 * even when a skill references them — the user opts in by checking the box.
 *
 * Scope: this is a *picker default* (`buildMcpRows`), NOT a global policy. It
 * only takes effect when the interactive toggle actually runs. Non-interactive
 * launches (no TTY, `--disable-mcp`, or replaying a remembered override) keep
 * every profile-declared MCP — that fail-open "keep all" is deliberate, so a CI
 * or piped run never silently loses an MCP the profile asked for. So a profile
 * that lists one of these still loads it until a human reviews the picker once.
 *
 * Lowercased ids; matched case-insensitively. The row keeps its real group;
 * only the checkbox and reason change ("off by default").
 */
export const DEFAULT_OFF_MCPS = new Set([
  "postiz",
  "mapi-devdocs",
  "google-analytics-mcp",
  "trendradar",
  "cue-tty-watch",
]);

/**
 * Prompt the user to toggle prunable MCPs. Pure list-building (`buildMcpRows`)
 * and pure rendering (`renderMcpFrame`) are split out so both are unit-testable
 * without a TTY.
 */
export async function pickMcps(input: McpPickInput): Promise<Set<string> | null> {
  const { prunable, pinnedIds } = buildMcpRows(input);

  // Nothing to decide — every MCP is pinned (or there are none). Keep all.
  if (prunable.length === 0) {
    return new Set(input.profileMcpIds);
  }

  if (pinnedIds.length > 0) {
    p.note(
      (input.memory ? pinnedMemoryParts(pinnedIds, input.memory) : pinnedIds)
        .map((part) => styleText("cyan", part))
        .join("  "),
      styleText("dim", "Always on · agent core"),
    );
  }

  // Order used-first then unused so the cursor walks skill-backed MCPs before
  // the optional ones, and the two group headers render in a stable order.
  const rows = [
    ...prunable.filter((r) => r.group === "used"),
    ...prunable.filter((r) => r.group === "unused"),
  ];
  const initialValues = rows.filter((r) => r.preselect).map((r) => r.id);

  const prompt = new MultiSelectPrompt<{ value: string; label: string }>({
    options: rows.map((r) => ({ value: r.id, label: r.id })),
    initialValues,
    required: false,
    render() {
      const live = this as unknown as { cursor: number; value?: string[]; output?: NodeJS.WriteStream };
      const termRows = live.output?.rows ?? process.stdout.rows ?? 24;
      return renderMcpFrame({
        rows,
        cursor: live.cursor,
        selected: new Set(live.value ?? []),
        columns: live.output?.columns || process.stdout.columns || 80,
        // Reserve lines for the gutter (3), both headers + spacer (3), the
        // footer (2), and the ↑/↓ markers (2); floor at 4 for short terminals.
        maxRows: Math.max(4, termRows - 10),
      });
    },
  });

  const result = await prompt.prompt();
  if (typeof result === "symbol") return null;

  // Pinned ids are always kept; union with the user's prunable selection.
  const kept = new Set<string>(pinnedIds);
  for (const id of result as string[]) kept.add(id);
  return kept;
}

/**
 * What pressing Enter would select, when the menu offers no real choice: every
 * server it lists was down at the last measurement and no active skill uses it.
 * Null when the menu is worth showing.
 */
export function selectionWithoutMenu(input: McpPickInput): Set<string> | null {
  const { prunable, pinnedIds } = buildMcpRows(input);
  if (prunable.some((row) => row.group === "used" || row.memoryLabel !== "down")) return null;
  return new Set([...pinnedIds, ...prunable.filter((row) => row.preselect).map((row) => row.id)]);
}

export interface McpRow {
  id: string;
  preselect: boolean;
  hint: string;
  /** Which section the row renders under in the grouped picker. */
  group: "used" | "unused";
  /** Pre-formatted memory label (e.g. "~85 MB", "remote", "down", "?"). Undefined when no memory map provided. */
  memoryLabel?: string;
  /** Memory in bytes when known (for running totals). Undef = unknown/unmeasured. */
  memoryBytes?: number;
}

/**
 * Split the profile's MCPs into pinned (always-on, original casing) and
 * prunable rows. Every prunable row is `preselect: true` (default-on); the
 * `group`/`hint` only carry the *reason*, so an opt-out is informed. Lookups are
 * case-insensitive (needed/pinned are lowercased; ids keep original casing).
 */
export function buildMcpRows(input: McpPickInput): { prunable: McpRow[]; pinnedIds: string[] } {
  const pinnedIds: string[] = [];
  const prunable: McpRow[] = [];

  for (const id of input.profileMcpIds) {
    const key = id.toLowerCase();
    if (input.pinned.has(key)) {
      pinnedIds.push(id);
      continue;
    }
    const need = input.needed.get(key);
    const group: McpRow["group"] = need !== undefined ? "used" : "unused";
    // A remembered disable-list (re-review flow) owns the initial state; the
    // defaults below only apply on a first, un-remembered review.
    const remembered = input.initialDisabled;
    // Memory info for this MCP (looked up by lowercased key)
    const mem = input.memory ? (input.memory.get(key) ?? { label: "?" }) : undefined;
    // Curated default-off MCPs start unchecked regardless of group; their reason
    // becomes "off by default" so the empty box reads as intentional, not a bug.
    if (DEFAULT_OFF_MCPS.has(key)) {
      const preselect = remembered !== undefined && !remembered.has(key);
      prunable.push({ id, preselect, group, hint: "off by default", ...memFields(mem) });
      continue;
    }
    const preselect = remembered === undefined || !remembered.has(key);
    if (need !== undefined) {
      // Compact reason: lead skill + "+N" so it never wraps the aligned column.
      const [first, ...rest] = need.skills;
      const hint = rest.length > 0 ? `${first} +${rest.length}` : (first ?? "");
      prunable.push({ id, preselect, group: "used", hint, ...memFields(mem) });
    } else {
      prunable.push({ id, preselect, group: "unused", hint: "no active skill references it", ...memFields(mem) });
    }
  }

  return { prunable, pinnedIds };
}

function memFields(mem: { label: string; bytes?: number } | undefined): Pick<McpRow, "memoryLabel" | "memoryBytes"> {
  return mem ? { memoryLabel: mem.label, memoryBytes: mem.bytes } : {};
}

/** Compact byte count for totals: "~420 MB" / "~1.2 GB" (decimal-free below 1 GB). */
export function formatMemBytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `~${(mb / 1024).toFixed(1)} GB`;
  return `~${Math.max(1, Math.round(mb))} MB`;
}

/** "codegraph ~60 MB  gbrain ?" parts for the Always-on note (plain text ids + labels). */
export function pinnedMemoryParts(pinnedIds: string[], memory?: McpPickInput["memory"]): string[] {
  return pinnedIds.map((id) => {
    const m = memory?.get(id.toLowerCase());
    return m ? `${id} ${m.label}` : id;
  });
}

export interface McpFrameState {
  /** Ordered rows (used group first, then unused). */
  rows: McpRow[];
  /** Cursor index into `rows`. */
  cursor: number;
  /** Currently-checked ids (option value === McpRow.id). */
  selected: Set<string>;
  /** Visible-row cap for windowing; 0/undefined → show all. */
  maxRows?: number;
  columns?: number;
}

/**
 * Render the live frame string. Pure (no TTY, no prompt object) so the displayed
 * frame and the tested frame are the same code. `styleText` is a no-op when
 * stdout isn't a TTY (as in tests), so assertions match on plain text.
 */
export function renderMcpFrame(state: McpFrameState): string {
  const BAR = styleText("gray", "│");
  const { rows } = state;
  const columns = state.columns ?? 80;
  const counts = {
    used: rows.filter((r) => r.group === "used").length,
    unused: rows.filter((r) => r.group === "unused").length,
  };
  // Shared column where every reason hint starts, so they line up in a clean
  // table. Capped so one long id can't push the whole column off a narrow term.
  const labelCol = Math.min(24, rows.reduce((m, r) => Math.max(m, displayWidth(r.id)), 0));

  const hasMem = rows.some((r) => r.memoryLabel !== undefined);
  const memW = hasMem ? rows.reduce((m, r) => Math.max(m, displayWidth(r.memoryLabel ?? "")), 0) : 0;

  const lines: string[] = [];
  lines.push(BAR);
  lines.push(`${BAR}  ${MESSAGE}`);
  lines.push(`${BAR}  ${styleText(["bold", "cyan"], "⏎ Press Enter to continue")}`);

  const indexed = rows.map((r, i) => ({ r, i }));
  const max = state.maxRows && state.maxRows > 0 ? state.maxRows : rows.length;
  const win = windowOptions(indexed, state.cursor, max);
  if (win.hiddenAbove > 0) lines.push(`${BAR}  ${styleText("dim", `↑ ${win.hiddenAbove} more`)}`);

  let lastGroup: McpRow["group"] | undefined;
  for (const { r, i } of win.items) {
    if (r.group !== lastGroup) {
      // Blank spacer between groups (never before the first / window top).
      if (lastGroup !== undefined) lines.push(BAR);
      const label = GROUP_LABEL[r.group];
      const labelStyled = styleText("bold", styleText("blueBright", label));
      const ruleLen = Math.max(3, CATEGORY_RULE_COL - displayWidth(label) - 2);
      const rule = styleText("gray", "─".repeat(ruleLen));
      lines.push(clipVisible(`${BAR}  ${labelStyled} ${rule} ${styleText("dim", String(counts[r.group]))}`, columns));
      lastGroup = r.group;
    }
    const isCursor = i === state.cursor;
    const isSel = state.selected.has(r.id);
    const arrow = isCursor ? styleText("cyan", "›") : " ";
    const box = isSel ? styleText("green", "[x]") : styleText("dim", "[ ]");
    const idStyled = isSel || isCursor ? r.id : styleText("dim", r.id);
    const pad = " ".repeat(Math.max(2, labelCol + 2 - displayWidth(r.id)));
    const option = `${BAR}  ${arrow} ${box} ${idStyled}`;
    // Memory column (right-aligned) sits between the id and the reason. It is
    // never dropped; the reason is what gets clipped/removed on narrow terminals.
    const memCell = memW > 0
      ? `${" ".repeat(Math.max(0, memW - displayWidth(r.memoryLabel ?? "")))}${styleText("dim", r.memoryLabel ?? "")}`
      : "";
    const fixed = visibleWidth(option) + pad.length + memW + (memW > 0 ? 2 : 0);
    // Only truncate the explanation. The ID must distinguish similar servers.
    const hintWidth = columns - fixed;
    const head = `${option}${pad}${memCell}`;
    lines.push(r.hint && hintWidth > 1
      ? `${head}${memW > 0 ? "  " : ""}${styleText("dim", clipVisible(r.hint, hintWidth))}`
      : head);
  }
  if (win.hiddenBelow > 0) lines.push(`${BAR}  ${styleText("dim", `↓ ${win.hiddenBelow} more`)}`);

  // Keep the live count below the options; the action stays at the top.
  const checked = rows.filter((r) => state.selected.has(r.id));
  const on = checked.length;
  let total = "";
  if (hasMem) {
    const known = checked.filter((r) => r.memoryBytes !== undefined);
    const sum = known.reduce((a, r) => a + (r.memoryBytes ?? 0), 0);
    // Only unmeasured rows are unknown: "down" and "remote" use no local RAM.
    const unknown = checked.filter((r) => r.memoryLabel === "?").length;
    total = ` · ${known.length > 0 ? formatMemBytes(sum) : "~0 MB"}`;
    if (unknown > 0) total += ` + ${unknown} unmeasured`;
  }
  const nav = fitLine(
    Math.max(0, columns - 3),
    "↑↓ move · Space toggle · Esc cancel",
    "↑↓ · Space toggle · Esc",
  );
  lines.push(`${BAR}  ${styleText("cyan", `${on} of ${rows.length} on${total}`)}`);
  if (rows.some((r) => r.memoryLabel === "?")) {
    lines.push(`${BAR}  ${styleText("dim", clipVisible("Measure with: cue mcps measure --all", Math.max(10, columns - 3)))}`);
  }
  lines.push(`${BAR}  ${styleText("dim", nav)}`);
  return lines.join("\n");
}
