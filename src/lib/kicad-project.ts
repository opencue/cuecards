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
  for (let dir = resolve(cwd); dir !== home; dir = dirname(dir)) {
    if (dir === dirname(dir)) break;
    if (listKiCadProjectFiles(dir).length > 0) return dir;
    if (existsSync(join(dir, ".git"))) break;
  }
}
