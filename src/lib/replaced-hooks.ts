/**
 * bash-guards.sh does the work of four older hooks. A runtime can inherit their
 * entries from the settings it starts from (cue launched inside a session of an
 * older runtime) or from a profile that still names them. Running both would cost
 * more than before, so the old entries go when the new one is wired.
 */
const command = (name: string): string => `bash \${CLAUDE_CONFIG_DIR}/hooks/${name}.sh`;

const NEW_GUARD = command("bash-guards");
const OLD_GUARDS = new Set(
  ["bash-quality-preflight", "commit-message-guard", "careful-mode", "heavy-queue-guard"].map(command),
);

interface HookEntry { matcher?: string; hooks?: { command?: string }[] }

/** PreToolUse entries without the guards that a wired bash-guards.sh replaces. */
export function withoutReplacedGuards(entries: unknown[]): unknown[] {
  const list = entries as (HookEntry | null)[];
  // Only an entry that covers every Bash call can stand in for the old ones.
  if (!list.some((entry) => entry?.matcher === "Bash" && entry.hooks?.some((h) => h?.command === NEW_GUARD))) return entries;
  return list.flatMap((entry) => {
    if (entry?.matcher !== "Bash" || !Array.isArray(entry.hooks)) return [entry];
    const hooks = entry.hooks.filter((h) => !OLD_GUARDS.has(h?.command ?? ""));
    if (hooks.length === entry.hooks.length) return [entry];
    return hooks.length > 0 ? [{ ...entry, hooks }] : [];
  });
}
