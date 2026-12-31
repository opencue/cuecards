import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { withoutReplacedGuards } from "./replaced-hooks";

const HOOKS = join(import.meta.dir, "../../resources/hooks");
const wired = (name: string): unknown[] =>
  JSON.parse(readFileSync(join(HOOKS, `${name}.json`), "utf8")).hooks.PreToolUse;
const OLD = ["bash-quality-preflight", "commit-message-guard", "careful-mode", "heavy-queue-guard"].flatMap(wired);
const NEW = wired("bash-guards");
const own = { matcher: "Bash", hooks: [{ type: "command", command: "my-guard" }] };

test("the four old guards go when the shipped bash-guards entry is wired", () => {
  expect(OLD).toHaveLength(4);
  expect(withoutReplacedGuards([own, ...OLD, ...NEW])).toEqual([own, ...NEW]);
});

test("they stay without it, or when it covers another matcher only", () => {
  expect(withoutReplacedGuards([own, ...OLD])).toEqual([own, ...OLD]);
  const elsewhere = { ...(NEW[0] as object), matcher: "Read" };
  expect(withoutReplacedGuards([...OLD, elsewhere])).toEqual([...OLD, elsewhere]);
});

test("another command in the same entry stays", () => {
  const shared = { matcher: "Bash", hooks: [...(OLD[0] as { hooks: object[] }).hooks, ...own.hooks] };
  expect(withoutReplacedGuards([shared, ...NEW])).toEqual([own, ...NEW]);
});

test("odd entries pass through", () => {
  expect(withoutReplacedGuards([null, {}, { matcher: "Bash" }, ...NEW])).toEqual([null, {}, { matcher: "Bash" }, ...NEW]);
});
