import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

// Locks the heavy-queue-guard PreToolUse:Bash hook: heavy builds/tests must go
// through `gx run-heavy --`; everything else (including grep/echo mentioning tsc)
// must pass untouched. exit 2 = blocked, exit 0 = allowed.

const SCRIPT = join(import.meta.dir, "heavy-queue-guard.sh");

function run(command: string, env: Record<string, string> = {}): { code: number | null; err: string } {
  const r = spawnSync("bash", [SCRIPT], {
    input: JSON.stringify({ tool_name: "Bash", tool_input: { command } }),
    encoding: "utf8",
    env: { ...process.env, CUE_HEAVY_GUARD_FORCE: "1", GUARDEX_HEAVY_ACTIVE: "", GUARDEX_HEAVY_QUEUE: "", ...env },
  });
  return { code: r.status, err: r.stderr ?? "" };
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
  ];
  for (const cmd of blocked) {
    test(`blocks: ${cmd}`, () => {
      const r = run(cmd);
      expect(r.code).toBe(2);
      expect(r.err).toContain("gx run-heavy --");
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
  ];
  for (const cmd of allowed) {
    test(`allows: ${cmd}`, () => {
      expect(run(cmd).code).toBe(0);
    });
  }

  test("a here-document's body is text, not a command", () => {
    expect(run("cat > /tmp/brief.md <<'E'\nRun `pnpm --filter api typecheck` on the server.\npnpm test\nE\nls /tmp").code).toBe(0);
    expect(run("node tool.mjs <<EOF\nvitest run\nEOF").code).toBe(0);
    // what follows the here-document still counts
    expect(run("cat > /tmp/a <<'E'\nhello\nE\npnpm test").code).toBe(2);
    expect(run("cat <<'E' > /tmp/a && pnpm build\nhello\nE").code).toBe(2);
    // a shell runs its here-document
    expect(run("bash <<'E'\npnpm test\nE").code).toBe(2);
    expect(run("ssh host sh <<EOF\nnpx tsc --noEmit\nEOF").code).toBe(2);
  });

  test("what only looks like a here-document hides nothing", () => {
    const still = [
      'grep y <<<"yes"\npnpm test',
      "read x <<<hello\npnpm test",
      'git commit -m "handle <<EOF bodies"\npnpm test',
      "echo 'a << b'\npnpm test",
      "# write it with <<EOF\npnpm test",
      "echo $((1<<n))\npnpm test",
      "cat > f <<END-OF\nhi\nEND-OF\npnpm test",
      "cat > f <<EOF\nhi\npnpm test",
      "cat <<'E' | bash\npnpm test\nE",
      "cat <<'E' | ssh host bash -s\npnpm test\nE",
      "bash -s \\\n  <<'E'\npnpm test\nE",
      "cat > f <<EOF\n$(pnpm test)\nEOF",
      "sudo -i <<'E'\npnpm test\nE",
      "$SHELL <<'E'\npnpm test\nE",
    ];
    for (const cmd of still) expect([cmd, run(cmd).code]).toEqual([cmd, 2]);
    expect(run("cat > f <<'END-OF'\npnpm test\nEND-OF\nls").code).toBe(0);
    expect(run("cat > f <<\\EOF\npnpm test\nEOF").code).toBe(0);
    expect(run("cat > f <<EOF\nplain text: pnpm test\nEOF").code).toBe(0);
  });

  test("fail-open when the queue is disabled or already active", () => {
    expect(run("pnpm test", { GUARDEX_HEAVY_QUEUE: "0" }).code).toBe(0);
    expect(run("pnpm test", { GUARDEX_HEAVY_ACTIVE: "1" }).code).toBe(0);
  });

  test("fail-open on a bad payload", () => {
    const r = spawnSync("bash", [SCRIPT], { input: "not json", encoding: "utf8", env: { ...process.env, CUE_HEAVY_GUARD_FORCE: "1" } });
    expect(r.status).toBe(0);
  });
});
