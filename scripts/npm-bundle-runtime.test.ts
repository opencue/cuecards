import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dir, "..");
let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "cue-bundle-runtime-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// From source, "two levels up" from the materializer is the repo; from dist/cue.js it is outside the package. Unit
// tests only see the first case, so npm installs ran without commands, hooks, playbooks and personas unnoticed.
test("a runtime built by the npm bundle has its commands, hooks, playbooks, personas and lazy MCP servers", () => {
  const dist = join(dir, "node_modules", "cue-ai", "dist");
  mkdirSync(dist, { recursive: true });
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
  const options = {
    cwd: dir, encoding: "utf8",
    env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), CUE_REPO_ROOT: repo, CUE_LAZY_MCP: "" },
  } as const;
  const build = spawnSync(process.execPath, ["build", entry, "--target=node", `--outfile=${join(dist, "cue.mjs")}`], options);
  expect(build.status, build.stderr).toBe(0);
  const run = spawnSync("node", [join(dist, "cue.mjs")], options);
  expect(run.status, run.stderr).toBe(0);

  const runtime = run.stdout.trim().split("\n").at(-1)!;
  expect(readdirSync(join(runtime, "commands"))).toContain("careful.md");
  expect(readdirSync(join(runtime, "playbooks"))).toContain("sprint.md");
  expect(existsSync(join(runtime, "hooks", "secrets-guard.sh"))).toBe(true);
  expect(readFileSync(join(runtime, "settings.json"), "utf8")).toContain("hooks/secrets-guard.sh");
  const persona = readFileSync(join(repo, "resources/personas/codegraph-routing.md"), "utf8").trim().split("\n")[0]!;
  expect(readFileSync(join(runtime, "CLAUDE.md"), "utf8")).toContain(persona);
  if (process.platform === "linux") {
    expect(readFileSync(join(runtime, ".claude.json"), "utf8")).toContain("cue-mcp-lazy");
  }
}, 60_000);
