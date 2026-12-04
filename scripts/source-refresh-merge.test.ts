import { expect, test } from "bun:test";
import { canMerge, sourceRefreshBranch, sourceRefreshPath } from "./source-refresh-merge";

const sha = "a".repeat(40);
const ownerApproval = { user: { login: "reviewer", type: "User" }, state: "APPROVED", commit_id: sha };

test("only source refresh files are eligible", () => {
  expect(sourceRefreshPath("profiles/ponytail/profile.yaml")).toBe(true);
  expect(sourceRefreshPath("web/src/skill-catalog.json")).toBe(true);
  expect(sourceRefreshPath(".github/workflows/ci.yml")).toBe(false);
  expect(sourceRefreshPath("profiles/../../profile.yaml")).toBe(false);
});

test("current and legacy refresh branches use the same merge guard", () => {
  expect(sourceRefreshBranch.test("automation/cue-source-refresh-123-1")).toBe(true);
  expect(sourceRefreshBranch.test("automation/fork-skill-refresh-123-1")).toBe(true);
  expect(sourceRefreshBranch.test("automation/fork-skill-refresh-manual")).toBe(false);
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
  expect(canMerge({ ...args, reviews: [{ ...ownerApproval, commit_id: "stale" }] })).toBe(false);
  expect(canMerge({ ...args, reviews: [...args.reviews, { ...ownerApproval, state: "COMMENTED" }] })).toBe(true);
  expect(canMerge({ ...args, reviews: [...args.reviews, { ...ownerApproval, state: "DISMISSED" }] })).toBe(false);
  expect(canMerge({ ...args, reviews: [...args.reviews, { ...ownerApproval, state: "CHANGES_REQUESTED" }] })).toBe(false);
});
