import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAllMcpIds } from "./mcp-catalog";
import { loadMcpRegistry } from "./runtime-install";
import { readUserMcps, toCodexMcpServer } from "./user-mcps";

let root: string;
const xdg = process.env.XDG_CONFIG_HOME;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "cue-user-mcps-"));
  mkdirSync(join(root, "cue"));
  process.env.XDG_CONFIG_HOME = root;
});
afterEach(() => {
  if (xdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = xdg;
  rmSync(root, { recursive: true, force: true });
});
const write = (text: string) => writeFileSync(join(root, "cue", "mcps.json"), text);

const server = { type: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer ${MY_TOKEN}" } };

test("a user server joins the catalog and both agents' registries, and wins over a shipped id", async () => {
  write(JSON.stringify({ mcpServers: { "my-own": server, medusa: server } }));
  expect(loadAllMcpIds()).toContain("my-own");
  const claude = await loadMcpRegistry("claude-code") as Record<string, unknown>;
  expect(claude["my-own"]).toEqual(server);
  expect(claude.medusa).toEqual(server);
  const codex = await loadMcpRegistry("codex") as Record<string, unknown>;
  expect(codex["my-own"]).toEqual({ url: server.url, bearer_token_env_var: "MY_TOKEN" });
});

test("a missing or broken file and entries without a command or url are ignored", () => {
  expect(readUserMcps()).toEqual({});
  write("{ not json");
  expect(readUserMcps()).toEqual({});
  write(JSON.stringify({ mcpServers: { empty: {}, text: "x", ok: { command: "node" } } }));
  expect(readUserMcps()).toEqual({ ok: { command: "node" } });
});

test("Codex headers become env var names where the value is only a reference", () => {
  expect(toCodexMcpServer({ url: "https://x", headers: { "X-Key": "${KEY}", "X-Team": "a", "X-Mixed": "Bearer ${B}" } }))
    .toEqual({ url: "https://x", env_http_headers: { "X-Key": "KEY" }, http_headers: { "X-Team": "a", "X-Mixed": "Bearer ${B}" } });
  expect(toCodexMcpServer({ command: "node", args: ["a"], type: "stdio" })).toEqual({ command: "node", args: ["a"] });
  expect(toCodexMcpServer({ command: "node", env: { API_KEY: "${API_KEY}", MODE: "fast" } }))
    .toEqual({ command: "node", env_vars: ["API_KEY"], env: { MODE: "fast" } });
});
