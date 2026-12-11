import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { validateProfileData } from "./profile-loader";

// The real core profile: a minimal hand-written one could fail for unrelated missing fields.
const core = () => parseYaml(readFileSync(join(import.meta.dir, "../../profiles/core/profile.yaml"), "utf8")) as {
  codex: Record<string, unknown>;
};

test("core validates with codex.skills in table form, nested keys included", async () => {
  const p = core();
  p.codex.skills = { include_instructions: true, bundled: { enabled: false } };
  await expect(validateProfileData("core", p)).resolves.toBeDefined();
});

test("codex rejects dotted skills.* keys (one spelling, so inheritance precedence stays unambiguous)", async () => {
  const p = core();
  p.codex["skills.include_instructions"] = false;
  await expect(validateProfileData("core", p)).rejects.toThrow();
});

test("codex.skills rejects null values at the profile boundary", async () => {
  const p = core();
  p.codex.skills = { config: null };
  await expect(validateProfileData("core", p)).rejects.toThrow();
});

test("codex.skills rejects nulls nested in objects and arrays", async () => {
  const p = core();
  p.codex.skills = { config: [{ path: "/x/SKILL.md", enabled: null }] };
  await expect(validateProfileData("core", p)).rejects.toThrow();
});
