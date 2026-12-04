/** True iff `CUE_ALWAYS_PICK` is set to an enabling value. */
export function isAlwaysPickEnabled(envVal: string | undefined): boolean {
  if (!envVal) return false;
  return ["1", "true", "on"].includes(envVal.trim().toLowerCase());
}

/** How many cue launches deep this process already is. */
export function launchDepth(envVal: string | undefined = process.env.CUE_LAUNCHING): number {
  if (!envVal) return 0;
  const n = Number.parseInt(envVal.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

/** Depth at which nesting is no longer plausible and must be a shim loop. */
export const MAX_LAUNCH_DEPTH = 3;

/** A wrapper's Mad Max and inline config flags don't make bare Codex non-bare. */
export function isBareCodexLaunch(args: readonly string[], wrapped: boolean): boolean {
  return args.length === 0 || (
    wrapped && args.includes("--madmax") &&
    args.every((arg) => arg === "--madmax" || arg.startsWith("-c=") || arg.startsWith("--config="))
  );
}

export function shouldForcePicker(opts: {
  forcePick: boolean;
  alwaysPickEnv: string | undefined;
  hasOverride: boolean;
  hasDetectedProfile?: boolean;
  isAccountAlias: boolean;
  isTTY: boolean;
  /** True when the shim was invoked as bare `claude` or `codex`. */
  isBareLaunch: boolean;
}): boolean {
  if (opts.forcePick) return true;
  if (!opts.isTTY) return false;
  if (opts.hasOverride) return false;
  return (opts.isBareLaunch && !opts.hasDetectedProfile) || isAlwaysPickEnabled(opts.alwaysPickEnv) || opts.isAccountAlias;
}

export function shouldInheritSessionProfile(opts: {
  resolvedNone: boolean;
  forcePick: boolean;
  isTTY: boolean;
}): boolean {
  return opts.resolvedNone && !opts.forcePick && !opts.isTTY;
}
