/**
 * Static boundary enforcement for `@agenttool/kingdom-netsec`.
 *
 * Proves that zero source or CLI files contain ambient network clients, raw sockets,
 * shell/child-process execution, filesystem mutations, or references to forbidden
 * Keychain/live-trading roots.
 */
import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const PKG_ROOT = resolve(import.meta.dir, "..");

async function listTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      files.push(...(await listTsFiles(full)));
    } else if (e.isFile() && e.name.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files;
}

const FORBIDDEN_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["ambient fetch()", /\bfetch\s*\(/u],
  ["node:net / node:dgram / node:tls / node:http / node:https / node:dns", /["']node:(?:net|dgram|tls|http|https|http2|dns)["']/u],
  ["child_process / Bun.spawn / Bun.$", /["']node:child_process["']|\bBun\.(?:spawn|spawnSync|\$)/u],
  ["filesystem write APIs", /\b(?:writeFile|writeFileSync|appendFile|unlink|rm|rmdir|rename|mkdir|chmod)\b/u],
  ["Keychain / Betfair live-state / settings paths", /betangel-research\.betfair|Application Support\/betangel-research|\.config\/betangel-research|collab-sessions/u],
  ["eval / Function constructor", /\beval\s*\(|\bnew\s+Function\s*\(/u],
];

describe("Static read-only & zero-ambient-network boundary scan", () => {
  test("src/ and bin/ contain zero forbidden network, shell, write, or private-root APIs", async () => {
    const files = [
      ...(await listTsFiles(join(PKG_ROOT, "src"))),
      ...(await listTsFiles(join(PKG_ROOT, "bin"))),
    ];
    expect(files.length).toBeGreaterThanOrEqual(8);

    const violations: string[] = [];
    for (const file of files) {
      const content = await readFile(file, "utf8");
      for (const [label, re] of FORBIDDEN_PATTERNS) {
        if (re.test(content)) {
          violations.push(`${file}: matched forbidden ${label}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
