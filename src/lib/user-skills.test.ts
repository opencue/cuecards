import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUserSkills } from "./user-skills";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

test("lists linked skill dirs with a SKILL.md and skips broken, empty and badly named entries", () => {
  const root = mkdtempSync(join(tmpdir(), "cue-user-skills-"));
  roots.push(root);
  const clone = join(root, "clone", "skills", "pricing");
  mkdirSync(clone, { recursive: true });
  writeFileSync(join(clone, "SKILL.md"), "---\nname: pricing\n---\n");
  const empty = join(root, "empty");
  mkdirSync(empty);
  const dir = join(root, "user-skills");
  mkdirSync(dir);
  symlinkSync(clone, join(dir, "pricing-strategist"));
  symlinkSync(join(root, "missing"), join(dir, "broken"));
  symlinkSync(empty, join(dir, "no-skill-md"));
  symlinkSync(clone, join(dir, ".hidden"));

  expect(readUserSkills(undefined, dir)).toEqual([{ slug: "pricing-strategist", src: clone }]);
  expect(readUserSkills(undefined, join(root, "nope"))).toEqual([]);
  expect(readUserSkills([], dir)).toEqual([]);
  expect(readUserSkills(["other"], dir)).toEqual([]);
  expect(readUserSkills(["pricing-strategist"], dir)).toHaveLength(1);
});
