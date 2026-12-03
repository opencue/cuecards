import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../index.ts", import.meta.url));
let temp: string;
let project: string;
let bin: string;
let reports: string;

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), "cue-check-test-"));
  project = join(temp, "project with spaces");
  bin = join(temp, "bin");
  reports = join(temp, "tmp");
  for (const dir of [project, bin, reports]) mkdirSync(dir);
  for (const extension of ["pro", "sch", "pcb"]) {
    writeFileSync(join(project, `board.kicad_${extension}`), "unchanged");
  }
  writeFileSync(join(bin, "kicad-cli"), `#!${process.execPath}
const args = process.argv.slice(2);
const mode = process.env.KICAD_TEST_MODE;
const { writeFileSync, readFileSync, realpathSync, lstatSync } = require("node:fs");
const { basename, dirname, join } = require("node:path");
if (args.length !== 8 || args[2] !== "--format" || args[3] !== "json" ||
    args[4] !== "--exit-code-violations" || args[5] !== "--output" ||
    !dirname(args[6]).startsWith(realpathSync(process.env.KICAD_TEST_SCRATCH_ROOT) + "/") ||
    !lstatSync(args[7]).isFile() ||
    basename(args[7]) !== (args[0] === "sch" ? "board.kicad_sch" : "board.kicad_pcb")) {
  console.error("Bad KiCad CLI invocation", args);
  process.exit(3);
}
if (mode === "failed" && args[0] === "pcb") {
  console.error("Failed to load board");
  process.exit(3);
}
if (args[0] === "pcb") {
  if (mode === "rules" && readFileSync(join(dirname(args[7]), "board.kicad_dru"), "utf8") !== "custom rules") {
    process.exit(3);
  }
  // KiCad 10 writes a local settings sidecar beside its input board.
  writeFileSync(join(dirname(args[7]), "board.kicad_prl"), "local settings");
}
const erc = {severity:"error", description:"Undriven power pin", items:[{description:"Symbol U1 Pin 8 [V+]"}]};
const drc = {severity:"warning", description:"Unconnected pad", items:[{description:"Pad 2 [GND] of R1"}]};
const include = mode !== "clean" && mode !== "unrecognized" && (mode !== "drc-only" || args[0] === "pcb");
const report = args[0] === "sch" ? {sheets:[{violations:include ? [erc] : []}]} :
  {violations:[], unconnected_items:include ? [drc] : [], schematic_parity:[]};
writeFileSync(args[6], mode === "malformed" ? "{}" : JSON.stringify(report));
process.exit(include || mode === "unrecognized" ? 5 : 0);
`, { mode: 0o755 });
});

afterEach(() => rmSync(temp, { recursive: true, force: true }));

function runCheck(mode: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [cli, "kicad-check", ...args], {
    cwd: project,
    encoding: "utf8",
    env: { ...process.env, PATH: [bin, process.env.PATH].join(delimiter), TMPDIR: reports,
      KICAD_TEST_MODE: mode, KICAD_TEST_SCRATCH_ROOT: reports, ...env },
  });
}

function check(mode: string, ...args: string[]) {
  return runCheck(mode, args);
}

describe.skipIf(process.platform === "win32")("cue kicad-check", () => {
  test("prints errors and warnings with associated design items without modifying the project", () => {
    const result = check("violations");
    expect(result.stderr).toBe("");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("ERC: 1 errors, 0 warnings");
    expect(result.stdout).toContain("DRC: 0 errors, 1 warnings");
    expect(result.stdout).toContain("Symbol U1 Pin 8 [V+]");
    expect(result.stdout).toContain("Pad 2 [GND] of R1");
    expect(readdirSync(project).sort()).toEqual(["board.kicad_pcb", "board.kicad_pro", "board.kicad_sch"]);
    for (const file of readdirSync(project)) expect(readFileSync(join(project, file), "utf8")).toBe("unchanged");
    expect(readdirSync(reports)).toEqual([]);
  });

  test("reports a missing schematic as skipped and returns 0 for a clean PCB", () => {
    rmSync(join(project, "board.kicad_sch"));
    const result = check("clean");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("ERC: skipped");
    expect(result.stdout).toContain("DRC: 0 errors, 0 warnings");
  });

  test("checks the enclosing project from a nested schematic directory", () => {
    const sheets = join(project, "sheets");
    mkdirSync(sheets);
    writeFileSync(join(sheets, "board.kicad_sch"), "child schematic");

    const result = check("clean", "sheets");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("ERC: 0 errors, 0 warnings (board.kicad_sch)");
    expect(result.stdout).toContain("DRC: 0 errors, 0 warnings (board.kicad_pcb)");
  });

  test("reports parent PCB violations from a nested sheet without a project file", () => {
    rmSync(join(project, "board.kicad_pro"));
    const sheets = join(project, "sheets");
    mkdirSync(sheets);
    writeFileSync(join(sheets, "board.kicad_sch"), "child schematic");

    const result = check("drc-only", "sheets");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("DRC: 0 errors, 1 warnings (board.kicad_pcb)");
  });

  test("checks a nested schematic and PCB pair rather than an enclosing project", () => {
    const nested = join(project, "independent");
    mkdirSync(nested);
    for (const ext of ["sch", "pcb"]) {
      writeFileSync(join(nested, `board.kicad_${ext}`), "nested design");
    }
    // The test executable requires this rules file alongside the board.
    writeFileSync(join(nested, "board.kicad_dru"), "custom rules");

    const result = check("rules", "independent");
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("DRC: 0 errors, 1 warnings (board.kicad_pcb)");
  });

  test("resolves relative PATH against the caller, not the design snapshot", () => {
    const fakeBin = join(project, "tools");
    mkdirSync(fakeBin);
    writeFileSync(join(fakeBin, "kicad-cli"), `#!${process.execPath}\nprocess.exit(99);\n`, { mode: 0o755 });
    const callerBin = join(temp, "tools");
    mkdirSync(callerBin);
    writeFileSync(join(callerBin, "kicad-cli"), readFileSync(join(bin, "kicad-cli")), { mode: 0o755 });

    const result = spawnSync(process.execPath, [cli, "kicad-check", project], {
      cwd: temp,
      encoding: "utf8",
      env: { ...process.env, PATH: relative(temp, callerBin), TMPDIR: reports,
        KICAD_TEST_MODE: "clean", KICAD_TEST_SCRATCH_ROOT: reports },
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
  });

  test("copies project rules and keeps existing local preferences intact", () => {
    writeFileSync(join(project, "board.kicad_dru"), "custom rules");
    writeFileSync(join(project, "board.kicad_prl"), "user preferences");
    const result = check("rules");
    expect(result.status).toBe(1);
    expect(readFileSync(join(project, "board.kicad_prl"), "utf8")).toBe("user preferences");
  });

  test("does not follow unrelated broken or circular symlinks and isolates a linked board", () => {
    symlinkSync("absent", join(project, "dangling"));
    symlinkSync(".", join(project, "circular"));
    const externalBoard = join(temp, "external.kicad_pcb");
    writeFileSync(externalBoard, "linked board");
    rmSync(join(project, "board.kicad_pcb"));
    symlinkSync(externalBoard, join(project, "board.kicad_pcb"));
    const result = check("clean", "board.kicad_pro");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("DRC: 0 errors, 0 warnings");
    expect(readdirSync(temp)).not.toContain("external.kicad_prl");
    expect(readdirSync(project)).not.toContain("board.kicad_prl");
  });

  test("finds linked inputs and preserves the original through a directory alias", () => {
    const alias = join(temp, "project alias");
    symlinkSync(project, alias, "dir");
    mkdirSync(join(project, "inputs"));
    for (const extension of ["pro", "sch", "pcb"]) {
      const file = `board.kicad_${extension}`;
      rmSync(join(project, file));
      writeFileSync(join(project, "inputs", file), "linked input");
      symlinkSync(join("inputs", file), join(project, file));
    }

    const result = check("violations", alias);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("DRC: 0 errors, 1 warnings");
    const explicit = check("violations", join(alias, "board.kicad_pro"));
    expect(explicit.status).toBe(1);
    expect(explicit.stdout).toContain("DRC: 0 errors, 1 warnings");
    expect(readdirSync(project)).not.toContain("board.kicad_prl");
    expect(readdirSync(join(project, "inputs")).sort())
      .toEqual(["board.kicad_pcb", "board.kicad_pro", "board.kicad_sch"]);
  });

  test("uses a temporary directory outside the design even when TMPDIR is inside it", () => {
    const nested = join(project, "scratch");
    mkdirSync(nested);
    const result = runCheck("clean", [], { HOME: temp, TMPDIR: nested, KICAD_TEST_SCRATCH_ROOT: temp });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("DRC: 0 errors, 0 warnings");
    expect(readdirSync(nested)).toEqual([]);
    expect(readdirSync(temp).filter((entry) => entry.startsWith(".cue-kicad-check-"))).toEqual([]);
  });

  test("distinguishes launch/report failures from real violations", () => {
    const result = check("failed");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("DRC: Failed to load board");
    expect(result.stdout).toContain("Undriven power pin");
    const malformed = check("malformed");
    expect(malformed.status).toBe(2);
    expect(malformed.stdout).not.toContain("0 errors");
    const unrecognized = check("unrecognized");
    expect(unrecognized.status).toBe(2);
    expect(unrecognized.stderr).toContain("KiCad reported violations");
    expect(unrecognized.stdout).not.toContain("0 errors");
  });

  test("does not guess between multiple projects, but accepts an explicit filename", () => {
    writeFileSync(join(project, "other.kicad_pro"), "");
    const ambiguous = check("clean");
    expect(ambiguous.status).toBe(2);
    expect(ambiguous.stderr).toContain("Multiple KiCad projects");
    expect(check("clean", "board.kicad_pro").status).toBe(0);
  });
});
