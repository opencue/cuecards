import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dir, "..");
let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "cue-bundle-runtime-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// From source, "two levels up" from the materializer is the repo; from dist/cue.js it is outside the package. Unit
// tests only see the first case, so npm installs ran without commands, hooks, playbooks and personas unnoticed.
test("a runtime built by the npm bundle has its commands, hooks, playbooks, personas and lazy MCP servers", () => {
  // Laid out like an install and started through the real launcher, which is what tells the bundle where it lives.
  const pkg = join(dir, "node_modules", "cue-ai");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  for (const file of ["package.json", "bin/cue.mjs", "bin/cue-mcp-lazy"]) copyFileSync(join(repo, file), join(pkg, file));
  for (const folder of ["resources", "profiles"]) symlinkSync(join(repo, folder), join(pkg, folder));
  const entry = join(dir, "entry.ts");
  writeFileSync(entry, `
    import { materializeRuntime } from ${JSON.stringify(join(repo, "src/lib/runtime-materializer.ts"))};
    import { loadProfile } from ${JSON.stringify(join(repo, "src/lib/profile-loader.ts"))};
    const core = await loadProfile("core");
    const out = await materializeRuntime({
      profile: { ...core, skills: { ...core.skills, local: [], npx: [] }, plugins: [] },
      agent: "claude-code", runtimeRoot: ${JSON.stringify(join(dir, "runtime"))},
      skillSourceLookup: async (id) => id, userClaudeMd: "",
      mcpRegistry: { codegraph: { command: "codegraph", args: ["serve", "--mcp"] } },
    });
    console.log(out.runtimeDir);
  `);
  const { CUE_REPO_ROOT: _cue, SOUL_REPO_ROOT: _soul, CUE_PROFILES_DIR: _profiles, ...inherited } = process.env;
  const env = { ...inherited, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), CUE_LAZY_MCP: "" };
  const options = { cwd: dir, encoding: "utf8", env } as const;
  const build = spawnSync(process.execPath, ["build", entry, "--target=node", `--outfile=${join(pkg, "dist", "cue.js")}`], options);
  expect(build.status, build.stderr).toBe(0);
  const run = spawnSync("node", [join(pkg, "bin", "cue.mjs")], options);
  expect(run.status, run.stderr).toBe(0);

  const runtime = run.stdout.trim().split("\n").at(-1)!;
  expect(readdirSync(join(runtime, "commands"))).toContain("careful.md");
  expect(readdirSync(join(runtime, "playbooks"))).toContain("sprint.md");
  expect(existsSync(join(runtime, "hooks", "secrets-guard.sh"))).toBe(true);
  expect(readFileSync(join(runtime, "settings.json"), "utf8")).toContain("hooks/secrets-guard.sh");
  const persona = readFileSync(join(repo, "resources/personas/codegraph-routing.md"), "utf8").trim().split("\n")[0]!;
  expect(readFileSync(join(runtime, "CLAUDE.md"), "utf8")).toContain(persona);
  if (process.platform === "linux") {
    expect(readFileSync(join(runtime, ".claude.json"), "utf8")).toContain(join(pkg, "bin", "cue-mcp-lazy"));
  }
}, 60_000);
