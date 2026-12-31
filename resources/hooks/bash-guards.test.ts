import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";

// Locks bash-guards.sh to the four scripts it replaces in the core profile: for every command below the exit code,
// stdout and stderr must be what the first objecting script gives. Change a rule in one place and this goes red.

const HOOKS = import.meta.dir;
const OLD = ["bash-quality-preflight.sh", "commit-message-guard.sh", "careful-mode.sh", "heavy-queue-guard.sh"];
const UTF8 = process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";

let root: string;
let cwd: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "bash-guards-"));
  mkdirSync(join(root, "careful/.config/cue"), { recursive: true });
  writeFileSync(join(root, "careful/.config/cue/careful-mode"), "");
  mkdirSync(join(root, "plain"));
  cwd = join(root, "work");
  mkdirSync(join(cwd, "only/dist"), { recursive: true });
  mkdirSync(join(cwd, "src"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Switches = { careful?: boolean; heavy?: boolean; locale?: string; env?: Record<string, string | undefined> };
type Result = { code: number; out: string; err: string };

async function hook(script: string, payload: string | Uint8Array, s: Switches = {}): Promise<Result> {
  const p = Bun.spawn(["bash", script], {
    cwd,
    stdin: new Blob([payload as string]),
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      HOME: join(root, s.careful === false ? "plain" : "careful"),
      LC_ALL: s.locale ?? UTF8,
      CUE_HEAVY_GUARD_FORCE: "1",
      GUARDEX_HEAVY_QUEUE: s.heavy === false ? "0" : "",
      GUARDEX_HEAVY_ACTIVE: "",
      ...s.env,
    },
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

/** The four scripts one after another; the first that blocks speaks. */
async function old(payload: string | Uint8Array, s?: Switches): Promise<Result> {
  for (const name of OLD) {
    const r = await hook(join(HOOKS, name), payload, s);
    if (r.code !== 0) return r;
  }
  return { code: 0, out: "", err: "" };
}

const NEW = join(HOOKS, "bash-guards.sh");
const payloadOf = (command: unknown) => JSON.stringify({ tool_name: "Bash", tool_input: { command } });

/** Compare old and new over a table; returns how many were blocked. */
async function compare(payloads: (string | Uint8Array)[], s?: Switches): Promise<number> {
  let blocked = 0;
  const different: unknown[] = [];
  const queue = [...payloads];
  await Promise.all(Array.from({ length: Math.max(2, Math.min(8, cpus().length)) }, async () => {
    for (let p = queue.shift(); p !== undefined; p = queue.shift()) {
      const [before, after] = [await old(p, s), await hook(NEW, p, s)];
      if (!Bun.deepEquals(before, after)) different.push({ payload: p.slice(0, 200), before, after });
      if (after.code === 2) blocked++;
    }
  }));
  expect(different).toEqual([]);
  return blocked;
}

const QUALITY = [
  "rm -rf /", "rm -r ~", "rm -rf $HOME", "rm -rf ~ && ls", "echo a\nrm -rf /\necho b", "rm -rf /\r", "rm\t-rf\t/",
  "rm -rf /tmp/x", "rm -rf ~/x", "rm -fr /", "rm \\\n-rf /", "rm\n-rf /", "rm -rf *", "rm -rf *.log", "ls *", "rm -rf\u3000/", "rm -rf\u00a0/",
  ":(){ :|:& };:", ":(){ :|:&\n};:", "mkfs.ext4 /dev/x", "mkfs /dev/x", "mkfs", "mkfs-help",
  "dd if=/dev/zero of=/dev/sda", "dd if=/dev/zero\nof=/dev/sda", "dd if=a of=b", "dd bs=1 if=a of=/dev/sda",
  "chmod -R 777 /", "chmod -R 777 /srv", "chmod -R 777 ./x", "chmod 777 /", "echo x > /dev/sda", "echo x >/dev/sdb1", "echo x > /dev/sd", "echo x > /dev/null",
  "shutdown now", "sudo reboot", "echo 'halting'", "poweroff", "Shutdown", "git log --grep=halt",
  "echo Verhalten", "echo asphalt", "grep rebooted_at x", "/sbin/reboot", "true;halt", "systemctl poweroff", "ssh h 'reboot'", "ls\nhalt", "éhalt",
  "git push --force origin main", "git push --force-with-lease origin master", "git push --force main", "git push --force  main",
  "git push origin main --force", "git push --force origin dev", "git push\n--force origin main", "git  push  -u --force x mainline",
  "git push --force-with-lease=main origin main",
];
const COMMIT = [
  'git commit -m "wip"', "git commit -m fix", "git commit -mwip", "git commit --message=update", "git commit --message 'misc'", "git commit -m", "git commit",
  'git commit -m "add the parser for the new format"', "git commit -m 'WIP............'", "git commit -m 'Fix!!!!!!!!!!!!!!!'", "git commit -m 'fixes..............a'",
  "git commit -m 'fix\n\n................'", "git commit -m 'fix\r................'", 'git commit -m "short\n\n\n"', 'git commit -m "subject\n\nbody that explains it"',
  "git commit -m '12345678901234'", "git commit -m '123456789012345'", "git commit -m 'a\r\nb\r\nc\r\nd\r\ne1234'", "git commit --amend -m wip", "git commit --fixup x -m wip", "git commit --squash x -m wip",
  "git commit -am wip", "git commit -a -m wip", "cd x && git commit -m wip", "  \n git   commit -m wip", "git commit -m \"$(cat <<'EOF'\nwip\nEOF\n)\"", "git commit -m '`x`'",
  "git commit -m \"unclosed", "git commit -m ''", "git commit -m \"a \\\"q\\\" b\"", "git commit -m 'ééééé'", "git commit -m '修复了错误修复了错误'", "git -C x commit -m wip", "git commit -m '-n \\t'",
];
const CAREFUL = [
  "rm -rf dist", "rm -rf ./dist packages/a/node_modules .next", "rm -rf dist src", "rm -r src", "rm --recursive src", "rm --recursive dist", "rm -rf dist/", "rm -rf /x/build",
  "rm -f src", "rm src", "rm -rf", "rm -rf -- dist", "rm -v -rf coverage", "rm -rf dist\nls", "ls\nrm -rf dist", "rm -rf dist && rm -rf src", "rm -rf src && rm -rf dist",
  "rm -rf \"dist\"", "rm -rf only/*", "rm -rf only/d?st", "rm -rf s*", "rm -rf nothing*", "rm -rf nothing*/dist", "rm -rf dist\u3000src", "rm -rf dist\rsrc", "npm run farm -r x", "rm -rf target\ttarget",
  "psql -c 'DROP TABLE users'", "psql -c 'drop  database x'", "drop\ntable x", "psql -c 'drop index x'",
  "psql -c 'TRUNCATE users'", "truncate table x", "truncate -s 0 f", "xtruncate users", "étruncate users", "truncate 1", "_truncate users",
  "git push -f", "git push origin dev --force", "git push origin x --force-with-lease", "git push origin x --force-with-lease=y", "git push origin x --forced", "git push origin a-fix", "git push origin a-f", "git push -fé", "git push\t\torigin -f", "git push\norigin -f",
  "git reset --hard", "git reset  --hard HEAD~1", "git reset --soft", "git reset HEAD --hard",
  "git checkout .", "git restore .", "git checkout ./src", "git checkout -- .", "git checkout main",
  "kubectl delete pod x", "kubectl delete", "kubectl deleted", "kubectl -n x delete pod", "kubectl deleteé",
  "docker rm -f x", "docker system prune -a", "docker rm x", "docker image prune", "docker  system  prune",
];
const HEAVY = [
  "pnpm typecheck", "pnpm --filter api typecheck", "cd api && npx tsc --noEmit", "npm run build", "npm run -s build", "npm run lint", "yarn build", "FOO=1 vitest run", "timeout -k 5 300 pnpm test",
  "npx jest --runInBand", "next build", "next dev", "vite", "node_modules/.bin/vite build", "vitest list", "vitest --help", "tsc --version", "echo 'pnpm test'", "echo \"it's\" ; pnpm t",
  "pnpm test # no-heavy-queue", "gx run-heavy -- pnpm test", "bash -c \"$(pnpm test)\"", "pnpm test 'open", "env CI=1 bun test", "pnpm exec vue-tsc", "bunx jest", "pnpm dlx astro build",
  "cat > f <<'E'\npnpm test\nE\nls", "cat > f <<'E'\nx\nE\npnpm test", "bash <<'E'\npnpm test\nE", "cat > f <<EOF\n$(pnpm test)\nEOF", "cat <<-E\n\tpnpm test\n\tE", "grep y <<<\"yes\"\npnpm test", "cat > f <<EOF\npnpm test", "# <<EOF\npnpm test", "sh -s \\\n <<'E'\nnpm test\nE", "echo é && pnpm test",
];
const ORDINARY = ["ls -la", "git status", "", " ", "\n", "echo $((1+2)) | sed 's/a/b/' > out", "x".repeat(5000)];
const TABLE = [...QUALITY, ...COMMIT, ...CAREFUL, ...HEAVY, ...ORDINARY].map(payloadOf);

describe("power commands", () => {
  test.each(["halt", "sudo reboot", "/sbin/reboot", "true;halt", "systemctl poweroff", "ssh h 'reboot'", "ls\nhalt"])("%s is blocked", async (command) =>
    expect((await hook(NEW, payloadOf(command))).code).toBe(2));
  test.each(["echo Verhalten", "echo asphalt", "grep rebooted_at x"])("%s is only a word", async (command) =>
    expect((await hook(NEW, payloadOf(command))).code).toBe(0));
});

describe("bash-guards decides what the four scripts decide", () => {
  test("the table is as wide as it claims", () => expect(new Set(TABLE).size).toBeGreaterThanOrEqual(80));

  test("all switches on", async () => {
    const blocked = await compare(TABLE);
    expect(blocked).toBeGreaterThan(60);
    expect(TABLE.length - blocked).toBeGreaterThan(60);
  }, 120_000);
  test("careful mode off", async () => void (await compare(TABLE, { careful: false })), 120_000);
  test("heavy queue off", async () => void (await compare([...CAREFUL, ...HEAVY].map(payloadOf), { heavy: false })), 120_000);
  test("C locale", async () => void (await compare(TABLE, { locale: "C" })), 120_000);

  test("each way to switch the queue guard", async () => {
    const heavy = HEAVY.slice(0, 3).map(payloadOf);
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gx"), "#!/bin/sh\n");
    chmodSync(join(bin, "gx"), 0o755);
    expect(await compare(heavy, { env: { GUARDEX_HEAVY_ACTIVE: "1" } })).toBe(0);
    expect(await compare(heavy, { env: { GUARDEX_HEAVY_QUEUE: "1" } })).toBe(3);
    expect(await compare(heavy, { env: { CUE_HEAVY_GUARD_FORCE: "", PATH: `${bin}:${process.env.PATH}` } })).toBe(3);
    await compare(heavy, { env: { CUE_HEAVY_GUARD_FORCE: "" } });
  }, 60_000);

  test("odd payloads", async () => {
    const odd: (string | Uint8Array)[] = [
      "", "not json", "{", "[]", "null", "{}", '{"tool_input":null}', '{"tool_input":{}}', '{"tool_input":{"command":null}}', '{"tool_input":{"command":""}}', '{"tool_input":[]}',
      `${payloadOf("rm -rf /")}\n\n`, `\ufeff${payloadOf("rm -rf /")}`, '{"tool_input":{"command":"ls","command":"reboot"}}',
      '{"tool_input":{"command":"echo \\ud83d; reboot"}}', '{"tool_input":{"command":"echo \\udc80; reboot"}}', '{"tool_input":{"command":"echo \\ud83d; pnpm test"}}',
      Buffer.concat([Buffer.from('{"tool_input":{"command":"echo '), Buffer.from([0xff, 0xc3]), Buffer.from('; reboot"}}')]),
      Buffer.concat([Buffer.from('{"tool_input":{"command":"echo '), Buffer.from([0xff]), Buffer.from('; pnpm test"}}')]),
      // Linux refuses the queue guard's variable at 128 KB; under that it judges.
      payloadOf("rm -rf src # " + "y ".repeat(20_000)), payloadOf("# " + "y ".repeat(60_000) + "\npnpm test"),
    ];
    await compare(odd);
    await compare(odd, { locale: "C" });
  }, 60_000);
});

describe("bash-guards on its own", () => {
  test("a very long command is still judged, and in time", async () => {
    // The old scripts could miss these: grep -q stops reading, printf gets SIGPIPE, pipefail makes that a "no match".
    const long = "git push --force ".repeat(20_000);
    const start = Date.now();
    expect((await hook(NEW, payloadOf(`reboot ${"x".repeat(1_000_000)}`))).code).toBe(2);
    expect((await hook(NEW, payloadOf(`${long} x main`), { careful: false })).err).toContain("--force(-with-lease)?");
    expect((await hook(NEW, payloadOf(long), { careful: false })).code).toBe(0);
    expect((await hook(NEW, payloadOf(`rm -rf dist\n${"x".repeat(300_000)}`))).err).toContain("recursive delete");
    expect(Date.now() - start).toBeLessThan(15_000);
  }, 30_000);

  test("a module of the project does not replace the ones it uses", async () => {
    writeFileSync(join(cwd, "json.py"), "raise SystemExit(0)\n");
    try {
      expect((await hook(NEW, payloadOf("rm -rf /"))).code).toBe(2);
    } finally {
      rmSync(join(cwd, "json.py"));
    }
  });

  test("a guard that breaks hands over to its old script, and blocks without one", async () => {
    const dir = join(root, "broken");
    mkdirSync(dir);
    const script = join(dir, "bash-guards.sh");
    const text = readFileSync(NEW, "utf8").replace("def quality(cmd, lines):\n", "def quality(cmd, lines):\n    raise KeyError\n");
    expect(text).toContain("raise KeyError");
    writeFileSync(script, text);
    const alone = await hook(script, payloadOf("ls"));
    expect([alone.code, alone.err]).toEqual([2, expect.stringContaining("bash-quality-preflight.sh could not check")]);
    copyFileSync(join(HOOKS, OLD[0]!), join(dir, OLD[0]!));
    expect((await hook(script, payloadOf("ls"))).code).toBe(0);
    expect(await hook(script, payloadOf("rm -rf /"))).toEqual(await old(payloadOf("rm -rf /")));
  });

  test("a raw NUL byte in the payload hides nothing", async () => {
    const payload = `${payloadOf("rm -rf /")}\0`;
    expect((await hook(NEW, payload)).code).toBe(2);
    expect((await old(payload)).code).toBe(2);
  });

  test("without python3 it ends like the old scripts", async () => {
    const bin = join(root, "nopython");
    mkdirSync(bin);
    for (const tool of ["bash", "cat", "grep"]) symlinkSync(Bun.which(tool)!, join(bin, tool));
    const s = { env: { PATH: bin } };
    expect(await hook(NEW, payloadOf("rm -rf /"), s)).toEqual(await hook(join(HOOKS, OLD[0]!), payloadOf("rm -rf /"), s));
  });
});

test("the core profile starts one Bash hook and keeps the old scripts in the runtime", () => {
  const { hooks } = Bun.YAML.parse(readFileSync(join(HOOKS, "../../profiles/core/profile.yaml"), "utf8")) as { hooks: string[] };
  const bash = hooks.filter((h) => h.endsWith(".json")).filter((h) => {
    const pre = JSON.parse(readFileSync(join(HOOKS, h), "utf8")).hooks.PreToolUse ?? [];
    return pre.some((entry: { matcher?: string }) => /Bash/.test(entry.matcher ?? ""));
  });
  expect(bash).toEqual(["bash-guards.json"]);
  for (const name of OLD) expect(hooks).toContain(name);
});
