import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { materializeRuntime } from "./runtime-materializer";

const saved = ["CUE_REPO_ROOT", "CUE_LAZY_MCP", "XDG_CONFIG_HOME"].map((name) => [name, process.env[name]] as const);
let root: string;
afterEach(async () => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(root, { recursive: true, force: true });
});

describe.skipIf(!existsSync("/usr/bin/python3") || process.platform !== "linux")("lazy MCP from an installed package", () => {
  // The npm bundle cannot find the package from its own path; bin/cue.mjs passes it in CUE_REPO_ROOT.
  test("uses the proxy of the package named by CUE_REPO_ROOT", async () => {
    root = await mkdtemp(join(tmpdir(), "cue-lazy-pkg-"));
    await mkdir(join(root, "pkg", "bin"), { recursive: true });
    await writeFile(join(root, "pkg", "bin", "cue-mcp-lazy"), "");
    process.env.CUE_REPO_ROOT = join(root, "pkg");
    process.env.XDG_CONFIG_HOME = join(root, "config");
    delete process.env.CUE_LAZY_MCP;

    const build = () => materializeRuntime({
      profile: {
        name: "p", description: "t", agents: ["claude-code"], skills: { local: [], npx: [] },
        mcps: [{ id: "context7" }], plugins: [], env: {}, inheritanceChain: ["p"],
      },
      agent: "claude-code",
      runtimeRoot: join(root, "runtime"),
      skillSourceLookup: async (id: string) => `/fake/${id}`,
      mcpRegistry: { context7: { command: "context7-mcp", args: [] } },
      userClaudeMd: "",
    });

    const context7 = async () => {
      const { runtimeDir } = await build();
      return JSON.parse(await readFile(join(runtimeDir, ".claude.json"), "utf8")).mcpServers.context7;
    };
    expect((await context7()).args).toContain(join(root, "pkg", "bin", "cue-mcp-lazy"));

    // The package is gone (upgraded, or a deleted checkout): the same runtime must not keep the dead path.
    await rm(join(root, "pkg", "bin", "cue-mcp-lazy"));
    expect(await context7()).toEqual({ command: "context7-mcp", args: [] });
  });
});
