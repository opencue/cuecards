import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cacheKey } from "../lib/resolver-npx";

const root = join(import.meta.dir, "../..");
const launch = join(import.meta.dir, "launch.ts");
const marker = "<!-- cue:feedback-ask -->";
let home: string;
let configs: string;
let bin: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cue-launch-feedback-"));
  configs = join(home, "cue");
  bin = join(home, "bin");
  mkdirSync(configs);
  mkdirSync(bin);
  for (const agent of ["claude", "codex"]) {
    writeFileSync(join(bin, agent), `#!/bin/sh\necho "$CUE_FEEDBACK_ASK" > "$HOME/ask.log"\n`, { mode: 0o755 });
  }
  writeFileSync(join(bin, "gh"), '#!/bin/sh\necho "$@" >> "$HOME/gh.log"\nexit 1\n', { mode: 0o755 });

  const profiles = join(home, "profiles");
  mkdirSync(join(profiles, "fixture"), { recursive: true });
  writeFileSync(join(profiles, "fixture", "profile.yaml"),
    "name: fixture\ndescription: Launch fixture\nagents: [claude-code, codex]\n");
  mkdirSync(join(profiles, "ponytail"));
  writeFileSync(join(profiles, "ponytail", "profile.yaml"), [
    "name: ponytail", "description: Codex defaults fixture", "agents: [codex]",
    "skills:", "  npx:", "    - repo: DietrichGebert/ponytail", "      skills: [ponytail]",
  ].join("\n"));
  const skill = join(home, "cache", "cue", "npx", cacheKey("DietrichGebert/ponytail", undefined), "ponytail");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "# Ponytail fixture\n");
  writeFileSync(join(home, ".cue.profile"), "fixture\n");
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

function runLaunch(agent: string, opts: { tty?: boolean; optOut?: boolean; args?: string[] } = {}) {
  const args = [agent, "--cue-profile", "fixture", ...(opts.args ?? [])];
  const script = [
    ...(opts.tty === false ? [] : [
      'Object.defineProperty(process.stdin, "isTTY", { value: true });',
      'Object.defineProperty(process.stdout, "isTTY", { value: true });',
    ]),
    "const { run } = await import(" + JSON.stringify(launch) + ");",
    "process.exitCode = await run(" + JSON.stringify(args) + ");",
  ].join("\n");
  rmSync(join(home, "ask.log"), { force: true });
  const result = spawnSync(process.execPath, ["-e", script], {
    encoding: "utf8", timeout: 20_000, cwd: home,
    env: {
      PATH: bin, HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: join(home, "cache"),
      CUE_REPO_ROOT: root, CUE_PROFILES_DIR: join(home, "profiles"), CUE_BRIEF: "0", CUE_OFFLINE: "1",
      CUE_NO_STAR_PROMPT: opts.optOut ? "1" : "0",
    },
  });
  if (result.status !== 0) throw new Error(result.stderr || String(result.error));
  expect(existsSync(join(home, "gh.log"))).toBe(false);
  const dir = join(configs, "runtime", "fixture", agent);
  return {
    guidance: readFileSync(join(dir, agent === "claude" ? "CLAUDE.md" : "AGENTS.md"), "utf8"),
    hash: readFileSync(join(dir, ".cue-hash"), "utf8"),
    // The child's own marker; absent when --dry-run never starts the agent.
    ask: existsSync(join(home, "ask.log")) ? readFileSync(join(home, "ask.log"), "utf8").trim() : "",
  };
}

test.each(["claude", "codex"])("%s updates guidance on warm launches without spawning gh", (agent) => {
  const analytics = join(configs, "analytics.jsonl");
  writeFileSync(analytics, '{"event":"start"}\n'.repeat(9) + '{"event":"end"}\n');
  // A brand-new Claude runtime rebuilds once more on its second launch.
  runLaunch(agent);
  const initial = runLaunch(agent);
  expect(initial.guidance).not.toContain(marker);
  writeFileSync(analytics, '{"event":"start"}\n', { flag: "a" });

  expect(runLaunch(agent, { tty: false })).toEqual(initial);
  expect(runLaunch(agent, { optOut: true })).toEqual(initial);
  expect(runLaunch(agent, { args: ["--dry-run"] }).guidance).toBe(initial.guidance);
  expect(runLaunch(agent, { args: [agent === "claude" ? "--print" : "exec"] })).toEqual(initial);
  if (agent === "claude") expect(runLaunch(agent, { args: ["-cp"] })).toEqual(initial);
  const eligible = runLaunch(agent);
  expect(eligible.ask).toBe("1");
  expect(eligible.hash).toBe(initial.hash);
  expect(eligible.guidance).toContain(marker);
  expect(eligible.guidance).toContain("cue star --yes");
  expect(eligible.guidance).toContain("cue star --no");
  expect(runLaunch(agent)).toEqual(eligible);
  expect(runLaunch(agent, { tty: false })).toEqual(initial);
  expect(runLaunch(agent)).toEqual(eligible);

  writeFileSync(join(configs, ".star-prompted"), "");
  expect(runLaunch(agent)).toEqual(initial);
}, 60_000); // a dozen real launches in one test
