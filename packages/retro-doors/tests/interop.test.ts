import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createSeededFixture, type SeededFixture } from "./fixtures.js";

function findGoBinary(): string | null {
  for (const candidate of ["/opt/homebrew/bin/go", "/usr/local/bin/go", "go"]) {
    if (candidate.startsWith("/") && !existsSync(candidate)) continue;
    const probe = spawnSync(candidate, ["version"], { encoding: "utf8" });
    if (probe.status === 0) return candidate;
  }
  return null;
}

const GO_BIN = findGoBinary();
let fx: SeededFixture;

beforeAll(() => {
  fx = createSeededFixture();
});

afterAll(() => {
  fx.cleanup();
});

describe("Cross-language Go wire interop (9P2000 binary + IRCv3 text)", () => {
  const runOrSkip = GO_BIN ? test : test.skip;

  runOrSkip(
    "independent Go stdlib client verifies binary 9P2000 and IRCv3 over live OS stdio pipes",
    () => {
      const goFile = join(import.meta.dir, "interop", "main.go");
      const bin9p = join(import.meta.dir, "..", "bin", "agenttool-9p.ts");
      const binIrc = join(import.meta.dir, "..", "bin", "agenttool-irc-watch.ts");
      const result = spawnSync(
        GO_BIN!,
        [
          "run",
          goFile,
          process.execPath,
          bin9p,
          binIrc,
          fx.collabDbPath,
          fx.dataDbPath,
          fx.notesDir,
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            GOCACHE: join(fx.dir, "gocache"),
            GOPATH: join(fx.dir, "gopath"),
            GOTMPDIR: fx.dir,
          },
          timeout: 30_000,
        },
      );
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe("GO_INTEROP_OK: 9P2000 + IRCv3");
    },
    30_000,
  );
});
