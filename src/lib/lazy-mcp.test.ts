import { afterAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { findPython, lazyMcpServers } from "./lazy-mcp.ts";

const ROOT = resolve(import.meta.dir, "../..");
const PYTHON = "/usr/bin/python3";
const dir = mkdtempSync(join(tmpdir(), "cue-lazy-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("lazyMcpServers", () => {
  const servers = {
    codegraph: { command: "codegraph", args: ["serve", "--mcp"], env: { A: "1" } },
    "context-mode": { command: "bun", args: ["x"] },
    context7: { type: "http", url: "https://example.com" } as never,
  };
  const wrap = (setting: string, platform = "linux", python: string | null = PYTHON) =>
    lazyMcpServers(servers, ROOT, { setting, platform, python });

  test("wraps only local servers from the list and keeps their environment", () => {
    const out = wrap("");
    expect(out.codegraph).toEqual({
      command: PYTHON, env: { A: "1" },
      args: ["-IS", join(ROOT, "bin/cue-mcp-lazy"), "--scope", ".codegraph", "--key", expect.stringMatching(/^[0-9a-f]{16}$/), "--", "codegraph", "serve", "--mcp"],
    });
    expect(out["context-mode"]).toBe(servers["context-mode"]);
    expect(out.context7).toBe(servers.context7);
  });

  test("can be turned off or given another list, and needs python", () => {
    for (const same of [wrap("0"), wrap("", "win32"), wrap("", "linux", null), wrap("", "darwin")]) expect(same).toBe(servers);
    expect(wrap("context-mode").codegraph).toBe(servers.codegraph);
    expect(wrap("context-mode")["context-mode"]!.command).toBe(PYTHON);
  });
});

test("findPython skips a Python that is too old for the proxy", () => {
  const old = join(dir, "python3");
  writeFileSync(old, "#!/bin/sh\nexit 1\n");
  chmodSync(old, 0o755);
  expect(findPython([old])).toBeNull();
  if (existsSync(PYTHON) && process.platform === "linux") expect(findPython([old, PYTHON])).toBe(PYTHON);
});

// A small MCP server that logs every start; `tools` and `crash` change its behaviour.
const SERVER = `
import json, os, sys
d = sys.argv[1]
open(d + "/starts", "a").write("x")
for line in sys.stdin:
    m = json.loads(line)
    if "id" not in m: continue
    if m["method"] == "initialize" and os.path.exists(d + "/mute"): continue
    if m["method"] == "subscriptions/listen":
        listen = m["id"]; open(d + "/listens", "a").write("x")
        print(json.dumps({"jsonrpc": "2.0", "method": "notifications/subscriptions/acknowledged", "params": {"notifications": m["params"]["notifications"], "_meta": {"io.modelcontextprotocol/subscriptionId": listen}}}), flush=True)
        continue
    if m["method"] == "initialize": r = {"protocolVersion": m["params"]["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": "fake"}}
    elif m["method"] == "server/discover": r = {"supportedVersions": ["2026-07-28"], "resultType": "complete"}
    elif m["method"] == "tools/list": r = {"tools": [{"name": open(d + "/tools").read()}]}
    elif m["params"]["name"] == "crash": sys.exit(1)
    elif m["params"]["name"] == "leave-child":
        import subprocess; subprocess.Popen(["sleep", "4"]); sys.exit(1)
    else: r = {"pid": os.getpid()}
    print(json.dumps({"jsonrpc": "2.0", "id": m["id"], "result": r}), flush=True)
if "listen" in globals(): print(json.dumps({"jsonrpc": "2.0", "id": listen, "result": {}}), flush=True)
`;

type Message = { id?: number; method?: string; result?: any; error?: { message: string } };

function session(home: string, idle = "600", command = [PYTHON, join(home, "server.py"), home]) {
  const child = spawn(PYTHON, ["-IS", join(ROOT, "bin/cue-mcp-lazy"), "--", ...command], {
    env: { ...process.env, XDG_CACHE_HOME: join(home, "cache"), CUE_LAZY_MCP_IDLE_SECONDS: idle, CUE_LAZY_MCP_START_SECONDS: "1" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise((done) => child.once("close", done));
  const notes: string[] = [];
  const waiting = new Map<number, (m: Message) => void>();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const m = JSON.parse(line) as Message;
    if (m.method) notes.push(m.method);
    else waiting.get(m.id!)?.(m);
  });
  let next = 0;
  const ask = (method: string, params: object = {}) => new Promise<Message>((done) => {
    const id = ++next;
    waiting.set(id, done);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  return {
    notes, ask,
    greet: async () => {
      const hello = await ask("initialize", { protocolVersion: "2025-06-18", capabilities: {} });
      child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      return [hello, await ask("tools/list")] as const;
    },
    call: (name: string) => ask("tools/call", { name }),
    close: () => { child.stdin.end(); return closed; },
  };
}

function fixture() {
  const home = mkdtempSync(join(dir, "s-"));
  writeFileSync(join(home, "server.py"), SERVER);
  writeFileSync(join(home, "tools"), "one");
  return { home, starts: () => (existsSync(join(home, "starts")) ? readFileSync(join(home, "starts"), "utf8").length : 0) };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (done: () => boolean) => { while (!done()) await Bun.sleep(20); };

describe.skipIf(!existsSync(PYTHON) || process.platform !== "linux")("cue-mcp-lazy", () => {
  test("answers from memory, starts the server on the first call only, and leaves nothing behind", async () => {
    const { home, starts } = fixture();
    const first = session(home);
    const learned = await first.greet();
    expect(learned[1].result.tools[0].name).toBe("one");
    await first.close();
    expect(starts()).toBe(1);

    const second = session(home);
    expect((await second.greet()).map((m) => m.result)).toEqual(learned.map((m) => m.result));
    expect((await second.ask("ping")).result).toEqual({});
    expect(starts()).toBe(1);
    const { pid } = (await second.call("work")).result;
    expect((await second.call("work")).result.pid).toBe(pid);
    expect(starts()).toBe(2);
    expect(second.notes).toEqual([]);
    await second.close();
    expect(alive(pid)).toBe(false);
  });

  test("tells the client when the remembered tools are out of date", async () => {
    const { home } = fixture();
    const first = session(home);
    await first.greet();
    await first.close();
    writeFileSync(join(home, "tools"), "two");
    const second = session(home);
    expect((await second.greet())[1].result.tools[0].name).toBe("one");
    await second.call("work");
    await until(() => second.notes.length > 0);
    expect(second.notes).toEqual(["notifications/tools/list_changed"]);
    expect((await second.ask("tools/list")).result.tools[0].name).toBe("two");
    await second.close();
  });

  test("an idle server is stopped and the next call starts a new one", async () => {
    const { home } = fixture();
    const s = session(home, "0.2");
    await s.greet();
    const { pid } = (await s.call("work")).result;
    await until(() => !alive(pid));
    expect((await s.call("work")).result.pid).not.toBe(pid);
    await s.close();
  });

  test("the newer protocol: a subscription keeps no server running, and every server gets it back", async () => {
    const { home, starts } = fixture();
    const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28" };
    const accepted = "notifications/subscriptions/acknowledged";
    const ended: string[] = [];
    const open = async (s: ReturnType<typeof session>) => {
      expect((await s.ask("server/discover", { _meta })).result.supportedVersions).toEqual(["2026-07-28"]);
      expect((await s.ask("tools/list", { _meta })).result.tools[0].name).toBe("one");
      void s.ask("subscriptions/listen", { _meta, notifications: { toolsListChanged: true } }).then(() => ended.push("x"));
      await until(() => s.notes.length > 0);
      expect(s.notes).toEqual([accepted]);
    };
    const first = session(home);
    await open(first);
    await first.close(); // its end is told to a client that is leaving
    ended.length = 0;

    const s = session(home, "0.2");
    await open(s);
    expect(starts()).toBe(1); // all from memory
    const work = async () => (await s.ask("tools/call", { _meta, name: "work" })).result.pid as number;
    const pid = await work();
    await until(() => !alive(pid));
    writeFileSync(join(home, "tools"), "two");
    expect(await work()).not.toBe(pid);
    await until(() => s.notes.length > 1);
    expect(s.notes).toEqual([accepted, "notifications/tools/list_changed"]);
    expect(readFileSync(join(home, "listens"), "utf8")).toBe("xxx");
    expect(ended).toEqual([]);
    await s.close();
  });

  test("a crash or a missing program is an error answer, not a hang", async () => { // waits for two timeouts
    const { home } = fixture();
    const s = session(home);
    await s.greet();
    expect((await s.call("crash")).error?.message).toContain("stopped before it answered");
    expect((await s.call("work")).result.pid).toBeGreaterThan(0);
    expect((await s.call("leave-child")).error?.message).toContain("stopped before it answered");
    await s.close();
    writeFileSync(join(home, "mute"), "");
    const mute = session(home);
    await mute.greet();
    const open = await Promise.all([mute.call("work"), mute.call("work")]);
    for (const answer of open) expect(answer.error?.message).toContain("stopped before it answered");
    await mute.close();
    const none = session(home, "600", [join(home, "missing")]);
    expect((await none.ask("initialize", { protocolVersion: "1" })).error?.message).toContain("could not be started");
    await none.close();
  }, 20_000);
});
