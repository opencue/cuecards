import { describe, expect, test } from "bun:test";
import Ajv from "ajv";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

import { outputPath, renderProfileValidator } from "../../scripts/generate-profile-validator";
import { SCHEMA_JSON, validate as precompiled } from "./profile-validator.generated.js";

const root = join(import.meta.dir, "..", "..");
const schemaText = readFileSync(join(root, "profiles", "schema.json"), "utf8");
const runtime = new Ajv({ allErrors: true, strict: false, useDefaults: false }).compile(JSON.parse(schemaText));

/** Result and errors of both validators; also checks that neither changes the input. */
function compare(value: unknown): boolean {
  const a = structuredClone(value);
  const b = structuredClone(value);
  const valid = runtime(a);
  expect(precompiled(b)).toBe(valid);
  expect(precompiled.errors).toEqual(runtime.errors);
  expect(b).toEqual(a);
  return valid;
}

const good = { name: "demo", description: "A demo profile" };
const broken: unknown[] = [
  undefined,
  null,
  "text",
  [],
  {},
  { name: "demo" },
  { description: "no name" },
  { ...good, name: "Bad Name" },
  { ...good, name: 7 },
  { ...good, description: "" },
  { ...good, unknownKey: true },
  { ...good, skills: "nope" },
  { ...good, skills: { local: [1] } },
  { ...good, skills: { npx: [{ repo: "a/b" }] } },
  { ...good, mcps: [{}] },
  { ...good, mcps: "a" },
  { ...good, agents: ["vim"] },
  { ...good, agents: "claude-code" },
  { ...good, env: { A: 1 } },
  { ...good, plugins: [3] },
  { ...good, inherits: 5 },
  { ...good, schema_version: "2" },
  { name: "Bad Name", description: 1, extra: 1, skills: 2 },
];

/** Runs `code` from the repo root in a fresh process, so nothing is cached. */
function inFreshProcess(code: string, env: Record<string, string> = {}): string {
  const run = Bun.spawnSync([process.execPath, "-e", code], { cwd: root, env: { ...process.env, ...env } });
  expect(run.stderr.toString()).toBe("");
  return run.stdout.toString().trim();
}

describe("precompiled profile validator", () => {
  test("is up to date with profiles/schema.json (bun run generate:validator)", () => {
    expect(readFileSync(outputPath, "utf8").replaceAll("\r\n", "\n")).toBe(renderProfileValidator(schemaText));
    expect(SCHEMA_JSON).toBe(JSON.stringify(JSON.parse(schemaText)));
  });

  test("agrees with runtime Ajv on every bundled profile", () => {
    const files = readdirSync(join(root, "profiles"))
      .map((dir) => join(root, "profiles", dir, "profile.yaml"))
      .filter((file) => existsSync(file));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) compare(parse(readFileSync(file, "utf8")));
  });

  test("agrees with runtime Ajv on broken profiles", () => {
    expect(broken.length).toBeGreaterThanOrEqual(15);
    expect(broken.filter(compare)).toEqual([]);
  });

  test("the loader does not compile the shipped schema", () => {
    const out = inFreshProcess(`
      const { default: Ajv } = await import("ajv");
      let compiles = 0;
      const compile = Ajv.prototype.compile;
      Ajv.prototype.compile = function (...args) { compiles++; return compile.apply(this, args); };
      const { validateProfileData } = await import("./src/lib/profile-loader.ts");
      await validateProfileData("demo", ${JSON.stringify(good)});
      console.log(compiles);
    `, { CUE_REPO_ROOT: root });
    expect(out).toBe("0");
  });

  test("the loader compiles a different schema at runtime", () => {
    const custom = mkdtempSync(join(tmpdir(), "cue-schema-"));
    try {
      mkdirSync(join(custom, "profiles"));
      writeFileSync(join(custom, "profiles", "schema.json"), JSON.stringify({ type: "object", required: ["owner"] }));
      const out = inFreshProcess(`
        const { validateProfileData } = await import("./src/lib/profile-loader.ts");
        await validateProfileData("demo", ${JSON.stringify(good)}).catch((error) => console.log(JSON.stringify(error.errors)));
      `, { CUE_REPO_ROOT: custom });
      expect(out).toContain("owner");
    } finally {
      rmSync(custom, { recursive: true, force: true });
    }
  });
});
