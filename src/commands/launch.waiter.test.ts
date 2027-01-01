/**
 * Runs fake agents through the built launcher under Node. While an agent runs, no Node of cue may wait for it, and all
 * that Node did during and after a session must still happen.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const root = join(import.meta.dir, "../..");
const node = (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, "node")).find((path) => existsSync(path));
const supported = process.platform === "linux" && existsSync("/usr/bin/perl") && node !== undefined &&
  spawnSync(node, ["-p", "typeof process.execve"], { encoding: "utf8" }).stdout.trim() === "function";
const python = ["/usr/bin/python3", "/usr/local/bin/python3"].find((path) => existsSync(path));
const ACCOUNT = "11111111-1111-4111-8111-111111111111";

let pkg: string;
let home: string;
let children: ChildProcess[];

beforeAll(() => {
  if (!supported) return;
  pkg = mkdtempSync(join(tmpdir(), "cue-waiter-pkg-"));
  mkdirSync(join(pkg, "bin"));
  copyFileSync(join(root, "bin", "cue.mjs"), join(pkg, "bin", "cue.mjs"));
  const built = spawnSync(process.execPath, ["build", join(root, "src/index.ts"), "--target=node", `--outfile=${join(pkg, "dist/cue.js")}`], { encoding: "utf8" });
  if (built.status !== 0) throw new Error(built.stderr);
});
afterAll(() => { if (pkg) rmSync(pkg, { recursive: true, force: true }); });

beforeEach(() => {
  children = [];
  home = mkdtempSync(join(tmpdir(), "cue-waiter-"));
  mkdirSync(join(home, "bin"));
  mkdirSync(join(home, "profiles", "fixture"), { recursive: true });
  writeFileSync(join(home, "profiles", "fixture", "profile.yaml"),
    "name: fixture\ndescription: Launch fixture\nagents: [claude-code, codex]\n");
  mkdirSync(join(home, "cue"));
  writeFileSync(join(home, "cue", ".telemetry-consent"), ""); // for the record of each start and end
  mkdirSync(join(home, ".claude"));
  writeFileSync(join(home, ".claude", ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: ACCOUNT } }));
  writeFileSync(join(home, ".claude", ".credentials.json"), login("old", Date.now() + 6 * 3600_000), { mode: 0o600 });
});
afterEach(() => {
  for (const child of children) child.kill("SIGKILL");
  rmSync(home, { recursive: true, force: true });
});

const login = (token: string, expiresAt: number) =>
  JSON.stringify({ claudeAiOauth: { accessToken: `a-${token}`, refreshToken: `r-${token}`, expiresAt } });
const sourceLogin = () => readFileSync(join(home, ".claude", ".credentials.json"), "utf8");
const events = () => readFileSync(join(home, "cue", "analytics.jsonl"), "utf8").trim().split("\n")
  .map((line) => JSON.parse(line).event as string);

const env = (extra: Record<string, string> = {}) => ({
  PATH: `${join(home, "bin")}:/usr/bin:/bin`, HOME: home, XDG_CONFIG_HOME: home, XDG_CACHE_HOME: join(home, "cache"),
  CUE_REPO_ROOT: root, CUE_PROFILES_DIR: join(home, "profiles"), CUE_BRIEF: "0", CUE_OFFLINE: "1", CUE_NO_STAR_PROMPT: "1",
  ...extra,
});
const command = (cue = join(pkg, "bin", "cue.mjs")) => [cue, "launch", "claude", "--cue-profile", "fixture"];

function agent(script: string): void {
  writeFileSync(join(home, "bin", "claude"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}
function launch(extra: Record<string, string> = {}) {
  return spawnSync(node!, command(), { encoding: "utf8", cwd: home, env: env(extra), timeout: 30_000 });
}
async function until<T>(what: string, probe: () => T | undefined | false, ms = 15_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) {
    try {
      const value = probe();
      if (value) return value;
    } catch { /* not there yet */ }
  }
  throw new Error(`timed out: ${what}`);
}
/** Start a session and wait until its agent runs and the launcher has handed over. */
async function start(script: string, cue?: string) {
  agent(`echo $$ > "$HOME/pid"\n${script}`);
  const child = spawn(node!, command(cue), { cwd: home, env: env(), stdio: "ignore" });
  children.push(child);
  const ended = new Promise<{ code: number | null; signal: string | null }>((done) =>
    child.on("exit", (code, signal) => done({ code, signal })));
  const pid = await until("agent", () => Number(readFileSync(join(home, "pid"), "utf8")));
  await until("hand-over", () => readFileSync(`/proc/${child.pid}/maps`, "utf8").includes("perl") && comm(child.pid!) === "cue-launch");
  return { pid, waiter: child.pid!, ended };
}
const comm = (pid: number) => readFileSync(`/proc/${pid}/comm`, "utf8").trim();
const parent = (pid: number) => Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.split(" ")[1]);
const alive = (pid: number) => existsSync(`/proc/${pid}/stat`);
const pss = (pid: number) => Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"))![1]);

describe.skipIf(!supported)("cue launch and its waiter", () => {
  test("no Node waits for the agent, and cue still recognises the launcher", async () => {
    const { pid, waiter, ended } = await start("exec /bin/sleep 60");
    expect(parent(pid)).toBe(waiter);
    for (let up = waiter; up > 1 && up !== process.pid; up = parent(up)) {
      expect(readFileSync(`/proc/${up}/maps`, "utf8")).not.toContain(node!);
    }
    expect(readFileSync(`/proc/${waiter}/cmdline`, "utf8").split("\0").slice(1, 4)).toEqual([join(pkg, "bin/cue.mjs"), "launch", "claude"]);
    expect(pss(waiter)).toBeLessThan(4096);
    // The variables of the waiter are none of the agent's.
    expect(readFileSync(`/proc/${pid}/environ`, "utf8")).not.toMatch(/CUE_LAUNCH_(WAIT|STATE|JOB)|PERL_BADLANG|CUE_NO_UPDATE_CHECK/);
    process.kill(pid, "SIGKILL");
    expect(await ended).toEqual({ code: 137, signal: null });
    expect(events()).toEqual(["start", "end"]);
  }, 40_000);

  test("hands on the exit code, also of an agent that ends at once or to a signal", () => {
    for (const [script, status, signal] of [
      ["exit 0", 0, null], ["exit 7", 7, null], ["kill -TERM $$", 143, null], ["kill -INT $$", null, "SIGINT"],
    ] as const) {
      agent(script);
      const result = launch();
      expect([script, result.status, result.signal]).toEqual([script, status, signal]);
      expect(result.stderr).not.toMatch(/perl|Experimental/i);
    }
    expect(events()).toEqual(Array(4).fill(["start", "end"]).flat());
  }, 60_000);

  test("a missing agent is still 127, and CUE_LAUNCH_WAITER=0 and the bypass still run it", async () => {
    expect(launch().status).toBe(127);
    writeFileSync(join(home, "bin", "claude"), "#!/no/such/interpreter\n", { mode: 0o755 });
    expect(launch().status).toBe(127);
    agent('cat /proc/$PPID/maps > "$HOME/parent"; exit 6');
    expect(launch({ CUE_LAUNCH_WAITER: "0" }).status).toBe(6);
    expect(readFileSync(join(home, "parent"), "utf8")).toContain(node!);
    agent("kill -KILL $$");
    expect(launch({ CUE_LAUNCH_WAITER: "0" }).status).toBe(137);
    agent("exit 6");
    expect(launch({ CUE_BYPASS: "1" }).status).toBe(6);
  }, 60_000);

  for (const signal of ["SIGHUP", "SIGTERM"] as const) {
    test(`${signal} to the waiter ends the agent and still brings the login home`, async () => {
      const { pid, waiter, ended } = await start("exec /bin/sleep 60");
      const fresh = login("fresh", Date.now() + 9 * 3600_000);
      writeFileSync(join(home, "cue/runtime/fixture/claude/.credentials.json"), fresh, { mode: 0o600 });
      process.kill(waiter, signal);
      expect((await ended).code).toBe(signal === "SIGHUP" ? 129 : 143);
      expect(alive(pid)).toBe(false);
      expect(sourceLogin()).toContain("r-fresh");
      expect(events()).toEqual(["start", "end"]);
    }, 40_000);
  }

  test("INT to the launcher alone, away from a terminal, reaches the agent", async () => {
    const { waiter, ended, pid } = await start(`trap 'exit 9' INT; while :; do /bin/sleep 0.1; done`);
    await Bun.sleep(300);
    process.kill(waiter, "SIGINT");
    expect((await ended).code).toBe(9);
    expect(alive(pid)).toBe(false);
  }, 30_000);

  test("a login that cannot be written at the end is tried again, and the end is on record once", async () => {
    const { ended } = await start('while [ ! -e "$HOME/go" ]; do /bin/sleep 0.1; done');
    writeFileSync(join(home, "cue/runtime/fixture/claude/.credentials.json"), login("fresh", Date.now() + 9 * 3600_000), { mode: 0o600 });
    chmodSync(join(home, ".claude"), 0o500);
    try {
      writeFileSync(join(home, "go"), "");
      await Bun.sleep(2500);
    } finally {
      chmodSync(join(home, ".claude"), 0o700);
    }
    expect((await ended).code).toBe(0);
    expect(sourceLogin()).toContain("r-fresh");
    expect(events()).toEqual(["start", "end"]);
  }, 60_000);

  test("with an environment too large to hand over, Node waits itself", () => {
    agent("exit 6");
    const large = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`LARGE_${i}`, "x".repeat(95_000)]));
    expect(launch(large).status).toBe(6);
    expect(events()).toEqual(["start", "end"]);
    agent(`/bin/readlink /proc/$PPID/exe > "$HOME/parent"`);
    expect(launch(large).status).toBe(0);
    expect(readFileSync(join(home, "parent"), "utf8")).not.toContain("perl");
  }, 40_000);

  test("a clean-up that fails while cue is being updated is done again", async () => {
    const { ended } = await start('while [ ! -e "$HOME/go" ]; do /bin/sleep 0.1; done; exit 5');
    const fresh = login("fresh", Date.now() + 9 * 3600_000);
    const bundle = join(pkg, "dist", "cue.js");
    renameSync(bundle, `${bundle}.away`);
    try {
      writeFileSync(join(home, "cue/runtime/fixture/claude/.credentials.json"), fresh, { mode: 0o600 });
      writeFileSync(join(home, "go"), "");
      await Bun.sleep(2500);
      expect(sourceLogin()).not.toContain("r-fresh");
    } finally {
      renameSync(`${bundle}.away`, bundle);
    }
    expect((await ended).code).toBe(5);
    expect(sourceLogin()).toContain("r-fresh");
    expect(events()).toEqual(["start", "end"]);
  }, 60_000);

  test("an agent that outlives HUP and TERM gets each one, and nothing is cleaned up under it", async () => {
    const { pid, waiter, ended } = await start(`trap 'echo HUP >> "$HOME/got"' HUP
trap 'echo TERM >> "$HOME/got"' TERM
while [ ! -f "$HOME/go" ]; do /bin/sleep 0.1; done
exit 5`);
    const got = () => readFileSync(join(home, "got"), "utf8").trim().split("\n");
    const first = Date.now();
    for (const [count, signal] of (["SIGTERM", "SIGTERM", "SIGHUP", "SIGHUP", "SIGTERM"] as const).entries()) {
      process.kill(waiter, signal);
      await until(`${signal} ${count + 1}`, () => got().length === count + 1);
    }
    expect(got()).toEqual(["TERM", "TERM", "HUP", "HUP", "TERM"]);
    await Bun.sleep(Math.max(0, first + 15_000 - Date.now()));
    expect([alive(pid), alive(waiter), events()]).toEqual([true, true, ["start"]]);
    writeFileSync(join(home, "go"), "");
    expect(await ended).toEqual({ code: 5, signal: null });
    expect(events()).toEqual(["start", "end"]);
  }, 60_000);

  /** Run one job as the waiter does, with a state of our choice. */
  function job(kind: string, state: unknown, extra: Record<string, string> = {}) {
    return spawnSync(node!, command(), { encoding: "utf8", cwd: home, timeout: 30_000,
      env: env({ CUE_LAUNCH_JOB: kind, CUE_LAUNCH_STATE: typeof state === "string" ? state : JSON.stringify(state), ...extra }) });
  }
  const box = (id: string, launcher: number) => {
    const dir = join(home, "cue/msg", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "agent.json"), JSON.stringify({ child: 1, launcher }));
    return dir;
  };
  const SESSION = { agentKind: "claude-code", profileName: "fixture", startTs: new Date().toISOString(), cwd: "/", runtimeKey: "fixture" };

  test("the job at the end touches only what the launcher itself would", () => {
    const runtime = join(home, "cue/runtime/fixture/claude");
    const victim = join(home, "victim");
    const foreign = join(home, "foreign");
    for (const dir of [runtime, victim, foreign]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(victim, "keep"), "");
    for (const dir of [runtime, foreign]) writeFileSync(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: ACCOUNT } }));
    writeFileSync(join(runtime, ".credentials.json"), login("fresh", Date.now() + 9 * 3600_000), { mode: 0o600 });
    const mine = box("22222222-2222-4222-8222-222222222222", process.pid);
    const other = box("33333333-3333-4333-8333-333333333333", 1);

    for (const mailboxId of ["../../victim", victim, "", "..", 7, "33333333-3333-4333-8333-333333333333"]) {
      expect(job("end", { ...SESSION, mailboxId, mailboxDir: victim, credentialsSource: foreign }).status).toBe(0);
    }
    expect([existsSync(join(victim, "keep")), existsSync(other), existsSync(mine)]).toEqual([true, true, true]);
    expect(existsSync(join(foreign, ".credentials.json"))).toBe(false);

    // A runtime elsewhere, by its folder or by a key that leads out of the tree, is not the source of a login.
    writeFileSync(join(foreign, ".credentials.json"), login("planted", Date.now() + 20 * 3600_000), { mode: 0o600 });
    mkdirSync(join(home, "foreign/claude"));
    for (const name of [".claude.json", ".credentials.json"]) copyFileSync(join(foreign, name), join(foreign, "claude", name));
    for (const runtimeKey of ["../../foreign", "fixture", "", "..", 7]) {
      expect(job("end", { ...SESSION, runtimeKey, runtimeDir: foreign, credentialsSource: join(home, ".claude") }).status).toBe(0);
    }
    expect(sourceLogin()).toContain("r-fresh");
    for (const state of ["null", "{", "{}"]) expect(job("end", state).status).toBe(1);

    // What is the launcher's own still happens.
    expect(job("end", { ...SESSION, mailboxId: "22222222-2222-4222-8222-222222222222", credentialsSource: foreign }, { CLAUDE_CONFIG_DIR: foreign }).status).toBe(0);
    expect(existsSync(mine)).toBe(false);
    writeFileSync(join(foreign, ".credentials.json"), login("older", 1), { mode: 0o600 });
    job("end", { ...SESSION, credentialsSource: foreign }, { CLAUDE_CONFIG_DIR: foreign });
    expect(readFileSync(join(foreign, ".credentials.json"), "utf8")).toContain("r-fresh");
  }, 90_000);

  test("the agent never gets a job or a state left in the environment", () => {
    agent('env > "$HOME/env"; exit 4');
    for (const name of ["CUE_LAUNCH_JOB", "CUE_LAUNCH_STATE"]) {
      for (const extra of [{}, { CUE_BYPASS: "1" }]) {
        expect(launch({ [name]: "end", ...extra }).status).toBe(4);
        expect(readFileSync(join(home, "env"), "utf8")).not.toMatch(/CUE_LAUNCH_(JOB|STATE)/);
      }
    }
  }, 60_000);

  test("a login job that failed is run again, later each time, until it succeeds", async () => {
    const real = join(pkg, "bin", "cue.mjs");
    const shim = join(pkg, "bin", "failing.mjs");
    // The files stay as they are: only the memory of the failure can bring the next try.
    writeFileSync(shim, `import { appendFileSync, existsSync } from "node:fs";
const home = process.env.HOME;
if (process.env.CUE_LAUNCH_JOB === "reconcile") {
  appendFileSync(home + "/tries", Date.now() + "\\n");
  if (existsSync(home + "/fail")) process.exit(1);
}
await import(${JSON.stringify(real)});
`);
    writeFileSync(join(home, "fail"), "");
    const { pid, ended } = await start("exec /bin/sleep 90", shim);
    const tries = () => readFileSync(join(home, "tries"), "utf8").trim().split("\n").map(Number);
    await until("first try", () => tries().length === 1);
    writeFileSync(join(home, "cue/runtime/fixture/claude/.credentials.json"), login("renewed", Date.now() + 9 * 3600_000), { mode: 0o600 });
    await until("third try", () => tries().length === 3, 30_000);
    expect(sourceLogin()).not.toContain("r-renewed");
    rmSync(join(home, "fail"));
    await until("publish", () => sourceLogin().includes("r-renewed"), 40_000);
    const [a, b, c, d] = tries() as [number, number, number, number];
    expect(b - a).toBeGreaterThan(4_000);
    expect(c - b).toBeGreaterThan(9_000);
    expect(d - c).toBeGreaterThan(19_000);
    process.kill(pid, "SIGTERM");
    expect((await ended).code).toBe(143);
  }, 90_000);

  test("the login job says when a login could not be written", () => {
    const runtime = join(home, "cue/runtime/fixture/claude");
    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(runtime, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: ACCOUNT } }));
    writeFileSync(join(runtime, ".credentials.json"), login("fresh", Date.now() + 9 * 3600_000), { mode: 0o600 });
    rmSync(join(home, ".claude", ".credentials.json"));
    mkdirSync(join(home, ".claude", ".credentials.json")); // nothing can be renamed onto a folder
    expect(job("reconcile", SESSION).status).toBe(1);
    rmSync(join(home, ".claude", ".credentials.json"), { recursive: true });
    expect(job("reconcile", SESSION).status).toBe(0);
    expect(sourceLogin()).toContain("r-fresh");
    expect(readdirSync(join(home, ".claude")).filter((name) => name.includes(".cue-"))).toEqual([]);
  }, 60_000);

  test("a login renewed during the session reaches its account while the agent runs, and the other way round", async () => {
    const { pid, ended } = await start("exec /bin/sleep 60");
    const mine = join(home, "cue/runtime/fixture/claude/.credentials.json");
    await Bun.sleep(8_000); // past the pass every session makes at its start
    writeFileSync(mine, login("renewed", Date.now() + 9 * 3600_000), { mode: 0o600 });
    await until("publish", () => sourceLogin().includes("r-renewed"));
    await Bun.sleep(1_000);
    writeFileSync(join(home, ".claude", ".credentials.json"), login("other", Date.now() + 12 * 3600_000), { mode: 0o600 });
    await until("adopt", () => readFileSync(mine, "utf8").includes("r-other"));
    expect(alive(pid)).toBe(true);
    process.kill(pid, "SIGTERM");
    expect((await ended).code).toBe(143);
    expect(readdirSync(join(home, ".claude")).filter((name) => name.includes(".cue-") || name.includes("tmp"))).toEqual([]);
  }, 60_000);

  test.skipIf(!python)("in a terminal: Ctrl-C reaches the agent, the mode it set is undone, its mailbox goes", () => {
    agent(`echo "$CUE_MSG_BOX" > "$HOME/box"
trap 'echo GOT-INT' INT
echo READY
while [ ! -f "$HOME/go" ]; do /bin/sleep 0.1; done
stty raw -echo
kill -KILL $$`);
    const script = `
import json, os, pty, select, signal, sys, termios, time
home, argv = sys.argv[1], sys.argv[2:]
pid, tty = pty.fork()
if pid == 0: os.execv(argv[0], argv)
before = termios.tcgetattr(tty)
out = b""
def wait(text):
    global out
    end = time.time() + 15
    while text not in out:
        if time.time() > end: sys.exit("no %r in %r" % (text, out))
        if select.select([tty], [], [], 0.1)[0]: out += os.read(tty, 4096)
wait(b"READY"); time.sleep(0.5)
os.write(tty, b"\\x03"); wait(b"GOT-INT")
os.kill(pid, 0)
signal.alarm(20)
box = open(home + "/box").read().strip()
had = json.load(open(box + "/agent.json"))
open(home + "/go", "w").close()
try:
    while True: out += os.read(tty, 4096)
except OSError: pass
status = os.waitpid(pid, 0)[1]
after = termios.tcgetattr(tty)
print(json.dumps({"status": status >> 8, "signal": status & 127, "same": before == after, "launcher": had["launcher"] == pid, "box": os.path.exists(box)}))
`;
    const result = spawnSync(python!, ["-c", script, home, node!, ...command()], { encoding: "utf8", cwd: home, env: env({ TERM: "xterm" }), timeout: 50_000 });
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({ status: 137, signal: 0, same: true, launcher: true, box: false });
  }, 60_000);

  for (const how of ["lives", "killed", "told"]) test.skipIf(!python)({
    lives: "advice that the picker still fetches is saved before Node goes",
    killed: "an agent killed while the picker still fetches advice gives 128 plus the signal",
    told: "TERM to the launcher reaches the agent while the picker still fetches advice",
  }[how]!, async () => {
    const dies = how !== "lives";
    // Two profiles and no pin: the picker opens. Codex gives the advice, slower than the session starts.
    mkdirSync(join(home, "profiles", "core"));
    writeFileSync(join(home, "profiles", "core", "profile.yaml"), "name: core\ndescription: Other\nagents: [claude-code, codex]\n");
    agent(`case "$*" in *-p*|*--print*) /bin/sleep 4; echo asked >> "$HOME/asked"; exit 0;; esac
echo $$ > "$HOME/pid"; ${how === "killed" ? "kill -KILL $$" : "exec /bin/sleep 60"}`);
    const script = `
import os, pty, select, sys, time
home, argv = sys.argv[1], sys.argv[2:]
pid, tty = pty.fork()
if pid == 0: os.execv(argv[0], argv)
end = time.time() + 40
last = 0; out = b""; told = ${how === "told" ? "False" : "True"}
while time.time() < end:
    if select.select([tty], [], [], 0.1)[0]:
        try: out += os.read(tty, 65536)
        except OSError: break
    if not os.path.exists(home + "/pid") and time.time() - last > 1:
        last = time.time(); os.write(tty, b"\\r")
    if not told and os.path.exists(home + "/pid") and os.path.getsize(home + "/pid"):
        time.sleep(0.5); told = True; os.kill(pid, 15)
    if os.path.exists(home + "/pid") and not ${dies ? "True" : "False"}:
        early = "perl" in open("/proc/%d/maps" % pid).read()
        asked = os.path.exists(home + "/asked")
        if early:
            print("handed over, asked=%s" % asked); break
if not os.path.exists(home + "/pid"): sys.exit(repr(out[-420:]))
${dies
  ? `print("code=%d, asked first=%s" % (os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1]), os.path.getmtime(home + "/asked") < os.path.getmtime(home + "/pid") if os.path.exists(home + "/asked") else False))`
  : `os.kill(int(open(home + "/pid").read()), 9)`}
`;
    const result = spawnSync(python!, ["-c", script, home, node!, join(pkg, "bin/cue.mjs"), "launch", "claude"],
      { encoding: "utf8", cwd: home, env: env({ TERM: "xterm" }), timeout: 50_000 });
    if (how === "told") expect(alive(Number(readFileSync(join(home, "pid"), "utf8")))).toBe(false);
    expect(result.stdout + result.stderr).toBe(dies ? `code=${how === "told" ? 143 : 137}, asked first=False\n` : "handed over, asked=True\n");
  }, 60_000);
});
