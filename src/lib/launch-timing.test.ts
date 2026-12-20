import { expect, test } from "bun:test";

import { formatLaunchTiming, timePhase } from "./launch-timing";

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("lists the phases worth showing and puts the rest under other", () => {
  const timed = new Map([["menus", 4_200], ["plugin copy", 2_100], ["plugin checks", 10]]);
  expect(formatLaunchTiming(8_100, timed)).toBe("ready in 8.1s · menus 4.2s · plugin copy 2.1s · other 1.8s");
});

test("a nested phase is not counted twice, also when it fails", async () => {
  await timePhase("outer", async () => {
    await timePhase("inner", async () => {
      await pause(300);
      throw new Error("failed");
    }).catch(() => {});
  });
  const line = formatLaunchTiming(300);
  expect(line).toContain("inner 0.3s");
  expect(line).not.toContain("outer");
});
