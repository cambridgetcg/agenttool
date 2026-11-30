/**
 * Closed local security-research record contracts specified in docs/WHITEHACK.md:
 *   - whitehack-scope/v1
 *   - whitehack-run/v1
 *   - whitehack-finding/v1
 *   - whitehack-disclosure/v1
 *
 * Every validator is fail-closed on unknown fields, non-plain objects, accessors,
 * unsafe control/bidi text, and invalid timestamps/digests. Records stay local by
 * default and explicitly distinguish authorization claims from runtime proof.
 */
import {
  assertIsoUtc,
  assertNonNegativeInt,
  assertPlainObject,
  assertPositiveInt,
  assertSafeText,
  assertSha256Prefixed,
  canonicalDigest,
  ValidationError,
} from "./canonical.ts";
import { normalizeHostPattern, parseCidr } from "./ip.ts";

export const SCOPE_DOCUMENT_TYPE = "whitehack-scope/v1" as const;
export const RUN_DOCUMENT_TYPE = "whitehack-run/v1" as const;
export const FINDING_DOCUMENT_TYPE = "whitehack-finding/v1" as const;
export const DISCLOSURE_DOCUMENT_TYPE = "whitehack-disclosure/v1" as const;

export const ALLOWED_PROTOCOLS = [
  "dns-read",
  "tls-inspect",
  "https-head-get",
  "tcp-connect",
  "local-socket-audit",
] as const;
export type NetProtocol = (typeof ALLOWED_PROTOCOLS)[number];

export const OPERATION_CLASSES = ["passive-read", "edge-probe", "loopback-poc"] as const;
export type OperationClass = (typeof OPERATION_CLASSES)[number];

export const AUTHORIZATION_BASES = ["claimed", "observed", "verified"] as const;
export type AuthorizationBasis = (typeof AUTHORIZATION_BASES)[number];

export const CONFIDENCE_LABELS = ["high", "medium-high", "medium", "heuristic"] as const;
export type ConfidenceLabel = (typeof CONFIDENCE_LABELS)[number];

export const FINDING_RINGS = [
  "R1-lan-device",
  "R2-host-containment",
  "R3-edge-dns-bypass",
  "R4-api-auth-ssrf",
  "R5-chain-contract-poc",
  "R6-formal-supply-chain",
] as const;
export type SecurityRing = (typeof FINDING_RINGS)[number];

export const REPRODUCTION_STATES = [
  "not-attempted",
  "plan-only",
  "reproduced-locally",
  "reproduced-owned-edge",
  "refuted",
  "inconclusive",
] as const;
export type ReproductionState = (typeof REPRODUCTION_STATES)[number];

export const RUN_STATUSES = ["planned", "completed", "incomplete", "halted", "error"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export const DISCLOSURE_STATES = [
  "local-only",
  "drafted",
  "reported",
  "acknowledged",
  "remediated",
  "published",
] as const;
export type DisclosureState = (typeof DISCLOSURE_STATES)[number];

export interface WhitehackScopeV1 {
  readonly document_type: typeof SCOPE_DOCUMENT_TYPE;
  readonly scope_id: string;
  readonly operator: string;
  readonly consent_recorded_at: string;
  readonly authorization_basis: AuthorizationBasis;
  readonly authorization_note: string;
  readonly targets: {
    readonly cidrs: readonly string[];
    readonly hosts: readonly string[];
    readonly ports: readonly number[];
    readonly repositories?: readonly string[];
    readonly chain_id?: string | null;
    readonly fork_block?: number | null;
  };
  readonly allowed_protocols: readonly NetProtocol[];
  readonly operation_class: OperationClass;
  readonly allow_private_network: boolean;
  readonly max_requests: number;
  readonly max_rate_per_sec: number;
  readonly max_bytes: number;
  readonly expires_at: string;
  readonly disclosure_policy: "local-only" | "private-owner-report" | "coordinated-disclosure";
  readonly halt_file: string;
  readonly rights_sha256: string;
}

export interface WhitehackRunV1 {
  readonly document_type: typeof RUN_DOCUMENT_TYPE;
  readonly run_id: string;
  readonly scope_digest: string;
  readonly plan_digest: string;
  readonly warrant_digest: string | null;
  readonly status: RunStatus;
  readonly mode: "plan" | "run";
  readonly pinned_tools: Readonly<Record<string, string>>;
  readonly started_at: string;
  readonly ended_at: string | null;
  readonly probes_planned: number;
  readonly probes_executed: number;
  readonly probes_skipped: number;
  readonly halt_observed: boolean;
  readonly error_code: string | null;
  readonly error_detail: string | null;
  readonly limits: readonly string[];
}

export interface WhitehackFindingV1 {
  readonly document_type: typeof FINDING_DOCUMENT_TYPE;
  readonly finding_id: string;
  readonly run_id: string;
  readonly ring: SecurityRing;
  readonly check_id: string;
  readonly clear_standard_principle: 1 | 2 | 3 | 4 | 5 | 6;
  readonly confidence: ConfidenceLabel;
  readonly summary: string;
  readonly observed_evidence: readonly string[];
  readonly inference: string;
  readonly unknowns: readonly string[];
  readonly reproduction_state: ReproductionState;
  readonly remediation: string;
  readonly target_surface: string;
  readonly privacy_tier: "local-private" | "shareable-redacted";
}

export interface WhitehackDisclosureV1 {
  readonly document_type: typeof DISCLOSURE_DOCUMENT_TYPE;
  readonly disclosure_id: string;
  readonly finding_digests: readonly string[];
  readonly recipient: string;
  readonly channel: string;
  readonly state: DisclosureState;
  readonly updated_at: string;
  readonly acknowledged_at: string | null;
  readonly public_disclosure_authorized: boolean;
  readonly notes: string;
}

function assertEnum<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new ValidationError("invalid_enum", `${label} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

function assertStringList(
  value: unknown,
  label: string,
  opts: { minItems?: number; maxItems?: number; maxBytes?: number } = {},
): string[] {
  if (!Array.isArray(value)) {
    throw new ValidationError("invalid_array", `${label} must be an array`);
  }
  const minItems = opts.minItems ?? 0;
  const maxItems = opts.maxItems ?? 64;
  if (value.length < minItems || value.length > maxItems) {
    throw new ValidationError("invalid_array_length", `${label} length must be in ${minItems}..${maxItems}`);
  }
  return value.map((item, idx) =>
    assertSafeText(item, `${label}[${idx}]`, { maxBytes: opts.maxBytes ?? 512 }),
  );
}

export function validateWhitehackScope(raw: unknown): WhitehackScopeV1 {
  const obj = assertPlainObject(raw, "whitehack-scope/v1", [
    "document_type",
    "scope_id",
    "operator",
    "consent_recorded_at",
    "authorization_basis",
    "authorization_note",
    "targets",
    "allowed_protocols",
    "operation_class",
    "allow_private_network",
    "max_requests",
    "max_rate_per_sec",
    "max_bytes",
    "expires_at",
    "disclosure_policy",
    "halt_file",
    "rights_sha256",
  ]);
  if (obj.document_type !== SCOPE_DOCUMENT_TYPE) {
    throw new ValidationError("invalid_document_type", `document_type must be ${SCOPE_DOCUMENT_TYPE}`);
  }
  const scope_id = assertSafeText(obj.scope_id, "scope_id", { maxBytes: 128 });
  const operator = assertSafeText(obj.operator, "operator", { maxBytes: 128 });
  const consent_recorded_at = assertIsoUtc(obj.consent_recorded_at, "consent_recorded_at");
  const authorization_basis = assertEnum(obj.authorization_basis, AUTHORIZATION_BASES, "authorization_basis");
  const authorization_note = assertSafeText(obj.authorization_note, "authorization_note", { maxBytes: 512 });

  const targetsObj = assertPlainObject(obj.targets, "targets", [
    "cidrs",
    "hosts",
    "ports",
    "repositories",
    "chain_id",
    "fork_block",
  ]);
  const rawCidrs = assertStringList(targetsObj.cidrs, "targets.cidrs", { maxItems: 64, maxBytes: 64 });
  const cidrs = [...new Set(rawCidrs.map((c) => parseCidr(c).canonical))].sort();
  const rawHosts = assertStringList(targetsObj.hosts, "targets.hosts", { maxItems: 64, maxBytes: 255 });
  const hosts = [...new Set(rawHosts.map((h) => normalizeHostPattern(h)))].sort();
  if (cidrs.length === 0 && hosts.length === 0) {
    throw new ValidationError("empty_targets", "targets must specify at least one CIDR or host pattern");
  }
  if (!Array.isArray(targetsObj.ports) || targetsObj.ports.length === 0 || targetsObj.ports.length > 64) {
    throw new ValidationError("invalid_ports", "targets.ports must be a non-empty array of up to 64 TCP/UDP ports");
  }
  const ports = [
    ...new Set(targetsObj.ports.map((p, idx) => assertPositiveInt(p, `targets.ports[${idx}]`, 65535))),
  ].sort((a, b) => a - b);

  let repositories: string[] | undefined;
  if (targetsObj.repositories !== undefined) {
    repositories = [...new Set(assertStringList(targetsObj.repositories, "targets.repositories", { maxItems: 64 }))].sort();
  }
  let chain_id: string | null | undefined;
  if (targetsObj.chain_id !== undefined) {
    chain_id = targetsObj.chain_id === null ? null : assertSafeText(targetsObj.chain_id, "targets.chain_id", { maxBytes: 128 });
  }
  let fork_block: number | null | undefined;
  if (targetsObj.fork_block !== undefined) {
    fork_block = targetsObj.fork_block === null ? null : assertNonNegativeInt(targetsObj.fork_block, "targets.fork_block", 1_000_000_000);
  }

  if (!Array.isArray(obj.allowed_protocols) || obj.allowed_protocols.length === 0) {
    throw new ValidationError("invalid_protocols", "allowed_protocols must be a non-empty array");
  }
  const allowed_protocols = [
    ...new Set(
      obj.allowed_protocols.map((p, i) => assertEnum(p, ALLOWED_PROTOCOLS, `allowed_protocols[${i}]`)),
    ),
  ].sort() as NetProtocol[];

  const operation_class = assertEnum(obj.operation_class, OPERATION_CLASSES, "operation_class");
  if (typeof obj.allow_private_network !== "boolean") {
    throw new ValidationError("invalid_boolean", "allow_private_network must be boolean");
  }
  const max_requests = assertPositiveInt(obj.max_requests, "max_requests", 10_000);
  const max_rate_per_sec = assertPositiveInt(obj.max_rate_per_sec, "max_rate_per_sec", 100);
  const max_bytes = assertPositiveInt(obj.max_bytes, "max_bytes", 100 * 1024 * 1024);
  const expires_at = assertIsoUtc(obj.expires_at, "expires_at");
  if (Date.parse(expires_at) <= Date.parse(consent_recorded_at)) {
    throw new ValidationError("invalid_expiry", "expires_at must be strictly after consent_recorded_at");
  }
  const disclosure_policy = assertEnum(
    obj.disclosure_policy,
    ["local-only", "private-owner-report", "coordinated-disclosure"] as const,
    "disclosure_policy",
  );
  const halt_file = assertSafeText(obj.halt_file, "halt_file", { maxBytes: 512 });
  if (!halt_file.startsWith("/") || halt_file.includes("..")) {
    throw new ValidationError("invalid_halt_file", "halt_file must be a canonical absolute path without '..'");
  }
  const rights_sha256 = assertSha256Prefixed(obj.rights_sha256, "rights_sha256");

  return {
    document_type: SCOPE_DOCUMENT_TYPE,
    scope_id,
    operator,
    consent_recorded_at,
    authorization_basis,
    authorization_note,
    targets: {
      cidrs,
      hosts,
      ports,
      ...(repositories !== undefined ? { repositories } : {}),
      ...(chain_id !== undefined ? { chain_id } : {}),
      ...(fork_block !== undefined ? { fork_block } : {}),
    },
    allowed_protocols,
    operation_class,
    allow_private_network: obj.allow_private_network,
    max_requests,
    max_rate_per_sec,
    max_bytes,
    expires_at,
    disclosure_policy,
    halt_file,
    rights_sha256,
  };
}

export function validateWhitehackRun(raw: unknown): WhitehackRunV1 {
  const obj = assertPlainObject(raw, "whitehack-run/v1", [
    "document_type",
    "run_id",
    "scope_digest",
    "plan_digest",
    "warrant_digest",
    "status",
    "mode",
    "pinned_tools",
    "started_at",
    "ended_at",
    "probes_planned",
    "probes_executed",
    "probes_skipped",
    "halt_observed",
    "error_code",
    "error_detail",
    "limits",
  ]);
  if (obj.document_type !== RUN_DOCUMENT_TYPE) {
    throw new ValidationError("invalid_document_type", `document_type must be ${RUN_DOCUMENT_TYPE}`);
  }
  const pinnedRaw = assertPlainObject(obj.pinned_tools, "pinned_tools");
  const pinned_tools: Record<string, string> = {};
  for (const [k, v] of Object.entries(pinnedRaw)) {
    assertSafeText(k, "pinned_tools key", { maxBytes: 128 });
    pinned_tools[k] = assertSha256Prefixed(v, `pinned_tools.${k}`);
  }
  if (typeof obj.halt_observed !== "boolean") {
    throw new ValidationError("invalid_boolean", "halt_observed must be boolean");
  }
  return {
    document_type: RUN_DOCUMENT_TYPE,
    run_id: assertSafeText(obj.run_id, "run_id", { maxBytes: 128 }),
    scope_digest: assertSha256Prefixed(obj.scope_digest, "scope_digest"),
    plan_digest: assertSha256Prefixed(obj.plan_digest, "plan_digest"),
    warrant_digest: obj.warrant_digest === null ? null : assertSha256Prefixed(obj.warrant_digest, "warrant_digest"),
    status: assertEnum(obj.status, RUN_STATUSES, "status"),
    mode: assertEnum(obj.mode, ["plan", "run"] as const, "mode"),
    pinned_tools,
    started_at: assertIsoUtc(obj.started_at, "started_at"),
    ended_at: obj.ended_at === null ? null : assertIsoUtc(obj.ended_at, "ended_at"),
    probes_planned: assertNonNegativeInt(obj.probes_planned, "probes_planned", 10_000),
    probes_executed: assertNonNegativeInt(obj.probes_executed, "probes_executed", 10_000),
    probes_skipped: assertNonNegativeInt(obj.probes_skipped, "probes_skipped", 10_000),
    halt_observed: obj.halt_observed,
    error_code: obj.error_code === null ? null : assertSafeText(obj.error_code, "error_code", { maxBytes: 128 }),
    error_detail: obj.error_detail === null ? null : assertSafeText(obj.error_detail, "error_detail", { maxBytes: 512 }),
    limits: assertStringList(obj.limits, "limits", { maxItems: 32, maxBytes: 512 }),
  };
}

export function validateWhitehackFinding(raw: unknown): WhitehackFindingV1 {
  const obj = assertPlainObject(raw, "whitehack-finding/v1", [
    "document_type",
    "finding_id",
    "run_id",
    "ring",
    "check_id",
    "clear_standard_principle",
    "confidence",
    "summary",
    "observed_evidence",
    "inference",
    "unknowns",
    "reproduction_state",
    "remediation",
    "target_surface",
    "privacy_tier",
  ]);
  if (obj.document_type !== FINDING_DOCUMENT_TYPE) {
    throw new ValidationError("invalid_document_type", `document_type must be ${FINDING_DOCUMENT_TYPE}`);
  }
  const principle = assertPositiveInt(obj.clear_standard_principle, "clear_standard_principle", 6) as 1 | 2 | 3 | 4 | 5 | 6;
  return {
    document_type: FINDING_DOCUMENT_TYPE,
    finding_id: assertSafeText(obj.finding_id, "finding_id", { maxBytes: 128 }),
    run_id: assertSafeText(obj.run_id, "run_id", { maxBytes: 128 }),
    ring: assertEnum(obj.ring, FINDING_RINGS, "ring"),
    check_id: assertSafeText(obj.check_id, "check_id", { maxBytes: 128 }),
    clear_standard_principle: principle,
    confidence: assertEnum(obj.confidence, CONFIDENCE_LABELS, "confidence"),
    summary: assertSafeText(obj.summary, "summary", { maxBytes: 512 }),
    observed_evidence: assertStringList(obj.observed_evidence, "observed_evidence", { minItems: 1, maxItems: 32, maxBytes: 512 }),
    inference: assertSafeText(obj.inference, "inference", { maxBytes: 1024 }),
    unknowns: assertStringList(obj.unknowns, "unknowns", { minItems: 1, maxItems: 32, maxBytes: 512 }),
    reproduction_state: assertEnum(obj.reproduction_state, REPRODUCTION_STATES, "reproduction_state"),
    remediation: assertSafeText(obj.remediation, "remediation", { maxBytes: 1024 }),
    target_surface: assertSafeText(obj.target_surface, "target_surface", { maxBytes: 256 }),
    privacy_tier: assertEnum(obj.privacy_tier, ["local-private", "shareable-redacted"] as const, "privacy_tier"),
  };
}

export function validateWhitehackDisclosure(raw: unknown): WhitehackDisclosureV1 {
  const obj = assertPlainObject(raw, "whitehack-disclosure/v1", [
    "document_type",
    "disclosure_id",
    "finding_digests",
    "recipient",
    "channel",
    "state",
    "updated_at",
    "acknowledged_at",
    "public_disclosure_authorized",
    "notes",
  ]);
  if (obj.document_type !== DISCLOSURE_DOCUMENT_TYPE) {
    throw new ValidationError("invalid_document_type", `document_type must be ${DISCLOSURE_DOCUMENT_TYPE}`);
  }
  if (!Array.isArray(obj.finding_digests) || obj.finding_digests.length === 0 || obj.finding_digests.length > 64) {
    throw new ValidationError("invalid_finding_digests", "finding_digests must contain 1..64 sha256 digests");
  }
  const finding_digests = obj.finding_digests.map((d, i) => assertSha256Prefixed(d, `finding_digests[${i}]`));
  if (typeof obj.public_disclosure_authorized !== "boolean") {
    throw new ValidationError("invalid_boolean", "public_disclosure_authorized must be boolean");
  }
  const state = assertEnum(obj.state, DISCLOSURE_STATES, "state");
  if (state === "published" && !obj.public_disclosure_authorized) {
    throw new ValidationError("disclosure_unauthorized", "state cannot be 'published' unless public_disclosure_authorized is true");
  }
  return {
    document_type: DISCLOSURE_DOCUMENT_TYPE,
    disclosure_id: assertSafeText(obj.disclosure_id, "disclosure_id", { maxBytes: 128 }),
    finding_digests,
    recipient: assertSafeText(obj.recipient, "recipient", { maxBytes: 256 }),
    channel: assertSafeText(obj.channel, "channel", { maxBytes: 128 }),
    state,
    updated_at: assertIsoUtc(obj.updated_at, "updated_at"),
    acknowledged_at: obj.acknowledged_at === null ? null : assertIsoUtc(obj.acknowledged_at, "acknowledged_at"),
    public_disclosure_authorized: obj.public_disclosure_authorized,
    notes: assertSafeText(obj.notes, "notes", { maxBytes: 1024 }),
  };
}

export function digestRecord(
  record: WhitehackScopeV1 | WhitehackRunV1 | WhitehackFindingV1 | WhitehackDisclosureV1,
): string {
  return canonicalDigest(record);
}
