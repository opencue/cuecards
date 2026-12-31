import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

const HOOK = join(import.meta.dir, "skill-fire-tracker.sh");

let home: string;
let transcript: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cue-skill-fire-"));
  transcript = join(home, "t.jsonl");
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

const line = (skill: string) =>
  `${JSON.stringify({ type: "assistant", text: `/x/skills/${skill}/SKILL.md` })}\n`;

const payload = (session: string) =>
  JSON.stringify({ session_id: session, transcript_path: transcript });

function run(session = "s1", cwd = home): void {
  const res = spawnSync("bash", [HOOK], {
    input: payload(session),
    cwd,
    encoding: "utf8",
    env: { ...process.env, HOME: home },
  });
  expect(res.stderr).toBe("");
  expect(res.status).toBe(0);
}

const rows = (file: string): Record<string, string>[] => {
  const path = join(home, ".config", "cue", file);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
};
const skills = () => rows("analytics.jsonl").map((r) => r.skill).sort();
const stateDir = () => join(home, ".config", "cue", "skill-fire-state");
const state = () => join(stateDir(), "s1");

describe("skill-fire-tracker", () => {
  test("writes each session/skill pair once across Stops", () => {
    writeFileSync(transcript, line("a/one") + line("a/one"));
    run();
    run();
    appendFileSync(transcript, line("a/one") + line("b/two"));
    run();
    expect(skills()).toEqual(["a/one", "b/two"]);
    expect(rows("skill-resolve.jsonl").map((r) => r.id)).toEqual(["a/one", "b/two"]);
    run("s2");
    expect(skills()).toEqual(["a/one", "a/one", "b/two", "b/two"]);
  });

  test("reads only what the transcript gained", () => {
    const head = `${"x".repeat(300)}\n`;
    const filler = line("c/old").replace("c/old", "c/___");
    writeFileSync(transcript, head + filler);
    run();
    // Overwrite the already-read part with a skill of the same length, then grow.
    writeFileSync(transcript, head + line("c/old") + line("d/new"));
    run();
    expect(skills()).toEqual(["d/new"]);
  });

  test("reads a replaced or truncated transcript from the start", () => {
    writeFileSync(transcript, line("a/one") + line("a/one") + line("a/one"));
    run();
    writeFileSync(transcript, line("b/two")); // truncated and rewritten
    run();
    writeFileSync(transcript, line("c/three") + line("c/three") + line("c/three"));
    run();
    expect(skills()).toEqual(["a/one", "b/two", "c/three"]);
  });

  test("picks up a partial last line once it is complete", () => {
    const whole = line("b/two");
    writeFileSync(transcript, line("a/one") + whole.slice(0, 45));
    run();
    expect(skills()).toEqual(["a/one"]);
    appendFileSync(transcript, whole.slice(45));
    run();
    expect(skills()).toEqual(["a/one", "b/two"]);
  });

  test("a missing or damaged state file repeats no rows", () => {
    writeFileSync(transcript, line("a/one"));
    run();
    rmSync(state());
    run();
    writeFileSync(state(), "garbage");
    appendFileSync(transcript, line("b/two"));
    run();
    expect(skills()).toEqual(["a/one", "b/two"]);
    expect(readFileSync(state(), "utf8")).toEndWith("a/one\nb/two\nend\n");
  });

  test("Stop hooks running at once write one row", async () => {
    writeFileSync(transcript, line("a/one"));
    await Promise.all(
      Array.from({ length: 6 }, () =>
        new Promise<void>((resolve) => {
          const child = spawn("bash", [HOOK], { cwd: home, env: { ...process.env, HOME: home } });
          child.on("close", () => resolve());
          child.stdin.end(payload("s1"));
        }),
      ),
    );
    expect(skills()).toEqual(["a/one"]);
  });

  test("takes over a lock left by a killed hook", () => {
    writeFileSync(transcript, line("a/one"));
    mkdirSync(`${state()}.lock`, { recursive: true });
    run();
    expect(skills()).toEqual([]);
    utimesSync(`${state()}.lock`, new Date(0), new Date(0));
    run();
    expect(skills()).toEqual(["a/one"]);
  });

  test("removes state older than 30 days", () => {
    mkdirSync(stateDir(), { recursive: true });
    writeFileSync(join(stateDir(), "old"), "");
    utimesSync(join(stateDir(), "old"), new Date(0), new Date(0));
    writeFileSync(transcript, line("a/one"));
    run();
    expect(readdirSync(stateDir())).toEqual(["s1"]);
  });

  test("a session id can't leave the state directory", () => {
    writeFileSync(transcript, line("a/one"));
    run("../../escape");
    run("../../escape");
    expect(existsSync(join(home, "escape"))).toBe(false);
    expect(readdirSync(stateDir())).toHaveLength(1);
    expect(skills()).toEqual(["a/one"]);
  });

  test("writes valid JSON for quotes and backslashes", () => {
    const cwd = join(home, 'we"ird\\dir');
    mkdirSync(cwd);
    const prompt = `${"p".repeat(199)}\nsay "hi" \\ there`;
    writeFileSync(
      transcript,
      `${JSON.stringify({ type: "user", message: { role: "user", content: prompt } })}\n${line("a/one")}`,
    );
    run("s1", cwd);
    const [row] = rows("analytics.jsonl");
    expect(row!.cwd).toEndWith('we"ird\\dir');
    expect(row!.first_prompt).toBe(prompt.slice(0, 200));
    expect(rows("skill-resolve.jsonl")[0]!.cwd).toBe(row!.cwd!);
  });

  test("old rows stay as they are", () => {
    const log = join(home, ".config", "cue", "analytics.jsonl");
    mkdirSync(join(home, ".config", "cue"), { recursive: true });
    const old = `${JSON.stringify({ event: "skill_hit", skill: "a/one", session_id: "s1", source: "hook" })}\n`;
    writeFileSync(log, old + old);
    writeFileSync(transcript, line("a/one") + line("b/two"));
    run();
    expect(readFileSync(log, "utf8")).toStartWith(old + old);
    expect(skills()).toEqual(["a/one", "a/one", "b/two"]);
  });
});
