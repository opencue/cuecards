import { describe, expect, test } from "bun:test";

import { buildMcpRows, formatMemBytes, renderMcpFrame, selectionWithoutMenu, type McpRow } from "./mcp-picker";

describe("buildMcpRows", () => {
  const needed = new Map([
    ["hostinger-api", { skills: ["hostinger/dns"], source: "implicit" as const }],
  ]);

  test("separates pinned (always-on) from prunable rows", () => {
    const { prunable, pinnedIds } = buildMcpRows({
      profileMcpIds: ["codegraph", "gbrain", "hostinger-api"],
      pinned: new Set(["codegraph"]),
      needed,
    });
    expect(pinnedIds).toEqual(["codegraph"]);
    expect(prunable.map((r) => r.id)).toEqual(["gbrain", "hostinger-api"]);
  });

  test("default-on: every prunable row pre-selected, grouped by skill reference", () => {
    const { prunable } = buildMcpRows({
      profileMcpIds: ["gbrain", "hostinger-api"],
      pinned: new Set(),
      needed,
    });
    const ha = prunable.find((r) => r.id === "hostinger-api")!;
    expect(ha.preselect).toBe(true);
    expect(ha.group).toBe("used");
    expect(ha.hint).toContain("hostinger/dns");

    // Unreferenced MCPs are now also checked by default (opt-out), grouped
    // under "unused" with a reason.
    const gb = prunable.find((r) => r.id === "gbrain")!;
    expect(gb.preselect).toBe(true);
    expect(gb.group).toBe("unused");
    expect(gb.hint).toContain("no active skill references it");
  });

  test("compacts a multi-skill reason to lead + '+N'", () => {
    const { prunable } = buildMcpRows({
      profileMcpIds: ["some-mcp"],
      pinned: new Set(),
      needed: new Map([
        ["some-mcp", { skills: ["marketing/cue-rec", "design/headless-gif-demo"], source: "explicit" as const }],
      ]),
    });
    expect(prunable[0].hint).toBe("marketing/cue-rec +1");
  });

  test("curated default-off MCPs start unchecked even when a skill references them", () => {
    const { prunable } = buildMcpRows({
      profileMcpIds: ["cue-tty-watch", "postiz", "lightpanda"],
      pinned: new Set(),
      needed: new Map([
        ["cue-tty-watch", { skills: ["marketing/cue-rec"], source: "explicit" as const }],
        ["lightpanda", { skills: ["browser/lightpanda"], source: "explicit" as const }],
      ]),
    });
    // Referenced but curated-off → unchecked, still truthfully in the used group.
    const tty = prunable.find((r) => r.id === "cue-tty-watch")!;
    expect(tty.preselect).toBe(false);
    expect(tty.group).toBe("used");
    expect(tty.hint).toBe("off by default");

    // Unreferenced + curated-off → unchecked under unused.
    const pz = prunable.find((r) => r.id === "postiz")!;
    expect(pz.preselect).toBe(false);
    expect(pz.group).toBe("unused");
    expect(pz.hint).toBe("off by default");

    // A normal referenced MCP is unaffected — still on.
    expect(prunable.find((r) => r.id === "lightpanda")!.preselect).toBe(true);
  });

  test("matches needed/pinned case-insensitively but keeps original casing", () => {
    const { prunable, pinnedIds } = buildMcpRows({
      profileMcpIds: ["Higgsfield", "CodeGraph"],
      pinned: new Set(["codegraph"]),
      needed: new Map([["higgsfield", { skills: ["x"], source: "explicit" as const }]]),
    });
    expect(pinnedIds).toEqual(["CodeGraph"]); // original casing preserved
    const hf = prunable.find((r) => r.id === "Higgsfield")!;
    expect(hf.preselect).toBe(true);
    expect(hf.group).toBe("used");
  });

  test("initialDisabled (remembered review) owns the initial state over all defaults", () => {
    const { prunable } = buildMcpRows({
      profileMcpIds: ["gbrain", "hostinger-api", "cue-tty-watch"],
      pinned: new Set(),
      needed,
      initialDisabled: new Set(["gbrain"]),
    });
    // Remembered-off → unchecked, even though the default is on.
    expect(prunable.find((r) => r.id === "gbrain")!.preselect).toBe(false);
    // Not in the remembered disable-list → checked, even for a curated
    // DEFAULT_OFF MCP (the user explicitly kept it in the last review).
    expect(prunable.find((r) => r.id === "cue-tty-watch")!.preselect).toBe(true);
    // Untouched default-on row stays on; hint/group unchanged.
    const ha = prunable.find((r) => r.id === "hostinger-api")!;
    expect(ha.preselect).toBe(true);
    expect(ha.group).toBe("used");
  });

  test("initialDisabled matches case-insensitively", () => {
    const { prunable } = buildMcpRows({
      profileMcpIds: ["Higgsfield"],
      pinned: new Set(),
      needed: new Map(),
      initialDisabled: new Set(["higgsfield"]),
    });
    expect(prunable[0].preselect).toBe(false);
  });
});

describe("selectionWithoutMenu", () => {
  const input = {
    profileMcpIds: ["codegraph", "postgres"],
    pinned: new Set(["codegraph"]),
    needed: new Map(),
    initialDisabled: new Set(["postgres"]),
    memory: new Map([["postgres", { label: "down" }]]),
  };

  test("keeps the preset choice when every listed server is down and unused", () => {
    expect(selectionWithoutMenu(input)).toEqual(new Set(["codegraph"]));
    expect(selectionWithoutMenu({ ...input, initialDisabled: new Set() }))
      .toEqual(new Set(["codegraph", "postgres"]));
  });

  test("leaves the decision to the menu when a server is used, running or unmeasured", () => {
    const needed = new Map([["postgres", { skills: ["sql"], source: "explicit" as const }]]);
    expect(selectionWithoutMenu({ ...input, needed })).toBeNull();
    expect(selectionWithoutMenu({ ...input, memory: new Map([["postgres", { label: "~60 MB" }]]) })).toBeNull();
    expect(selectionWithoutMenu({ ...input, memory: undefined })).toBeNull();
  });
});

describe("renderMcpFrame", () => {
  // styleText emits ANSI under bun test, so strip it before asserting on text.
  const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
  const rows: McpRow[] = [
    { id: "lightpanda", preselect: true, group: "used", hint: "browser/lightpanda" },
    { id: "coolify", preselect: true, group: "used", hint: "deployment/coolify" },
    { id: "gbrain", preselect: true, group: "unused", hint: "no active skill references it" },
  ];

  test("renders ASCII checkboxes reflecting selection", () => {
    const frame = strip(renderMcpFrame({ rows, cursor: 0, selected: new Set(["lightpanda", "coolify"]) }));
    expect(frame).toContain("[x] lightpanda");
    expect(frame).toContain("[x] coolify");
    expect(frame).toContain("[ ] gbrain"); // not selected → empty box
  });

  test("renders both group headers with totals", () => {
    const frame = strip(renderMcpFrame({ rows, cursor: 0, selected: new Set() }));
    expect(frame).toContain("Used by active skills");
    expect(frame).toContain("Not referenced (optional)");
    // counts: 2 used, 1 unused (rendered after the rule)
    expect(frame).toMatch(/Used by active skills .*2/);
    expect(frame).toMatch(/Not referenced \(optional\) .*1/);
  });

  test("footer reports the live on/total count", () => {
    const frame = strip(renderMcpFrame({ rows, cursor: 0, selected: new Set(["lightpanda"]) }));
    expect(frame).toContain("1 of 3 on");
  });

  test("makes Enter visible before the options even in a narrow terminal", () => {
    const lines = strip(renderMcpFrame({
      rows, cursor: 0, selected: new Set(), columns: 44,
    })).split("\n");
    const enter = lines.findIndex((line) => line.includes("Press Enter to continue"));
    const firstOption = lines.findIndex((line) => line.includes("[ ] lightpanda"));
    expect(enter).toBeGreaterThanOrEqual(0);
    expect(enter).toBeLessThan(firstOption);
    expect(lines.every((line) => line.length <= 44)).toBe(true);
  });

  test("keeps similar MCP IDs distinguishable when the terminal is narrow", () => {
    const ids = ["example-long-namespaced-test-server-one", "example-long-namespaced-test-server-two"];
    const frame = strip(renderMcpFrame({
      rows: ids.map((id) => ({ ...rows[0], id })),
      cursor: 0,
      selected: new Set(),
      columns: 32,
    }));
    for (const id of ids) expect(frame).toContain(id);
  });

  test("cursor row carries the › marker", () => {
    const frame = strip(renderMcpFrame({ rows, cursor: 1, selected: new Set() }));
    expect(frame).toContain("› [ ] coolify");
  });

  describe("memory column", () => {
    const MB = 1024 * 1024;
    const mrows: McpRow[] = [
      { id: "supabase", preselect: true, group: "used", hint: "no active skill references it", memoryLabel: "~140 MB", memoryBytes: 140 * MB },
      { id: "codegraph2", preselect: true, group: "used", hint: "x", memoryLabel: "~80 MB", memoryBytes: 80 * MB },
      { id: "remote-one", preselect: true, group: "unused", hint: "y", memoryLabel: "?" },
    ];

    test("no memory column or hint when no row carries a label", () => {
      const frame = strip(renderMcpFrame({ rows, cursor: 0, selected: new Set(["lightpanda"]) }));
      expect(frame).not.toContain("MB");
      expect(frame).not.toContain("Measure with");
      expect(frame).toContain("1 of 3 on\n");
    });

    test("builds '?' for rows missing from a provided map; none without a map", () => {
      const base = { profileMcpIds: ["a", "B"], pinned: new Set<string>(), needed: new Map() };
      const withMap = buildMcpRows({ ...base, memory: new Map([["b", { label: "~5 MB", bytes: 5 * MB }]]) });
      expect(withMap.prunable.map((r) => r.memoryLabel)).toEqual(["?", "~5 MB"]);
      expect(buildMcpRows(base).prunable.every((r) => r.memoryLabel === undefined)).toBe(true);
    });

    test("renders right-aligned column before the reason, totals update live", () => {
      const f1 = strip(renderMcpFrame({ rows: mrows, cursor: 0, selected: new Set(["supabase", "codegraph2"]), columns: 100 }));
      expect(f1).toMatch(/\[x\] supabase\s+~140 MB  no active skill references it/);
      expect(f1).toMatch(/\[x\] codegraph2\s+ ~80 MB  x/);
      expect(f1).toContain("2 of 3 on · ~220 MB");
      expect(f1).toContain("Measure with: cue mcps measure --all");
      const f2 = strip(renderMcpFrame({ rows: mrows, cursor: 0, selected: new Set(["supabase"]), columns: 100 }));
      expect(f2).toContain("1 of 3 on · ~140 MB");
      const f3 = strip(renderMcpFrame({ rows: mrows, cursor: 0, selected: new Set(["supabase", "remote-one"]), columns: 100 }));
      expect(f3).toContain("2 of 3 on · ~140 MB + 1 unmeasured");
    });

    test("narrow terminal drops the reason before the memory column", () => {
      const lines = strip(renderMcpFrame({ rows: mrows, cursor: 0, selected: new Set(["supabase"]), columns: 34 })).split("\n");
      const row = lines.find((l) => l.includes("supabase"))!;
      expect(row).toContain("~140 MB");
      expect(row).not.toContain("no active");
      expect(lines.every((l) => l.length <= 34)).toBe(true);
    });

    test("formatMemBytes", () => {
      expect(formatMemBytes(420 * MB)).toBe("~420 MB");
      expect(formatMemBytes(1536 * MB)).toBe("~1.5 GB");
    });
  });
});
