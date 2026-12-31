import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Ajv from "ajv";
import { parse as parseYaml } from "yaml";

import { OUTPUT, renderProfileValidator } from "../../scripts/generate-profile-validator";
import precompiled from "./profile-validator.generated";
import { PROFILE_AJV_OPTIONS } from "./profile-validator-options";

const repo = join(import.meta.dir, "..", "..");
const profiles = join(repo, "profiles");
const schemaText = readFileSync(join(profiles, "schema.json"), "utf8");
const runtime = new Ajv(PROFILE_AJV_OPTIONS).compile(JSON.parse(schemaText));

/** Both validators on one value: same verdict and the same error objects, in the same order. */
function compare(value: unknown): boolean {
  const expected = runtime(value);
  expect(precompiled(value)).toBe(expected);
  expect(precompiled.errors).toEqual(runtime.errors);
  return expected;
}

const ok = { name: "demo", description: "d" };
const broken: unknown[] = [
  null,
  "text",
  [],
  {},
  { name: "demo" },
  { description: "d" },
  { ...ok, name: "Bad Name" },
  { ...ok, name: 7 },
  { ...ok, description: "" },
  { ...ok, description: "x".repeat(201) },
  { ...ok, description: "😀".repeat(201) },
  { ...ok, unknown: true },
  { ...ok, kind: "secret" },
  { ...ok, catalog: {} },
  { ...ok, catalog: { source: "A", group: "b", capability: "c", generated: "no", discoverability: "x", more: 1 } },
  { ...ok, skills: [] },
  { ...ok, skills: { local: [1, {}, { id: "a", agents: ["nobody"] }] } },
  { ...ok, skills: { npx: [{ repo: 1 }] } },
  { ...ok, mcps: [{ agents: [] }, 3] },
  { ...ok, plugins: ["no-marketplace", { id: "x@y", agents: ["a", "a"] }] },
  { ...ok, env: { A: 1 } },
  { ...ok, inherits: 5 },
  { ...ok, inherits: ["a", "a"] },
  { ...ok, schema_version: "2" },
];

describe("precompiled profile validator", () => {
  test("is not stale (run `bun run gen:validator` after a schema or Ajv change)", () => {
    expect(readFileSync(OUTPUT, "utf8").replaceAll("\r\n", "\n")).toBe(renderProfileValidator());
  });

  test("a schema change without regenerating is detected", () => {
    const changed = { ...JSON.parse(schemaText), required: ["name"] };
    expect(renderProfileValidator(JSON.stringify(changed))).not.toBe(readFileSync(OUTPUT, "utf8"));
  });

  test("agrees with runtime Ajv on every bundled profile", () => {
    const names = readdirSync(profiles).filter((n) => existsSync(join(profiles, n, "profile.yaml")));
    expect(names.length).toBeGreaterThan(10);
    for (const name of names) compare(parseYaml(readFileSync(join(profiles, name, "profile.yaml"), "utf8")));
    expect(compare(parseYaml(readFileSync(join(profiles, "core", "profile.yaml"), "utf8")))).toBe(true);
  });

  test("agrees with runtime Ajv on broken profiles", () => {
    expect(broken.length).toBeGreaterThanOrEqual(15);
    for (const value of broken) expect(compare(value)).toBe(false);
  });
});

describe("validateProfileData", () => {
  const dir = mkdtempSync(join(tmpdir(), "cue-validator-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  // A fresh process each time: the loader keeps its validator for the life of the process.
  function errorsFor(schema: string, value: unknown): unknown {
    const root = mkdtempSync(join(dir, "root-"));
    mkdirSync(join(root, "profiles"));
    writeFileSync(join(root, "profiles", "schema.json"), schema);
    const code = `
      import { validateProfileData } from ${JSON.stringify(join(repo, "src/lib/profile-loader.ts"))};
      try { await validateProfileData("demo", ${JSON.stringify(value)}); console.log("null"); }
      catch (error) { console.log(JSON.stringify(error.errors ?? error.message)); }
    `;
    const run = spawnSync(process.execPath, ["-e", code], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, CUE_REPO_ROOT: root },
    });
    expect(run.status, run.stderr).toBe(0);
    return JSON.parse(run.stdout);
  }

  test("compiles a custom schema.json at runtime", () => {
    const custom = JSON.stringify({ type: "object", required: ["owner"] });
    expect(errorsFor(custom, ok)).toEqual([expect.objectContaining({ params: { missingProperty: "owner" } })]);
    expect(errorsFor(custom, { owner: "x" })).toBeNull();
  });

  test("gives the shipped schema the same errors, whatever its formatting", () => {
    runtime({ name: "demo" });
    const compact = JSON.stringify(JSON.parse(schemaText));
    expect(errorsFor(compact, { name: "demo" })).toEqual(JSON.parse(JSON.stringify(runtime.errors)));
  });
});

test("the Node bundle of the precompiled validator reports the same errors", () => {
  const out = mkdtempSync(join(tmpdir(), "cue-validator-bundle-"));
  try {
    const entry = join(out, "entry.ts");
    writeFileSync(entry, `
      import validate from ${JSON.stringify(OUTPUT)};
      console.log(JSON.stringify(${JSON.stringify(broken)}.map((value) => (validate(value), validate.errors))));
    `);
    const bundle = join(out, "entry.mjs");
    const build = spawnSync(process.execPath, ["build", entry, "--target=node", `--outfile=${bundle}`], { cwd: repo, encoding: "utf8" });
    expect(build.status, build.stderr).toBe(0);
    const run = spawnSync("node", [bundle], { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    const expected = broken.map((value) => (runtime(value), runtime.errors));
    expect(JSON.parse(run.stdout)).toEqual(JSON.parse(JSON.stringify(expected)));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}, 30_000);
