import { describe, expect, test } from "bun:test";
import {
  cidrTouchesNonPublic,
  classifyIp,
  digestRecord,
  DISCLOSURE_DOCUMENT_TYPE,
  FINDING_DOCUMENT_TYPE,
  hostMatchesPattern,
  isCidrSubset,
  isHostPatternSubset,
  isIpInCidr,
  isNonPublicIp,
  normalizeHostPattern,
  parseCidr,
  parseIp,
  RUN_DOCUMENT_TYPE,
  SCOPE_DOCUMENT_TYPE,
  sha256Prefixed,
  validateWhitehackDisclosure,
  validateWhitehackFinding,
  validateWhitehackRun,
  validateWhitehackScope,
} from "../src/index.ts";

const RIGHTS_DIGEST = sha256Prefixed("xenia.rights/0.1:test");

describe("IPv4 / IPv6 / CIDR strict math", () => {
  test("normalizes IPv4-mapped IPv6 addresses to IPv4 for private/loopback detection", () => {
    const mappedLoopback = parseIp("::ffff:127.0.0.1");
    expect(mappedLoopback.family).toBe(4);
    expect(mappedLoopback.canonical).toBe("127.0.0.1");
    expect(mappedLoopback.mappedFromIpv6).toBe(true);
    expect(classifyIp(mappedLoopback)).toBe("loopback");
    expect(isNonPublicIp("::ffff:10.50.0.88")).toBe(true);
    expect(isNonPublicIp("::ffff:7f00:1")).toBe(true);
    expect(classifyIp("93.184.216.34")).toBe("public");
    expect(classifyIp("fd12:3456:789a::1")).toBe("ula_ipv6");
  });

  test("rejects ambiguous octal/integer IPv4 and zone-scoped IPv6", () => {
    expect(() => parseIp("0177.0.0.1")).toThrow();
    expect(() => parseIp("2130706433")).toThrow();
    expect(() => parseIp("fe80::1%en0")).toThrow();
    expect(() => parseCidr("192.168.50.0/33")).toThrow();
  });

  test("enforces exact CIDR containment and subset narrowing", () => {
    const lan24 = parseCidr("192.168.50.88/24");
    expect(lan24.canonical).toBe("192.168.50.0/24");
    const enclave28 = parseCidr("192.168.50.80/28");
    const singleHost = parseCidr("192.168.50.88/32");
    const outside = parseCidr("192.168.51.0/24");

    expect(isCidrSubset(enclave28, lan24)).toBe(true);
    expect(isCidrSubset(singleHost, enclave28)).toBe(true);
    expect(isCidrSubset(lan24, enclave28)).toBe(false);
    expect(isCidrSubset(outside, lan24)).toBe(false);
    expect(isIpInCidr(parseIp("192.168.50.88"), enclave28)).toBe(true);
    expect(isIpInCidr(parseIp("192.168.50.210"), enclave28)).toBe(false);

    expect(cidrTouchesNonPublic(parseCidr("0.0.0.0/0"))).toBe(true);
    expect(cidrTouchesNonPublic(parseCidr("10.50.0.0/24"))).toBe(true);
    expect(cidrTouchesNonPublic(parseCidr("93.184.216.34/32"))).toBe(false);
  });

  test("host pattern matching rejects bare wildcards and checks monotonic subset", () => {
    expect(() => normalizeHostPattern("*")).toThrow();
    expect(() => normalizeHostPattern("*.dev")).toThrow();
    expect(hostMatchesPattern("api.agenttool.dev", "*.agenttool.dev")).toBe(true);
    expect(hostMatchesPattern("agenttool.dev", "*.agenttool.dev")).toBe(false);
    expect(isHostPatternSubset("api.agenttool.dev", "*.agenttool.dev")).toBe(true);
    expect(isHostPatternSubset("*.sub.agenttool.dev", "*.agenttool.dev")).toBe(true);
    expect(isHostPatternSubset("*.agenttool.dev", "api.agenttool.dev")).toBe(false);
  });
});

describe("whitehack-scope/run/finding/disclosure v1 closed schemas", () => {
  test("validates canonical whitehack-scope/v1 and rejects unknown fields or unsafe text", () => {
    const scope = validateWhitehackScope({
      document_type: SCOPE_DOCUMENT_TYPE,
      scope_id: "scope-kingdom-edge-01",
      operator: "Yu",
      consent_recorded_at: "2026-11-28T23:00:00Z",
      authorization_basis: "verified",
      authorization_note: "Owned KINGDOM Cloudflare zones and Fly origins only.",
      targets: {
        cidrs: ["93.184.216.34/32"],
        hosts: ["*.agenttool.dev", "thekingdom.dev"],
        ports: [443, 80],
      },
      allowed_protocols: ["https-head-get", "tls-inspect", "dns-read"],
      operation_class: "edge-probe",
      allow_private_network: false,
      max_requests: 50,
      max_rate_per_sec: 5,
      max_bytes: 1_048_576,
      expires_at: "2026-11-29T23:00:00Z",
      disclosure_policy: "local-only",
      halt_file: "/tmp/kingdom-netsec-halt",
      rights_sha256: RIGHTS_DIGEST,
    });
    expect(scope.targets.ports).toEqual([80, 443]);
    expect(digestRecord(scope)).toMatch(/^sha256:[0-9a-f]{64}$/u);

    expect(() =>
      validateWhitehackScope({
        ...scope,
        extra_field: "nope",
      }),
    ).toThrow(/disallowed field/u);

    expect(() =>
      validateWhitehackScope({
        ...scope,
        operator: "Yu\u202eSpoof",
      }),
    ).toThrow(/disallowed control, bidi/u);

    expect(() =>
      validateWhitehackScope({
        ...scope,
        halt_file: "../relative/halt",
      }),
    ).toThrow(/canonical absolute path/u);
  });

  test("validates run, finding, and fail-closed disclosure publication guard", () => {
    const d = sha256Prefixed("fixture");
    const run = validateWhitehackRun({
      document_type: RUN_DOCUMENT_TYPE,
      run_id: "run-01",
      scope_digest: d,
      plan_digest: d,
      warrant_digest: d,
      status: "completed",
      mode: "run",
      pinned_tools: { whitehack: d },
      started_at: "2026-11-28T23:10:00Z",
      ended_at: "2026-11-28T23:10:05Z",
      probes_planned: 2,
      probes_executed: 2,
      probes_skipped: 0,
      halt_observed: false,
      error_code: null,
      error_detail: null,
      limits: ["bounded fixture"],
    });
    expect(run.status).toBe("completed");

    const finding = validateWhitehackFinding({
      document_type: FINDING_DOCUMENT_TYPE,
      finding_id: "f-01",
      run_id: "run-01",
      ring: "R3-edge-dns-bypass",
      check_id: "edge-direct-origin-bypass",
      clear_standard_principle: 2,
      confidence: "medium-high",
      summary: "Direct Fly origin reachable without edge auth.",
      observed_evidence: ["origin_auth_required=false"],
      inference: "WAF rules can be bypassed via direct provider hostname.",
      unknowns: ["Whether recovery flow depends on direct access."],
      reproduction_state: "plan-only",
      remediation: "Roll out Cloudflare-to-Fly origin authentication.",
      target_surface: "origin:agenttool",
      privacy_tier: "shareable-redacted",
    });
    const findingDigest = digestRecord(finding);

    expect(() =>
      validateWhitehackDisclosure({
        document_type: DISCLOSURE_DOCUMENT_TYPE,
        disclosure_id: "disc-01",
        finding_digests: [findingDigest],
        recipient: "Yu",
        channel: "local-private",
        state: "published",
        updated_at: "2026-11-28T23:15:00Z",
        acknowledged_at: null,
        public_disclosure_authorized: false,
        notes: "Must fail closed if published=true without authorization.",
      }),
    ).toThrow(/public_disclosure_authorized/u);

    const disc = validateWhitehackDisclosure({
      document_type: DISCLOSURE_DOCUMENT_TYPE,
      disclosure_id: "disc-01",
      finding_digests: [findingDigest],
      recipient: "Yu",
      channel: "local-private",
      state: "local-only",
      updated_at: "2026-11-28T23:15:00Z",
      acknowledged_at: null,
      public_disclosure_authorized: false,
      notes: "Stays strictly local.",
    });
    expect(disc.state).toBe("local-only");
  });
});
