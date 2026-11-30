import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AGENT_DATA_PROTOCOL,
  buildKingdomSentinelDigest,
  buildRingScopeTemplate,
  CF_SURFACE_OBSERVATION_FORMAT,
  resolveRingAlias,
  ValidationError,
  type CloudflareSurfaceObservationV1,
  type LabWatchSnapshotV2,
} from "../src/index.ts";

const CLI_PATH = resolve(import.meta.dir, "..", "bin", "kingdom-netsec.ts");

function makeSurfaces(complete: boolean): CloudflareSurfaceObservationV1 {
  return {
    format: CF_SURFACE_OBSERVATION_FORMAT,
    as_of: "2026-11-29T09:00:00+00:00",
    coverage: {
      zones: 2,
      workers: 1,
      pages: 1,
      metadata_complete: true,
      dns_complete: complete,
      dns_incomplete_zones: complete ? [] : ["unenumerated.example.test"],
    },
    surfaces: [
      {
        kind: "worker",
        name: "synthetic-proxy",
        routes: ["api.example.test/*"],
        source: { state: "unresolved" },
        workers_dev: { item: { enabled: true, previews_enabled: false } },
      },
      {
        kind: "pages",
        name: "synthetic-docs",
        source: { state: "deployment_commit_match" },
        custom_domains: [{ name: "docs.example.test", status: "active" }],
      },
    ],
    dns_hosts: [
      {
        host: "api.example.test",
        role: "cloudflare-deployment-binding",
        binding: "worker:synthetic-proxy",
        types: ["A"],
        proxied: [true],
      },
    ],
  };
}

function makeLabWatch(withProbeError: boolean): LabWatchSnapshotV2 {
  const items: Record<string, LabWatchSnapshotV2["items"][string]> = {
    "posture:firewall": {
      key: "posture:firewall",
      category: "posture",
      severity: "MEDIUM",
      value: "Firewall is disabled. (State = 0)",
      probe: "posture-firewall",
    },
    "posture:stealth": {
      key: "posture:stealth",
      category: "posture",
      severity: "MEDIUM",
      value: "Stealth mode disabled",
      probe: "posture-firewall",
    },
    "posture:filevault": {
      key: "posture:filevault",
      category: "posture",
      severity: "MEDIUM",
      value: "FileVault is On.",
      probe: "posture-filevault",
    },
    "posture:screenlock": {
      key: "posture:screenlock",
      category: "posture",
      severity: "MEDIUM",
      value: "screenLock is immediate",
      probe: "posture-screenlock",
    },
    "proxy:system": {
      key: "proxy:system",
      category: "interception",
      severity: "HIGH",
      value: "HTTP=10.50.0.77:8080",
      probe: "proxy",
    },
    "self:bin": {
      key: "self:bin",
      category: "self",
      severity: "HIGH",
      value: "sha256:abcd",
      probe: "self",
    },
    "self:plist": {
      key: "self:plist",
      category: "self",
      severity: "HIGH",
      value: "sha256:ef01",
      probe: "self",
    },
  };
  if (withProbeError) {
    items["probe-error:kexts"] = {
      key: "probe-error:kexts",
      category: "surveillance",
      severity: "HIGH",
      value: "error: kmutil timeout",
      probe: "kexts",
    };
  }
  return {
    version: 2,
    taken_at: "2026-11-29T09:10:00Z",
    items,
  };
}

describe("KINGDOM Ring R1-R5 whitehack-scope/v1 template builder", () => {
  test("resolves ring aliases and builds fail-closed claimed scopes", () => {
    expect(resolveRingAlias("r3")).toBe("R3");
    expect(resolveRingAlias("R5-chain-contract-poc")).toBe("R5");
    expect(() => resolveRingAlias("R9")).toThrow(ValidationError);

    const r3 = buildRingScopeTemplate({
      ring: "R3",
      scope_id: "scope-r3-example",
      operator: "owner",
      consent_recorded_at: "2026-11-29T09:00:00Z",
      targets_hosts: ["api.example.test", "*.docs.example.test"],
      halt_file: "/tmp/KINGDOM-HALT",
      expires_hours: 12,
    });
    expect(r3.scope.authorization_basis).toBe("claimed");
    expect(r3.scope.allow_private_network).toBe(false);
    expect(r3.scope.operation_class).toBe("edge-probe");
    expect(r3.scope.expires_at).toBe("2026-11-29T21:00:00.000Z");
    expect(r3.scope_digest).toMatch(/^sha256:[0-9a-f]{64}$/u);

    const r1 = buildRingScopeTemplate({
      ring: "R1-lan-device",
      scope_id: "scope-r1-lan",
      operator: "owner",
      consent_recorded_at: "2026-11-29T09:00:00Z",
      targets_cidrs: ["10.50.0.0/24"],
      halt_file: "/tmp/KINGDOM-HALT",
    });
    expect(r1.scope.allow_private_network).toBe(true);
    expect(r1.scope.disclosure_policy).toBe("local-only");

    // Must fail closed if neither CIDRs nor hosts are supplied
    expect(() =>
      buildRingScopeTemplate({
        ring: "R3",
        scope_id: "empty",
        operator: "owner",
        consent_recorded_at: "2026-11-29T09:00:00Z",
        halt_file: "/tmp/HALT",
      }),
    ).toThrow(ValidationError);
  });
});

describe("Unified KINGDOM Sentinel Digest orchestrator", () => {
  test("merges CF + lab-watch, redacts private IPs/hostnames, and preserves substrate honesty on incomplete inputs", () => {
    expect(() => buildKingdomSentinelDigest({ run_id: "empty-run" })).toThrow(ValidationError);

    const completeDigest = buildKingdomSentinelDigest({
      run_id: "digest-complete-01",
      cloudflare: { surfacesDoc: makeSurfaces(true) },
      labWatch: { snapshot: makeLabWatch(false), hostLabel: "vault-synth" },
      includeIrcHighlights: true,
    });
    expect(completeDigest.run.status).toBe("completed");
    expect(completeDigest.sources_ingested).toEqual(["cloudflare-surfaces", "lab-watch"]);
    expect(completeDigest.findings_redacted.length).toBeGreaterThanOrEqual(4);
    expect(completeDigest.data_envelope.envelope.protocol).toBe(AGENT_DATA_PROTOCOL);
    expect(completeDigest.data_envelope.envelope.id).toMatch(/^rec_[0-9a-f]{64}$/u);
    expect(completeDigest.irc_batch[0]).toContain("BATCH +");
    expect(completeDigest.collab_report).toContain("digest-complete-01");

    // Redacted outputs must never leak raw RFC1918 IP or host label
    const shareable = JSON.stringify({
      findings: completeDigest.findings_redacted,
      sentinel: completeDigest.sentinel,
      data_envelope: completeDigest.data_envelope,
      irc_batch: completeDigest.irc_batch,
      collab_report: completeDigest.collab_report,
    });
    expect(shareable).not.toContain("10.50.0.77");
    expect(shareable).not.toContain("vault-synth");

    // Incomplete Cloudflare coverage or lab-watch probe error MUST mark run status=incomplete
    const incompleteDigest = buildKingdomSentinelDigest({
      run_id: "digest-incomplete-01",
      cloudflare: { surfacesDoc: makeSurfaces(false) },
      labWatch: { snapshot: makeLabWatch(true), hostLabel: "vault-synth" },
    });
    expect(incompleteDigest.run.status).toBe("incomplete");
    expect(incompleteDigest.run.limits.some((l) => l.includes("cloudflare observation incomplete"))).toBe(true);
    expect(incompleteDigest.run.limits.some((l) => l.includes("probe error"))).toBe(true);
  });

  test("CLI smoke: init-scope and sentinel-digest (json, irc, collab, data-envelope, math-axes)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kingdom-netsec-digest-"));
    try {
      const surfacesPath = join(dir, "surfaces.json");
      const lwPath = join(dir, "lw.json");
      await writeFile(surfacesPath, JSON.stringify(makeSurfaces(true)), "utf8");
      await writeFile(lwPath, JSON.stringify(makeLabWatch(false)), "utf8");

      const initProc = Bun.spawnSync(
        [
          process.execPath,
          CLI_PATH,
          "init-scope",
          "--ring",
          "R3",
          "--operator",
          "owner",
          "--halt-file",
          "/tmp/HALT",
          "--targets-hosts",
          "api.example.test,docs.example.test",
          "--now",
          "2026-11-29T09:00:00Z",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(initProc.exitCode).toBe(0);
      const initOut = JSON.parse(initProc.stdout.toString("utf8"));
      expect(initOut.scope.document_type).toBe("whitehack-scope/v1");
      expect(initOut.scope.authorization_basis).toBe("claimed");

      const jsonProc = Bun.spawnSync(
        [
          process.execPath,
          CLI_PATH,
          "sentinel-digest",
          "--surfaces",
          surfacesPath,
          "--lab-watch",
          lwPath,
          "--host-label",
          "vault-synth",
          "--format",
          "json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(jsonProc.exitCode).toBe(0);
      const digestJson = JSON.parse(jsonProc.stdout.toString("utf8"));
      expect(digestJson.run.status).toBe("completed");
      expect(digestJson.sources_ingested).toEqual(["cloudflare-surfaces", "lab-watch"]);
      expect(JSON.stringify(digestJson.findings)).not.toContain("10.50.0.77");

      // Cross-package @agenttool/whitehack-scan math-evidence interop check
      const whitehackRoot = process.env.WHITEHACK_SCAN_ROOT;
      if (whitehackRoot && existsSync(join(whitehackRoot, "src", "math-evidence.js"))) {
        const { createScanResult } = await import(pathToFileURL(join(whitehackRoot, "src", "result.js")).href);
        const { createEvidenceCapsule } = await import(
          pathToFileURL(join(whitehackRoot, "src", "evidence-capsule.js")).href
        );
        const { createMathEvidence, encodeMathEvidence, parseMathEvidenceBytes } = await import(
          pathToFileURL(join(whitehackRoot, "src", "math-evidence.js")).href
        );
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
        const doc = createMathEvidence({ capsule, axes: digestJson.math_axes });
        const reparsed = parseMathEvidenceBytes(encodeMathEvidence(doc));
        expect(reparsed.document_type).toBe("whitehack-math-evidence/v1");
      }

      const ircProc = Bun.spawnSync(
        [
          process.execPath,
          CLI_PATH,
          "sentinel-digest",
          "--surfaces",
          surfacesPath,
          "--format",
          "irc",
          "--highlights",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(ircProc.exitCode).toBe(0);
      expect(ircProc.stdout.toString("utf8")).toContain("BATCH +");

      const envProc = Bun.spawnSync(
        [
          process.execPath,
          CLI_PATH,
          "sentinel-digest",
          "--surfaces",
          surfacesPath,
          "--format",
          "data-envelope",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(envProc.exitCode).toBe(0);
      const envJson = JSON.parse(envProc.stdout.toString("utf8"));
      expect(envJson.envelope.id).toMatch(/^rec_[0-9a-f]{64}$/u);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
