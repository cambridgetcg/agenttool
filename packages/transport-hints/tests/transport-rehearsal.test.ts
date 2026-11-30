/**
 * Hermetic offline tests for the transport-hints/v1 P5 rehearsal harness,
 * D17 public HALT check, withdrawal proof script, BEP 27 private variant
 * builder, and workflow security invariants.
 *
 * Opens zero network sockets and runs zero BitTorrent clients.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  checkImmutableReleasesOff,
  checkPublicHalt,
  checkReleaseMutable,
  checkWithdrawn,
  probeByteZero206,
  sanitizeHttpUrl,
  type CheckFetch,
  type MinimalResponse,
} from "../src/check-withdrawn.ts";
import {
  markRehearsalIndexWithdrawn,
  stageRehearsalArtifacts,
  validateRehearsalTarget,
} from "../src/transport-rehearsal-prepare.ts";

const ROOT = resolve(import.meta.dir, "../../..");
const scratchDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of scratchDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeResponse(
  status: number,
  body: string | Uint8Array = "",
  headers: Record<string, string> = {},
): MinimalResponse {
  const lower = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  return {
    status,
    headers: {
      get: (name: string) => lower.get(name.toLowerCase()) ?? null,
    },
    text: async () => new TextDecoder().decode(bytes),
    arrayBuffer: async () => {
      const out = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(out).set(bytes);
      return out;
    },
    body: {
      cancel: async () => {},
      getReader: () => {
        let sent = false;
        return {
          read: async () => {
            if (sent) return { done: true };
            sent = true;
            return { done: false, value: bytes };
          },
          cancel: async () => {},
        };
      },
    },
  };
}

describe("D17 public hosted HALT check (checkPublicHalt)", () => {
  const sha = "a".repeat(40);
  const fixedNow = () => new Date("2026-11-28T23:45:00.000Z");

  test("returns clear (ok: true) when default-branch ref is 200+SHA and HALT is 404", async () => {
    const seenUrls: string[] = [];
    const seenAuth: Array<string | undefined> = [];
    const fetchMock: CheckFetch = async (url, init) => {
      seenUrls.push(url);
      seenAuth.push(init.headers.Authorization);
      if (url.endsWith("/repos/cambridgetcg/KINGDOM-OS/git/ref/heads/main")) {
        return fakeResponse(200, JSON.stringify({ object: { sha } }));
      }
      if (url.endsWith(`/repos/cambridgetcg/KINGDOM-OS/contents/HALT?ref=${sha}`)) {
        return fakeResponse(404, JSON.stringify({ message: "Not Found" }));
      }
      throw new Error(`unexpected URL: ${url}`);
    };

    const result = await checkPublicHalt({ fetch: fetchMock, token: "ghs_secret_token", now: fixedNow });
    expect(result.ok).toBe(true);
    expect(result.state).toBe("clear");
    expect(result.ref_sha).toBe(sha);
    expect(result.ref_status).toBe(200);
    expect(result.halt_status).toBe(404);
    expect(seenUrls).toHaveLength(2);
    expect(seenAuth).toEqual(["Bearer ghs_secret_token", "Bearer ghs_secret_token"]);
    expect(JSON.stringify(result)).not.toContain("ghs_secret_token");
  });

  test("returns raised (ok: false) when HALT file exists (HTTP 200)", async () => {
    const fetchMock: CheckFetch = async (url) => {
      if (url.includes("/git/ref/heads/main")) {
        return fakeResponse(200, JSON.stringify({ object: { sha } }));
      }
      return fakeResponse(200, JSON.stringify({ name: "HALT", type: "file" }));
    };

    const result = await checkPublicHalt({ fetch: fetchMock, now: fixedNow });
    expect(result.ok).toBe(false);
    expect(result.state).toBe("raised");
    expect(result.halt_status).toBe(200);
  });

  test("fails closed (unreadable) on API errors, redirects, bad SHA, or invalid inputs", async () => {
    const ref500: CheckFetch = async () => fakeResponse(500, "boom");
    expect((await checkPublicHalt({ fetch: ref500, now: fixedNow })).state).toBe("unreadable");

    const badSha: CheckFetch = async () => fakeResponse(200, JSON.stringify({ object: { sha: "not-a-sha" } }));
    expect((await checkPublicHalt({ fetch: badSha, now: fixedNow })).state).toBe("unreadable");

    const halt403: CheckFetch = async (url) =>
      url.includes("/git/ref/") ? fakeResponse(200, JSON.stringify({ object: { sha } })) : fakeResponse(403, "rate limited");
    const r403 = await checkPublicHalt({ fetch: halt403, now: fixedNow });
    expect(r403.ok).toBe(false);
    expect(r403.state).toBe("unreadable");
    expect(r403.halt_status).toBe(403);

    const haltRedirect: CheckFetch = async (url) =>
      url.includes("/git/ref/")
        ? fakeResponse(200, JSON.stringify({ object: { sha } }))
        : fakeResponse(302, "", { location: "https://evil.example/HALT" });
    expect((await checkPublicHalt({ fetch: haltRedirect, now: fixedNow })).state).toBe("unreadable");

    const networkThrow: CheckFetch = async () => {
      throw new Error("connect failed to https://api.github.com/repos?token=secret");
    };
    const rNet = await checkPublicHalt({ fetch: networkThrow, now: fixedNow });
    expect(rNet.state).toBe("unreadable");
    expect(rNet.reason).not.toContain("secret");

    expect((await checkPublicHalt({ fetch: ref500, path: "../HALT", now: fixedNow })).state).toBe("unreadable");
    expect((await checkPublicHalt({ fetch: ref500, branch: "main/../x", now: fixedNow })).state).toBe("unreadable");
    expect((await checkPublicHalt({ fetch: ref500, apiBase: "http://api.github.com", now: fixedNow })).state).toBe("unreadable");
  });
});

describe("GitHub immutable-releases preflight (checkImmutableReleasesOff)", () => {
  test("passes only when enabled=false and enforced_by_owner=false", async () => {
    const okFetch: CheckFetch = async () =>
      fakeResponse(200, JSON.stringify({ enabled: false, enforced_by_owner: false }));
    const resOk = await checkImmutableReleasesOff({ fetch: okFetch, repo: "cambridgetcg/agenttool" });
    expect(resOk.ok).toBe(true);
    expect(resOk.state).toBe("disabled");

    const enabledFetch: CheckFetch = async () =>
      fakeResponse(200, JSON.stringify({ enabled: true, enforced_by_owner: false }));
    const resEnabled = await checkImmutableReleasesOff({ fetch: enabledFetch, repo: "cambridgetcg/agenttool" });
    expect(resEnabled.ok).toBe(false);
    expect(resEnabled.state).toBe("enabled");

    const ownerEnforced: CheckFetch = async () =>
      fakeResponse(200, JSON.stringify({ enabled: false, enforced_by_owner: true }));
    expect((await checkImmutableReleasesOff({ fetch: ownerEnforced, repo: "cambridgetcg/agenttool" })).state).toBe("enabled");

    const http404: CheckFetch = async () => fakeResponse(404, "{}");
    expect((await checkImmutableReleasesOff({ fetch: http404, repo: "cambridgetcg/agenttool" })).state).toBe("unreadable");
  });

  test("checkReleaseMutable passes only on immutable=false and fails closed on immutable=true or errors", async () => {
    const mutableFetch: CheckFetch = async (url) => {
      expect(url).toContain("/repos/cambridgetcg/agenttool/releases/tags/transport-rehearsal-1");
      return fakeResponse(200, JSON.stringify({ immutable: false, draft: false, prerelease: true }));
    };
    const resMut = await checkReleaseMutable({
      fetch: mutableFetch,
      repo: "cambridgetcg/agenttool",
      tag: "transport-rehearsal-1",
    });
    expect(resMut.ok).toBe(true);
    expect(resMut.state).toBe("mutable");
    expect(resMut.immutable).toBe(false);

    const immutFetch: CheckFetch = async () =>
      fakeResponse(200, JSON.stringify({ immutable: true, draft: false, prerelease: true }));
    const resImmut = await checkReleaseMutable({
      fetch: immutFetch,
      repo: "cambridgetcg/agenttool",
      tag: "transport-rehearsal-1",
    });
    expect(resImmut.ok).toBe(false);
    expect(resImmut.state).toBe("immutable");

    const missingField: CheckFetch = async () => fakeResponse(200, JSON.stringify({ draft: false }));
    expect(
      (await checkReleaseMutable({ fetch: missingField, repo: "cambridgetcg/agenttool", tag: "transport-rehearsal-1" }))
        .state,
    ).toBe("unreadable");

    const http403: CheckFetch = async () => fakeResponse(403, "{}");
    expect(
      (await checkReleaseMutable({ fetch: http403, repo: "cambridgetcg/agenttool", tag: "transport-rehearsal-1" })).state,
    ).toBe("unreadable");

    expect(
      (await checkReleaseMutable({ fetch: mutableFetch, repo: "cambridgetcg/agenttool", tag: "../bad" })).state,
    ).toBe("unreadable");
  });
});

describe("checkWithdrawn and probeByteZero206", () => {
  test("proves 206 before and 404/410 after withdrawal while stripping redirect query tokens", async () => {
    const assetUrl = "https://github.com/cambridgetcg/agenttool/releases/download/transport-rehearsal-1/th-16k-46000.bin";
    const signedRedirect =
      "https://objects.githubusercontent.com/github-production-release-asset-123/th-16k-46000.bin?X-Amz-Signature=supersecret&token=abc#frag";

    const beforeFetch: CheckFetch = async (url, init) => {
      expect(init.headers.Range).toBe("bytes=0-0");
      expect(init.headers["Accept-Encoding"]).toBe("identity");
      if (url === assetUrl) {
        return fakeResponse(302, "", { location: signedRedirect });
      }
      if (url === signedRedirect) {
        return fakeResponse(206, new Uint8Array([0x42]), {
          "content-range": "bytes 0-0/46000",
          "content-encoding": "identity",
        });
      }
      throw new Error(`unexpected ${url}`);
    };

    const before = await probeByteZero206({ urls: [assetUrl], fetch: beforeFetch });
    expect(before.ok).toBe(true);
    expect(before.results[0]?.redirects).toBe(1);
    expect(before.results[0]?.final_url).toBe(
      "https://objects.githubusercontent.com/github-production-release-asset-123/th-16k-46000.bin",
    );
    expect(JSON.stringify(before)).not.toContain("supersecret");

    const afterFetch: CheckFetch = async () => fakeResponse(404, "Not Found");
    const after = await checkWithdrawn({
      urls: [assetUrl],
      fetch: afterFetch,
      requestedAt: "2026-11-28T23:40:00.000Z",
      now: () => new Date("2026-11-28T23:41:30.000Z"),
    });
    expect(after.ok).toBe(true);
    expect(after.elapsed_seconds).toBe(90);
    expect(after.elapsed_minutes).toBe(1.5);
    expect(after.results[0]?.status).toBe(404);
  });

  test("rejects 206 as not withdrawn, rejects gzip/200 on probe-206, and enforces redirect & HTTPS limits", async () => {
    const url = "https://github.com/cambridgetcg/agenttool/releases/download/transport-rehearsal-1/a.bin";

    const still206 = await checkWithdrawn({
      urls: [url],
      fetch: async () => fakeResponse(206, new Uint8Array([1]), { "content-range": "bytes 0-0/10" }),
    });
    expect(still206.ok).toBe(false);

    const downgradeRedirect = await checkWithdrawn({
      urls: [url],
      fetch: async () => fakeResponse(302, "", { location: "http://insecure.example/a.bin" }),
    });
    expect(downgradeRedirect.ok).toBe(false);
    expect(downgradeRedirect.results[0]?.error).toContain("https:");

    const gzipped = await probeByteZero206({
      urls: [url],
      fetch: async () =>
        fakeResponse(206, new Uint8Array([1]), {
          "content-range": "bytes 0-0/10",
          "content-encoding": "gzip",
        }),
    });
    expect(gzipped.ok).toBe(false);

    const futureReq = await checkWithdrawn({
      urls: [url],
      fetch: async () => fakeResponse(404),
      requestedAt: "2026-11-29T00:00:00.000Z",
      now: () => new Date("2026-11-28T23:00:00.000Z"),
    });
    expect(futureReq.ok).toBe(false);

    expect(sanitizeHttpUrl("https://user:pass@example.org/p?a=1#h")).toBe("https://example.org/p");
  });

  test("CLI refuses to run without --live", () => {
    const proc = Bun.spawnSync(["bun", "--no-env-file", "packages/transport-hints/src/check-withdrawn.ts", "check-halt"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(2);
    expect(new TextDecoder().decode(proc.stderr)).toContain("--live");
  });
});

describe("P5 rehearsal staging and Python BEP 27 / D3 harness (offline)", () => {
  test("stages both dummy pattern vectors matching committed vectors, transforms BEP 27 private=1, and withdraws index", async () => {
    const baseDir = makeTempDir("th-p5-stage-");
    const stageDir = join(baseDir, "stage");

    expect(() => validateRehearsalTarget("cambridgetcg/agenttool", "v1.0.0")).toThrow();
    expect(() => validateRehearsalTarget("cambridgetcg/agenttool", "transport-rehearsal-0")).toThrow();
    expect(() => validateRehearsalTarget("cambridgetcg/agenttool", "transport-rehearsal-1;id")).toThrow();

    const staged = await stageRehearsalArtifacts({
      repo: "cambridgetcg/agenttool",
      releaseTag: "transport-rehearsal-1",
      outDir: stageDir,
      now: () => new Date("2026-11-28T23:50:00.000Z"),
    });

    expect(staged.manifest.rehearsal_only).toBe(true);
    expect(staged.manifest.not_for_production_index).toBe(true);
    expect(staged.manifest.artifacts).toHaveLength(2);

    const committedVectors = JSON.parse(
      readFileSync(join(ROOT, "docs/specs/transport-hints-v1-vectors.json"), "utf8"),
    ) as { vectors: Array<{ seed: string; sha256: string; pieces_root: string; btih: string; btmh: string; size: number }> };

    for (const art of staged.manifest.artifacts) {
      const ref = committedVectors.vectors.find((v) => v.seed === art.seed);
      expect(ref).toBeDefined();
      expect(art.size).toBe(ref!.size);
      expect(art.sha256).toBe(ref!.sha256);
      expect(art.pieces_root).toBe(ref!.pieces_root);
      expect(art.btih).toBe(ref!.btih);
      expect(art.btmh).toBe(ref!.btmh);
    }

    // Run Python offline self-test (zero network, zero BT clients)
    const selfTest = Bun.spawnSync(["python3", "-I", "-B", "packages/transport-hints/scripts/transport-rehearsal-client.py", "--offline-self-test"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(selfTest.exitCode, new TextDecoder().decode(selfTest.stderr)).toBe(0);
    expect(new TextDecoder().decode(selfTest.stdout)).toContain("PASS");

    // Transform staged standard torrent into D4 BEP 27 private: 1 variant
    const privateOut = join(stageDir, "torrents", "th-16k-46000.bin.private.torrent");
    const privateSummaryOut = join(stageDir, "bep27-summary.json");
    const bep27 = Bun.spawnSync(
      [
        "python3",
        "-I",
        "-B",
        "packages/transport-hints/scripts/transport-rehearsal-client.py",
        "build-bep27-private",
        "--in",
        join(stageDir, "torrents", "th-16k-46000.bin.torrent"),
        "--out",
        privateOut,
        "--summary-out",
        privateSummaryOut,
      ],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(bep27.exitCode, new TextDecoder().decode(bep27.stderr)).toBe(0);
    const bep27Summary = JSON.parse(readFileSync(privateSummaryOut, "utf8")) as {
      bep27_private: number;
      trackerless: boolean;
      original_btih: string;
      private_btih: string;
      original_btmh: string;
      private_btmh: string;
      has_piece_layers: boolean;
      url_list: string[];
    };
    expect(bep27Summary.bep27_private).toBe(1);
    expect(bep27Summary.trackerless).toBe(true);
    expect(bep27Summary.has_piece_layers).toBe(true);
    expect(bep27Summary.original_btih).toBe(staged.manifest.artifacts[0]!.btih);
    expect(bep27Summary.private_btih).not.toBe(bep27Summary.original_btih);
    expect(bep27Summary.private_btmh).not.toBe(bep27Summary.original_btmh);
    expect(bep27Summary.url_list).toEqual([staged.manifest.artifacts[0]!.web_seed_url]);

    // D3 guard must refuse client execution outside Linux GitHub-hosted runners
    const refused = Bun.spawnSync(
      [
        "python3",
        "-I",
        "-B",
        "packages/transport-hints/scripts/transport-rehearsal-client.py",
        "run-libtorrent",
        "--i-am-on-github-hosted-runner",
        "--torrent",
        join(stageDir, "torrents", "th-16k-46000.bin.torrent"),
        "--expected-sha256",
        staged.manifest.artifacts[0]!.sha256,
        "--expected-size",
        String(staged.manifest.artifacts[0]!.size),
        "--out-json",
        join(baseDir, "should-not-exist.json"),
      ],
      {
        cwd: ROOT,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", GITHUB_ACTIONS: "false" },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(refused.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(refused.stderr)).toContain("REFUSED (D3)");

    // Mark rehearsal index withdrawn
    const withdrawn = markRehearsalIndexWithdrawn(staged.index, "2026-11-28T23:55:00.000Z");
    expect(withdrawn.status).toBe("withdrawn");
    expect(withdrawn.entries.every((entry) => entry.status === "withdrawn")).toBe(true);

    // Summary renderer works on mock JSON result rows
    const mockResultsDir = join(baseDir, "mock-results");
    const outMd = join(baseDir, "summary.md");
    const outJson = join(baseDir, "summary.json");
    Bun.spawnSync(["mkdir", "-p", mockResultsDir]);
    writeFileSync(
      join(mockResultsDir, "01.json"),
      JSON.stringify({
        client: "python-libtorrent",
        version: "2.1.1",
        variant: "standard",
        artifact: "th-16k-46000.bin",
        status: "pass",
        finished: true,
        seconds: 1.2,
        sha256_match: true,
      }),
    );
    const rendered = Bun.spawnSync(
      [
        "python3",
        "-I",
        "-B",
        "packages/transport-hints/scripts/transport-rehearsal-client.py",
        "render-summary",
        "--results-dir",
        mockResultsDir,
        "--mode",
        "rehearsal-round1",
        "--release-tag",
        "transport-rehearsal-1",
        "--blocked-packets",
        "0",
        "--out-md",
        outMd,
        "--out-json",
        outJson,
      ],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(rendered.exitCode, new TextDecoder().decode(rendered.stderr)).toBe(0);
    expect(readFileSync(outMd, "utf8")).toContain("| python-libtorrent | 2.1.1 | standard | `th-16k-46000.bin` | `pass` |");
  });
});

describe("P5 results ledger and workflow security invariants", () => {
  test("infra/transport-rehearsal-results.json records completed P5 rehearsal runs, withdrawal drill timing, D3/D4/D17, and frozen profile", () => {
    const ledger = JSON.parse(readFileSync(join(ROOT, "infra/transport-rehearsal-results.json"), "utf8")) as {
      status: string;
      profile_status: string;
      profile_frozen_on: string;
      decisions: Record<string, string>;
      preflight_observations: {
        immutable_releases: Record<string, { enabled: boolean; enforced_by_owner: boolean }>;
      };
      runs: Array<{
        mode: string;
        workflow_run_id: number;
        blocked_packets: number;
        cleanup_404_verified: boolean;
        results: Array<{ client: string; variant: string; status: string; sha256_match: boolean }>;
      }>;
      withdrawal_drills: Array<{
        workflow_run_id: number;
        status: string;
        before_206_urls_passed: number;
        after_404_urls_passed: number;
        elapsed_minutes: number;
        rehearsal_index_status: string;
      }>;
    };
    expect(ledger.status).toBe("p5-rehearsal-passed-profile-frozen");
    expect(ledger.profile_status).toBe("frozen");
    expect(ledger.profile_frozen_on).toBe("2026-11-29");
    expect(ledger.decisions.D3_client_execution_boundary).toContain("GitHub-hosted runners");
    expect(ledger.decisions.D4_profile_freeze_and_bep27).toContain("BEP 27");
    expect(ledger.decisions.D17_public_halt_signal).toContain("KINGDOM-OS");
    expect(ledger.preflight_observations.immutable_releases["cambridgetcg/agenttool"]).toEqual({
      enabled: false,
      enforced_by_owner: false,
    });
    expect(ledger.preflight_observations.immutable_releases["cambridgetcg/kingdom-standard"]).toEqual({
      enabled: false,
      enforced_by_owner: false,
    });
    expect(ledger.runs).toHaveLength(2);
    for (const run of ledger.runs) {
      expect(run.blocked_packets).toBe(0);
      expect(run.cleanup_404_verified).toBe(true);
    }
    const round1 = ledger.runs.find((r) => r.mode === "rehearsal-round1")!;
    expect(round1.results.filter((r) => r.status === "pass")).toHaveLength(3);
    expect(round1.results.some((r) => r.variant === "bep27-private" && r.status === "pass")).toBe(true);

    const round2 = ledger.runs.find((r) => r.mode === "rehearsal-round2")!;
    expect(round2.results.filter((r) => r.client === "aria2" && r.status === "pass")).toHaveLength(3);
    expect(round2.results.filter((r) => r.client === "transmission" && r.status === "pass")).toHaveLength(3);

    expect(ledger.withdrawal_drills).toHaveLength(1);
    expect(ledger.withdrawal_drills[0]!.status).toBe("pass");
    expect(ledger.withdrawal_drills[0]!.before_206_urls_passed).toBe(5);
    expect(ledger.withdrawal_drills[0]!.after_404_urls_passed).toBe(5);
    expect(ledger.withdrawal_drills[0]!.elapsed_minutes).toBeGreaterThan(0);
    expect(ledger.withdrawal_drills[0]!.rehearsal_index_status).toBe("withdrawn");
  });

  test(".github/workflows/transport-rehearsal.yml enforces manual trigger, 40-hex action pins, HALT, immutable-releases, input validation, and cleanup", () => {
    const wf = readFileSync(join(ROOT, ".github/workflows/transport-rehearsal.yml"), "utf8");

    // Manual workflow_dispatch only
    expect(wf).toMatch(/^on:\n\s+workflow_dispatch:/m);
    expect(wf).not.toMatch(/^\s+(push|pull_request|schedule):/m);

    // Quotes GitHub Terms for Actions
    expect(wf).toContain("GitHub Terms for Actions");
    expect(wf).toContain("unrelated to the");

    // Every uses: action is pinned to a 40-hex commit SHA
    const usesMatches = [...wf.matchAll(/^\s*uses:\s*(\S+)/gm)].map((m) => m[1]!);
    expect(usesMatches.length).toBeGreaterThanOrEqual(8);
    for (const ref of usesMatches) {
      expect(ref, `action ${ref} must be SHA-pinned`).toMatch(/^[^@]+@[0-9a-f]{40}$/);
    }

    // D17 public HALT check and release-mutability check present
    expect(wf).toContain("packages/transport-hints/src/check-withdrawn.ts check-halt --live");
    expect(wf).toContain("packages/transport-hints/src/check-withdrawn.ts check-release-mutable --live");
    expect(wf).toContain("^transport-rehearsal-[1-9][0-9]*$");

    // Release-host egress allowlist and blocked packet check
    expect(wf).toContain("TH_BT_EGRESS");
    expect(wf).toContain("objects.githubusercontent.com");
    expect(wf).toContain("release-assets.githubusercontent.com");

    // Cleanup job runs always()
    expect(wf).toContain("cleanup-rehearsal-release:");
    expect(wf).toContain("if: always()");

    // Never interpolates inputs directly inside any run: block
    const runBlocks = wf.split(/^\s+run:\s*\|/gm).slice(1);
    for (const block of runBlocks) {
      const body = block.split(/\n\s{4,6}-\s+name:|\n\s{2}[a-z0-9_-]+:/m)[0] ?? "";
      expect(body).not.toContain("${{ inputs.");
      expect(body).not.toContain("${{ github.event.inputs.");
    }
  });
});
