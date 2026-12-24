/**
 * Where a profile's `skills.npx` entries live on disk, shared by `cue launch`, `cue sync` and `cue install` so every
 * path that builds a runtime links the same skills.
 */
import { basename } from "node:path";

import type { AgentKind, LinkPlan, ResolvedProfile } from "../../profiles/_types";
import { resolveNpxDetailed, type NpxEntryFailure } from "./resolver-npx";

export interface ResolveNpxSkillSourcesOptions {
  resolveNpx?: (profile: ResolvedProfile) => Promise<LinkPlan[]>;
  offline?: true;
  /**
   * Called when some remote skills could not be fetched and the launch is
   * continuing without them. Not called on a clean resolve.
   */
  onDegraded?: (failures: NpxEntryFailure[]) => void;
  /**
   * Drop npx entries scoped to a different agent. Omit to resolve every entry,
   * which is what the diagnostics callers (doctor, validate) want.
   */
  agent?: AgentKind;
}

/**
 * Locate profile npx skills for either Claude Code or Codex materialization.
 *
 * A remote skill repo is a network dependency, and the network is not a
 * launch-blocking dependency: when a fetch fails after its retries, the entry
 * degrades to whatever is already cached (often everything, since the cache is
 * keyed by repo+pin) and the launch proceeds. Missing skills are reported to
 * `onDegraded`, never thrown — losing one skill must not cost the session.
 *
 * `agents:` on an entry scopes it the same way it already scopes local skills,
 * MCPs, and plugins in the materializer. Without this filter a profile that
 * serves one agent from npx and the other from a plugin (ponytail) would link
 * the same skills twice on the plugin side.
 */
export async function resolveNpxSkillSources(
  profile: ResolvedProfile,
  opts: ResolveNpxSkillSourcesOptions = {},
): Promise<Map<string, string>> {
  const sources = new Map<string, string>();
  const scoped = opts.agent === undefined
    ? profile
    : {
      ...profile,
      skills: {
        ...profile.skills,
        npx: profile.skills.npx.filter((entry) =>
          !entry.agents || entry.agents.length === 0 || entry.agents.includes(opts.agent!),
        ),
      },
    };
  if (scoped.skills.npx.length === 0) return sources;

  // Always honor the profile's repo+pin through Cue's cache. A same-named
  // marketplace skill has no trustworthy provenance and must not override it.
  if (opts.resolveNpx) {
    for (const plan of await opts.resolveNpx(scoped)) {
      sources.set(basename(plan.target), plan.source);
    }
    return sources;
  }

  const { plans, failures } = await resolveNpxDetailed(scoped, {
    offline: opts.offline,
    tolerateFetchFailure: true,
  });
  for (const plan of plans) {
    sources.set(basename(plan.target), plan.source);
  }
  if (failures.length > 0) opts.onDegraded?.(failures);

  return sources;
}

/** Append resolved npx skills to `skills.local`, which is what the materializer links. */
export function withNpxSkills(profile: ResolvedProfile, sources: ReadonlyMap<string, string>): ResolvedProfile {
  const existing = new Set(profile.skills.local.map((skill) => skill.id));
  const added = [...sources.keys()].filter((id) => !existing.has(id)).map((id) => ({ id }));
  if (added.length === 0) return profile;
  return { ...profile, skills: { ...profile.skills, local: [...profile.skills.local, ...added] } };
}
