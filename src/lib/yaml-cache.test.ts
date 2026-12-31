import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";

import { cacheDir } from "./config-paths";
import { parseYamlCached, saveYamlCache } from "./yaml-cache";

let dir: string;
let before: string | undefined;
beforeEach(() => {
  before = process.env.XDG_CACHE_HOME;
  dir = mkdtempSync(join(tmpdir(), "cue-yaml-cache-"));
  process.env.XDG_CACHE_HOME = dir;
});
afterEach(() => {
  if (before === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = before;
  rmSync(dir, { recursive: true, force: true });
});

test("returns what the YAML parser returns, and a separate object each time", () => {
  const text = "name: a\nskills:\n  local: [x/y, 'z']\nn: 1.5\nempty:\n";
  const first = parseYamlCached(text) as { skills: { local: string[] } };
  expect(first).toEqual(parse(text));
  first.skills.local.push("changed");
  expect(parseYamlCached(text)).toEqual(parse(text));
});

test("throws on broken YAML every time", () => {
  expect(() => parseYamlCached("a: [1")).toThrow();
  expect(() => parseYamlCached("a: [1")).toThrow();
});

test("saves for the next launch and survives a damaged file", () => {
  const text = `name: saved-${Date.now()}\n`;
  parseYamlCached(text);
  saveYamlCache();
  const file = join(cacheDir(), "profile-yaml-v1.json");
  expect(Object.values(JSON.parse(readFileSync(file, "utf8")))).toContain(JSON.stringify(parse(text)));
  writeFileSync(file, "{broken");
  expect(parseYamlCached("other: 1\n")).toEqual({ other: 1 });
});
