/**
 * Parsed profile YAML, remembered by content.
 *
 * The picker reads every profile, and most of them again as somebody's parent.
 * Parsing that YAML was the largest part of the wait before the picker. The key
 * is a hash of the text, so an edited file can never return an old result.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";

import { cacheDir } from "./config-paths";

/** hash → JSON text. Kept as text, so every caller gets an object of its own. */
let stored: Map<string, string> | undefined;
let storedPath: string | undefined;
const used = new Map<string, string>();
let dirty = false;

// Raise the number when the `yaml` package changes how it reads a document.
const cachePath = (): string => join(cacheDir(), "profile-yaml-v1.json");

function loadStored(): Map<string, string> {
  const path = cachePath();
  if (stored && storedPath === path) return stored;
  storedPath = path;
  stored = new Map();
  try {
    for (const [key, value] of Object.entries(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)) {
      if (typeof value === "string") stored.set(key, value);
    }
  } catch {
    /* missing or damaged — it is rebuilt from the YAML */
  }
  return stored;
}

/** Like `parse` from "yaml", also in what it throws. Failures are not remembered. */
export function parseYamlCached(text: string): unknown {
  const key = createHash("sha256").update(text).digest("hex");
  const known = used.get(key) ?? loadStored().get(key);
  if (known !== undefined) {
    try {
      const value: unknown = JSON.parse(known);
      used.set(key, known);
      return value;
    } catch {
      /* damaged entry — parse the YAML again */
    }
  }
  const value: unknown = parseYaml(text);
  const json = JSON.stringify(value);
  if (json !== undefined) {
    used.set(key, json);
    dirty = true;
  }
  return value;
}

/**
 * Write what this process read, for the next launch. Entries it did not use are
 * dropped, so call it only after every profile has been read. Best-effort.
 */
export function saveYamlCache(): void {
  if (!dirty) return;
  const path = cachePath();
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(temporary, JSON.stringify(Object.fromEntries(used)), { mode: 0o600 });
    renameSync(temporary, path);
    dirty = false;
  } catch {
    /* read-only or full disk — the next launch parses again */
  }
}
