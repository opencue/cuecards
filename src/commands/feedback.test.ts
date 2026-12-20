import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dir, "../index.ts");
let home: string;
let log: string;
let ghLog: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cue-feedback-"));
  log = join(home, "cue", "feedback.log");
  ghLog = join(home, "gh.log");
  mkdirSync(join(home, "cue"));
  writeFileSync(join(home, "gh"), `#!/bin/sh
printf '%s\\0' "$@" >> "$GH_LOG"
if [ "$1" = issue ]; then echo https://example.test/issues/1; fi
`, { mode: 0o755 });
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

function feedback(...args: string[]) {
  return spawnSync(process.execPath, [cli, "feedback", ...args], {
    encoding: "utf8",
    timeout: 5000,
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, PATH: home, GH_LOG: ghLog },
  });
}

test.each(["--help", "-h"])("%s describes local storage and sharing", (flag) => {
  const result = feedback(flag);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Usage");
  expect(result.stdout).toContain("--view");
  expect(result.stdout).toContain("--share");
  expect(result.stdout.toLowerCase()).toContain("never sent");
});

test("saves a message and kind locally and prints its id in either format", () => {
  const first = feedback("--message", "The loader works", "--kind", "praise", "--json");
  const second = feedback("--message", "Another note");
  expect(first.status).toBe(0);
  expect(second.status).toBe(0);
  const entries = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  expect(entries[0]).toMatchObject({ message: "The loader works", kind: "praise" });
  expect(entries[1]).toMatchObject({ message: "Another note", kind: "other" });
  expect(JSON.parse(first.stdout)).toEqual({ id: entries[0].id });
  expect(second.stdout.trim()).toBe(entries[1].id);
  expect(feedback("--view").stdout).toContain("The loader works");
  expect(existsSync(ghLog)).toBe(false);
});

test("option-shaped feedback text is stored as data", () => {
  expect(feedback("--message", "--share").status).toBe(0);
  expect(JSON.parse(readFileSync(log, "utf8")).message).toBe("--share");
  expect(existsSync(ghLog)).toBe(false);
});

test.each([
  [],
  ["--message"],
  ["--message", "  "],
  ["--message", "hello", "--kind", "invalid"],
  ["--message", "hello", "--share", "old", "--yes"],
].map(args => [args] as const))("rejects invalid non-interactive arguments %j without saving or calling gh", (args) => {
  expect(feedback(...args).status).toBe(1);
  expect(existsSync(log)).toBe(false);
  expect(existsSync(ghLog)).toBe(false);
});

test("previews the exact redacted payload and only posts after explicit approval", () => {
  const message = `See ${home}/project\nghp_example github_pat_example sk-proj-example Bearer abc.def-123`;
  const saved = feedback("--message", message, "--kind", "bug", "--json");
  expect(saved.status).toBe(0);
  const { id } = JSON.parse(saved.stdout);
  const preview = feedback("--share", id);
  expect(preview.status).toBe(1);
  expect(preview.stderr).toContain("--yes means the user approved this exact text");
  expect(preview.stdout).toContain("~/project\n[redacted] [redacted] [redacted] Bearer [redacted]");
  for (const secret of [home, "ghp_example", "github_pat_example", "sk-proj-example", "abc.def-123"]) {
    expect(preview.stdout).not.toContain(secret);
  }
  const dryRun = feedback("--yes", "--share", id, "--dry-run");
  expect(dryRun.status).toBe(0);
  expect(dryRun.stdout).toBe(preview.stdout);
  expect(existsSync(ghLog)).toBe(false);
  expect(JSON.parse(readFileSync(log, "utf8"))).toMatchObject({ message });

  const shared = feedback("--share", id, "--yes");
  expect(shared.status).toBe(0);
  const ghArgs = readFileSync(ghLog, "utf8").split("\0");
  expect(ghArgs.slice(0, -1)).toContain("opencue/cuecards");
  expect(preview.stdout).toContain(`Title: ${ghArgs[ghArgs.indexOf("--title") + 1]}\n`);
  expect(preview.stdout).toEndWith(`Body:\n${ghArgs[ghArgs.indexOf("--body") + 1]}\n`);
  expect(JSON.parse(readFileSync(log, "utf8")).shared_issue_url).toBe("https://example.test/issues/1");
});

test("--yes never falls back to the latest entry", () => {
  expect(feedback("--message", "private draft").status).toBe(0);
  for (const args of [["--share", "--yes"], ["--share", "", "--yes"], ["--share", " ", "--yes"]]) {
    expect(feedback(...args).status).toBe(1);
  }
  expect(existsSync(ghLog)).toBe(false);
});

test("masks the token formats cue already knows", () => {
  const token = "xoxb-" + "1234567890abcdef";
  const { id } = JSON.parse(feedback("--message", `log ${token}`, "--json").stdout);
  const preview = feedback("--share", id).stdout;
  expect(preview).toContain("log <redacted>");
  expect(preview).not.toContain(token);
});

test("masks named secrets and drops terminal controls", () => {
  const { id } = JSON.parse(feedback("--message", 'password=hunter2 AWS_SECRET_ACCESS_KEY: "ab cd"\u001b[2J end', "--json").stdout);
  const preview = feedback("--share", id).stdout;
  expect(preview).toContain("password=[redacted] AWS_SECRET_ACCESS_KEY: [redacted]");
  expect(preview).not.toContain("hunter2");
  expect(feedback("--view").stdout).not.toContain("\u001b[2J");
});

test.each([["\n", 0], ["y\n", 1]] as const)("a terminal shows the text and posts only after a yes (%j)", (answer, posts) => {
  expect(feedback("--message", "hello there").status).toBe(0);
  const result = spawnSync(process.execPath, ["-e", [
    'Object.defineProperty(process.stdin, "isTTY", { value: true });',
    'Object.defineProperty(process.stdout, "isTTY", { value: true });',
    "process.argv.splice(1, 0, " + JSON.stringify(cli) + ");",
    "await import(" + JSON.stringify(cli) + ");",
  ].join("\n"), "--", "feedback", "--share"], {
    encoding: "utf8", timeout: 5000, input: answer,
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, PATH: home, GH_LOG: ghLog },
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("hello there");
  expect(existsSync(ghLog)).toBe(posts === 1);
});

test("masks a quoted secret to its real end, and long input stays quick", () => {
  const message = String.raw`{"password": "ab\"cd ef", "note": "kept"} {\"api_key\": \"gh ij\"} token='kl mn` + "\n" + "a".repeat(200_000);
  const { id } = JSON.parse(feedback("--message", message.slice(0, 120_000), "--json").stdout);
  // feedback() itself stops after 5 seconds.
  const preview = feedback("--share", id).stdout;
  for (const part of ["ab\\", "cd ef", "gh ij", "kl mn"]) expect(preview).not.toContain(part);
  expect(preview).toContain('"note": "kept"');
});

test("tightens permissions on a log an older version created", () => {
  writeFileSync(log, "");
  chmodSync(log, 0o644);
  expect(feedback("--message", "hello").status).toBe(0);
  expect(statSync(log).mode & 0o777).toBe(0o600);
});

test("reads and previews older questionnaire entries", () => {
  writeFileSync(log, JSON.stringify({
    id: "old", ts: "2026-01-01", cue_version: "0.1.0", using_for: "Legacy entry",
  }) + "\n");
  expect(feedback("--view").stdout).toContain("Legacy entry");
  const result = feedback("--share", "old");
  expect(result.status).toBe(1);
  expect(result.stdout).toContain("Legacy entry");
  expect(existsSync(ghLog)).toBe(false);
});
