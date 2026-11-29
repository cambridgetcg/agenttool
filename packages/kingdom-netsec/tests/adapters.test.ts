import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AGENT_DATA_PROTOCOL,
  auditCloudflareSurfaces,
  auditLabWatchSnapshot,
  buildSentinelCollabReport,
  buildSentinelDataEnvelope,
  CF_DESIRED_STATE_SCHEMA,
  CF_SURFACE_OBSERVATION_FORMAT,
  CF_ZONE_AUDIT_SCHEMA,
  diffLabWatchSnapshots,
  formatRetroDoorsIrcBatch,
  inferApexZone,
  normalizeUtcIso,
  parseSentinelEventsJsonl,
  projectToSentinelEvent,
  projectToWhitehackMathAxes,
  redactFindingForSharing,
  RUN_DOCUMENT_TYPE,
  serializeSentinelEventJsonl,
  sha256Hex,
  sha256Prefixed,
  ValidationError,
  type CloudflareDesiredManifestV1,
  type CloudflareSurfaceObservationV1,
  type CloudflareZoneAuditResultV1,
  type LabWatchSnapshotV2,
  type WhitehackRunV1,
} from "../src/index.ts";

const CLI_PATH = resolve(import.meta.dir, "..", "bin", "kingdom-netsec.ts");

function makeSyntheticSurfacesDoc(): CloudflareSurfaceObservationV1 {
  return {
    format: CF_SURFACE_OBSERVATION_FORMAT,
    visibility: "private-maintainer",
    as_of: "2026-11-29T00:15:30.123456+00:00",
    coverage: {
      accounts: 1,
      zones: 3,
      pages: 2,
      workers: 2,
      public_requests: 12,
      dns_address_records: 4,
      metadata_complete: true,
      dns_complete: false,
      dns_incomplete_zones: ["legacy.example.co.uk"],
      enabled_workers_dev: 1,
      page_custom_domain_states: { active: 1, deactivated: 1, pending: 1 },
    },
    surfaces: [
      {
        id: "worker:edge-proxy",
        kind: "worker",
        name: "edge-proxy",
        state: "content-observed",
        bindings: ["https://api.example.test"],
        routes: ["example.test/*", "www.example.test/*"],
        source: { repo: "example/edge", state: "configured_target" },
        findings: [],
        observations: [
          {
            url: "https://api.example.test/.env",
            observed_at: "2026-11-29T00:15:00Z",
            status: 200,
            content_type: "text/plain",
            machine_usable: false,
          },
        ],
        workers_dev: {
          script: "edge-proxy",
          complete: true,
          item: { enabled: true, previews_enabled: true },
          errors: [],
        },
      },
      {
        id: "worker:preview-only",
        kind: "worker",
        name: "preview-only",
        state: "metadata-only",
        routes: ["sub.example.test/*"],
        source: { state: "unresolved" },
        findings: ["source-unresolved"],
        workers_dev: {
          script: "preview-only",
          complete: true,
          item: { enabled: false, previews_enabled: true },
          errors: [],
        },
      },
      {
        id: "pages:docs-site",
        kind: "pages",
        name: "docs-site",
        state: "content-observed",
        source: { repo: "example/docs", state: "deployment_commit_match" },
        findings: ["deployment-declared-dirty", "domain-binding-deactivated"],
        custom_domains: [
          { name: "docs.example.test", status: "active" },
          { name: "old-docs.example.test", status: "deactivated" },
          { name: "staging-docs.example.test", status: "pending" },
        ],
      },
      {
        id: "pages:orphan-app",
        kind: "pages",
        name: "orphan-app",
        state: "no-production-deployment",
        source: { state: "unresolved" },
        findings: ["empty-project", "source-unresolved"],
        custom_domains: [],
      },
    ],
    dns_hosts: [
      {
        host: "api.example.test",
        role: "cloudflare-deployment-binding",
        binding: "worker:edge-proxy",
        state: "HTTP 200",
        types: ["A", "AAAA"],
        proxied: [true],
      },
      {
        host: "origin.example.co.uk",
        role: "external-or-unresolved-origin",
        binding: "198.51.100.44",
        state: "not content-probed",
        types: ["A"],
        proxied: [false],
      },
      {
        host: "cpanel.legacy.example.co.uk",
        role: "operator-or-host-reference",
        binding: "203.0.113.10",
        state: "not content-probed",
        types: ["A"],
        proxied: [false],
      },
    ],
  };
}

function makeSyntheticDesiredManifest(): CloudflareDesiredManifestV1 {
  return {
    schema: CF_DESIRED_STATE_SCHEMA,
    zone: "example.test",
    provider_bypasses: [
      {
        hostname: "example-app.fly.dev",
        purpose: "Direct Fly recovery path",
        consequence: "Bypasses Cloudflare WAF and cache rules",
      },
    ],
    zone_settings: {
      "0rtt": "off",
      min_tls_version: "1.2",
      ssl: "strict",
      security_header: {
        strict_transport_security: { enabled: true },
      },
    },
    dnssec: { desired_api_status: "active", status: "required" },
    workers_dev: {
      account_subdomain: "example-acct",
      scripts: [
        {
          script: "edge-proxy",
          enabled: false,
          previews_enabled: false,
          status: "managed_provider_alias_disabled",
        },
      ],
    },
    pages_projects: [
      {
        name: "docs-site",
        custom_domain: "docs.example.test",
        production_fail_open: false,
        preview_fail_open: true,
      },
    ],
    rulesets: [
      {
        ref: "wake_private_cache_bypass_v1",
        phase: "http_request_cache_settings",
        action: "set_cache_settings",
        must_be_last_enabled: true,
      },
    ],
    origin_authentication: {
      status: "deferred_until_fly_tls_secret",
      boundary: "Not yet enforced at Fly origin",
    },
  };
}

function makeSyntheticZoneAuditResult(): CloudflareZoneAuditResultV1 {
  return {
    schema: CF_ZONE_AUDIT_SCHEMA,
    zone: "example.test",
    mode: "read_only",
    provider_writes: 0,
    findings: [
      { control: "zone.ssl", status: "ok", detail: "strict" },
      { control: "zone.dnssec", status: "deferred", detail: "awaiting registrar DS" },
      {
        control: "workers_dev.edge-proxy",
        status: "drift",
        detail: "enabled=true on account 0123456789abcdef0123456789abcdef",
      },
      {
        control: "ruleset.waf",
        status: "blocked",
        detail: "missing Zone WAF Read permission",
      },
    ],
  };
}

function makeSyntheticLabWatchSnapshots(): {
  baseline: LabWatchSnapshotV2;
  current: LabWatchSnapshotV2;
} {
  const baseline: LabWatchSnapshotV2 = {
    version: 2,
    taken_at: "2026-11-28T23:00:00Z",
    items: {
      "posture:firewall": {
        key: "posture:firewall",
        category: "posture",
        severity: "MEDIUM",
        value: "Firewall is enabled. (State = 1)",
        probe: "posture-firewall",
      },
      "posture:stealth": {
        key: "posture:stealth",
        category: "posture",
        severity: "MEDIUM",
        value: "Stealth mode enabled",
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
      "posture:sip": {
        key: "posture:sip",
        category: "posture",
        severity: "MEDIUM",
        value: "System Integrity Protection status: enabled.",
        probe: "posture-sip",
      },
      "posture:gatekeeper": {
        key: "posture:gatekeeper",
        category: "posture",
        severity: "MEDIUM",
        value: "assessments enabled",
        probe: "posture-gatekeeper",
      },
      "proxy:system": {
        key: "proxy:system",
        category: "interception",
        severity: "HIGH",
        value: "none",
        probe: "proxy",
      },
      "vpn:services": {
        key: "vpn:services",
        category: "interception",
        severity: "HIGH",
        value: "none",
        probe: "vpn",
      },
      "trust:user": {
        key: "trust:user",
        category: "interception",
        severity: "HIGH",
        value: "no trust settings",
        probe: "trust",
      },
      "trust:admin": {
        key: "trust:admin",
        category: "interception",
        severity: "HIGH",
        value: "no trust settings",
        probe: "trust",
      },
      "listen:transient-app:tcp4:5555": {
        key: "listen:transient-app:tcp4:5555",
        category: "listeners",
        severity: "HIGH",
        value: "third-party /Applications/Demo.app",
        probe: "listeners",
      },
      "persist:/Users/alice/Library/LaunchAgents/com.example.err": {
        key: "persist:/Users/alice/Library/LaunchAgents/com.example.err",
        category: "persistence",
        severity: "HIGH",
        value: "error: transient read",
        probe: "persist-user",
      },
      "self:bin": {
        key: "self:bin",
        category: "self",
        severity: "HIGH",
        value: "sha256:aaaa",
        probe: "self",
      },
      "self:plist": {
        key: "self:plist",
        category: "self",
        severity: "HIGH",
        value: "sha256:bbbb",
        probe: "self",
      },
    },
  };

  const current: LabWatchSnapshotV2 = {
    version: 2,
    taken_at: "2026-11-29T00:15:00+00:00",
    items: {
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
        value: "FileVault is Off.",
        probe: "posture-filevault",
      },
      "posture:screenlock": {
        key: "posture:screenlock",
        category: "posture",
        severity: "MEDIUM",
        value: "screenLock delay is 300 seconds",
        probe: "posture-screenlock",
      },
      "posture:sip": {
        key: "posture:sip",
        category: "posture",
        severity: "MEDIUM",
        value: "System Integrity Protection status: disabled.",
        probe: "posture-sip",
      },
      "posture:gatekeeper": {
        key: "posture:gatekeeper",
        category: "posture",
        severity: "MEDIUM",
        value: "assessments disabled",
        probe: "posture-gatekeeper",
      },
      "proxy:system": {
        key: "proxy:system",
        category: "interception",
        severity: "HIGH",
        value: "HTTP=10.50.0.99:8080",
        probe: "proxy",
      },
      "vpn:services": {
        key: "vpn:services",
        category: "interception",
        severity: "HIGH",
        value: "Connected (WireGuard-Test)",
        probe: "vpn",
      },
      "trust:user": {
        key: "trust:user",
        category: "interception",
        severity: "HIGH",
        value: "certs: Rogue Proxy Root CA",
        probe: "trust",
      },
      "trust:admin": {
        key: "trust:admin",
        category: "interception",
        severity: "HIGH",
        value: "no trust settings",
        probe: "trust",
      },
      "tap:/Users/alice/bin/keyspy:active:keys": {
        key: "tap:/Users/alice/bin/keyspy:active:keys",
        category: "surveillance",
        severity: "HIGH",
        value: "third-party; target=all",
        probe: "event-taps",
      },
      "kext:com.example.rogue": {
        key: "kext:com.example.rogue",
        category: "surveillance",
        severity: "HIGH",
        value: "loaded version=1.0",
        probe: "kexts",
      },
      "profiles:user": {
        key: "profiles:user",
        category: "surveillance",
        severity: "HIGH",
        value: "com.example.mdm.profile",
        probe: "profiles",
      },
      "remote:proc:screensharingd": {
        key: "remote:proc:screensharingd",
        category: "remote",
        severity: "HIGH",
        value: "running",
        probe: "remote-procs",
      },
      "sshkey:authorized_keys:malformed:deadbeef": {
        key: "sshkey:authorized_keys:malformed:deadbeef",
        category: "sshkeys",
        severity: "HIGH",
        value: "unparsed line (sshd may still accept it)",
        probe: "sshkeys",
      },
      "listen:ollama:tcp4:11434": {
        key: "listen:ollama:tcp4:11434",
        category: "listeners",
        severity: "HIGH",
        value: "third-party /opt/homebrew/bin/ollama",
        probe: "listeners",
      },
      "listen:launchd:tcp6:22": {
        key: "listen:launchd:tcp6:22",
        category: "listeners",
        severity: "MEDIUM",
        value: "apple /sbin/launchd",
        probe: "listeners",
      },
      "listen:launchd:tcp4:9999": {
        key: "listen:launchd:tcp4:9999",
        category: "listeners",
        severity: "HIGH",
        value: "launchd-held socket, owner unknown (a Sockets key in some launchd job)",
        probe: "listeners",
      },
      "probe-error:sysext": {
        key: "probe-error:sysext",
        category: "surveillance",
        severity: "HIGH",
        value: "error: systemextensionsctl timeout",
        probe: "sysext",
      },
      "persist:/Users/alice/Library/LaunchAgents/com.example.err": {
        key: "persist:/Users/alice/Library/LaunchAgents/com.example.err",
        category: "persistence",
        severity: "HIGH",
        value: "error: still unreadable",
        probe: "persist-user",
      },
      "self:bin": {
        key: "self:bin",
        category: "self",
        severity: "HIGH",
        value: "missing",
        probe: "self",
      },
      "self:plist": {
        key: "self:plist",
        category: "self",
        severity: "HIGH",
        value: "missing",
        probe: "self",
      },
    },
  };

  return { baseline, current };
}

describe("Cloudflare multi-zone surfaces & desired-state adapter", () => {
  test("normalizes RFC 3339 offsets and infers multi-label apex zones", () => {
    expect(normalizeUtcIso("2026-09-25T12:49:51.850887+00:00", "as_of")).toBe(
      "2026-09-25T12:49:51.850Z",
    );
    expect(inferApexZone("cpanel.legacy.example.co.uk")).toBe("example.co.uk");
    expect(inferApexZone("api.example.test.")).toBe("example.test");
  });

  test("audits surfaces.json + desired manifest + zone-audit JSON and redacts 32-hex CF IDs", () => {
    const summary = auditCloudflareSurfaces(
      {
        surfacesDoc: makeSyntheticSurfacesDoc(),
        desiredManifests: [makeSyntheticDesiredManifest()],
        zoneAuditResults: [makeSyntheticZoneAuditResult()],
        retiredIps: ["198.51.100.44"],
      },
      "run-cf-01",
    );

    expect(summary.coverage_summary.zones_declared).toBe(3);
    expect(summary.coverage_summary.zones_observed_in_dns).toBe(2);
    expect(summary.coverage_summary.workers_count).toBe(2);
    expect(summary.coverage_summary.pages_count).toBe(2);
    expect(summary.coverage_summary.workers_dev_enabled_count).toBe(1);
    expect(summary.coverage_summary.unresolved_source_count).toBe(2);
    expect(summary.coverage_summary.dns_complete).toBe(false);

    const checks = new Set(summary.findings.map((f) => f.check_id));
    expect(checks.has("edge-workers-dev-bypass")).toBe(true);
    expect(checks.has("edge-desired-workers-dev-drift")).toBe(true);
    expect(checks.has("edge-workers-preview-urls-enabled")).toBe(true);
    expect(checks.has("edge-unattributed-worker")).toBe(true);
    expect(checks.has("edge-unattributed-pages")).toBe(true);
    expect(checks.has("edge-pages-fail-open")).toBe(true);
    expect(checks.has("edge-pages-domain-binding-abnormal")).toBe(true);
    expect(checks.has("edge-pages-deployment-unpinned")).toBe(true);
    expect(checks.has("edge-dangling-recycled-ip")).toBe(true);
    expect(checks.has("edge-legacy-admin-dns")).toBe(true);
    expect(checks.has("edge-dns-unproxied-external-origin")).toBe(true);
    expect(checks.has("edge-direct-origin-bypass")).toBe(true);
    expect(checks.has("edge-sensitive-path-exposed")).toBe(true);
    expect(checks.has("edge-inventory-coverage-incomplete")).toBe(true);
    expect(checks.has("edge-desired-state-drift")).toBe(true);
    expect(checks.has("edge-audit-control-blocked")).toBe(true);

    // 32-hex account ID from zone-audit detail must be scrubbed
    const serialized = JSON.stringify(summary.findings);
    expect(serialized).not.toContain("0123456789abcdef0123456789abcdef");
    expect(serialized).toContain("<redacted-cf-id>");
  });

  test("rejects wrong format or schema fail-closed", () => {
    expect(() =>
      auditCloudflareSurfaces(
        {
          surfacesDoc: {
            ...makeSyntheticSurfacesDoc(),
            format: "wrong/1" as unknown as typeof CF_SURFACE_OBSERVATION_FORMAT,
          },
        },
        "bad-cf",
      ),
    ).toThrow(ValidationError);
  });
});

describe("lab-watch v2 snapshot & baseline-diff adapter", () => {
  test("mirrors lab-watch diff_snapshots semantics (transient downgrade & error-to-error skip)", () => {
    const { baseline, current } = makeSyntheticLabWatchSnapshots();
    const diffs = diffLabWatchSnapshots(baseline, current);

    // Error-to-error item must not produce a diff
    expect(diffs.some((d) => d.key.endsWith("com.example.err"))).toBe(false);

    // Removed transient listen: item must downgrade from HIGH to LOW
    const removedListen = diffs.find((d) => d.key === "listen:transient-app:tcp4:5555");
    expect(removedListen?.kind).toBe("removed");
    expect(removedListen?.severity).toBe("LOW");

    // New HIGH surveillance / interception items come first
    expect(diffs[0]?.severity).toBe("HIGH");
    expect(diffs.some((d) => d.key === "proxy:system" && d.kind === "changed")).toBe(true);
  });

  test("audits host posture, surveillance, interception, baseline drift, and redacts PII completely", () => {
    const { baseline, current } = makeSyntheticLabWatchSnapshots();
    const summary = auditLabWatchSnapshot(
      {
        snapshot: current,
        baselineSnapshot: baseline,
        hostLabel: "lab-vault-synthetic",
        hostRole: "trading-vault",
        lanBaselineTsv: [
          "ip\tmac\tname\tidentified_as\tstatus_note",
          ".1\t02:00:00:00:00:01\tgateway\tRouter\tbaseline",
          ".88\t02:00:00:00:00:88\tlab\tThis Lab Mac\tbaseline",
          ".210\t02:00:00:00:02:10\tunknown\tUnmatched (:8888)\tunverified",
        ].join("\n"),
      },
      "run-lw-01",
    );

    expect(summary.labwatch_probe_errors).toBe(1);
    const checks = new Set(summary.findings.map((f) => f.check_id));
    expect(checks.has("host-firewall-disabled")).toBe(true);
    expect(checks.has("host-os-physical-hygiene-gap")).toBe(true);
    expect(checks.has("host-sentinel-watcher-not-installed")).toBe(true);
    expect(checks.has("host-sshd-hardening-gap")).toBe(true);
    expect(checks.has("host-unexpected-wildcard-listener")).toBe(true);
    expect(checks.has("host-launchd-unknown-socket")).toBe(true);
    expect(checks.has("host-sip-disabled")).toBe(true);
    expect(checks.has("host-gatekeeper-disabled")).toBe(true);
    expect(checks.has("host-system-proxy-configured")).toBe(true);
    expect(checks.has("host-vpn-service-present")).toBe(true);
    expect(checks.has("host-custom-trust-root")).toBe(true);
    expect(checks.has("host-third-party-keystroke-tap")).toBe(true);
    expect(checks.has("host-third-party-kext")).toBe(true);
    expect(checks.has("host-config-profile-installed")).toBe(true);
    expect(checks.has("host-remote-daemon-running")).toBe(true);
    expect(checks.has("host-ssh-authorized-keys-malformed")).toBe(true);
    expect(checks.has("host-labwatch-probe-error")).toBe(true);
    expect(checks.has("host-labwatch-baseline-drift")).toBe(true);
    expect(checks.has("lan-unmatched-device")).toBe(true);
    expect(checks.has("lan-open-inference-or-admin-port")).toBe(true);

    // Zero raw /Users/alice/, raw MAC, private IP, or host label after sharing redaction
    const redactedText = JSON.stringify(summary.findings.map(redactFindingForSharing));
    expect(redactedText).not.toContain("/Users/alice");
    expect(redactedText).not.toContain("02:00:00:00:02:10");
    expect(redactedText).not.toContain("10.50.0.99");
    expect(redactedText).not.toContain("lab-vault-synthetic");
    expect(redactedText).not.toContain(".210");
  });
});

describe("@agenttool/data envelope & @agenttool/retro-doors IRCv3 Sentinel sink", () => {
  test("builds deterministic agent-data/v1 RecordEnvelope and valid RFC 1459 / IRCv3 BATCH", () => {
    const cfSummary = auditCloudflareSurfaces(
      { surfacesDoc: makeSyntheticSurfacesDoc(), desiredManifests: [makeSyntheticDesiredManifest()] },
      "run-sink-01",
    );
    const digest = sha256Prefixed("synthetic-run");
    const run: WhitehackRunV1 = {
      document_type: RUN_DOCUMENT_TYPE,
      run_id: "run-sink-01",
      scope_digest: digest,
      plan_digest: digest,
      warrant_digest: null,
      status: "completed",
      mode: "plan",
      pinned_tools: { "kingdom-netsec": digest },
      started_at: cfSummary.observed_at,
      ended_at: cfSummary.observed_at,
      probes_planned: 0,
      probes_executed: 0,
      probes_skipped: 0,
      halt_observed: false,
      error_code: null,
      error_detail: null,
      limits: ["offline synthetic test"],
    };

    const sentinel = projectToSentinelEvent({
      event_id: "sentinel-run-sink-01",
      observed_at: cfSummary.observed_at,
      run,
      findings: cfSummary.findings,
    });

    // 1. agent-data/v1 RecordEnvelope determinism & spec compliance
    const bundle1 = buildSentinelDataEnvelope({
      event: sentinel.event,
      ingested_at: "2026-11-29T00:20:00Z",
    });
    const bundle2 = buildSentinelDataEnvelope({
      event: sentinel.event,
      ingested_at: "2026-11-29T00:25:00Z", // different ingested_at must yield SAME rec_<sha256>
    });
    const bundle3 = buildSentinelDataEnvelope({
      event: sentinel.event,
      ingested_at: "2026-11-29T00:25:00Z",
      supersedes_id: bundle1.envelope.id,
    });

    expect(bundle1.envelope.protocol).toBe(AGENT_DATA_PROTOCOL);
    expect(bundle1.envelope.id).toMatch(/^rec_[0-9a-f]{64}$/u);
    expect(bundle1.envelope.id).toBe(bundle2.envelope.id);
    expect(bundle3.envelope.id).not.toBe(bundle1.envelope.id);
    expect(bundle1.envelope.content.sha256).toBe(sha256Hex(Buffer.from(bundle1.canonical_bytes_utf8, "utf8")));
    expect(bundle1.envelope.content.size).toBe(Buffer.byteLength(bundle1.canonical_bytes_utf8, "utf8"));
    expect(bundle1.envelope.metadata.authority).toBe("none");
    expect(bundle1.envelope.metadata.automatic_action).toBe("never");

    // 2. JSONL round-trip & fail-closed rejection on authority escalation
    const jsonl = serializeSentinelEventJsonl(sentinel.event);
    const parsed = parseSentinelEventsJsonl(jsonl);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.event_id).toBe("sentinel-run-sink-01");

    const tampered = jsonl.replace('"authority":"none"', '"authority":"write"');
    expect(() => parseSentinelEventsJsonl(tampered)).toThrow(ValidationError);

    // 3. IRCv3 BATCH framing strictly within RFC 1459 512-byte body limit
    const ircLines = formatRetroDoorsIrcBatch(parsed, { includeHighlights: true, maxHighlightsPerEvent: 4 });
    expect(ircLines[0]).toContain("BATCH +");
    expect(ircLines[0]).toContain("chathistory #sentinel-watch");
    expect(ircLines[ircLines.length - 1]).toContain("BATCH -");
    expect(ircLines.length).toBeGreaterThanOrEqual(4);

    for (const line of ircLines) {
      expect(line).not.toContain("\r");
      expect(line).not.toContain("\n");
      expect(line).toContain("+kingdom/authority=none");
      const firstSpace = line.indexOf(" ");
      const body = line.startsWith("@") ? line.slice(firstSpace + 1) : line;
      expect(Buffer.byteLength(body, "utf8") + 2).toBeLessThanOrEqual(512);
    }

    // 4. Collab markdown report summary
    const md = buildSentinelCollabReport(parsed);
    expect(md).toContain("## #sentinel-watch Summary");
    expect(md).toContain("authority=none");
    expect(md).toContain("run-sink-01");
  });
});

describe("CLI smoke tests for audit-cf-surfaces, audit-lab-watch, and sentinel-batch", () => {
  test("runs all three new subcommands offline and validates math-axes interop", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kingdom-netsec-adapters-"));
    try {
      const surfacesPath = join(dir, "surfaces.json");
      const desiredPath = join(dir, "desired.json");
      const auditPath = join(dir, "zone-audit.json");
      const lwCurPath = join(dir, "lw-cur.json");
      const lwBasePath = join(dir, "lw-base.json");
      const eventsPath = join(dir, "events.jsonl");

      const { baseline, current } = makeSyntheticLabWatchSnapshots();
      await writeFile(surfacesPath, JSON.stringify(makeSyntheticSurfacesDoc()), "utf8");
      await writeFile(desiredPath, JSON.stringify(makeSyntheticDesiredManifest()), "utf8");
      await writeFile(auditPath, JSON.stringify(makeSyntheticZoneAuditResult()), "utf8");
      await writeFile(lwBasePath, JSON.stringify(baseline), "utf8");
      await writeFile(lwCurPath, JSON.stringify(current), "utf8");

      // 1. audit-cf-surfaces
      const cfProc = Bun.spawnSync(
        [
          process.execPath,
          CLI_PATH,
          "audit-cf-surfaces",
          "--surfaces",
          surfacesPath,
          "--desired",
          desiredPath,
          "--zone-audit",
          auditPath,
          "--math-axes",
          "--sentinel",
          "--data-envelope",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(cfProc.exitCode).toBe(0);
      const cfOut = JSON.parse(cfProc.stdout.toString("utf8"));
      expect(cfOut.summary.findings.length).toBeGreaterThanOrEqual(10);
      expect(cfOut.math_axes.observation.disposition).toBe("assessed");
      expect(cfOut.data_envelope.envelope.protocol).toBe("agent-data/v1");

      // Optional live cross-package validation with pinned @agenttool/whitehack-scan
      const whitehackRoot = process.env.WHITEHACK_SCAN_ROOT;
      if (whitehackRoot && existsSync(join(whitehackRoot, "src", "math-evidence.js"))) {
        const { createScanResult } = await import(pathToFileURL(join(whitehackRoot, "src", "result.js")).href);
        const { createEvidenceCapsule } = await import(
          pathToFileURL(join(whitehackRoot, "src", "evidence-capsule.js")).href
        );
        const { createMathEvidence, encodeMathEvidence, parseMathEvidenceBytes, addressMathEvidence } =
          await import(pathToFileURL(join(whitehackRoot, "src", "math-evidence.js")).href);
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
        const mathDoc = createMathEvidence({ capsule, axes: cfOut.math_axes });
        const reparsed = parseMathEvidenceBytes(encodeMathEvidence(mathDoc));
        expect(reparsed.document_type).toBe("whitehack-math-evidence/v1");
        expect(addressMathEvidence(reparsed)).toMatch(/^sha256:[0-9a-f]{64}$/u);
      }

      // 2. audit-lab-watch
      const lwProc = Bun.spawnSync(
        [
          process.execPath,
          CLI_PATH,
          "audit-lab-watch",
          "--snapshot",
          lwCurPath,
          "--baseline",
          lwBasePath,
          "--host-label",
          "synth-mac",
          "--redact",
          "--sentinel",
          "--data-envelope",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(lwProc.exitCode).toBe(0);
      const lwOut = JSON.parse(lwProc.stdout.toString("utf8"));
      expect(lwOut.summary.findings.length).toBeGreaterThanOrEqual(10);
      expect(JSON.stringify(lwOut.summary.findings)).not.toContain("/Users/alice");
      expect(lwOut.data_envelope.envelope.id).toMatch(/^rec_[0-9a-f]{64}$/u);

      // 3. sentinel-batch (IRCv3 & Collab report)
      const jsonl =
        serializeSentinelEventJsonl(cfOut.sentinel.event) +
        serializeSentinelEventJsonl(lwOut.sentinel.event);
      await writeFile(eventsPath, jsonl, "utf8");

      const batchProc = Bun.spawnSync(
        [process.execPath, CLI_PATH, "sentinel-batch", "--events", eventsPath, "--highlights"],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(batchProc.exitCode).toBe(0);
      const batchLines = batchProc.stdout.toString("utf8").trim().split("\n");
      expect(batchLines[0]).toContain("BATCH +");
      expect(batchLines[batchLines.length - 1]).toContain("BATCH -");
      expect(batchLines.length).toBeGreaterThanOrEqual(4);

      const reportProc = Bun.spawnSync(
        [process.execPath, CLI_PATH, "sentinel-batch", "--events", eventsPath, "--collab-report"],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(reportProc.exitCode).toBe(0);
      expect(reportProc.stdout.toString("utf8")).toContain("## #sentinel-watch Summary (2 event(s)");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
