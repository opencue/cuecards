import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";

const extensions = new Set([".kicad_pro", ".kicad_sch", ".kicad_pcb"]);

export function isKiCadProjectFile(path: string): boolean {
  return extensions.has(extname(path));
}

export function listKiCadProjectFiles(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && isKiCadProjectFile(entry.name))
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

export function findKiCadProjectDir(cwd: string, homeDir = homedir()): string | undefined {
  const home = resolve(homeDir);
  let pairedDir: string | undefined;
  let standaloneDir: string | undefined;
  for (let dir = resolve(cwd); dir !== home; dir = dirname(dir)) {
    if (dir === dirname(dir)) break;
    const files = listKiCadProjectFiles(dir);
    if (files.some((file) => extname(file) === ".kicad_pro")) return dir;
    if (!pairedDir && files.some((file) =>
      extname(file) === ".kicad_sch" && files.includes(file.slice(0, -".kicad_sch".length) + ".kicad_pcb"),
    )) pairedDir = dir;
    if (files.length > 0) standaloneDir ??= dir;
    if (existsSync(join(dir, ".git"))) break;
  }
  return pairedDir ?? standaloneDir;
}
