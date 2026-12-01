import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import manifest from "../../package.json";
import hook from "./heavy-queue-guard.json";

// Locks the heavy-queue-guard PreToolUse:Bash hook: heavy builds/tests must go
// through `gx run-heavy --`; everything else (including grep/echo mentioning tsc)
// must pass untouched. exit 2 = blocked, exit 0 = allowed.

const SCRIPT = join(import.meta.dir, "heavy-queue-guard.sh");
const fixture = mkdtempSync(join(tmpdir(), "cue-heavy-guard-"));
const bin = join(fixture, "bin");
const noGxBin = join(fixture, "no-gx");
mkdirSync(bin);
mkdirSync(noGxBin);
for (const name of ["bash", "cat", "python3"]) {
  const executable = Bun.which(name);
  if (!executable) throw new Error(`Required test executable: ${name}`);
  symlinkSync(executable, join(noGxBin, name));
}
writeFileSync(
  join(bin, "gx"),
  [
    "#!/bin/bash",
    '[[ "$*" == "run-heavy --help" ]] || exit 99',
    'if [[ -n "${PROBE_LOG:-}" ]]; then printf "probe\\n" >> "$PROBE_LOG"; fi',
    'exit "${PROBE_STATUS:-0}"',
    "",
  ].join("\n"),
  { mode: 0o755 },
);
afterAll(() => rmSync(fixture, { recursive: true, force: true }));

function runHook(input: string, env: Record<string, string> = {}, args = [SCRIPT]) {
  const r = spawnSync("bash", args, {
    cwd: fixture,
    input,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${noGxBin}`,
      XDG_RUNTIME_DIR: fixture,
      GUARDEX_HEAVY_ACTIVE: "",
      GUARDEX_HEAVY_QUEUE: "",
      PROBE_LOG: "",
      PROBE_STATUS: "0",
      OSTYPE: "linux-gnu",
      ...env,
    },
  });
  return { code: r.status, err: r.stderr ?? "" };
}

function run(command: string, env: Record<string, string> = {}, cwd = fixture) {
  return runHook(JSON.stringify({ cwd, tool_name: "Bash", tool_input: { command } }), env);
}

describe("heavy-queue-guard", () => {
  const blocked = [
    "pnpm typecheck",
    "pnpm --filter api typecheck",
    "pnpm -r test",
    "pnpm --filter web exec vitest run src/x --maxWorkers=1",
    "cd api && npx tsc --noEmit",
    "npm run build",
    "npm test",
    "yarn build",
    "pnpm --filter web build > /tmp/b.log 2>&1; echo $?",
    "node_modules/.bin/vite build",
    "FOO=1 vitest run",
    "timeout 300 pnpm test",
    "npx jest --runInBand",
    "next build",
    "bun run typecheck",
    "gx run-heavy -- pnpm typecheck && pnpm build",
    "pnpm test; gx run-heavy -- pnpm typecheck",
    "echo 'gx run-heavy'; pnpm test",
    "echo '# no-heavy-queue' && pnpm test",
    "echo okay#no-heavy-queue; pnpm test",
    "echo okay \\# no-heavy-queue; pnpm test",
    "bun run build:bundle",
    "bun run test:critical:coverage",
    "pnpm build:production",
    "bash -lc 'pnpm test'",
    'bash -c "echo okay && pnpm test"',
    "bash -l -c 'pnpm test' arg0",
    "bash -c 'bash -c \"pnpm test\"'",
    "bash -c 'if'; pnpm test",
    "if pnpm test; then echo done; fi",
    'gx run-heavy -- echo "$(pnpm build)"',
    "cat <<'EOF'\n# no-heavy-queue\nEOF\npnpm test",
  ];
  for (const cmd of blocked) {
    test(`blocks: ${cmd}`, () => {
      const r = run(cmd);
      expect(r.code).toBe(2);
      expect(r.err).toContain("gx run-heavy -- <your heavy command>");
    });
  }

  const allowed = [
    "gx run-heavy -- pnpm --filter api typecheck",
    "gx run-heavy -- bash -c 'pnpm typecheck && pnpm build'",
    "grep -rn tsc package.json",
    "echo 'run pnpm test later'",
    "git commit -m 'fix vitest config'",
    "tsc --version",
    "vitest --help",
    "pnpm install --frozen-lockfile",
    "pnpm --filter api exec drizzle-kit generate",
    "vite",
    "pnpm dev",
    "ls node_modules/.bin/tsc",
    "pnpm typecheck # no-heavy-queue",
    "pnpm test # deliberate one-off: no-heavy-queue",
    "echo okay # note; pnpm test",
    "cat <<'EOF'\npnpm test\nEOF",
    "cat <<-'BUILD' <<\"TEST\"\n\tpnpm build\n\tBUILD\npnpm test\nTEST",
    "cat <<'END MARKER'\npnpm test\nEND MARKER",
    "cat <<\\EOF\npnpm build\nEOF",
    "cat <<< 'pnpm test'",
    "gx run-heavy -- bash -lc 'pnpm test'",
    "bash -c 'gx run-heavy -- pnpm test'",
    "bash -c 'pnpm test # no-heavy-queue'",
  ];
  for (const cmd of allowed) {
    test(`allows: ${cmd}`, () => {
      expect(run(cmd).code).toBe(0);
    });
  }

  test("fail-open when the queue is disabled or already active", () => {
    expect(run("pnpm test", { GUARDEX_HEAVY_QUEUE: "0" }).code).toBe(0);
    expect(run("pnpm test", { GUARDEX_HEAVY_ACTIVE: "1" }).code).toBe(0);
  });

  test("fail-open on a bad payload", () => {
    for (const payload of ["not json", "null", '{"tool_input":{"command":42}}']) {
      expect(runHook(payload)).toEqual({ code: 0, err: "" });
    }
  });

  test("fail-open without gx or on a non-Linux platform", () => {
    expect(run("pnpm test", { PATH: noGxBin }).code).toBe(0);
    const probeLog = join(fixture, "non-linux-probe");
    expect(run("pnpm test", { OSTYPE: "darwin", PROBE_LOG: probeLog }).code).toBe(0);
    expect(Bun.file(probeLog).size).toBe(0);
  });

  test("caches a successful capability check for one day", () => {
    const runtime = mkdtempSync(join(fixture, "cache-"));
    const probeLog = join(fixture, "success-probe");
    const env = { XDG_RUNTIME_DIR: runtime, PROBE_LOG: probeLog };
    expect(run("pnpm test", env).code).toBe(2);
    expect(run("pnpm test", env).code).toBe(2);
    expect(readFileSync(probeLog, "utf8")).toBe("probe\n");
    const entries = Array.from(new Bun.Glob("*").scanSync(runtime));
    expect(entries).toHaveLength(1);
    const yesterday = new Date(Date.now() - 86_401_000);
    utimesSync(join(runtime, entries[0]), yesterday, yesterday);
    expect(run("pnpm test", { ...env, PROBE_STATUS: "1" }).code).toBe(0);
    expect(readFileSync(probeLog, "utf8")).toBe("probe\nprobe\n");
  });

  test("fail-open and cache the result when gx lacks queue support", () => {
    const runtime = mkdtempSync(join(fixture, "cache-"));
    const probeLog = join(fixture, "failure-probe");
    const env = { XDG_RUNTIME_DIR: runtime, PROBE_LOG: probeLog, PROBE_STATUS: "1" };
    expect(run("pnpm test", env)).toEqual({ code: 0, err: "" });
    expect(run("pnpm test", env)).toEqual({ code: 0, err: "" });
    expect(readFileSync(probeLog, "utf8")).toBe("probe\n");
  });

  test("allows only matched scripts with their own queue wrapper", () => {
    const cwd = mkdtempSync(join(fixture, "project-"));
    writeFileSync(join(cwd, "package.json"), JSON.stringify({
      scripts: {
        "build:bundle": "node scripts/heavy-lock.mjs -- vite build",
        "test:critical:coverage": "echo starting && gx run-heavy -- vitest run",
        test: "echo 'gx run-heavy' && vitest run",
        typecheck: "tsc # gx run-heavy",
        build: "gx run-heavy -- vite build",
      },
    }));
    expect(run("bun run build:bundle", {}, cwd).code).toBe(0);
    expect(run("bun run test:critical:coverage", {}, cwd).code).toBe(0);
    expect(run("pnpm test", {}, cwd).code).toBe(2);
    expect(run("pnpm typecheck", {}, cwd).code).toBe(2);
    expect(run("bun run build", {}, cwd).code).toBe(0);
    expect(run("bun build src/index.ts", {}, cwd).code).toBe(2);
    expect(run("bun run build:bundle && pnpm test", {}, cwd).code).toBe(2);
    expect(run("pnpm --filter other build:bundle", {}, cwd).code).toBe(2);
  });

  test("keeps the command and unrelated statements out of stderr", () => {
    const r = run("DATABASE_URL=postgres://user:fake-secret@db pnpm test; echo unrelated-marker");
    expect(r.code).toBe(2);
    expect(r.err).toContain("gx run-heavy -- <your heavy command>");
    expect(r.err).not.toContain("fake-secret");
    expect(r.err).not.toContain("unrelated-marker");
  });

  test("runs from a Claude config path containing spaces", () => {
    const configDir = join(fixture, "config with spaces");
    const hooks = join(configDir, "hooks");
    mkdirSync(hooks, { recursive: true });
    copyFileSync(SCRIPT, join(hooks, "heavy-queue-guard.sh"));
    const command = hook.hooks.PreToolUse[0].hooks[0].command;
    const payload = JSON.stringify({ tool_input: { command: "pnpm test" } });
    const result = runHook(payload, { CLAUDE_CONFIG_DIR: configDir }, ["-c", command]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("gx run-heavy -- <your heavy command>");
  });

  test("allowlists both runtime assets in the npm package", () => {
    expect(manifest.files).toContain("resources/hooks/heavy-queue-guard.json");
    expect(manifest.files).toContain("resources/hooks/heavy-queue-guard.sh");
  });
});
