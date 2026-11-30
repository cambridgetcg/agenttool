/**
 * Static source-code boundary guard (modeled after packages/lobby-doorbell/tests/boundary.test.ts).
 *
 * Scans every file under src/ and bin/ to enforce that @agenttool/retro-doors
 * remains strictly read-only, offline, zero-secret, and zero-mutation.
 * Includes self-tests proving each detector catches violations.
 */

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const PKG_ROOT = join(import.meta.dir, "..");

interface ForbiddenRule {
  readonly name: string;
  readonly pattern: RegExp;
  readonly allowFiles?: readonly string[];
}

const RULES: readonly ForbiddenRule[] = [
  {
    name: "no filesystem write or mutation APIs",
    pattern:
      /\b(writeFileSync|writeFile|appendFileSync|appendFile|mkdirSync|mkdir|rmSync|rm|unlinkSync|unlink|renameSync|rename|copyFileSync|copyFile|chmodSync|chmod|truncateSync|createWriteStream)\b/,
  },
  {
    name: "no node:fs/promises async FS writes",
    pattern: /from\s+["']node:fs\/promises["']/,
  },
  {
    name: "no Bun.write or Bun.$ shell execution",
    pattern: /\bBun\.(write|\$|spawn|spawnSync)\b/,
  },
  {
    name: "no outbound HTTP / fetch clients",
    pattern: /\bfetch\s*\(|\bhttp\.request\b|\bhttps\.request\b|node:http|node:https/,
  },
  {
    name: "no SQL mutation statements",
    pattern: /\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|DROP\s+TABLE|ALTER\s+TABLE|CREATE\s+TABLE)\b/i,
  },
  {
    name: "no session token_hash or Keychain or secrets directory reads",
    pattern: /\b(token_hash|find-generic-password|add-generic-password|collab-sessions)\b/,
  },
  {
    name: "no Lobby private ledger SQL queries",
    pattern: /\bFROM\s+ledger\b|\bJOIN\s+ledger\b/i,
  },
  {
    name: "child_process spawn restricted strictly to ninep stdio client transport",
    pattern: /from\s+["']node:child_process["']/,
    allowFiles: ["src/ninep/client.ts"],
  },
];

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out.sort();
}

function scanSource(relPath: string, content: string): string[] {
  const hits: string[] = [];
  for (const rule of RULES) {
    if (rule.allowFiles?.includes(relPath)) continue;
    if (rule.pattern.test(content)) {
      hits.push(`${relPath}: violated "${rule.name}"`);
    }
  }
  return hits;
}

describe("Static read-only & zero-secret boundary enforcement", () => {
  test("all files under src/ and bin/ pass every boundary rule", () => {
    const files = [
      ...collectTsFiles(join(PKG_ROOT, "src")),
      ...collectTsFiles(join(PKG_ROOT, "bin")),
    ];
    expect(files.length).toBeGreaterThanOrEqual(12);

    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(PKG_ROOT, file);
      violations.push(...scanSource(rel, readFileSync(file, "utf8")));
    }
    expect(violations).toEqual([]);
  });

  test("detector self-tests catch every forbidden pattern", () => {
    expect(scanSource("src/x.ts", "writeFileSync('/tmp/a', 'x')").length).toBe(1);
    expect(scanSource("src/x.ts", "Bun.write('/tmp/a', 'x')").length).toBe(1);
    expect(scanSource("src/x.ts", "fetch('https://example.com')").length).toBe(1);
    expect(scanSource("src/x.ts", "SELECT token_hash FROM coordination_sessions").length).toBe(1);
    expect(scanSource("src/x.ts", "SELECT * FROM ledger").length).toBe(1);
    expect(scanSource("src/x.ts", "DELETE FROM tasks").length).toBe(1);
    expect(scanSource("src/projection.ts", 'import { spawn } from "node:child_process";').length).toBe(1);
    expect(scanSource("src/ninep/client.ts", 'import { spawn } from "node:child_process";').length).toBe(0);
  });
});
