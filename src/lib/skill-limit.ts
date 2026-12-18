/**
 * Skill cap for composite (`a+b+c`) launches.
 *
 * Every loaded skill adds its frontmatter to the agent's startup context and its
 * files to the runtime the launcher materialises, so stacking many profiles makes
 * Claude Code start slowly. A composite over the cap is refused with a message
 * that names what to drop; a single profile is left as its author shaped it.
 */
export const DEFAULT_MAX_COMPOSITE_SKILLS = 150;

/** `CUE_MAX_SKILLS`: a positive integer sets the cap, `0` or `off` disables it. */
export function compositeSkillLimit(env: NodeJS.ProcessEnv = process.env): number | null {
  const raw = env.CUE_MAX_SKILLS?.trim().toLowerCase();
  if (!raw) return DEFAULT_MAX_COMPOSITE_SKILLS;
  if (raw === "0" || raw === "off" || raw === "false") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_COMPOSITE_SKILLS;
}

export type PartSkillCount = { name: string; skills: number };

/** The refusal text, or null when the launch may go ahead. */
export function compositeSkillLimitMessage(
  selector: string,
  total: number,
  parts: PartSkillCount[],
  limit: number | null,
): string | null {
  if (limit === null || parts.length < 2 || total <= limit) return null;
  const biggest = [...parts].sort((a, b) => b.skills - a.skills);
  const lines = [
    `cue launch: too many skills — ${parts.length} stacked profiles load ${total} skills, the limit is ${limit}.`,
    `  Stacking this many profiles makes the agent start slowly. Pick fewer profiles.`,
    `  Skills per profile: ${biggest.map((p) => `${p.name} ${p.skills}`).join(" · ")}`,
    `  Profiles overlap (most inherit core), so the parts add up to more than the total.`,
    `  Override for one launch: CUE_MAX_SKILLS=${Math.max(total, limit + 50)} · disable: CUE_MAX_SKILLS=off`,
  ];
  if (selector.split("+")[0] === "core")
    lines.push(`  This looks like your Default profile — trim it with \`cue init\`.`);
  return `${lines.join("\n")}\n`;
}
