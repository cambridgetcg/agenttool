import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  auditEdgeEstate,
  projectToSentinelEvent,
  projectToWhitehackMathAxes,
  RUN_DOCUMENT_TYPE,
  serializeSentinelEventJsonl,
  sha256Prefixed,
  type WhitehackRunV1,
} from "../src/index.ts";

const PKG_ROOT = resolve(import.meta.dir, "..");
const REPO_ROOT = resolve(PKG_ROOT, "../..");
const WHITEHACK_SCAN_ROOT =
  process.env.WHITEHACK_SCAN_ROOT ||
  resolve(REPO_ROOT, "tools/whitehack-advisory/node_modules/@agenttool/whitehack-scan");

describe("Whitehack math-evidence/v1 & Sentinel SOC projections", () => {
  const d = sha256Prefixed("fixture-scope-plan");
  const sampleRun: WhitehackRunV1 = {
    document_type: RUN_DOCUMENT_TYPE,
    run_id: "run-proj-01",
    scope_digest: d,
    plan_digest: d,
    warrant_digest: d,
    status: "completed",
    mode: "run",
    pinned_tools: { "kingdom-netsec": d },
    started_at: "2026-11-28T23:30:00Z",
    ended_at: "2026-11-28T23:30:02Z",
    probes_planned: 1,
    probes_executed: 1,
    probes_skipped: 0,
    halt_observed: false,
    error_code: null,
    error_detail: null,
    limits: ["fixture"],
  };

  const edgeAudit = auditEdgeEstate(
    {
      snapshot_id: "snap-1",
      observed_at: "2026-11-28T23:30:00Z",
      zones: [
        {
          zone: "agenttool.dev",
          dnssec_active: false,
          ssl_mode: "strict",
          min_tls_version: "1.2",
          zero_rtt: "off",
          hsts_enabled: true,
        },
      ],
      dns_records: [],
      workers: [],
      pages: [],
      origins: [],
    },
    sampleRun.run_id,
  );

  test("projects exact 6-axis Whitehack math-evidence bundle and validates against pinned @agenttool/whitehack-scan when installed", async () => {
    const axes = projectToWhitehackMathAxes({
      run: sampleRun,
      findings: edgeAudit.findings,
      scopeDigest: d,
      warrantDigest: d,
    });

    expect(axes.observation.disposition).toBe("assessed");
    expect(axes.hypothesis.disposition).toBe("assessed");
    expect(axes.reproduction.disposition).toBe("unknown");
    expect(axes.impact.disposition).toBe("unknown");
    expect(axes.provenance.disposition).toBe("assessed");
    expect(axes.authorization.disposition).toBe("assessed");
    expect(axes.authorization.claim).toContain("grants no authorization");

    // Cross-package exact-byte interoperability proof against @agenttool/whitehack-scan@0.10.0
    const capsuleModPath = join(WHITEHACK_SCAN_ROOT, "src/evidence-capsule.js");
    const mathModPath = join(WHITEHACK_SCAN_ROOT, "src/math-evidence.js");
    const resultModPath = join(WHITEHACK_SCAN_ROOT, "src/result.js");
    if (existsSync(capsuleModPath) && existsSync(mathModPath) && existsSync(resultModPath)) {
      const { createScanResult } = await import(pathToFileURL(resultModPath).href);
      const { createEvidenceCapsule } = await import(pathToFileURL(capsuleModPath).href);
      const { createMathEvidence, encodeMathEvidence, parseMathEvidenceBytes, addressMathEvidence } =
        await import(pathToFileURL(mathModPath).href);

      const scanResult = createScanResult({
        version: "0.10.0",
        checkCount: 47,
        target: ".",
        redacted: true,
        findings: [],
        scope: {
          files_scanned: 1,
          bytes_scanned: 64,
          entries_observed: 1,
          excluded_paths: 0,
          non_regular_paths: 0,
          unsupported_files: 0,
          excluded_basenames: [],
          limits: {
            maxFiles: 1000,
            maxFileBytes: 100_000,
            maxTotalBytes: 1_000_000,
            maxEntries: 5000,
            maxDepth: 20,
            maxPathBytes: 512,
            maxLinesPerFile: 5000,
            maxFindings: 1000,
          },
        },
      });
      const capsule = createEvidenceCapsule(scanResult);
      const doc = createMathEvidence({ capsule, axes });
      const bytes = encodeMathEvidence(doc);
      const reparsed = parseMathEvidenceBytes(bytes);
      expect(addressMathEvidence(reparsed)).toMatch(/^sha256:[0-9a-f]{64}$/u);
      expect(reparsed.document_type).toBe("whitehack-math-evidence/v1");
    }
  });

  test("projects privacy-safe Sentinel SOC event + IRCv3 NOTICE + Collab note", () => {
    const projected = projectToSentinelEvent({
      event_id: "evt-01",
      observed_at: "2026-11-28T23:31:00Z",
      run: sampleRun,
      findings: edgeAudit.findings,
    });
    expect(projected.event.authority).toBe("none");
    expect(projected.event.automatic_action).toBe("never");
    expect(projected.event.channel).toBe("#sentinel-watch");
    expect(projected.digest).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(projected.irc_line).toContain("NOTICE #sentinel-watch");
    expect(projected.collab_note).toContain("outcome: observation:");
    expect(serializeSentinelEventJsonl(projected.event).endsWith("\n")).toBe(true);
  });

  test("CLI smoke: audit-edge --math-axes --sentinel runs cleanly offline", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kingdom-netsec-cli-"));
    try {
      const snapFile = join(dir, "edge.json");
      await writeFile(
        snapFile,
        JSON.stringify({
          snapshot_id: "cli-01",
          observed_at: "2026-11-28T23:35:00Z",
          zones: [
            {
              zone: "agenttool.dev",
              dnssec_active: true,
              ssl_mode: "strict",
              min_tls_version: "1.2",
              zero_rtt: "off",
              hsts_enabled: true,
              wake_cache_bypass_last: true,
            },
          ],
          dns_records: [],
          workers: [],
          pages: [],
          origins: [],
        }),
      );
      const proc = Bun.spawnSync(
        [
          process.execPath,
          join(PKG_ROOT, "bin/kingdom-netsec.ts"),
          "audit-edge",
          "--snapshot",
          snapFile,
          "--math-axes",
          "--sentinel",
        ],
        { cwd: PKG_ROOT, stdout: "pipe", stderr: "pipe" },
      );
      expect(proc.exitCode).toBe(0);
      const out = JSON.parse(proc.stdout.toString()) as {
        summary: { findings: unknown[] };
        math_axes: { observation: { disposition: string } };
        sentinel: { event: { authority: string } };
      };
      expect(out.summary.findings).toEqual([]);
      expect(out.math_axes.observation.disposition).toBe("assessed");
      expect(out.sentinel.event.authority).toBe("none");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
