import { describe, expect, test } from "bun:test";
import { compositeSkillLimit, compositeSkillLimitMessage, DEFAULT_MAX_COMPOSITE_SKILLS } from "./skill-limit";

describe("compositeSkillLimit", () => {
  test("defaults, overrides and disables", () => {
    expect(compositeSkillLimit({})).toBe(DEFAULT_MAX_COMPOSITE_SKILLS);
    expect(compositeSkillLimit({ CUE_MAX_SKILLS: "300" })).toBe(300);
    expect(compositeSkillLimit({ CUE_MAX_SKILLS: "off" })).toBeNull();
    expect(compositeSkillLimit({ CUE_MAX_SKILLS: "0" })).toBeNull();
    expect(compositeSkillLimit({ CUE_MAX_SKILLS: "none" })).toBeNull();
    expect(compositeSkillLimit({ CUE_MAX_SKILLS: "lots" })).toBe(DEFAULT_MAX_COMPOSITE_SKILLS);
    expect(compositeSkillLimit({ CUE_MAX_SKILLS: "-5" })).toBe(DEFAULT_MAX_COMPOSITE_SKILLS);
  });
});

describe("compositeSkillLimitMessage", () => {
  const parts = [{ name: "gstack", skills: 90 }, { name: "growth", skills: 195 }, { name: "backend", skills: 68 }];
  test("refuses a composite over the limit and names the biggest parts first", () => {
    const msg = compositeSkillLimitMessage("gstack+growth+backend", 300, parts, 150)!;
    expect(msg).toContain("load 300 skills, the limit is 150");
    expect(msg).toContain("growth 195 · gstack 90 · backend 68");
    expect(msg).toContain("CUE_MAX_SKILLS=300");
    expect(msg).not.toContain("Default");
  });
  test("shows a part that failed to load as ?", () => {
    expect(compositeSkillLimitMessage("a+b", 200, [{ name: "a", skills: 200 }, { name: "b", skills: null }], 150)).toContain("a 200 · b ?");
  });
  test("allows a composite at or under the limit", () => {
    expect(compositeSkillLimitMessage("a+b", 150, parts.slice(0, 2), 150)).toBeNull();
  });
  test("never limits a single profile or a disabled cap", () => {
    expect(compositeSkillLimitMessage("secops", 814, [{ name: "secops", skills: 814 }], 150)).toBeNull();
    expect(compositeSkillLimitMessage("a+b", 999, parts.slice(0, 2), null)).toBeNull();
  });
  test("points a core-led selector at cue init", () => {
    expect(compositeSkillLimitMessage("core+growth+vite", 261, parts, 150)).toContain("cue init");
  });
});
