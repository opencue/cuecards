import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { lstat, mkdir, mkdtemp, writeFile, readFile, rm, stat } from "node:fs/promises";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { rescueRuntimeCredentials } from "./credentials-sync";
import { materializeRuntime } from "./runtime-materializer";
import type { ResolvedProfile } from "../../profiles/_types";

// Claude Code 2.1.x keeps its user config in `<configDir>/.config.json` and,
// when that file exists, ignores `.claude.json` — mcpServers included. cue used
// to sync profile MCPs into `.claude.json` only, so on a migrated runtime every
// profile MCP (codegraph, context7, ego-browser, …) silently never started.

let root: string;
// Keep cue's config dir (context-mode.json, auto-mode.json, imported profiles)
// out of the developer's real ~/.config/cue so the runtime is hermetic.
let priorXdgConfigHome: string | undefined;
let xdgConfigRoot: string;
beforeEach(() => {
  priorXdgConfigHome = process.env.XDG_CONFIG_HOME;
  xdgConfigRoot = mkdtempSync(join(tmpdir(), "cue-xdg-config-"));
  process.env.XDG_CONFIG_HOME = xdgConfigRoot;
});
afterEach(() => {
  if (priorXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = priorXdgConfigHome;
  rmSync(xdgConfigRoot, { recursive: true, force: true });
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "cue-configjson-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const base = (mcps: { id: string }[]): ResolvedProfile => ({
  name: "p",
  description: "t",
  agents: ["claude-code"],
  skills: { local: [], npx: [] },
  mcps,
  plugins: [],
  env: {},
  inheritanceChain: ["p"],
});

const registry = {
  "claude-mem": { command: "claude-mem", args: [] },
  gbrain: { command: "gbrain", args: [] },
};

const readJson = async (path: string) =>
  JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;

describe("profile MCPs are synced into Claude Code's 2.1.x `.config.json`", () => {
  test("an existing .config.json gets the profile MCPs merged in; foreign keys, user MCPs and the read-only mode survive", async () => {
    const common = {
      agent: "claude-code" as const,
      runtimeRoot: join(root, "runtime"),
      skillSourceLookup: async (id: string) => `/fake/${id}`,
      mcpRegistry: registry,
      userClaudeMd: "",
    };

    // Build 1 establishes the runtime dir; then Claude "migrates" its config.
    const first = await materializeRuntime({ ...common, profile: base([{ id: "claude-mem" }]) });
    const configJson = join(first.runtimeDir, ".config.json");
    await writeFile(
      configJson,
      JSON.stringify({
        oauthAccount: { accountUuid: "acc-1" },
        numStartups: 7,
        mcpServers: { userMcp: { command: "u" } },
      }),
      { mode: 0o444 },
    );

    // Build 2 is a REBUILD (profile hash changed): .config.json must survive
    // the swap like .claude.json does, and then receive the new MCP set.
    const second = await materializeRuntime({ ...common, profile: base([{ id: "claude-mem" }, { id: "gbrain" }]) });
    expect(second.runtimeDir).toBe(first.runtimeDir);
    const after = await readJson(configJson);
    expect(Object.keys(after.mcpServers as object).sort()).toEqual(["claude-mem", "gbrain", "userMcp"]);
    expect(after.oauthAccount).toEqual({ accountUuid: "acc-1" });
    expect(after.numStartups).toBe(7);
    expect((await stat(configJson)).mode & 0o777).toBe(0o444);
    // Two config files make Claude print a warning on every exit: the one it ignores is set aside, not deleted.
    const legacyPath = join(first.runtimeDir, ".claude.json");
    await expect(stat(legacyPath)).rejects.toThrow();
    const aside = await readJson(`${legacyPath}.cue-unused`);
    expect(Object.keys(aside.mcpServers as object)).toEqual(["claude-mem"]);

    // Build 3 is a CACHE HIT (same profile): the sync still runs every launch,
    // so a server Claude dropped from its own file comes back.
    const trimmed = { ...after, mcpServers: { userMcp: { command: "u" } } };
    await rm(configJson, { force: true });
    await writeFile(configJson, JSON.stringify(trimmed), { mode: 0o444 });
    await materializeRuntime({ ...common, profile: base([{ id: "claude-mem" }, { id: "gbrain" }]) });
    const again = await readJson(configJson);
    expect(Object.keys(again.mcpServers as object).sort()).toEqual(["claude-mem", "gbrain", "userMcp"]);
    expect((await stat(configJson)).mode & 0o777).toBe(0o444);
    await expect(stat(legacyPath)).rejects.toThrow();

    // Build 4 rebuilds again: still one file, and the copy set aside survives.
    await materializeRuntime({ ...common, profile: base([{ id: "gbrain" }]) });
    await expect(stat(legacyPath)).rejects.toThrow();
    expect(await readJson(`${legacyPath}.cue-unused`)).toEqual(aside);
  });

  test("the account's .claude.json does not come back beside .config.json", async () => {
    const source = join(root, "account");
    await mkdir(source);
    await writeFile(join(source, ".claude.json"), JSON.stringify({ numStartups: 1 }));
    const input = {
      agent: "claude-code" as const,
      runtimeRoot: join(root, "runtime"),
      skillSourceLookup: async (id: string) => `/fake/${id}`,
      mcpRegistry: registry,
      userClaudeMd: "",
      credentialsSource: source,
      profile: base([{ id: "claude-mem" }]),
    };
    const { runtimeDir } = await materializeRuntime(input);
    await writeFile(join(runtimeDir, ".config.json"), JSON.stringify({ numStartups: 9 }));
    for (let launch = 0; launch < 2; launch++) {
      await materializeRuntime(input);
      await expect(lstat(join(runtimeDir, ".claude.json"))).rejects.toThrow();
    }
    expect(await readJson(join(source, ".claude.json"))).toEqual({ numStartups: 1 });
  });

  test("an account switch on a cache hit does not pair the new tokens with the old identity", async () => {
    const account = async (name: string) => {
      const dir = join(root, name);
      await mkdir(dir);
      await writeFile(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: name } }));
      await writeFile(join(dir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: `tok-${name}`, refreshToken: `r-${name}`, expiresAt: Date.now() + 3_600_000 } }));
      return dir;
    };
    const a = await account("a");
    const input = {
      agent: "claude-code" as const,
      runtimeRoot: join(root, "runtime"),
      skillSourceLookup: async (id: string) => `/fake/${id}`,
      mcpRegistry: registry,
      userClaudeMd: "",
      credentialsSource: a,
      profile: base([{ id: "claude-mem" }]),
    };
    const { runtimeDir } = await materializeRuntime(input);
    await writeFile(join(runtimeDir, ".config.json"), JSON.stringify({ oauthAccount: { accountUuid: "b" } }));

    expect((await materializeRuntime(input)).rebuilt).toBe(false);
    await expect(stat(join(runtimeDir, ".config.json"))).rejects.toThrow();
    const live = await readJson(join(runtimeDir, ".claude.json"));
    expect(live.oauthAccount).toEqual({ accountUuid: "a" });
    expect(Object.keys(live.mcpServers as object)).toEqual(["claude-mem"]);
    expect(await readFile(join(runtimeDir, ".credentials.json"), "utf8")).toContain("tok-a");
  });

  // A folder left by an older cue can hold two files that name two accounts.
  for (const [config, legacy] of [["a", "b"], ["b", "a"]] as const) {
    for (const rebuild of [false, true]) {
      test(`.config.json of ${config}, .claude.json of ${legacy}, ${rebuild ? "rebuild" : "cache hit"}: no account gets the other's tokens`, async () => {
        const account = async (name: string) => {
          const dir = join(root, name);
          await mkdir(dir);
          await writeFile(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: name } }));
          await writeFile(join(dir, ".credentials.json"), tokens(name, 1));
          return dir;
        };
        const tokens = (name: string, hours: number) =>
          JSON.stringify({ claudeAiOauth: { accessToken: `tok-${name}`, refreshToken: `r-${name}`, expiresAt: Date.now() + hours * 3_600_000 } });
        const dirs = [await account("a"), await account("b")];
        const input = {
          agent: "claude-code" as const,
          runtimeRoot: join(root, "runtime"),
          skillSourceLookup: async (id: string) => `/fake/${id}`,
          mcpRegistry: registry,
          userClaudeMd: "",
          credentialsSource: dirs[0]!,
          profile: base([{ id: "claude-mem" }]),
        };
        const { runtimeDir } = await materializeRuntime(input);
        await writeFile(join(runtimeDir, ".config.json"), JSON.stringify({ oauthAccount: { accountUuid: config } }));
        await writeFile(join(runtimeDir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: legacy } }));
        await writeFile(join(runtimeDir, ".credentials.json"), tokens("b", 5));

        await rescueRuntimeCredentials(runtimeDir, dirs);
        await materializeRuntime(rebuild ? { ...input, profile: base([{ id: "gbrain" }]) } : input);
        await rescueRuntimeCredentials(runtimeDir, dirs);

        expect(await readFile(join(dirs[0]!, ".credentials.json"), "utf8")).toContain("tok-a");
        expect(await readFile(join(dirs[1]!, ".credentials.json"), "utf8")).toContain("tok-b");
        expect(await readFile(join(runtimeDir, ".credentials.json"), "utf8")).toContain("tok-a");
        expect((await readJson(join(runtimeDir, ".claude.json"))).oauthAccount).toEqual({ accountUuid: "a" });
      });
    }
  }

  test("two files naming two accounts both stay when the source names none", async () => {
    const source = join(root, "logged-out");
    await mkdir(source);
    const input = {
      agent: "claude-code" as const,
      runtimeRoot: join(root, "runtime"),
      skillSourceLookup: async (id: string) => `/fake/${id}`,
      mcpRegistry: registry,
      userClaudeMd: "",
      credentialsSource: source,
      profile: base([{ id: "claude-mem" }]),
    };
    const { runtimeDir } = await materializeRuntime(input);
    await writeFile(join(runtimeDir, ".config.json"), JSON.stringify({ oauthAccount: { accountUuid: "a" } }));
    await writeFile(join(runtimeDir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "b" } }));
    await materializeRuntime(input);
    expect((await readJson(join(runtimeDir, ".claude.json"))).oauthAccount).toEqual({ accountUuid: "b" });
  });

  test("a corrupt .config.json leaves .claude.json in place", async () => {
    const input = {
      agent: "claude-code" as const,
      runtimeRoot: join(root, "runtime"),
      skillSourceLookup: async (id: string) => `/fake/${id}`,
      mcpRegistry: registry,
      userClaudeMd: "",
      profile: base([{ id: "claude-mem" }]),
    };
    const { runtimeDir } = await materializeRuntime(input);
    await writeFile(join(runtimeDir, ".config.json"), "{");
    await materializeRuntime(input);
    expect(Object.keys((await readJson(join(runtimeDir, ".claude.json"))).mcpServers as object)).toEqual(["claude-mem"]);
  });

  test("a disabled MCP is evicted from .config.json too; the user's own MCP is never touched", async () => {
    const common = {
      agent: "claude-code" as const,
      runtimeRoot: join(root, "runtime"),
      skillSourceLookup: async (id: string) => `/fake/${id}`,
      mcpRegistry: registry,
      userClaudeMd: "",
    };
    const first = await materializeRuntime({ ...common, profile: base([{ id: "claude-mem" }, { id: "gbrain" }]) });
    const configJson = join(first.runtimeDir, ".config.json");
    await writeFile(
      configJson,
      JSON.stringify({ mcpServers: { userMcp: { command: "u" }, gbrain: { command: "gbrain", args: [] } } }),
    );

    await materializeRuntime({
      ...common,
      profile: base([{ id: "claude-mem" }]),
      disabledMcpIds: ["gbrain"],
    });
    const after = await readJson(configJson);
    expect(Object.keys(after.mcpServers as object).sort()).toEqual(["claude-mem", "userMcp"]);
  });

  test("no .config.json → none is created (a pre-2.1 client would otherwise start ignoring .claude.json)", async () => {
    const out = await materializeRuntime({
      agent: "claude-code" as const,
      runtimeRoot: join(root, "runtime"),
      skillSourceLookup: async (id: string) => `/fake/${id}`,
      mcpRegistry: registry,
      userClaudeMd: "",
      profile: base([{ id: "claude-mem" }]),
    });
    await expect(stat(join(out.runtimeDir, ".config.json"))).rejects.toThrow();
  });
});
