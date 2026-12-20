/**
 * launch-loader.ts — a terminal loading animation shown during the cue→agent
 * handoff: after the picker exits, while cue does its real work (smart-subset
 * classification, runtime materialization), and before it exec's the real
 * claude/codex binary. It masks that wait with a branded animation, then FULLY
 * restores the terminal so the child inherits a clean screen.
 *
 * Load-bearing rules (each one traces to a concrete failure mode — see the
 * design review that produced this module):
 *
 *   1. Writes ONLY to its own stream (default process.stderr). Never stdout —
 *      stdout carries the tmux title OSC and the picker's Kitty placements.
 *   2. No-op in any non-interactive context (no TTY, --dry-run, CUE_BYPASS,
 *      CUE_NO_LOADER). startLoader() returns null so callers can fall back
 *      to plain progress output.
 *   3. WARM-UP DELAY: the loader touches the terminal only after START_DELAY_MS.
 *      A fast (warm-cache) launch finishes before that and the loader is a true
 *      no-op — no spinner flash, no cursor blink. Only genuinely slow launches
 *      (cold smart-subset ~2s) ever animate.
 *   4. Single-line, in-place redraw with `\r`/CHA + `\x1b[K`. No DEC save/restore
 *      cursor (ESC[s/ESC[u) — unreliable through tmux, and @clack already owns
 *      cursor restore after the picker.
 *   5. stop() is idempotent and MUST run before exec. It erases the animated
 *      line, deletes the Kitty logo BY ID (never delete-all → the picker's
 *      images survive), and shows the cursor.
 *   6. Uses the SYNC isKittyTerminal() (env-only). Never the async probe — it
 *      grabs stdin.setRawMode and would fight both the animation and the child.
 *   7. A SIGINT during the wait tears the loader down (try/finally) before
 *      exiting 130, so Ctrl-C never strands a hidden cursor or a stray image.
 *   8. Clip to the available terminal cells, including the logo, spinner and
 *      elapsed suffix, so the line never wraps.
 */
import { existsSync } from "node:fs";

import { clearKittyImageByIdSequence, isKittyTerminal, renderKittyImage } from "./kitty-image";
import { clipToWidth, displayWidth } from "./picker/render-util";

/** Stable-width braille frames avoid the visual jitter of mixed star glyphs. */
const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const TICK_MS = 80;
const ELAPSED_DELAY_MS = 3000;
const GRAPHEMES = new Intl.Segmenter();
/** Wait this long before drawing anything; warm launches finish first → no-op. */
const START_DELAY_MS = 250;
/**
 * Fixed image id for the loader's logo so we can delete exactly it on stop.
 * Chosen above renderKittyImage's random range (0..999_999) so it can never
 * collide with a picker placement and get deleted out from under it.
 */
const LOGO_IMAGE_ID = 1_000_001;

const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const ERASE_LINE = "\r\x1b[K";
const DIM = "\x1b[2m";
const BRIGHT = "\x1b[1m";
const RESET = "\x1b[0m";
const CORAL = "\x1b[38;2;217;119;87m";
const CODEX_GREEN = "\x1b[38;2;16;163;127m";

export interface LoaderOptions {
  /** Trailing message after the spinner. Default "Launching Claude…". */
  message?: string;
  /** ANSI foreground sequence for the spinner. Default Claude coral. */
  accentColor?: string;
  /** Stream to draw on. Default process.stderr. Must be a TTY to animate. */
  stream?: NodeJS.WriteStream;
  /** Absolute path to a PNG logo for the Kitty path. Skipped if missing. */
  logoPath?: string;
  /** Columns the logo occupies (text starts after it). Default 2. */
  logoCols?: number;
  /** Override the warm-up delay (tests). */
  startDelayMs?: number;
}

export interface LoaderHandle {
  setMessage(msg: string): void;
  /** Idempotent. Restores the terminal. Call before exec. */
  stop(): void;
}

export function agentLaunchMessage(agent: "claude-code" | "codex"): string {
  return agent === "codex" ? "Launching Codex…" : "Launching Claude…";
}

export function agentLaunchAccent(agent: "claude-code" | "codex"): string {
  return agent === "codex" ? CODEX_GREEN : CORAL;
}

/** Dependencies the pure core needs — injected so tests drive it without a TTY. */
interface CoreDeps {
  write(s: string): void;
  /** Kitty image escape string to render once at line start, or null for ANSI-only. */
  renderLogo(): string | null;
  /** Escape string to delete the logo, or "" when there is none. */
  clearLogo(): string;
  /** Columns the logo occupies, for the text offset. */
  logoCols: number;
  columns(): number | undefined;
}

interface LoaderCore {
  start(): void;
  tick(): void;
  setMessage(msg: string): void;
  stop(): void;
  readonly started: boolean;
}

function highlightLabel(label: string, frame: number): string {
  const graphemes = Array.from(GRAPHEMES.segment(label), ({ segment }) => segment);
  const center = frame % (graphemes.length + 12) - 5;
  const at = (offset: number) => Math.max(0, center + offset);
  const dimStart = graphemes.slice(0, at(-2)).join("");
  const left = graphemes.slice(at(-2), at(0)).join("");
  const bright = graphemes.slice(at(0), at(1)).join("");
  const right = graphemes.slice(at(1), at(3)).join("");
  const dimEnd = graphemes.slice(at(3)).join("");
  return (dimStart ? `${DIM}${dimStart}${RESET}` : "") + left +
    (bright ? `${BRIGHT}${bright}${RESET}` : "") + right +
    (dimEnd ? `${DIM}${dimEnd}${RESET}` : "");
}

/**
 * The pure animation state machine. No timers, no env, no real streams — every
 * side effect goes through `deps`. `startLoader` wraps this with a real
 * setInterval + SIGINT handling; tests drive start/tick/stop by hand.
 */
function createLoaderCore(
  deps: CoreDeps,
  message: string,
  accentColor = CORAL,
  { color = true, motion = true, now = () => performance.now() } = {},
): LoaderCore {
  const launchTime = now();
  let frame = 0;
  let stageFrame = 0;
  let lastElapsed = 0;
  let started = false;
  let stopped = false;
  let msg = message;
  let logo: string | null = null;

  const elapsedSeconds = (): number => {
    const elapsed = now() - launchTime;
    return elapsed > ELAPSED_DELAY_MS ? Math.floor(elapsed / 1000) : 0;
  };

  const drawFrame = (): void => {
    // 1-based column where the text begins: after the logo (if any) + 1 gap cell.
    const textCol = logo ? deps.logoCols + 2 : 1;
    const columns = deps.columns() || 80;
    if (textCol > columns) return;
    const glyph = FRAMES[frame % FRAMES.length];
    const spinner = motion ? (color ? `${accentColor}${glyph}${RESET}` : glyph) : "";
    // Strip control chars (CR/LF/ESC/tab) from the message — it can carry the
    // classifier's REASON line, and an embedded \r/\n would break the single-line
    // redraw (cursor leaves the line; stop() then erases the wrong one).
    const safeMsg = msg.replace(/[\p{Cc}\u2028\u2029]/gu, " ");
    lastElapsed = elapsedSeconds();
    const elapsed = lastElapsed > 0 ? ` · ${lastElapsed}s` : "";
    const available = columns - textCol + 1 - (motion ? 2 : 0);
    const suffix = available > displayWidth(elapsed) ? elapsed : "";
    const label = clipToWidth(safeMsg, available - displayWidth(suffix));
    const styledLabel = color && motion ? highlightLabel(label, stageFrame) : label;
    const text = styledLabel + (label ? suffix : "");
    // CHA to textCol, erase to EOL (leaves the logo cells intact), draw.
    deps.write(`\x1b[${textCol}G\x1b[K${spinner}${spinner && text ? " " : ""}${text}`);
  };

  return {
    start(): void {
      if (started || stopped) return;
      started = true;
      if (deps.logoCols + 2 <= (deps.columns() || 80)) logo = deps.renderLogo();
      deps.write(HIDE_CURSOR);
      deps.write("\r");
      if (logo) deps.write(logo);
      drawFrame(); // first frame immediately, so there is always something to clear
    },
    tick(): void {
      if (!started || stopped) return;
      if (!motion && elapsedSeconds() === lastElapsed) return;
      frame++;
      stageFrame++;
      drawFrame();
    },
    setMessage(next: string): void {
      if (next === msg) return;
      msg = next;
      stageFrame = 0;
      if (started && !stopped) drawFrame();
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      if (!started) return; // never touched the terminal → nothing to undo
      deps.write(ERASE_LINE);
      const clear = logo ? deps.clearLogo() : "";
      if (clear) deps.write(clear);
      deps.write(SHOW_CURSOR);
    },
    get started() {
      return started;
    },
  };
}

/**
 * Start the launch loader. Returns a handle whose stop() must be called before
 * exec'ing the agent, or `null` in any non-interactive context (no TTY,
 * CUE_BYPASS, CUE_NO_LOADER). A null return lets callers route progress text to
 * stderr instead of the (absent) animated line.
 *
 * The CUE_BYPASS check is belt-and-braces now that `cue launch` short-circuits
 * to exec before it ever reaches a loader; it keeps this module honest for any
 * other caller.
 */
export function startLoader(opts: LoaderOptions = {}): LoaderHandle | null {
  const stream = opts.stream ?? process.stderr;
  if (!stream.isTTY) return null;
  if (process.env.CUE_BYPASS === "1") return null;
  if (process.env.CUE_NO_LOADER === "1") return null;

  const logoCols = opts.logoCols ?? 2;
  const color = process.env.NO_COLOR === undefined;
  const motion = process.env.CUE_REDUCED_MOTION !== "1";
  const useKitty = color && motion && !!opts.logoPath && existsSync(opts.logoPath) && isKittyTerminal();

  const deps: CoreDeps = {
    write: (s) => {
      try {
        stream.write(s);
      } catch {
        /* terminal went away mid-write — give up silently */
      }
    },
    renderLogo: () => (useKitty ? renderKittyImage(opts.logoPath!, logoCols, 1, LOGO_IMAGE_ID) : null),
    clearLogo: () => (useKitty ? clearKittyImageByIdSequence(LOGO_IMAGE_ID) : ""),
    logoCols,
    columns: () => stream.columns,
  };

  const core = createLoaderCore(deps, opts.message ?? "Launching Claude…", opts.accentColor, { color, motion });
  const delayMs = opts.startDelayMs ?? START_DELAY_MS;

  let interval: ReturnType<typeof setInterval> | null = null;
  const armTimer = setTimeout(() => {
    core.start();
    interval = setInterval(() => core.tick(), motion ? TICK_MS : 1000);
    interval.unref?.();
  }, delayMs);
  armTimer.unref?.();

  let stopped = false;
  let sigint: (() => void) | null = () => {
    try {
      teardown();
    } finally {
      process.exit(130);
    }
  };

  function teardown(): void {
    if (stopped) return;
    stopped = true;
    clearTimeout(armTimer);
    if (interval) clearInterval(interval);
    if (sigint) {
      process.removeListener("SIGINT", sigint);
      sigint = null;
    }
    core.stop();
  }

  process.once("SIGINT", sigint);

  return {
    setMessage: (m) => core.setMessage(m),
    stop: teardown,
  };
}

/** Test-only surface. */
export const __test = {
  createLoaderCore,
  FRAMES,
  TICK_MS,
  START_DELAY_MS,
  ESC: { HIDE_CURSOR, SHOW_CURSOR, ERASE_LINE },
};
