import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, symlinkSync, writeFileSync, chmodSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { findMissingExecutable, probeServer, readProcMem, sumProcTreeMem, __testSetProcRoot } from "./mcp-probe";

const tmp = mkdtempSync(join(tmpdir(), "mcp-probe-"));
const STDIO_ROUNDTRIP_SUPPORTED = spawnSync(
  process.execPath,
  ["-e", "process.stdin.on('data', c => process.stdout.write(c))"],
  { input: "ping", encoding: "utf8", timeout: 2000 },
).stdout === "ping";
const INTERACTIVE_CHILD_SUPPORTED = STDIO_ROUNDTRIP_SUPPORTED && process.env.CODEX_SANDBOX_NETWORK_DISABLED !== "1";

/** mkdir -p the parent of `file`, then hand `file` back. */
function ensureDir(file: string): string {
  require("node:fs").mkdirSync(join(file, ".."), { recursive: true });
  return file;
}

describe("findMissingExecutable", () => {
  test("catches a dangling symlink hidden inside a bash -lc wrapper", () => {
    const dangling = join(tmp, "venv", "bin", "python");
    symlinkSync("/nonexistent/cpython-3.14/bin/python3.14", ensureDir(dangling));

    expect(
      findMissingExecutable({
        command: "bash",
        args: ["-lc", `cd /srv && export FOO=1; exec ${dangling} -m secret_mcp`],
      }),
    ).toBe(dangling);
  });

  test("passes a wrapper whose interpreter exists", () => {
    const real = join(tmp, "real", "bin", "python");
    writeFileSync(ensureDir(real), "#!/bin/sh\n");
    chmodSync(real, 0o755);

    expect(
      findMissingExecutable({ command: "bash", args: ["-lc", `exec ${real} -m thing`] }),
    ).toBeNull();
  });

  test("reports an absolute command that does not exist", () => {
    expect(findMissingExecutable({ command: "/opt/gone/server", args: [] })).toBe("/opt/gone/server");
  });

  test("leaves PATH-resolved commands to the spawn", () => {
    expect(findMissingExecutable({ command: "npx", args: ["-y", "some-mcp"] })).toBeNull();
  });
});

describe("probeServer", () => {
  test.skipIf(!INTERACTIVE_CHILD_SUPPORTED)("reports up with a tool count when the server completes the handshake", async () => {
    const server = join(tmp, "fake-mcp.mjs");
    writeFileSync(
      server,
      `
let buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  const lines = buf.split("\\n"); buf = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "a" }, { name: "b" }] },
      }) + "\\n");
    }
  }
});
`,
    );

    const result = await probeServer("fake", { command: process.execPath, args: [server] }, 5000);
    expect(result.status).toBe("up");
    expect(result.tools).toBe(2);
    // health-style probe: no memory sample, no 1.5 s wait
    expect(result.memory).toBeUndefined();
    expect(result.latency_ms!).toBeLessThan(1400);

    const measured = await probeServer("fake", { command: process.execPath, args: [server] }, 5000, { sampleMemory: true });
    expect(measured.status).toBe("up");
    if (process.platform === "linux") {
      expect(measured.memory?.processes).toBeGreaterThanOrEqual(1);
      expect(measured.memory!.rssBytes).toBeGreaterThan(0);
    }
    // latency stops at the tools/list answer, not after the sample wait
    expect(measured.latency_ms!).toBeLessThan(1400);
  });

  test("reports down when the process dies immediately", async () => {
    const result = await probeServer(
      "dead",
      { command: process.execPath, args: ["-e", "process.exit(1)"] },
      5000,
    );
    expect(result.status).toBe("down");
    expect(result.reason).toContain("exited with code 1");
  });

  test("reports down, naming the missing interpreter, rather than a bare timeout", async () => {
    const gone = join(tmp, "also-gone", "bin", "python");
    symlinkSync("/nonexistent/python3.14", ensureDir(gone));

    const result = await probeServer(
      "broken",
      { command: "bash", args: ["-lc", `exec ${gone} -m x`] },
      5000,
    );
    expect(result.status).toBe("down");
    expect(result.reason).toContain(gone);
  });

  test("reports unknown when the MCP has no command", async () => {
    const result = await probeServer("nocmd", { args: [] }, 1000);
    expect(result.status).toBe("unknown");
  });
});

// ---------------------------------------------------------------------------
// /proc memory helpers (Linux-only, tested with a fake /proc tree)
// ---------------------------------------------------------------------------

describe("readProcMem / sumProcTreeMem (fake /proc)", () => {
  const fakeProc = join(tmpdir(), `cue-fake-proc-${Date.now()}`);

  beforeEach(() => {
    rmSync(fakeProc, { recursive: true, force: true });
    __testSetProcRoot(fakeProc);
  });

  afterEach(() => {
    rmSync(fakeProc, { recursive: true, force: true });
    __testSetProcRoot("/proc");
  });

  test("readProcMem parses smaps_rollup Pss and Rss", () => {
    const pid = 999999;
    const dir = join(fakeProc, String(pid));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "smaps_rollup"), "Pss: 1234 kB\nRss: 5678 kB\n", "utf8");

    const mem = readProcMem(pid);
    expect(mem).not.toBeNull();
    expect(mem!.pss).toBe(1234 * 1024);
    expect(mem!.rss).toBe(5678 * 1024);
  });

  test("readProcMem falls back to VmRSS from status", () => {
    const pid = 999998;
    const dir = join(fakeProc, String(pid));
    mkdirSync(dir, { recursive: true });
    // No smaps_rollup — should fall back
    writeFileSync(join(dir, "status"), "VmRSS:\t  9999 kB\n", "utf8");

    const mem = readProcMem(pid);
    expect(mem).not.toBeNull();
    expect(mem!.pss).toBe(0);
    expect(mem!.rss).toBe(9999 * 1024);
  });

  test("readProcMem returns null for missing pid", () => {
    const mem = readProcMem(999997);
    expect(mem).toBeNull();
  });

  test("sumProcTreeMem walks children via ppid in stat", () => {
    const rootPid = 999990;
    const child1 = 999991;
    const child2 = 999992;
    const grandchild = 999993;

    for (const pid of [rootPid, child1, child2, grandchild]) {
      const dir = join(fakeProc, String(pid));
      mkdirSync(dir, { recursive: true });
      // smaps_rollup with 1000 kB PSS each
      writeFileSync(join(dir, "smaps_rollup"), "Pss: 1000 kB\nRss: 2000 kB\n", "utf8");
    }
    // stat files: pid (comm) state ppid ...
    // root: ppid=1 (init)
    writeFileSync(join(fakeProc, String(rootPid), "stat"), `${rootPid} (root) S 1 0 0 0`, "utf8");
    // child1, child2: ppid=root
    writeFileSync(join(fakeProc, String(child1), "stat"), `${child1} (child1) S ${rootPid} 0 0 0`, "utf8");
    writeFileSync(join(fakeProc, String(child2), "stat"), `${child2} (child2) S ${rootPid} 0 0 0`, "utf8");
    // grandchild: ppid=child1
    writeFileSync(join(fakeProc, String(grandchild), "stat"), `${grandchild} (grandchild) S ${child1} 0 0 0`, "utf8");

    const mem = sumProcTreeMem(rootPid);
    expect(mem).not.toBeNull();
    expect(mem!.processes).toBe(4);
    expect(mem!.pssBytes).toBe(4 * 1000 * 1024);
    expect(mem!.rssBytes).toBe(4 * 2000 * 1024);
  });
});
