import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = join(import.meta.dir, "../index.ts");
let home: string;
let flag: string;
let ghLog: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cue-star-"));
  flag = join(home, "cue", ".star-prompted");
  ghLog = join(home, "gh.log");
  writeFileSync(join(home, "gh"), '#!/bin/sh\nprintf "%s\\n" "$@" >> "$GH_LOG"\nexit "$GH_EXIT"\n', { mode: 0o755 });
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

function cue(args: string[], ghExit = "0", answer?: string, ask?: string) {
  const command = answer === undefined ? [cli, ...args] : ["-e", [
    'Object.defineProperty(process.stdin, "isTTY", { value: true });',
    'Object.defineProperty(process.stdout, "isTTY", { value: true });',
    "process.argv.splice(1, 0, " + JSON.stringify(cli) + ");",
    "await import(" + JSON.stringify(cli) + ");",
  ].join("\n"), "--", ...args];
  return spawnSync(process.execPath, command, {
    encoding: "utf8", timeout: 5000, input: answer,
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: home, PATH: home, GH_LOG: ghLog, GH_EXIT: ghExit, CUE_FEEDBACK_ASK: ask },
  });
}

test("--check reads only the local flag, and --no records it without gh", () => {
  const before = cue(["star", "--check"]);
  expect(before.status).toBe(0);
  expect(before.stdout).toStartWith("skip: no response recorded");
  expect(existsSync(flag)).toBe(false);
  expect(cue(["star", "--no"]).status).toBe(0);
  expect(existsSync(flag)).toBe(true);
  expect(cue(["star", "--check"], "0", undefined, "1").stdout).toStartWith("skip: already asked");
  expect(existsSync(ghLog)).toBe(false);
});

test("only one marked session gets to ask", () => {
  const check = () => cue(["star", "--check"], "0", undefined, "1").stdout;
  expect(check()).toStartWith("ask:");
  expect(check()).toStartWith("skip: already asked");
  expect(existsSync(ghLog)).toBe(false);
});

test.each(["star", "sponsor"])("%s --yes uses PUT and records a successful star", (command) => {
  const result = cue([command, "--yes"]);
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("Starred");
  expect(readFileSync(ghLog, "utf8").trim().split("\n")).toEqual([
    "api", "-X", "PUT", "user/starred/opencue/cuecards",
  ]);
  expect(existsSync(flag)).toBe(true);
});

test.each(["1", "missing"])("gh failure (%s) prints the repo URL without recording success", (failure) => {
  if (failure === "missing") unlinkSync(join(home, "gh"));
  const result = cue(["star", "--yes"], failure);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("https://github.com/opencue/cuecards");
  expect(result.stdout).not.toContain("Starred");
  expect(existsSync(flag)).toBe(false);
});

test("no flags without a TTY and conflicting flags leave state alone", () => {
  for (const args of [["star"], ["star", "--yes", "--no"]]) {
    const result = cue(args);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Usage");
  }
  expect(existsSync(flag)).toBe(false);
  expect(existsSync(ghLog)).toBe(false);
});

test("a TTY asks with a default of no", () => {
  const result = cue(["star"], "0", "\n");
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("y/N");
  expect(existsSync(flag)).toBe(true);
  expect(existsSync(ghLog)).toBe(false);
});
