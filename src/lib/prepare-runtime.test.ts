import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProfile } from "./profile-loader";
import { cacheKey } from "./resolver-npx";
import { prepareRuntime } from "./runtime-install";

const KEYS = ["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "CUE_PROFILES_DIR", "CUE_OFFLINE"] as const;
const previous = KEYS.map((key) => process.env[key]);
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cue-prepare-runtime-"));
  process.env.XDG_CONFIG_HOME = join(root, "config");
  process.env.XDG_CACHE_HOME = join(root, "cache");
  process.env.CUE_PROFILES_DIR = join(root, "profiles");
  process.env.CUE_OFFLINE = "1";
});
afterEach(() => {
  KEYS.forEach((key, i) => {
    if (previous[i] === undefined) delete process.env[key];
    else process.env[key] = previous[i];
  });
  rmSync(root, { recursive: true, force: true });
});

test.skipIf(process.platform === "win32")("a rebuild links the profile's npx skills, as a launch does", async () => {
  const repo = "owner/prepare-runtime-fixture";
  const cached = join(root, "cache", "cue", "npx", cacheKey(repo, undefined), "remote-skill");
  mkdirSync(cached, { recursive: true });
  writeFileSync(join(cached, "SKILL.md"), "---\nname: remote-skill\ndescription: x\n---\n");
  mkdirSync(join(root, "profiles", "remote"), { recursive: true });
  writeFileSync(
    join(root, "profiles", "remote", "profile.yaml"),
    `name: remote\ndescription: test\nskills:\n  npx:\n    - repo: ${repo}\n      skills: [remote-skill]\n`,
  );
  const credentialsSource = join(root, "claude");
  mkdirSync(credentialsSource);

  const out = await prepareRuntime({
    profile: await loadProfile("remote"), agent: "claude-code", userMemory: "", credentialsSource,
  });
  expect(readlinkSync(join(out.runtimeDir, "skills", "remote-skill"))).toBe(cached);
});
