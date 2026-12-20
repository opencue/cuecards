/**
 * Where a launch spends its time. Phases nest, and each one counts only its own
 * time: copying plugins during the rebuild is not also counted as rebuild time.
 */

const phases = new Map<string, number>();
let nestedMs = 0;

export async function timePhase<T>(name: string, run: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  const outerNestedMs = nestedMs;
  nestedMs = 0;
  try {
    return await run();
  } finally {
    const elapsed = performance.now() - startedAt;
    phases.set(name, (phases.get(name) ?? 0) + elapsed - nestedMs);
    nestedMs = outerNestedMs + elapsed;
  }
}

/** One line such as `ready in 8.1s · menus 4.2s · plugin copy 2.1s · other 1.8s`. */
export function formatLaunchTiming(totalMs: number, timed: ReadonlyMap<string, number> = phases): string {
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  const known = [...timed.values()].reduce((sum, ms) => sum + ms, 0);
  const parts = [...timed, ["other", totalMs - known] as const]
    .filter(([, ms]) => ms >= 50)
    .map(([name, ms]) => `${name} ${seconds(ms)}`);
  return [`ready in ${seconds(totalMs)}`, ...parts].join(" · ");
}
