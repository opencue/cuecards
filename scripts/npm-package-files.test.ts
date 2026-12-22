import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const repo = join(import.meta.dir, "..");

// Profiles name these resources; a missing one is only a warning at launch, so
// npm installs silently ran without hooks, playbooks, personas and commands.
test("the npm package ships every resource folder a runtime is built from", () => {
  const options = { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 } as const;
  const pack = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], options);
  expect(pack.status).toBe(0);
  const packed = new Set<string>(JSON.parse(pack.stdout)[0].files.map((f: { path: string }) => f.path));

  const dirs = ["hooks", "playbooks", "personas", "evals", "commands", "quality-gates", "subagents", "workflows", "rules"];
  const tracked = spawnSync("git", ["ls-files", "--", ...dirs.map((d) => `resources/${d}`)], options);
  const expected = tracked.stdout.trim().split("\n").filter((f) => !f.endsWith(".test.ts"));
  expect(expected.length).toBeGreaterThan(0);
  expect(expected.filter((f) => !packed.has(f))).toEqual([]);
}, 60_000);
