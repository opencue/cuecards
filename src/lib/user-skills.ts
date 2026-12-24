/**
 * User skills: skills a person keeps outside cue's library (e.g. cloned from GitHub) and wants in EVERY profile.
 *
 * Put a symlink (or a directory) per skill in `~/.config/cue/user-skills/<name>`; each entry whose target contains a
 * `SKILL.md` is linked flat into every runtime's `skills/` dir, so Claude Code and Codex sessions both get it. A
 * profile's own skill with the same slug wins, and a profile can name the ones it takes with `userSkills:`. Machine-local by design: shipped profiles never carry these paths.
 */
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { configDir } from "./config-paths";

export interface UserSkill {
  /** Directory name, used as the flat skill slug. */
  slug: string;
  /** Resolved absolute directory holding the skill's SKILL.md (symlinks followed). */
  src: string;
}

const SLUG = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

export function userSkillsDir(): string {
  return join(configDir(), "user-skills");
}

/**
 * Valid user skills, sorted by slug. Missing dir, broken links and entries without SKILL.md are skipped.
 * `only` is the profile's `userSkills` list: undefined takes every skill, `[]` takes none.
 */
export function readUserSkills(only?: readonly string[], dir: string = userSkillsDir()): UserSkill[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: UserSkill[] = [];
  for (const slug of names.sort()) {
    if (!SLUG.test(slug) || (only && !only.includes(slug))) continue;
    try {
      const src = realpathSync(join(dir, slug));
      if (!statSync(src).isDirectory() || !existsSync(join(src, "SKILL.md"))) continue;
      out.push({ slug, src });
    } catch {
      // Broken symlink or unreadable entry: skip it instead of failing the launch.
    }
  }
  return out;
}
