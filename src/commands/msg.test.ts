/** `cue msg` as a process, the way another program calls it. What the mailbox does is tested in src/lib/msg.test.ts. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type Mailbox, openMailbox } from "../lib/msg";

const CUE = join(import.meta.dir, "../index.ts");
const MESSAGE = "11111111-1111-4111-8111-111111111111";
let home: string;
let box: Mailbox;
let to: string;
let saved: string | undefined;

beforeEach(() => {
  saved = process.env.XDG_CONFIG_HOME;
  home = mkdtempSync(join(tmpdir(), "cue-msg-command-"));
  process.env.XDG_CONFIG_HOME = home;
  box = openMailbox("fixture", "/work")!;
  box.started(process.pid);
  writeFileSync(join(box.dir, "waiter"), "1"); // as if its hook had run
  to = basename(box.dir);
});

afterEach(() => {
  if (saved === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = saved;
  rmSync(home, { recursive: true, force: true });
});

function msg(args: string[], input = "") {
  const { CUE_MSG_BOX: _box, ...env } = process.env;
  const result = spawnSync(process.execPath, [CUE, "msg", ...args], { encoding: "utf8", input, env, timeout: 20_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}
const json = (args: string[], input?: string) => {
  const { status, stdout } = msg([...args, "--json"], input);
  expect(stdout.trim().split("\n")).toHaveLength(1);
  return { status, ...JSON.parse(stdout) };
};
const waitingText = () => readdirSync(join(box.dir, "new")).map((name) => readFileSync(join(box.dir, "new", name), "utf8")).join();

describe.skipIf(process.platform === "win32")("cue msg", () => {
  test("list, send, status and cancel answer in the agreed JSON", () => {
    const { agents } = JSON.parse(msg(["list", "--json"]).stdout);
    expect(agents).toEqual([
      { id: to, pid: process.pid, agent: "claude-code", profile: "fixture", cwd: "/work", since: agents[0].since },
    ]);
    const sent = msg(["send", "--to", to, "--from", "desktop assistant", "--id", MESSAGE, "--json", "hello"]);
    expect(sent).toEqual({ status: 0, stderr: "", stdout: `{"id":"${MESSAGE}","to":"${to}","state":"waiting"}\n` });
    expect(waitingText()).toContain('"desktop assistant"');
    expect(json(["send", "--to", to, "--id", MESSAGE, "hello"])).toEqual({ status: 0, id: MESSAGE, to, state: "waiting" });
    expect(readdirSync(join(box.dir, "new"))).toHaveLength(1);
    expect(json(["status", MESSAGE, "--wait", "0.1"])).toEqual({ status: 0, id: MESSAGE, to, state: "waiting" });
    expect(json(["cancel", MESSAGE])).toEqual({ status: 0, id: MESSAGE, to, state: "cancelled" });
    expect(json(["status", MESSAGE])).toEqual({ status: 0, id: MESSAGE, to, state: "cancelled" });
  });

  test("the text comes from the argument, from behind --, or from stdin", () => {
    expect(json(["send", "--pid", String(process.pid)], "from stdin\n")).toMatchObject({ status: 0, to, state: "waiting" });
    expect(waitingText()).toContain("\n  from stdin");
    expect(msg(["send", "--to", to, "--", "--json"]).stdout).toContain("waiting: the session takes it when it can");
    expect(waitingText()).toContain("\n  --json");
    expect(json(["send", "--to", to], "x".repeat(200_000)).error.code).toBe("MSG_TOO_LONG");
  });

  test("a refusal has a code and exit 1", () => {
    for (const args of [
      [], ["nothing"], ["list", "x"], ["send", "text"], ["send", "--to", to, "--pid", "1", "text"], ["send", "--to", to],
      ["send", "--to", to, "two", "texts"], ["send", "--to", to, "--what", "x", "text"], ["send", "--to", to, "--to", to, "text"],
      ["send", "--pid", "1x", "text"], ["send", "--to", to, "--wait", "61", "text"], ["send", "--to", to, "--wait", "-1", "text"],
      ["send", "--to", to, "--id", "7", "text"], ["status"], ["status", "7"], ["cancel", MESSAGE, "--wait", "1"], ["send", "--to"],
    ]) {
      expect([args, json(args)]).toEqual([args, { status: 1, error: { code: "MSG_INVALID_INPUT", message: expect.any(String) } }]);
    }
    expect(json(["send", "--to", MESSAGE, "text"])).toMatchObject({ status: 1, error: { code: "MSG_NO_AGENT" } });
    expect(json(["cancel", MESSAGE])).toMatchObject({ status: 1, error: { code: "MSG_NOT_FOUND" } });
    const plain = msg(["status", MESSAGE]);
    expect(plain.status).toBe(1);
    expect(plain.stdout).toBe("");
    expect(plain.stderr).toStartWith("cue msg: No running session knows that message.");
    expect(readdirSync(join(box.dir, "new"))).toEqual([]);
  }, 30_000);

  test("--help tells the usage", () => {
    for (const args of [["--help"], ["send", "--help"]]) {
      const { status, stdout } = msg(args);
      expect(status).toBe(0);
      expect(stdout).toContain("cue msg send (--to <session id> | --pid <pid>)");
    }
  });
});
