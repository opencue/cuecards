import { expect, test } from "bun:test";
import { canMerge, sourceRefreshFile, sourceRefreshKind, sourceRefreshPath } from "./source-refresh-merge";

const sha = "a".repeat(40);
const ownerApproval = { user: { login: "reviewer", type: "User" }, state: "APPROVED", commit_id: sha };

test("only source refresh files are eligible", () => {
  expect(sourceRefreshPath("profiles/ponytail/profile.yaml")).toBe(true);
  expect(sourceRefreshPath("web/src/skill-catalog.json")).toBe(true);
  expect(sourceRefreshPath(".github/workflows/ci.yml")).toBe(false);
  expect(sourceRefreshPath("profiles/../../profile.yaml")).toBe(false);
});

test("only known bot PRs from the same repo's source refresh branches are eligible", () => {
  const repo = "opencue/cuecards";
  const head = { ref: "automation/cue-source-refresh-123-1", sha, repo: { full_name: repo } };
  const user = { login: "github-actions[bot]", type: "Bot" };
  expect(sourceRefreshKind({ head, user }, repo)).toBe("external");
  expect(sourceRefreshKind({ head: { ...head, ref: "automation/fork-skill-refresh-123-1" }, user }, repo)).toBe("external");
  expect(sourceRefreshKind({ head: { ...head, ref: "automation/cue-source-refresh-manual" }, user }, repo)).toBeUndefined();
  expect(sourceRefreshKind({ head: { ...head, repo: { full_name: "fork/cuecards" } }, user }, repo)).toBeUndefined();
  expect(sourceRefreshKind({ head, user: { login: "other[bot]", type: "Bot" } }, repo)).toBeUndefined();
  expect(sourceRefreshKind({ head, user: { ...user, type: "User" } }, repo)).toBeUndefined();
  const dependabot = { login: "dependabot[bot]", type: "Bot" };
  expect(sourceRefreshKind({ head: { ...head, ref: "dependabot/submodules/resources/skills-7510aac" }, user: dependabot }, repo)).toBe("resources/skills");
  expect(sourceRefreshKind({ head: { ...head, ref: "dependabot/submodules/resources/mcps-abcdef1" }, user: dependabot }, repo)).toBe("resources/mcps");
  expect(sourceRefreshKind({ head: { ...head, ref: "dependabot/submodules/resources/ai-memory-abcdef1" }, user: dependabot }, repo)).toBeUndefined();
});

test("Dependabot can change only the named submodule path", () => {
  const file = { filename: "resources/mcps", status: "modified" };
  expect(sourceRefreshFile("resources/mcps", file)).toBe(true);
  expect(sourceRefreshFile("resources/skills", file)).toBe(false);
  expect(sourceRefreshFile("external", file)).toBe(false);
  expect(sourceRefreshFile("resources/mcps", { ...file, status: "removed" })).toBe(false);
});

test("needs a current independent approval and the latest successful CI run for the exact head", () => {
  const args = {
    head: sha, author: "author", trusted: new Set(["reviewer"]),
    reviews: [ownerApproval], ci: "success",
  };
  expect(canMerge(args)).toBe(true);
  expect(canMerge({ ...args, ci: null })).toBe(false);
  expect(canMerge({ ...args, author: "reviewer" })).toBe(false);
  expect(canMerge({ ...args, trusted: new Set() })).toBe(false);
  expect(canMerge({ ...args, reviews: [{ ...ownerApproval, user: { login: "reviewer", type: "Bot" } }] })).toBe(false);
  expect(canMerge({ ...args, reviews: [{ ...ownerApproval, commit_id: "stale" }] })).toBe(false);
  expect(canMerge({ ...args, reviews: [...args.reviews, { ...ownerApproval, state: "COMMENTED" }] })).toBe(true);
  expect(canMerge({ ...args, reviews: [...args.reviews, { ...ownerApproval, state: "DISMISSED" }] })).toBe(false);
  expect(canMerge({ ...args, reviews: [...args.reviews, { ...ownerApproval, state: "CHANGES_REQUESTED" }] })).toBe(false);
});
