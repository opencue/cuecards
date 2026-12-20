/**
 * `cue feedback` — collect lightweight opt-in feedback from users.
 *
 * - Stored locally at ~/.config/cue/feedback.log (one JSON line per submission)
 * - Interactive questionnaire or a local submission with --message.
 * - Sharing as a GitHub issue on opencue/cuecards requires explicit consent.
 *
 * Run with --view to dump local entries. Run with --share <id> to open a
 * gh issue from a past entry.
 *
 * Sharing redacts obvious secrets and home paths from the issue payload.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { configDir } from "../lib/config-paths";
import { STAR_REPO } from "../lib/star-prompt";
import { redactSensitiveText } from "../lib/telemetry-redact";

const KINDS = ["bug", "idea", "praise", "other"] as const;
type FeedbackKind = typeof KINDS[number];
const USAGE = "Usage: cue feedback [--view | --message <text> [--kind bug|idea|praise|other] [--json] | --share <id> [--dry-run | --yes]]";

function logPath(): string {
  return join(configDir(), "feedback.log");
}

interface FeedbackEntry {
  id: string;
  ts: string;
  cue_version: string;
  message?: string;
  kind?: FeedbackKind;
  how_found?: string;
  using_for?: string;
  what_blocked?: string;
  shared_issue_url?: string;
}

const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;

function genId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function getCueVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname ?? __dirname, "..", "..", "package.json"), "utf8"));
    return pkg.version ?? "unknown";
  } catch { return "unknown"; }
}

function loadEntries(): FeedbackEntry[] {
  const path = logPath();
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(l => l.trim())
    .map(l => { try { return JSON.parse(l); } catch { return null; } })
    .filter((e): e is FeedbackEntry => !!e);
}

function saveEntry(entry: FeedbackEntry): void {
  const path = logPath();
  mkdirSync(dirname(path), { recursive: true });
  // `mode` only applies to a new file; tighten logs written by older versions.
  if (existsSync(path)) chmodSync(path, 0o600);
  appendFileSync(path, JSON.stringify(entry) + "\n", { mode: 0o600 });
}

function newEntry(): FeedbackEntry {
  return { id: genId(), ts: new Date().toISOString(), cue_version: getCueVersion() };
}

async function ask(rl: ReturnType<typeof createInterface>, question: string): Promise<string> {
  const answer = await rl.question(`\n  ${bold(question)}\n  ${dim("(press Enter to skip)")} > `);
  return answer.trim();
}

async function viewCmd(): Promise<number> {
  const entries = loadEntries();
  if (entries.length === 0) {
    process.stdout.write(`\n  ${dim("No feedback entries yet.")} Run ${bold("cue feedback")} to add one.\n\n`);
    return 0;
  }
  process.stdout.write(`\n  ${bold(`${entries.length} feedback entries`)} ${dim("(local — never sent unless you explicitly share)")}\n\n`);
  for (const e of entries) {
    process.stdout.write(`  ${cyan(e.id)}  ${dim(e.ts)}  ${dim("cue " + e.cue_version)}\n`);
    if (e.message) process.stdout.write(`     ${dim(e.kind ?? "other")} ${printable(e.message)}\n`);
    if (e.how_found) process.stdout.write(`     ${dim("how found:")} ${printable(e.how_found)}\n`);
    if (e.using_for) process.stdout.write(`     ${dim("using for:")} ${printable(e.using_for)}\n`);
    if (e.what_blocked) process.stdout.write(`     ${dim("blocked:")} ${printable(e.what_blocked)}\n`);
    if (e.shared_issue_url) process.stdout.write(`     ${green("shared:")} ${e.shared_issue_url}\n`);
    process.stdout.write("\n");
  }
  process.stdout.write(`  ${dim(`Local log:`)} ${logPath()}\n\n`);
  return 0;
}

/** Drops terminal control characters, which pasted logs can carry; the saved entry keeps them. */
function printable(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\p{Cc}/gu, ch => ch === "\n" || ch === "\t" ? ch : "");
}

// `password=…`, `AWS_SECRET_ACCESS_KEY: "…"`: the name gives the value away even when its format does not.
// Starts only where a name starts, so a long unbroken string is scanned once.
const NAMED_SECRET = /(?<![\w-])((?=[\w-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential))[\w-]+(?:\\?["'])?\s*[=:]\s*)(\\"(?:(?!\\")[^\n])*(?:\\")?|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|[^\s,;]+)/gi;

function redact(text: string): string {
  const home = homedir();
  const masked = printable(text).replace(/\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi, "Bearer [redacted]")
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-)[A-Za-z0-9_-]+/gi, "[redacted]")
    .replace(NAMED_SECRET, "$1[redacted]");
  return redactSensitiveText(masked)
    .replaceAll(home, "~")
    .replaceAll(home.replaceAll("\\", "/"), "~");
}

function buildIssue(e: FeedbackEntry): { title: string; body: string } {
  const feedback = e.message === undefined
    ? `### How did you find cue?
${e.how_found || "_(skipped)_"}

### What are you using cue for?
${e.using_for || "_(skipped)_"}

### What's blocking you / what's missing?
${e.what_blocked || "_(skipped)_"}`
    : `**kind**: ${e.kind ?? "other"}\n\n${e.message}`;
  return {
    title: redact(`Feedback — cue ${e.cue_version} (${e.id})`),
    body: redact(`> Feedback submitted via \`cue feedback --share\` with the user's explicit consent.

**cue version**: ${e.cue_version}
**timestamp**: ${e.ts}

${feedback}`),
  };
}

function printPreview({ title, body }: ReturnType<typeof buildIssue>): void {
  process.stdout.write(`Would post to ${STAR_REPO}\n\nTitle: ${title}\n\nBody:\n${body}\n`);
}

async function shareCmd(id: string | undefined, opts: { dryRun: boolean; approved: boolean; interactive: boolean }): Promise<number> {
  const entries = loadEntries();
  const entry = id
    ? entries.find(e => e.id === id)
    : entries[entries.length - 1];
  if (!entry) {
    process.stderr.write(`No feedback entry found${id ? ` for id "${id}"` : ""}.\n`);
    return 1;
  }
  if (entry.shared_issue_url) {
    process.stdout.write(`  ${dim("Already shared:")} ${entry.shared_issue_url}\n`);
    return 0;
  }
  const issue = buildIssue(entry);
  if (opts.dryRun || !opts.approved) {
    printPreview(issue);
    if (opts.dryRun) return 0;
    if (opts.interactive) {
      // A terminal alone is no approval: a script started from one inherits it.
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const answer = await rl.question("\nPost this text under your gh identity? y/N > ");
        if (/^y(es)?$/i.test(answer.trim())) return postIssue(entry, issue);
      } finally {
        rl.close();
      }
      process.stdout.write("Not shared.\n");
      return 0;
    }
    process.stderr.write("Pass --yes only after approval. --yes means the user approved this exact text.\n");
    return 1;
  }
  return postIssue(entry, issue);
}

function postIssue(entry: FeedbackEntry, { title, body }: ReturnType<typeof buildIssue>): number {
  const res = spawnSync("gh", [
    "issue", "create",
    "--repo", STAR_REPO,
    "--title", title,
    "--body", body,
    "--label", "feedback",
  ], { encoding: "utf8", timeout: 15000 });
  if (res.status !== 0) {
    const error = res.error as NodeJS.ErrnoException | undefined;
    process.stderr.write(error?.code === "ENOENT"
      ? "gh CLI not found. Install: https://cli.github.com/\n"
      : `Failed to post issue: ${redact(res.stderr?.trim() || error?.message || "gh exited unsuccessfully")}\n`);
    return 1;
  }
  const url = res.stdout.trim();
  entry.shared_issue_url = url;
  // Rewrite log with the URL added (replace the matching line).
  const all = loadEntries().map(e => e.id === entry.id ? entry : e);
  writeFileSync(logPath(), all.map(e => JSON.stringify(e)).join("\n") + "\n");
  process.stdout.write(`  ${green("✓ Shared:")} ${url}\n`);
  return 0;
}

function invalidUsage(): number {
  process.stderr.write(`${USAGE}\n`);
  return 1;
}

export async function run(args: string[]): Promise<number> {
  const messageIndex = args.indexOf("--message");
  if (messageIndex >= 0 && messageIndex + 1 < args.length) {
    // Keep an option-shaped message literal when parseArgs reads the flags.
    args = [...args];
    args.splice(messageIndex, 2, `--message=${args[messageIndex + 1]}`);
  }
  const parsed = (() => {
    try {
      return parseArgs({
        args, allowPositionals: true,
        options: {
          help: { type: "boolean", short: "h" },
          view: { type: "boolean" },
          message: { type: "string" },
          kind: { type: "string" },
          json: { type: "boolean" },
          share: { type: "boolean" },
          "dry-run": { type: "boolean" },
          yes: { type: "boolean" },
        },
      });
    } catch { return undefined; }
  })();
  if (!parsed) return invalidUsage();
  const { values, positionals } = parsed;
  if (values.help) {
    process.stdout.write(`cue feedback — share what's working and what isn't

Usage:
  cue feedback                     Submit a new feedback entry (local only)
  cue feedback --message <text> [--kind bug|idea|praise|other] [--json]
  cue feedback --view              Show all local entries
  cue feedback --share [id]        Preview a past entry, then ask before posting it as a GitHub issue
  cue feedback --share <id> --dry-run    Preview the exact issue title and body
  cue feedback --share <id> --yes        Share text the user approved from a script

All entries are stored locally at:
  ${logPath()}

Entries are NEVER sent anywhere without your explicit consent. The --share
flag opens a GitHub issue on opencue/cuecards under your own gh identity.

Examples:
  cue feedback                     # walks through 3 questions
  cue feedback --view              # see what you've submitted
  cue feedback --share             # share the most recent entry
`);
    return 0;
  }

  const interactive = !!(process.stdin.isTTY && process.stdout.isTTY);
  if (values.share) {
    if (values.view || values.message !== undefined || values.kind !== undefined || values.json ||
        positionals.length > 1 || positionals.some(id => !id.trim()) ||
        // --yes approves one exact text, so it must never fall back to the latest entry.
        ((!interactive || values.yes) && positionals.length === 0)) return invalidUsage();
    return shareCmd(positionals[0], { dryRun: !!values["dry-run"], approved: !!values.yes, interactive });
  }
  if (positionals.length || values.yes || values["dry-run"]) return invalidUsage();
  if (values.message !== undefined) {
    const message = values.message;
    const kind = KINDS.find(candidate => candidate === (values.kind ?? "other"));
    if (values.view || !message.trim() || !kind) return invalidUsage();
    const entry = { ...newEntry(), message, kind };
    saveEntry(entry);
    process.stdout.write((values.json ? JSON.stringify({ id: entry.id }) : entry.id) + "\n");
    return 0;
  }
  if (values.kind !== undefined || values.json) return invalidUsage();
  if (values.view) return viewCmd();
  if (!interactive) return invalidUsage();

  process.stdout.write(`\n  ${bold("cue feedback")} ${dim("· local-only, opt-in to share")}\n`);
  process.stdout.write(`  ${dim("Three short questions. Skip any with Enter. Nothing is sent unless you run --share.")}\n`);

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const how_found = await ask(rl, "1. How did you find cue?");
    const using_for = await ask(rl, "2. What are you using cue for? (one or two sentences)");
    const what_blocked = await ask(rl, "3. What's blocking you, or what's missing? (any pain point)");

    const entry: FeedbackEntry = {
      ...newEntry(),
      ...(how_found ? { how_found } : {}),
      ...(using_for ? { using_for } : {}),
      ...(what_blocked ? { what_blocked } : {}),
    };
    saveEntry(entry);
    process.stdout.write(`\n  ${green("✓ Saved locally")} ${dim(`(id: ${entry.id})`)}\n`);
    process.stdout.write(`  ${dim("Path:")} ${logPath()}\n\n`);
    const issue = buildIssue(entry);
    printPreview(issue);
    process.stdout.write(`  ${bold("Want to share this as a GitHub issue on opencue/cuecards?")}\n`);
    const share = await rl.question(`  ${dim("Posts under your gh identity. y/N > ")}`);
    if (/^y(es)?$/i.test(share.trim())) {
      return postIssue(entry, issue);
    } else {
      process.stdout.write(`  ${dim("Skipped. You can share later with:")} ${bold(`cue feedback --share ${entry.id}`)}\n\n`);
    }
  } finally {
    rl.close();
  }
  return 0;
}
