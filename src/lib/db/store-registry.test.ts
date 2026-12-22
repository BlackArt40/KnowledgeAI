// Guard: every process-global `__KAI_*` slot in src/ must be catalogued in
// store-registry.ts (with an explicit persistence category), and every
// persistent entry must document hydrate/persist + cover store-factories.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as factories from "./store-factories";
import {
  GLOBAL_STORE_KEYS,
  GLOBAL_STORE_REGISTRY,
  type GlobalStoreEntry,
} from "./store-registry";

const SRC_ROOT = fileURLToPath(new URL("../..", import.meta.url));

function listSourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) listSourceFiles(full, out);
    else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

function sourceKeys(exclude: string): Set<string> {
  const keys = new Set<string>();
  for (const file of listSourceFiles(SRC_ROOT)) {
    if (file.endsWith(exclude)) continue;
    const src = readFileSync(file, "utf8");
    for (const m of src.matchAll(/__KAI_[A-Z0-9_]+/g)) keys.add(m[0]);
  }
  return keys;
}

const usedKeys = sourceKeys("db/store-registry.ts");

function isFactory(v: unknown): v is () => unknown {
  return typeof v === "function";
}

describe("global store registry", () => {
  it("covers every __KAI_* slot found in src/ and has no dead entries", () => {
    const missing = [...usedKeys].filter((k) => !GLOBAL_STORE_KEYS.has(k)).sort();
    const stale = [...GLOBAL_STORE_KEYS].filter((k) => !usedKeys.has(k)).sort();
    expect({ missing, stale }).toEqual({ missing: [], stale: [] });
  });

  it("keys are unique and every entry is well-formed", () => {
    expect(new Set(GLOBAL_STORE_REGISTRY.map((e) => e.key)).size).toBe(GLOBAL_STORE_REGISTRY.length);
    for (const entry of GLOBAL_STORE_REGISTRY as GlobalStoreEntry[]) {
      expect(entry.domain, entry.key).toBeTruthy();
      expect(existsSync(join(SRC_ROOT, "..", entry.owner)), `${entry.key}: ${entry.owner}`).toBe(true);
      if (entry.persistence === "db") {
        expect(entry.hydrate, `${entry.key} missing hydrate`).toBeTruthy();
        expect(entry.persist, `${entry.key} missing persist`).toBeTruthy();
      } else {
        expect(entry.note, `${entry.key} needs a persistence note`).toBeTruthy();
      }
      if (entry.emptyFactory) {
        expect(isFactory(entry.emptyFactory)).toBe(true);
        expect(entry.emptyFactory()).toBeTruthy();
      }
    }
  });

  it("every store-factories empty shape is registered", () => {
    const registered = new Set(
      GLOBAL_STORE_REGISTRY.map((e) => e.emptyFactory).filter(Boolean)
    );
    const factoryFns = Object.values(factories).filter(isFactory);
    const unregistered = Object.entries(factories)
      .filter(([, v]) => isFactory(v) && !registered.has(v as () => unknown))
      .map(([name]) => name);
    expect(unregistered).toEqual([]);
    expect(factoryFns.length).toBeGreaterThan(10);
  });
});
