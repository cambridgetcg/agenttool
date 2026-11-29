/**
 * Built-in KINGDOM security-ring scope templates (`R1`–`R5`) and unified offline
 * Sentinel Digest orchestrator (`buildKingdomSentinelDigest`).
 *
 * Pure & strictly offline:
 * - Zero network sockets, zero filesystem writes, zero ambient secrets.
 * - Never self-upgrades `authorization_basis` beyond caller-supplied claims.
 * - Marks `run.status = "incomplete"` whenever Cloudflare coverage is incomplete
 *   or any `lab-watch` probe errored (substrate honesty: no silent blind spots).
 * - Always produces redacted `sentinel`, `agent-data/v1` `RecordEnvelope`,
 *   IRCv3 `BATCH`, Collab report, and Whitehack `whitehack-math-evidence/v1`
 *   6-axis bundles ready for local pipelines.
 */
import {
  assertIsoUtc,
  assertPositiveInt,
  assertSafeText,
  canonicalDigest,
  sha256Prefixed,
  ValidationError,
} from "./canonical.ts";
import {
  auditCloudflareSurfaces,
  type CloudflareAdapterInput,
  type CloudflareCoverageSummary,
} from "./cf-adapter.ts";
import { auditEdgeEstate, type EdgeEstateSnapshot } from "./edge-audit.ts";
import {
  projectToSentinelEvent,
  projectToWhitehackMathAxes,
  type SentinelWatchEventV1,
  type WhitehackMathAxesBundle,
} from "./evidence.ts";
import {
  auditLabWatchSnapshot,
  type LabWatchAdapterInput,
  type LabWatchDiffEntry,
} from "./labwatch-adapter.ts";
import {
  auditLanAndHostPosture,
  redactFindingForSharing,
  type LanAndHostSnapshot,
  type LanDeviceEntry,
} from "./lan-audit.ts";
import {
  digestRecord,
  RUN_DOCUMENT_TYPE,
  SCOPE_DOCUMENT_TYPE,
  validateWhitehackScope,
  type NetProtocol,
  type OperationClass,
  type SecurityRing,
  type WhitehackFindingV1,
  type WhitehackRunV1,
  type WhitehackScopeV1,
} from "./records.ts";
import {
  buildSentinelCollabReport,
  buildSentinelDataEnvelope,
  formatRetroDoorsIrcBatch,
  type SentinelDataBundle,
} from "./sentinel-sink.ts";

export type ShortRingAlias = "R1" | "R2" | "R3" | "R4" | "R5";

export interface RingProfileDefaults {
  readonly ring: SecurityRing;
  readonly description: string;
  readonly operation_class: OperationClass;
  readonly allowed_protocols: readonly NetProtocol[];
  readonly allow_private_network: boolean;
  readonly default_ports: readonly number[];
  readonly max_requests: number;
  readonly max_rate_per_sec: number;
  readonly max_bytes: number;
  readonly disclosure_policy: WhitehackScopeV1["disclosure_policy"];
}

export const KINGDOM_RING_PROFILES: Readonly<Record<ShortRingAlias, RingProfileDefaults>> = {
  R1: {
    ring: "R1-lan-device",
    description: "Passive LAN baseline diff and local device/router posture audit (owner LAN only)",
    operation_class: "passive-read",
    allowed_protocols: ["local-socket-audit"],
    allow_private_network: true,
    default_ports: [22, 53, 80, 443, 8888, 11434, 18789],
    max_requests: 64,
    max_rate_per_sec: 2,
    max_bytes: 524_288,
    disclosure_policy: "local-only",
  },
  R2: {
    ring: "R2-host-containment",
    description: "Host containment, listener, SSH, firewall, and lab-watch integrity verification",
    operation_class: "passive-read",
    allowed_protocols: ["local-socket-audit"],
    allow_private_network: true,
    default_ports: [22, 443, 5640, 6667, 11434],
    max_requests: 64,
    max_rate_per_sec: 2,
    max_bytes: 524_288,
    disclosure_policy: "local-only",
  },
  R3: {
    ring: "R3-edge-dns-bypass",
    description: "Owned-edge DNSSEC, TLS, Workers/Pages alias bypass, and dangling-origin audit",
    operation_class: "edge-probe",
    allowed_protocols: ["dns-read", "tls-inspect", "https-head-get"],
    allow_private_network: false,
    default_ports: [53, 80, 443],
    max_requests: 200,
    max_rate_per_sec: 2,
    max_bytes: 2_097_152,
    disclosure_policy: "private-owner-report",
  },
  R4: {
    ring: "R4-api-auth-ssrf",
    description: "Owned API bearer/WAKE cache-isolation, SSRF boundary, and header hygiene verification",
    operation_class: "edge-probe",
    allowed_protocols: ["tls-inspect", "https-head-get"],
    allow_private_network: false,
    default_ports: [443],
    max_requests: 120,
    max_rate_per_sec: 1,
    max_bytes: 1_048_576,
    disclosure_policy: "private-owner-report",
  },
  R5: {
    ring: "R5-chain-contract-poc",
    description: "Local/loopback validator RPC/REST exposure check and Anvil/Foundry fork PoC bounds",
    operation_class: "loopback-poc",
    allowed_protocols: ["local-socket-audit", "https-head-get"],
    allow_private_network: true,
    default_ports: [1317, 8545, 26657],
    max_requests: 256,
    max_rate_per_sec: 5,
    max_bytes: 2_097_152,
    disclosure_policy: "private-owner-report",
  },
};

const RING_TO_ALIAS: Readonly<Record<string, ShortRingAlias>> = {
  r1: "R1",
  "r1-lan-device": "R1",
  r2: "R2",
  "r2-host-containment": "R2",
  r3: "R3",
  "r3-edge-dns-bypass": "R3",
  r4: "R4",
  "r4-api-auth-ssrf": "R4",
  r5: "R5",
  "r5-chain-contract-poc": "R5",
};

export function resolveRingAlias(raw: string): ShortRingAlias {
  const key = raw.trim().toLowerCase();
  const alias = RING_TO_ALIAS[key];
  if (!alias) {
    throw new ValidationError(
      "invalid_ring",
      `Unsupported ring "${raw}"; expected R1..R5 or R1-lan-device..R5-chain-contract-poc`,
    );
  }
  return alias;
}

export interface RingScopeTemplateInput {
  readonly ring: ShortRingAlias | SecurityRing;
  readonly scope_id: string;
  readonly operator: string;
  readonly consent_recorded_at: string;
  readonly targets_cidrs?: readonly string[];
  readonly targets_hosts?: readonly string[];
  readonly targets_ports?: readonly number[];
  readonly targets_repositories?: readonly string[];
  readonly chain_id?: string | null;
  readonly fork_block?: number | null;
  readonly halt_file: string;
  readonly rights_sha256?: string;
  readonly expires_hours?: number;
  readonly authorization_note?: string;
}

/**
 * Builds a schema-valid, fail-closed `whitehack-scope/v1` template for one KINGDOM
 * security ring (`R1`–`R5`). Always sets `authorization_basis: "claimed"` so the
 * template itself never fabricates verified authorization.
 */
export function buildRingScopeTemplate(input: RingScopeTemplateInput): {
  readonly scope: WhitehackScopeV1;
  readonly scope_digest: string;
  readonly profile: RingProfileDefaults;
} {
  const alias = resolveRingAlias(input.ring);
  const profile = KINGDOM_RING_PROFILES[alias];

  const recordedAt = assertIsoUtc(input.consent_recorded_at, "consent_recorded_at");
  const expiresHours = assertPositiveInt(input.expires_hours ?? 24, "expires_hours", 168);
  const expiresAt = new Date(Date.parse(recordedAt) + expiresHours * 3_600_000).toISOString();

  const cidrs = [...(input.targets_cidrs ?? [])];
  const hosts = [...(input.targets_hosts ?? [])];
  if (cidrs.length === 0 && hosts.length === 0) {
    throw new ValidationError(
      "missing_targets",
      "At least one target CIDR or target host is required to build a bounded scope",
    );
  }

  const rightsSha =
    input.rights_sha256 ?? sha256Prefixed("kingdom-rights-of-life/v1:consent-first-local-audit");
  const note =
    input.authorization_note ??
    `${profile.description}; template starts at authorization_basis=claimed until owner signs warrant`;

  const scope = validateWhitehackScope({
    document_type: SCOPE_DOCUMENT_TYPE,
    scope_id: input.scope_id,
    operator: input.operator,
    consent_recorded_at: recordedAt,
    authorization_basis: "claimed",
    authorization_note: note,
    targets: {
      cidrs,
      hosts,
      ports: [...(input.targets_ports ?? profile.default_ports)],
      ...(input.targets_repositories ? { repositories: [...input.targets_repositories] } : {}),
      ...(input.chain_id !== undefined ? { chain_id: input.chain_id } : {}),
      ...(input.fork_block !== undefined ? { fork_block: input.fork_block } : {}),
    },
    allowed_protocols: [...profile.allowed_protocols],
    operation_class: profile.operation_class,
    allow_private_network: profile.allow_private_network,
    max_requests: profile.max_requests,
    max_rate_per_sec: profile.max_rate_per_sec,
    max_bytes: profile.max_bytes,
    expires_at: expiresAt,
    disclosure_policy: profile.disclosure_policy,
    halt_file: input.halt_file,
    rights_sha256: rightsSha,
  });

  return {
    scope,
    scope_digest: digestRecord(scope),
    profile,
  };
}

export interface KingdomSentinelDigestInput {
  readonly run_id: string;
  readonly observed_at?: string;
  readonly cloudflare?: CloudflareAdapterInput;
  readonly edgeSnapshot?: EdgeEstateSnapshot;
  readonly labWatch?: LabWatchAdapterInput;
  readonly lanSnapshot?: LanAndHostSnapshot;
  readonly previousLanBaseline?: readonly LanDeviceEntry[];
  readonly includeIrcHighlights?: boolean;
  readonly maxHighlights?: number;
  readonly collectionId?: string;
}

export interface KingdomSentinelDigestResult {
  readonly run: WhitehackRunV1;
  readonly run_digest: string;
  readonly sources_ingested: readonly string[];
  readonly cloudflare_coverage: CloudflareCoverageSummary | null;
  readonly labwatch_diffs: readonly LabWatchDiffEntry[];
  readonly findings_local: readonly WhitehackFindingV1[];
  readonly findings_redacted: readonly WhitehackFindingV1[];
  readonly counts_by_ring: Readonly<Record<string, number>>;
  readonly counts_by_check: Readonly<Record<string, number>>;
  readonly counts_by_confidence: Readonly<Record<string, number>>;
  readonly math_axes: WhitehackMathAxesBundle;
  readonly sentinel: {
    readonly event: SentinelWatchEventV1;
    readonly digest: string;
    readonly irc_line: string;
    readonly collab_note: string;
  };
  readonly data_envelope: SentinelDataBundle;
  readonly irc_batch: readonly string[];
  readonly collab_report: string;
}

/**
 * Unifies Cloudflare surface observations, edge estate snapshots, `lab-watch` v2
 * host snapshots, and LAN baselines into one deterministic, privacy-minimized
 * KINGDOM Sentinel digest bundle (`whitehack-run/v1` + `whitehack-math-evidence/v1`
 * + `kingdom-sentinel-event/v1` + `agent-data/v1` + IRCv3 `BATCH` + Collab report).
 */
export function buildKingdomSentinelDigest(
  input: KingdomSentinelDigestInput,
): KingdomSentinelDigestResult {
  const runId = assertSafeText(input.run_id, "run_id", { maxBytes: 128 });
  const sources: string[] = [];
  const rawFindings: WhitehackFindingV1[] = [];
  const limits: string[] = [
    "offline read-only digest only; zero live network probes, provider mutations, or automatic remediation executed",
  ];
  const pinnedTools: Record<string, string> = {};
  const timestamps: string[] = [];

  let cfCoverage: CloudflareCoverageSummary | null = null;
  let labWatchDiffs: readonly LabWatchDiffEntry[] = [];
  let hasIncompleteSource = false;

  if (input.cloudflare) {
    sources.push("cloudflare-surfaces");
    const cfSummary = auditCloudflareSurfaces(input.cloudflare, `${runId}-cf`);
    cfCoverage = cfSummary.coverage_summary;
    timestamps.push(cfSummary.observed_at);
    rawFindings.push(...cfSummary.findings);
    pinnedTools["kingdom-netsec-cf-adapter"] = canonicalDigest(cfSummary.coverage_summary);
    if (!cfCoverage.metadata_complete || !cfCoverage.dns_complete || cfCoverage.dns_incomplete_zones.length > 0) {
      hasIncompleteSource = true;
      limits.push(
        `cloudflare observation incomplete (metadata_complete=${String(cfCoverage.metadata_complete)}, dns_complete=${String(cfCoverage.dns_complete)}, incomplete_zones=${cfCoverage.dns_incomplete_zones.length})`,
      );
    }
  }

  if (input.edgeSnapshot) {
    sources.push("edge-snapshot");
    const edgeSummary = auditEdgeEstate(input.edgeSnapshot, `${runId}-edge`);
    timestamps.push(assertIsoUtc(edgeSummary.observed_at, "edgeSnapshot.observed_at"));
    rawFindings.push(...edgeSummary.findings);
    pinnedTools["kingdom-netsec-edge-audit"] = canonicalDigest({
      snapshot_id: input.edgeSnapshot.snapshot_id,
      observed_at: input.edgeSnapshot.observed_at,
    });
  }

  if (input.labWatch) {
    sources.push("lab-watch");
    const lwSummary = auditLabWatchSnapshot(input.labWatch, `${runId}-lw`);
    labWatchDiffs = lwSummary.labwatch_diffs;
    timestamps.push(lwSummary.observed_at);
    rawFindings.push(...lwSummary.findings);
    pinnedTools["kingdom-netsec-labwatch-adapter"] = canonicalDigest({
      observed_at: lwSummary.observed_at,
      item_count: lwSummary.labwatch_item_count,
    });
    if (lwSummary.labwatch_probe_errors > 0) {
      hasIncompleteSource = true;
      limits.push(`lab-watch snapshot reported ${lwSummary.labwatch_probe_errors} probe error(s)`);
    }
  }

  if (input.lanSnapshot) {
    sources.push("lan-snapshot");
    const lanSummary = auditLanAndHostPosture(
      input.lanSnapshot,
      `${runId}-lan`,
      input.previousLanBaseline,
    );
    timestamps.push(assertIsoUtc(lanSummary.observed_at, "lanSnapshot.observed_at"));
    rawFindings.push(...lanSummary.findings);
    pinnedTools["kingdom-netsec-lan-audit"] = canonicalDigest({
      snapshot_id: input.lanSnapshot.snapshot_id,
      observed_at: input.lanSnapshot.observed_at,
    });
  }

  if (sources.length === 0) {
    throw new ValidationError(
      "empty_digest_inputs",
      "buildKingdomSentinelDigest requires at least one source (cloudflare, edgeSnapshot, labWatch, or lanSnapshot)",
    );
  }

  const observedAt = input.observed_at
    ? assertIsoUtc(input.observed_at, "observed_at")
    : [...timestamps].sort()[timestamps.length - 1]!;

  // Deduplicate findings deterministically by (check_id, target_surface)
  const dedupedLocal: WhitehackFindingV1[] = [];
  const seen = new Set<string>();
  for (const f of rawFindings) {
    const key = `${f.check_id}|${f.target_surface}`;
    if (seen.has(key)) continue;
    seen.add(key);
    dedupedLocal.push(f);
  }

  const redacted = dedupedLocal.map(redactFindingForSharing);
  const countsByRing: Record<string, number> = {};
  const countsByCheck: Record<string, number> = {};
  const countsByConfidence: Record<string, number> = {};
  for (const f of redacted) {
    countsByRing[f.ring] = (countsByRing[f.ring] ?? 0) + 1;
    countsByCheck[f.check_id] = (countsByCheck[f.check_id] ?? 0) + 1;
    countsByConfidence[f.confidence] = (countsByConfidence[f.confidence] ?? 0) + 1;
  }

  const inputDigest = canonicalDigest({ run_id: runId, sources, pinnedTools });
  const run: WhitehackRunV1 = {
    document_type: RUN_DOCUMENT_TYPE,
    run_id: runId,
    scope_digest: inputDigest,
    plan_digest: inputDigest,
    warrant_digest: null,
    status: hasIncompleteSource ? "incomplete" : "completed",
    mode: "plan",
    pinned_tools: pinnedTools,
    started_at: observedAt,
    ended_at: observedAt,
    probes_planned: 0,
    probes_executed: 0,
    probes_skipped: 0,
    halt_observed: false,
    error_code: null,
    error_detail: null,
    limits,
  };

  const runDigest = digestRecord(run);
  const mathAxes = projectToWhitehackMathAxes({ run, findings: redacted });
  const sentinel = projectToSentinelEvent({
    event_id: `sentinel-${runId}`,
    observed_at: observedAt,
    run,
    findings: redacted,
    ...(input.maxHighlights !== undefined ? { maxHighlights: input.maxHighlights } : {}),
  });
  const dataEnvelope = buildSentinelDataEnvelope({
    event: sentinel.event,
    ingested_at: observedAt,
    ...(input.collectionId ? { collection_id: input.collectionId } : {}),
  });
  const ircBatch = formatRetroDoorsIrcBatch([sentinel.event], {
    includeHighlights: input.includeIrcHighlights ?? false,
  });
  const collabReport = buildSentinelCollabReport([sentinel.event]);

  return {
    run,
    run_digest: runDigest,
    sources_ingested: sources,
    cloudflare_coverage: cfCoverage,
    labwatch_diffs: labWatchDiffs,
    findings_local: dedupedLocal,
    findings_redacted: redacted,
    counts_by_ring: countsByRing,
    counts_by_check: countsByCheck,
    counts_by_confidence: countsByConfidence,
    math_axes: mathAxes,
    sentinel,
    data_envelope: dataEnvelope,
    irc_batch: ircBatch,
    collab_report: collabReport,
  };
}
