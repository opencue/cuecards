import { spawnSync } from "node:child_process";
import { accessSync, constants, copyFileSync, cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { findKiCadProjectDir, isKiCadProjectFile, listKiCadProjectFiles } from "../lib/kicad-project";

type Check = "ERC" | "DRC";
type JsonRecord = Record<string, unknown>;

const checks = [
  { label: "ERC", editor: "sch", extension: ".kicad_sch" },
  { label: "DRC", editor: "pcb", extension: ".kicad_pcb" },
] as const;

function findKiCadCli(): string {
  const command = process.platform === "win32" ? "kicad-cli.exe" : "kicad-cli";
  // Resolve from Cue's current directory, never from the copied untrusted project.
  for (const rawDir of (process.env.PATH ?? "").split(delimiter)) {
    const dir = rawDir.replace(/^"|"$/g, "");
    if (!dir) continue;
    const candidate = resolve(dir, command);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Try the next entry.
    }
  }
  throw new Error("kicad-cli not found. Install KiCad and add kicad-cli to PATH.");
}

function selectProject(path: string): string {
  const info = statSync(path, { throwIfNoEntry: false });
  if (info?.isFile() && isKiCadProjectFile(path)) return path.slice(0, -extname(path).length);
  if (!info?.isDirectory()) throw new Error(`Not a KiCad project file or directory: ${path}`);

  const dir = findKiCadProjectDir(realpathSync(path));
  if (!dir) throw new Error("No KiCad project, schematic, or PCB found.");
  const files = listKiCadProjectFiles(dir);
  const projects = files.filter((name) => extname(name) === ".kicad_pro");
  const names = new Set((projects.length ? projects : files).map((name) => basename(name, extname(name))));
  if (names.size !== 1) {
    throw new Error(`Multiple KiCad projects in ${dir}: ${[...names].sort().join(", ")}. Pass the file to check.`);
  }
  return join(dir, [...names][0]!);
}

function makeScratchDir(projectDir: string): string {
  for (const candidate of [tmpdir(), homedir()]) {
    let root: string;
    try {
      root = realpathSync(candidate);
    } catch {
      continue;
    }
    const rel = relative(projectDir, root);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return mkdtempSync(join(root, ".cue-kicad-check-"));
    }
  }
  throw new Error("Set the system temporary directory (TMPDIR/TEMP) outside the KiCad project.");
}

function object(value: unknown): JsonRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Unexpected KiCad report object.");
  }
  return value as JsonRecord;
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Unexpected KiCad report list.");
  return value;
}

function findings(check: Check, data: unknown): JsonRecord[] {
  const report = object(data);
  const violations = check === "ERC"
    ? array(report.sheets).flatMap((sheet) => array(object(sheet).violations))
    : [
        ...array(report.violations),
        ...array(report.unconnected_items ?? []),
        ...array(report.schematic_parity ?? []),
      ];
  return violations.map(object).filter(({ severity }) => severity === "error" || severity === "warning");
}

export async function run(args: string[]): Promise<number> {
  const usage = "Usage: cue kicad-check [directory|file.kicad_pro|file.kicad_sch|file.kicad_pcb]";
  if (args.length === 1 && ["--help", "-h"].includes(args[0]!)) {
    process.stdout.write(`${usage}\nExit codes: 0 clean, 1 violations, 2 unable to complete the check.\n`);
    return 0;
  }
  if (args.length > 1 || args[0]?.startsWith("-")) {
    process.stderr.write(`${usage}\n`);
    return 2;
  }

  let scratch: string | undefined;
  try {
    const selection = selectProject(resolve(args[0] ?? "."));
    const projectDir = realpathSync(dirname(selection));
    const project = join(projectDir, basename(selection));
    if (!checks.some(({ extension }) => statSync(project + extension, { throwIfNoEntry: false })?.isFile())) {
      throw new Error(`No schematic or PCB matches ${project}.`);
    }

    const kicadCli = findKiCadCli();
    scratch = makeScratchDir(projectDir);
    // KiCad can write .kicad_prl next to the board even without --save-board.
    // Preserve the project's local rule files, libraries, and hierarchical sheets.
    const snapshot = join(scratch, "design");
    const inputs = new Set([project + ".kicad_pro", ...checks.map(({ extension }) => project + extension)]);
    const ignored = new Set([".git", ".omx", "node_modules"]);
    cpSync(projectDir, snapshot, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (path) => path === projectDir ||
        (!inputs.has(path) && !ignored.has(basename(path)) && extname(path) !== ".kicad_prl"),
    });
    // Keep unrelated links as links, but never give KiCad a linked root input.
    for (const file of inputs) {
      if (statSync(file, { throwIfNoEntry: false })?.isFile()) {
        copyFileSync(file, join(snapshot, basename(file)));
      }
    }
    let total = 0;
    let failed = false;
    for (const { label, editor, extension } of checks) {
      const input = join(snapshot, basename(project) + extension);
      if (!statSync(input, { throwIfNoEntry: false })?.isFile()) {
        process.stdout.write(`${label}: skipped (no ${basename(input)})\n`);
        continue;
      }
      try {
        const output = join(scratch, `${label}.json`);
        const result = spawnSync(kicadCli, [
          editor, label.toLowerCase(), "--format", "json", "--exit-code-violations", "--output", output, input,
        ], { cwd: snapshot, encoding: "utf8", windowsHide: true });
        if (result.error) throw result.error;
        // KiCad uses 5 for rule violations, not for an execution failure.
        if (result.status !== 0 && result.status !== 5) {
          throw new Error(result.stderr.trim() || result.stdout.trim() || `kicad-cli exited with ${result.status ?? result.signal}.`);
        }
        const items = findings(label, JSON.parse(readFileSync(output, "utf8")));
        if (result.status === 5 && items.length === 0) {
          throw new Error("KiCad reported violations but the report contains no readable errors or warnings.");
        }
        const errors = items.filter(({ severity }) => severity === "error").length;
        process.stdout.write(`${label}: ${errors} errors, ${items.length - errors} warnings (${basename(input)})\n`);
        for (const item of items) {
          process.stdout.write(`  [${item.severity}] ${item.description ?? item.type ?? "Unspecified violation"}\n`);
          for (const detail of Array.isArray(item.items) ? item.items.map(object) : []) {
            if (typeof detail.description === "string") process.stdout.write(`    ${detail.description}\n`);
          }
        }
        total += items.length;
      } catch (error) {
        failed = true;
        process.stderr.write(`kicad-check: ${label}: ${error instanceof Error ? error.message : String(error)}\n`);
      }
    }
    return failed ? 2 : total ? 1 : 0;
  } catch (error) {
    process.stderr.write(`kicad-check: ${error instanceof Error ? error.message : String(error)}\n`);
    return 2;
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  }
}
