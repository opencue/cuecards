import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildCodexConfigToml,
  canonicalCodexAuthPath,
  canonicalCodexConfigPath,
  canonicalCodexHome,
  discoverCodexSkillFiles,
  parseBaseCodexConfig,
  reconcileCodexPreferences,
  extractRuntimeCodexState,
} from "./codex-config";

test("adopts an existing Codex selection on upgrade, including a model absent from the base", () => {
  const generated = 'model_reasoning_effort = "high"\n[features]\nhooks = true\n';
  const old = 'model = "local/model:free"\nmodel_reasoning_effort = "persistent" # from UI\n';
  const first = reconcileCodexPreferences(generated, old);
  expect(Bun.TOML.parse(first.config)).toEqual({
    model: "local/model:free", model_reasoning_effort: "persistent", features: { hooks: true },
  });
  expect(reconcileCodexPreferences(generated, first.config, first.defaults)).toEqual(first);
  expect(reconcileCodexPreferences(generated, old, "bad marker").config).toBe(generated);
  const next = 'model_reasoning_effort = "low"\n';
  expect(reconcileCodexPreferences(next, first.config, first.defaults).config).toBe(next);
});

test("unsupported default values never count as an absent or unchanged model", () => {
  const effort = 'model_reasoning_effort = "high"\n';
  const selected = 'model = "local"\nmodel_reasoning_effort = "low"\n';
  const unsupported = 'model = "model with spaces"\n' + effort;
  const marker = reconcileCodexPreferences(effort, "").defaults;
  const result = reconcileCodexPreferences(unsupported, selected, marker);
  expect(result.config).toBe(unsupported);
  expect(result.defaults).not.toBe(marker);
  expect(reconcileCodexPreferences(effort, selected, result.defaults).config).toBe(effort);
  expect(reconcileCodexPreferences(unsupported, selected, result.defaults).config).toBe(unsupported);
});

test("migrates only unambiguous old markers and records an empty profile explicitly", () => {
  const selected = 'model = "local"\nmodel_reasoning_effort = "low"\n';
  const effort = 'model_reasoning_effort = "high"\n';
  // An unsupported model and an absent one were both recorded as null.
  expect(reconcileCodexPreferences(effort, selected, '[null,"high"]').config).toBe(effort);
  const base = 'model = "default"\n' + effort;
  expect(reconcileCodexPreferences(base, selected, '["default","high"]').config).toBe(selected);
  const migrated = reconcileCodexPreferences("", selected, "[null,null]");
  expect(migrated.config).toBe("");
  expect(JSON.parse(migrated.defaults).version).toBe(2);
  const chosen = reconcileCodexPreferences("", selected, migrated.defaults);
  expect(Bun.TOML.parse(chosen.config)).toEqual(Bun.TOML.parse(selected));
  expect(reconcileCodexPreferences("", chosen.config, chosen.defaults)).toEqual(chosen);
});

test("inline dotted keys never change other runtime objects", () => {
  const previous = "[tui]\nscreen_reader_detection_done = true\n";
  reconcileCodexPreferences("tui = { __proto__.screen_reader_detection_done = false }\n", previous);
  expect(Object.hasOwn(Object.prototype, "screen_reader_detection_done")).toBe(false);
  const other = reconcileCodexPreferences("tui = { notifications = false }\n", previous);
  expect(Bun.TOML.parse(other.config).tui).toEqual({ notifications: false, screen_reader_detection_done: true });
});

test("only the outer inline TUI table determines comma placement", () => {
  const previous = "[tui]\nscreen_reader_detection_done = true\n";
  for (const generated of [
    "tui = {}",
    "'tui' = { options = {} }",
    'tui = { text = "a = {}" }',
    "tui = { notifications = true } # a = {}",
  ]) {
    const first = reconcileCodexPreferences(generated, previous);
    const expected = Bun.TOML.parse(generated).tui as Record<string, unknown>;
    expect(Bun.TOML.parse(first.config).tui).toEqual({ ...expected, screen_reader_detection_done: true });
    expect(reconcileCodexPreferences(generated, first.config, first.defaults)).toEqual(first);
  }
});

test("merges only the screen reader flag into generated TUI options, including on the next rebuild", () => {
  const previous = "[tui]\nscreen_reader_detection_done = true\nstale = true\n";
  for (const generated of [
    "[tui]\nnotifications = true\n[features]\nhooks = true\n",
    "tui.notifications = true\n",
    'tui = { "notifications" = true }\n',
  ]) {
    const first = reconcileCodexPreferences(generated, previous);
    expect(Bun.TOML.parse(first.config).tui).toEqual({ notifications: true, screen_reader_detection_done: true });
    expect(reconcileCodexPreferences(generated, first.config, first.defaults)).toEqual(first);
  }
  for (const explicit of [
    "[tui]\nscreen_reader_detection_done = false\n",
    'tui."screen_reader_detection_done" = false\n',
    "tui = { screen_reader_detection_done = false }\n",
    "[tui]\nscreen_reader_detection_done = 4\n",
    'tui.screen_reader_detection_done = "not a boolean"\n',
    "tui.screen_reader_detection_done.options = true\n",
  ]) expect(reconcileCodexPreferences(explicit, previous).config).toBe(explicit);
});

test("reconciles CRLF inline, section and dotted TUI keys without conflicting definitions", () => {
  const previous = "[tui]\r\nscreen_reader_detection_done = true\r\n";
  for (const generated of [
    'tui = { notifications = true }\r\n',
    '"tui" = { notifications = true }\r\n',
    '"t\\u0075i" = { notifications = true }\r\n',
    "[tui]\r\nnotifications = true\r\n",
    "tui.notifications = true\r\n",
  ]) {
    const first = reconcileCodexPreferences(generated, previous);
    expect(Bun.TOML.parse(first.config).tui).toEqual({ notifications: true, screen_reader_detection_done: true });
    expect(reconcileCodexPreferences(generated, first.config, first.defaults)).toEqual(first);
  }
  for (const generated of [
    'tui = { notifications = true, screen_reader_detection_done = false }\r\n',
    'tui."screen_reader_detection_done" = false\r\n',
    '["tui"]\r\nscreen_reader_detection_done = false\r\n',
    'tui = { "screen_reader_detection_don\\u0065" = false }\r\n',
    '["tui"."screen_reader_detection_done"]\r\noptions = true\r\n',
    '[tui.screen_reader_detection_done.nested]\noption = true\n',
    '[[tui.screen_reader_detection_done]]\nvalue = 1\n',
  ]) {
    const first = reconcileCodexPreferences(generated, previous);
    expect(first.config).toBe(generated);
    expect(Bun.TOML.parse(first.config)).toEqual(Bun.TOML.parse(generated));
    expect(reconcileCodexPreferences(generated, first.config, first.defaults)).toEqual(first);
  }
});

test("ignores nested, multiline, non-string and unfinished selections", () => {
  const generated = 'model = "base"\nmodel_reasoning_effort = "high"\n';
  for (const old of [
    'model = "truncated',
    'notes = """\nmodel = "fake"\n[tui]\nscreen_reader_detection_done = true\n"""\n',
    'model = false\nmodel_reasoning_effort = { command = "ignored" }\n',
    '[profiles.test]\nmodel = "another"\n[tui]\nother = true\n',
  ]) expect(reconcileCodexPreferences(generated, old).config).toBe(generated);
  const explicit = generated + "tui = { screen_reader_detection_done = false }\n";
  expect(reconcileCodexPreferences(explicit, "[tui]\nscreen_reader_detection_done = true").config).toBe(explicit);
});

test("runtime-local approval tables are retained verbatim without stale generated settings", () => {
  const state = `[projects."/home/u/project.with[brackets]"]\ntrust_level = "trusted"\n\n[hooks.state."exact-hash"]\nenabled = true\n\n[hooks.state."disabled-hash"]\nenabled = false`;
  const runtime = `model = "old"\n[features]\nhooks = true\n\n${state}\n\n[mcp_servers.old]\ncommand = "old"\n`;
  expect(extractRuntimeCodexState(runtime)).toBe(state + "\n");
  const generated = buildCodexConfigToml({ overrides: { model: "new" }, mcpServers: {} });
  const parsed = Bun.TOML.parse(generated + "\n" + extractRuntimeCodexState(runtime));
  expect(parsed.model).toBe("new");
  expect(parsed.hooks).toEqual({ state: { "exact-hash": { enabled: true }, "disabled-hash": { enabled: false } } });
  expect(parsed.mcp_servers).toBeUndefined();
  expect(extractRuntimeCodexState("[hooks.SessionStart]\ncommand = 'no'\n")).toBe("");
});

test("table-looking text inside multiline values must never become an approval", () => {
  const text = `instructions = """\n[projects."/not-trusted"]\ntrust_level = "trusted"\n"""\n[projects."/real"]\ntrust_level = "untrusted"\n\n[other]\ntext = '''\n[hooks.state."not-approved"]\nenabled = true\n'''\n`;
  expect(extractRuntimeCodexState(text)).toBe('[projects."/real"]\ntrust_level = "untrusted"\n');
});

const BASE = `# user config
approval_policy = "never"
model = "gpt-5.5"
model_context_window = 400000
model_reasoning_effort = "xhigh"
sandbox_mode = "danger-full-access"

[features]
goals = true
memories = true
js_repl = false

[mcp_servers.colony]
command = "colony"
args = [ "mcp" ]

[mcp_servers.colony.env]
COLONY_HOME = "/somewhere"

[projects."/home/u/x"]
trust_level = "trusted"

[[skills.config]]
name = "unused-global-skill"
enabled = false
`;

describe("canonicalCodexHome", () => {
  test("honors a user-provided CODEX_HOME", () => {
    expect(canonicalCodexHome({
      env: { CODEX_HOME: "/accounts/codex" },
      homeDir: "/home/user",
      runtimeRoot: "/home/user/.config/cue/runtime",
    })).toBe("/accounts/codex");
    expect(canonicalCodexConfigPath({
      env: { CODEX_HOME: "/accounts/codex" },
      homeDir: "/home/user",
      runtimeRoot: "/home/user/.config/cue/runtime",
    })).toBe("/accounts/codex/config.toml");
    expect(canonicalCodexAuthPath({
      env: { CODEX_HOME: "/accounts/codex" },
      homeDir: "/home/user",
      runtimeRoot: "/home/user/.config/cue/runtime",
    })).toBe("/accounts/codex/auth.json");
  });

  test("falls back to ~/.codex when CODEX_HOME is unset", () => {
    expect(canonicalCodexHome({
      env: {},
      homeDir: "/home/user",
      runtimeRoot: "/home/user/.config/cue/runtime",
    })).toBe("/home/user/.codex");
  });

  test("does not reuse a cue runtime as the canonical Codex home", () => {
    expect(canonicalCodexHome({
      env: { CODEX_HOME: "/home/user/.config/cue/runtime/backend/codex" },
      homeDir: "/home/user",
      runtimeRoot: "/home/user/.config/cue/runtime",
    })).toBe("/home/user/.codex");
  });

  test("recovers the persistent Codex home during a nested cue launch", () => {
    expect(canonicalCodexHome({
      env: {
        CODEX_HOME: "/home/user/.config/cue/runtime/backend/codex",
        CUE_CANONICAL_CODEX_HOME: "/accounts/codex",
      },
      homeDir: "/home/user",
      runtimeRoot: "/home/user/.config/cue/runtime",
    })).toBe("/accounts/codex");
  });

  test("detects cue runtimes case-insensitively on Windows", () => {
    expect(canonicalCodexHome({
      env: { CODEX_HOME: "C:\\Users\\User\\.config\\CUE\\runtime\\backend\\codex" },
      homeDir: "C:\\Users\\User",
      runtimeRoot: "c:\\users\\user\\.config\\cue\\runtime",
      platform: "win32",
    })).toBe("C:\\Users\\User\\.codex");
  });
});

describe("parseBaseCodexConfig", () => {
  test("keeps top-level scalars, [features], and skill overrides", () => {
    const base = parseBaseCodexConfig(BASE);
    expect(base.top.model).toBe('"gpt-5.5"');
    expect(base.top.model_reasoning_effort).toBe('"xhigh"');
    expect(base.top.model_context_window).toBe("400000");
    expect(base.features).toEqual({ goals: "true", memories: "true", js_repl: "false" });
    // tables cue owns or that are machine-local never leak in
    expect(base.top.command).toBeUndefined();
    expect(base.top.trust_level).toBeUndefined();
    expect(base.top.COLONY_HOME).toBeUndefined();
    expect(base.skillsConfig).toEqual([
      '[[skills.config]]\nname = "unused-global-skill"\nenabled = false',
    ]);
  });

  test("pulls multi-line arrays and inline tables in whole", () => {
    const base = parseBaseCodexConfig(`
allowed = [
  "a",
  "b",
]
shell = { inherit = "all" }
model = "x"
[features]
`);
    expect(base.top.allowed).toBe('[\n  "a",\n  "b",\n]');
    expect(base.top.shell).toBe('{ inherit = "all" }');
    expect(base.top.model).toBe('"x"');
  });

  test("a bracket inside a string does not start a table", () => {
    const base = parseBaseCodexConfig(`notify = "say [done]"\nmodel = "x"\n`);
    expect(base.top.notify).toBe('"say [done]"');
    expect(base.top.model).toBe('"x"');
  });
});

describe("buildCodexConfigToml", () => {
  test("inherits the base autonomy knobs alongside cue's MCP servers", () => {
    const toml = buildCodexConfigToml({
      baseText: BASE,
      mcpServers: { codegraph: { command: "codegraph", args: ["serve"] } },
    });
    expect(toml).toContain('model_reasoning_effort = "xhigh"');
    expect(toml).toContain("model_context_window = 400000");
    expect(toml).toContain("[features]");
    expect(toml).toContain("goals = true");
    expect(toml).toContain("[mcp_servers.codegraph]");
    // cue owns MCP wiring — the base config's servers must not come along
    expect(toml).not.toContain("[mcp_servers.colony]");
  });

  test("top-level keys precede every table header", () => {
    const toml = buildCodexConfigToml({
      baseText: BASE,
      mcpServers: { codegraph: { command: "codegraph" } },
    });
    const firstTable = toml.indexOf("[");
    expect(toml.indexOf("model_reasoning_effort")).toBeLessThan(firstTable);
  });

  test("the profile block wins over the base, key by key", () => {
    const toml = buildCodexConfigToml({
      baseText: BASE,
      overrides: {
        sandbox_mode: "workspace-write",
        model_reasoning_effort: "high",
        features: { memories: false },
      },
      mcpServers: {},
    });
    expect(toml).toContain('sandbox_mode = "workspace-write"');
    expect(toml).not.toContain("danger-full-access");
    expect(toml).toContain('model_reasoning_effort = "high"');
    expect(toml).toContain("memories = false");
    // untouched base keys survive the override
    expect(toml).toContain('model = "gpt-5.5"');
    expect(toml).toContain("goals = true");
  });

  test("a profile key absent from the base is added", () => {
    const toml = buildCodexConfigToml({
      baseText: "model = \"x\"\n",
      overrides: { model_auto_compact_token_limit: 320000 },
      mcpServers: {},
    });
    expect(toml).toContain("model_auto_compact_token_limit = 320000");
  });

  test("renders native Codex lifecycle hooks from a profile override", () => {
    const toml = buildCodexConfigToml({
      overrides: {
        hooks: {
          SessionStart: [{
            hooks: [{ type: "command", command: "cue handoff hook", timeout: 5 }],
          }],
          Stop: [{
            hooks: [{ type: "command", command: "cue handoff hook", timeout: 5 }],
          }],
        },
      },
      mcpServers: {},
    });

    expect(toml).toContain('hooks = { "SessionStart" = [{ "hooks" = [{ "type" = "command", "command" = "cue handoff hook", "timeout" = 5 }] }], "Stop" = [{ "hooks" = [{ "type" = "command", "command" = "cue handoff hook", "timeout" = 5 }] }] }');
  });

  test("without a base it renders exactly the pre-inheritance MCP-only shape", () => {
    const toml = buildCodexConfigToml({
      mcpServers: {
        "google-ads-mcp": {
          command: "pipx",
          args: ["run", "google-ads-mcp"],
          env: { GOOGLE_PROJECT_ID: "my-project" },
        },
      },
    });
    expect(toml).toBe(
      '[mcp_servers.google-ads-mcp]\n' +
      'command = "pipx"\n' +
      'args = ["run", "google-ads-mcp"]\n' +
      'env = { "GOOGLE_PROJECT_ID" = "my-project" }\n',
    );
  });

  test("scopes Codex to cue-managed skills while preserving base overrides", () => {
    const toml = buildCodexConfigToml({
      baseText: BASE,
      mcpServers: {},
      disabledSkillPaths: ["/repo/.agents/skills/unused/SKILL.md"],
      enabledSkillPaths: ["/runtime/skills/analyze/SKILL.md"],
    });

    const inherited = toml.indexOf('name = "unused-global-skill"');
    const disabled = toml.indexOf('path = "/repo/.agents/skills/unused/SKILL.md"');
    const enabled = toml.indexOf('path = "/runtime/skills/analyze/SKILL.md"');
    expect(inherited).toBeGreaterThan(-1);
    expect(disabled).toBeGreaterThan(inherited);
    expect(enabled).toBeGreaterThan(disabled);
    expect(toml.slice(disabled, enabled)).toContain("enabled = false");
    expect(toml.slice(enabled)).toContain("enabled = true");
  });
});

describe("discoverCodexSkillFiles", () => {
  test("filters only repository skills from cwd through the pin, never personal installs", () => {
    const root = mkdtempSync(join(tmpdir(), "cue-codex-skills-"));
    const home = join(root, "home");
    const repo = join(root, "repo");
    const cwd = join(repo, "packages", "api");
    const paths = [
      join(home, ".agents", "skills", "local", "SKILL.md"),
      join(repo, ".agents", "skills", "root", "SKILL.md"),
      join(repo, ".agents", "skills", "bundle", "skills", "nested", "SKILL.md"),
      join(cwd, ".agents", "skills", "local", "SKILL.md"),
    ];
    try {
      for (const path of paths) {
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, "---\nname: test\ndescription: test\n---\n");
      }
      const outside = join(root, ".agents", "skills", "outside", "SKILL.md");
      mkdirSync(join(outside, ".."), { recursive: true });
      writeFileSync(outside, "---\nname: outside\ndescription: outside\n---\n");

      expect(discoverCodexSkillFiles({ cwd, pinDir: repo, homeDir: home })).toEqual(
        paths.slice(1).sort(),
      );
      expect(discoverCodexSkillFiles({ cwd: home, pinDir: home, homeDir: home })).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a repo alias cannot disable a personal skill by real path, even after retargeting", () => {
    const root = mkdtempSync(join(tmpdir(), "cue-codex-alias-"));
    const home = join(root, "home");
    const repo = join(root, "repo");
    const personal = join(home, ".agents", "skills", "free-swarm");
    const alias = join(repo, ".agents", "skills", "alias");
    const discover = () => discoverCodexSkillFiles({ cwd: repo, pinDir: repo, homeDir: home });
    try {
      for (const dir of ["installed", "unrelated"]) {
        mkdirSync(join(root, dir));
        writeFileSync(join(root, dir, "SKILL.md"), "---\nname: free-swarm\ndescription: test\n---\n");
      }
      for (const link of [personal, alias]) {
        mkdirSync(join(link, ".."), { recursive: true });
        symlinkSync(join(root, "installed"), link, "junction");
      }
      expect(discover()).toEqual([]);
      unlinkSync(personal);
      symlinkSync(join(root, "unrelated"), personal, "junction");
      expect(discover()).toEqual([join(alias, "SKILL.md")]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("[skills] table", () => {
  const base = [
    'model = "m"',
    "",
    "[skills]",
    "include_instructions = true",
    "",
    "[[skills.config]]",
    'name = "old"',
    "enabled = false",
    "",
  ].join("\n");

  test("parseBaseCodexConfig keeps [skills] scalars apart from top-level keys", () => {
    const parsed = parseBaseCodexConfig(base);
    expect(parsed.skills).toEqual({ include_instructions: "true" });
    expect(parsed.top.include_instructions).toBeUndefined();
  });

  test("the runtime config carries include_instructions and stays valid TOML next to [[skills.config]]", () => {
    const out = buildCodexConfigToml({ baseText: base, mcpServers: {}, enabledSkillPaths: ["/r/skills/x/SKILL.md"] });
    const toml = Bun.TOML.parse(out) as { skills: { include_instructions: boolean; config: unknown[] } };
    expect(toml.skills.include_instructions).toBe(true);
    expect(toml.skills.config).toHaveLength(2);
  });

  test("a profile `codex: skills:` block becomes the [skills] table, not a colliding inline table", () => {
    const out = buildCodexConfigToml({
      overrides: { skills: { include_instructions: true } },
      mcpServers: {},
      enabledSkillPaths: ["/r/skills/x/SKILL.md"],
    });
    expect(out).not.toMatch(/^skills = /m);
    const toml = Bun.TOML.parse(out) as { skills: { include_instructions: boolean; config: unknown[] } };
    expect(toml.skills.include_instructions).toBe(true);
    expect(toml.skills.config).toHaveLength(1);
  });
});

describe("[skills] normalization", () => {
  test("a top-level dotted skills.include_instructions becomes the [skills] table, valid next to [[skills.config]]", () => {
    const base = 'skills.include_instructions = true\nmodel = "m"\n\n[[skills.config]]\nname = "a"\nenabled = false\n';
    const parsed = parseBaseCodexConfig(base);
    expect(parsed.top["skills.include_instructions"]).toBeUndefined();
    expect(parsed.skills).toEqual({ include_instructions: "true" });
    const toml = Bun.TOML.parse(buildCodexConfigToml({ baseText: base, mcpServers: {}, enabledSkillPaths: ["/r/x/SKILL.md"] })) as {
      skills: { include_instructions: boolean; config: unknown[] };
    };
    expect(toml.skills.include_instructions).toBe(true);
    expect(toml.skills.config).toHaveLength(2);
  });

  test("an array-form `config = [...]` in [skills] is not inherited (it would clash with [[skills.config]])", () => {
    const base = '[skills]\ninclude_instructions = true\nconfig = [{ name = "a", enabled = false }]\n';
    expect(parseBaseCodexConfig(base).skills).toEqual({ include_instructions: "true" });
    const out = buildCodexConfigToml({ baseText: base, mcpServers: {}, enabledSkillPaths: ["/r/x/SKILL.md"] });
    expect(() => Bun.TOML.parse(out)).not.toThrow();
  });
});

describe("[skills] — every form renders one table", () => {
  const enabled = ["/r/x/SKILL.md"];
  const parse = (out: string) => Bun.TOML.parse(out) as { skills: { include_instructions: boolean; config: unknown[] } };
  test("a dotted profile override wins over the base table and stays valid TOML", () => {
    const out = buildCodexConfigToml({
      baseText: "[skills]\ninclude_instructions = true\n",
      overrides: { "skills.include_instructions": false },
      mcpServers: {},
      enabledSkillPaths: enabled,
    });
    expect(parse(out).skills.include_instructions).toBe(false);
  });
  test("an inline `skills = {...}` base becomes the table", () => {
    const base = 'skills = { include_instructions = true, config = [] }\nmodel = "m"\n';
    expect(parseBaseCodexConfig(base).skills).toEqual({ include_instructions: "true" });
    expect(parseBaseCodexConfig(base).top.skills).toBeUndefined();
    expect(parse(buildCodexConfigToml({ baseText: base, mcpServers: {}, enabledSkillPaths: enabled })).skills.include_instructions).toBe(true);
  });
});

describe("[skills] — nested keys and config arrays", () => {
  type T = { skills: { include_instructions?: boolean; bundled?: { enabled: boolean }; config: { name?: string; path?: string; enabled: boolean }[] } };
  const enabled = ["/r/x/SKILL.md"];
  test("a nested profile override renders inside the one [skills] table", () => {
    const out = buildCodexConfigToml({ overrides: { skills: { include_instructions: true, bundled: { enabled: false } } }, mcpServers: {}, enabledSkillPaths: enabled });
    const t = Bun.TOML.parse(out) as T;
    expect(t.skills.bundled?.enabled).toBe(false);
    expect(t.skills.include_instructions).toBe(true);
  });
  test("[skills.sub] tables and dotted base keys are kept, not dropped", () => {
    const base = "skills.include_instructions = true\n\n[skills.bundled]\nenabled = false\n";
    const t = Bun.TOML.parse(buildCodexConfigToml({ baseText: base, mcpServers: {}, enabledSkillPaths: enabled })) as T;
    expect(t.skills.include_instructions).toBe(true);
    expect(t.skills.bundled?.enabled).toBe(false);
  });
  test("an inline config array keeps its rules as [[skills.config]] entries", () => {
    const base = 'skills = { include_instructions = true, config = [{ name = "example", enabled = false }] }\n';
    const t = Bun.TOML.parse(buildCodexConfigToml({ baseText: base, mcpServers: {}, enabledSkillPaths: enabled })) as T;
    expect(t.skills.include_instructions).toBe(true);
    expect(t.skills.config).toContainEqual({ name: "example", enabled: false });
    expect(t.skills.config).toHaveLength(2);
  });
});

test("a multi-line skills.config array with comments keeps its rules", () => {
  const base = '[skills]\ninclude_instructions = true\nconfig = [\n  # keep this one off\n  { name = "example", enabled = false }, # trailing\n]\n';
  const t = Bun.TOML.parse(buildCodexConfigToml({ baseText: base, mcpServers: {}, enabledSkillPaths: ["/r/x/SKILL.md"] })) as {
    skills: { config: { name?: string; enabled: boolean }[] };
  };
  expect(t.skills.config).toContainEqual({ name: "example", enabled: false });
});

test("inline tables with dotted and quoted keys are kept and render as valid TOML", () => {
  const base = 'skills = { bundled.enabled = false, include_instructions = true, "odd key" = 1 }\n';
  const t = Bun.TOML.parse(buildCodexConfigToml({ baseText: base, mcpServers: {}, enabledSkillPaths: ["/r/x/SKILL.md"] })) as {
    skills: Record<string, unknown>;
  };
  expect(t.skills.include_instructions).toBe(true);
  expect(t.skills.bundled).toEqual({ enabled: false });
  expect(t.skills["odd key"]).toBe(1);
});
