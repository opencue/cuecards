/**
 * Lazy repo-root + profiles-dir resolution.
 *
 * These are GETTERS, not module-level `const`s, on purpose. The cue shell shim
 * exports CUE_REPO_ROOT / SOUL_REPO_ROOT / CUE_PROFILES_DIR per session, and
 * resolution must reflect the env at CALL time, not whatever was set at first
 * import. Baking these into a `const` is the bug that made `bun test` from a
 * worktree validate against the installed tree's working copy instead of the
 * code under test (see test/preload.ts for the suite-wide mitigation).
 *
 * Only the env reads are lazy. The location fallback is import-time constant —
 * this file never moves at runtime — and reads no env, so it is safe to bake.
 * Do NOT memoize the getters, or in-process env overrides stop taking effect;
 * the work is a couple of `??` and a path join, which is negligible.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** src/lib/repo-root.ts → walk up two levels to the repo root. Env-free. */
const FALLBACK_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Repo root: env override first, else the import-time fallback. */
export function repoRoot(): string {
  return process.env.CUE_REPO_ROOT ?? process.env.SOUL_REPO_ROOT ?? FALLBACK_REPO_ROOT;
}

/**
 * Profiles data dir: CUE_PROFILES_DIR / SOUL_PROFILES_DIR override, else
 * `<repoRoot>/profiles`. The schema file does NOT move with this — it is the
 * canonical contract at `<repoRoot>/profiles/schema.json`.
 */
export function profilesDir(): string {
  return (
    process.env.CUE_PROFILES_DIR ??
    process.env.SOUL_PROFILES_DIR ??
    join(repoRoot(), "profiles")
  );
}

let warnedMissingSkills = false;

/**
 * `<root>/resources/skills/skills`, or — in a linked git worktree whose skills
 * submodule is not initialized — the main checkout's copy, but only when that
 * copy is at the exact commit this worktree records for the submodule.
 */
export function worktreeAwareSkillsRoot(root: string): string {
  const own = join(root, "resources", "skills", "skills");
  if (existsSync(own)) return own;
  try {
    const gitdir = readFileSync(join(root, ".git"), "utf8").match(/^gitdir:\s*(.+)$/m)?.[1]?.trim();
    const abs = gitdir ? resolve(root, gitdir) : "";
    const at = abs.lastIndexOf(`${sep}.git${sep}worktrees${sep}`);
    if (at > 0) {
      const mainSkills = join(abs.slice(0, at), "resources", "skills");
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (existsSync(join(mainSkills, "skills")) &&
          git(root, "rev-parse", "HEAD:resources/skills") === git(mainSkills, "rev-parse", "HEAD")) {
        return join(mainSkills, "skills");
      }
    }
  } catch {
    // Not a linked worktree, or git could not answer: keep the own path.
  }
  if (!warnedMissingSkills && process.env.NODE_ENV !== "test") {
    warnedMissingSkills = true;
    process.stderr.write(
      `[cue] no skills at ${own} — run \`git -C ${root} submodule update --init resources/skills\`\n`,
    );
  }
  return own;
}

/** The skills tree for this cue checkout (see worktreeAwareSkillsRoot). */
export function localSkillsRoot(): string {
  return worktreeAwareSkillsRoot(repoRoot());
}
