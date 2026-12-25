/** Which launches give their agent a mailbox (`cue msg`), and that all others keep the variable away from it. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { cacheKey } from "../lib/resolver-npx";

const root = join(import.meta.dir, "../..");
const launch = join(import.meta.dir, "launch.ts");
const OUTER = "/the/mailbox/of/the/session/around";
let home: string;
let bin: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cue-launch-msg-"));
  bin = join(home, "bin");
  mkdirSync(bin);
  for (const agent of ["claude", "codex"]) {
    writeFileSync(join(bin, agent), `#!/bin/sh
echo "\${CUE_MSG_BOX-unset}" > "$HOME/box.log"
echo "\${CLAUDE_CODE_MESSAGING_SOCKET-unset} \${CLAUDE_CODE_MESSAGING_TOKEN-unset} \${CLAUDE_CODE_ENTRYPOINT-unset}" > "$HOME/inherited.log"
[ -d "$CUE_MSG_BOX/new" ] && [ -d "$CUE_MSG_BOX/done" ] || exit 3
i=0; while [ ! -f "$CUE_MSG_BOX/agent.json" ] && [ $i -lt 100 ]; do i=$((i+1)); /bin/sleep 0.02; done
/bin/cp "$CUE_MSG_BOX/agent.json" "$HOME/agent.json"
echo $$ > "$HOME/pid"
exit 4
`, { mode: 0o755 });
  }
  mkdirSync(join(home, "profiles", "fixture"), { recursive: true });
  writeFileSync(join(home, "profiles", "fixture", "profile.yaml"),
    "name: fixture\ndescription: Launch fixture\nagents: [claude-code, codex]\n");
  // Every Codex launch brings this one along.
  mkdirSync(join(home, "profiles", "ponytail"));
  writeFileSync(join(home, "profiles", "ponytail", "profile.yaml"), [
    "name: ponytail", "description: Codex defaults fixture", "agents: [codex]",
    "skills:", "  npx:", "    - repo: DietrichGebert/ponytail", "      skills: [ponytail]",
  ].join("\n"));
  const skill = join(home, "cache", "cue", "npx", cacheKey("DietrichGebert/ponytail", undefined), "ponytail");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "# Ponytail fixture\n");
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

function run(agent: string, args: string[] = [], opts: { stdin?: boolean; stdout?: boolean; env?: Record<string, string> } = {}) {
  const script = [
    `Object.defineProperty(process.stdin, "isTTY", { value: ${opts.stdin ?? true} });`,
    `Object.defineProperty(process.stdout, "isTTY", { value: ${opts.stdout ?? true} });`,
    `const { run } = await import(${JSON.stringify(launch)});`,
    `process.exitCode = await run(${JSON.stringify([agent, "--cue-profile", "fixture", ...args])});`,
  ].join("\n");
  rmSync(join(home, "box.log"), { force: true });
  const result = spawnSync(process.execPath, ["-e", script], {
    encoding: "utf8", timeout: 20_000, cwd: home,
    env: {
      PATH: bin, HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: join(home, "cache"),
      CUE_REPO_ROOT: root, CUE_PROFILES_DIR: join(home, "profiles"), CUE_BRIEF: "0", CUE_OFFLINE: "1",
      CUE_NO_STAR_PROMPT: "1", CUE_MSG_BOX: OUTER, CLAUDE_CODE_MESSAGING_SOCKET: "/outer.sock", CLAUDE_CODE_MESSAGING_TOKEN: "outer", ...opts.env,
    },
  });
  if (!existsSync(join(home, "box.log"))) throw new Error(result.stderr || String(result.error));
  // The marks of the Claude Code around this launch: an older one would take them for its own.
  const inherited = readFileSync(join(home, "inherited.log"), "utf8").trim();
  expect(inherited).toStartWith("unset unset ");
  return { status: result.status, box: readFileSync(join(home, "box.log"), "utf8").trim(), entrypoint: inherited.split(" ")[2] };
}

describe.skipIf(process.platform === "win32")("cue launch and its mailbox", () => {
  test("an interactive Claude Code has its own mailbox for as long as it runs", () => {
    const { status, box } = run("claude", ["-cp", "--model", "opus"]); // -cp is no print mode in Claude Code
    expect(status).toBe(4);
    expect(dirname(box)).toBe(join(home, "cue", "msg"));
    const agent = JSON.parse(readFileSync(join(home, "agent.json"), "utf8"));
    expect(agent).toMatchObject({ id: basename(box), agent: "claude-code", profile: "fixture" });
    expect(agent.child).toBe(Number(readFileSync(join(home, "pid"), "utf8")));
    expect(existsSync(box)).toBe(false);
    // The hook script reads the child's pid from the start of the line.
    expect(readFileSync(join(home, "agent.json"), "utf8")).toStartWith(`{"child":${agent.child},`);
  }, 30_000);

  test("print mode, background, no terminal, codex and CUE_MSG=0 have none, not even the one around them", () => {
    const none = { status: 3, box: "unset", entrypoint: "unset" };
    for (const args of [["-p", "hi"], ["--print"], ["--output-format", "stream-json"], ["--bg", "hi"], ["--background"], ["--init-only"]]) {
      expect([args, run("claude", args)]).toEqual([args, none]);
    }
    expect(run("claude", [], { stdin: false })).toEqual(none);
    expect(run("claude", [], { stdout: false })).toEqual(none);
    expect(run("claude", [], { env: { CUE_MSG: "0" } })).toEqual(none);
    expect(run("claude", [], { env: { CUE_BYPASS: "1" } })).toEqual(none);
    expect(run("codex")).toEqual(none);
    expect(existsSync(join(home, "cue", "msg"))).toBe(false);
  }, 60_000);

  test("a session started from a print mode is not taken for one", () => {
    const entrypoint = (args: string[], value: string) => run("claude", args, { env: { CLAUDE_CODE_ENTRYPOINT: value } }).entrypoint;
    expect(entrypoint([], "sdk-cli")).toBe("unset");
    expect(entrypoint([], "cli")).toBe("cli");
    expect(entrypoint(["-p", "hi"], "sdk-py")).toBe("sdk-py"); // the program that runs it names itself so
  }, 30_000);

  test("a mailbox that cannot be made does not stop the launch", () => {
    mkdirSync(join(home, "cue"), { recursive: true });
    writeFileSync(join(home, "cue", "msg"), "a file where the folder should be");
    expect(run("claude")).toEqual({ status: 3, box: "unset", entrypoint: "unset" });
  }, 30_000);
});
