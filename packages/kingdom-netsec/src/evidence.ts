/**
 * Deterministic Whitehack `whitehack-math-evidence/v1` and Sentinel SOC projectors.
 *
 * Bridges KINGDOM network/LAN/edge audits cleanly into:
 *   1) Whitehack's 6-axis exact mathematical evidence input (`observation`,
 *      `hypothesis`, `reproduction`, `impact`, `provenance`, `authorization`) —
 *      strictly preserving `authorization_effect: "none"`, exact integer counts,
 *      and four-valued support/refute topology (zero risk scores or severity floats).
 *   2) Privacy-minimized Sentinel SOC watch events (`kingdom-sentinel-event/v1`)
 *      compatible with `agenttool-collab` reports, `@agenttool/data` CAS envelopes,
 *      and `@agenttool/retro-doors` read-only `#sentinel-watch` IRCv3 / 9P2000 feeds.
 */
import {
  assertIsoUtc,
  assertSafeText,
  canonicalDigest,
  canonicalJson,
  ValidationError,
} from "./canonical.ts";
import { redactFindingForSharing } from "./lan-audit.ts";
import {
  digestRecord,
  validateWhitehackFinding,
  type WhitehackFindingV1,
  type WhitehackRunV1,
} from "./records.ts";

export const SENTINEL_EVENT_DOCUMENT_TYPE = "kingdom-sentinel-event/v1" as const;

export interface MathEvidenceReferenceInput {
  readonly id: string;
  readonly digest: string | null;
}

export interface MathEvidenceQuantityInput {
  readonly name: string;
  readonly value:
    | { readonly kind: "integer"; readonly integer: string }
    | { readonly kind: "rational"; readonly numerator: string; readonly denominator: string };
  readonly unit: string;
  readonly scale: {
    readonly base_unit: string;
    readonly numerator: string;
    readonly denominator: string;
  };
}

export interface MathEvidenceAxisInput {
  readonly disposition: "assessed" | "unknown" | "refused";
  readonly claim: string | null;
  readonly support: readonly MathEvidenceReferenceInput[];
  readonly refute: readonly MathEvidenceReferenceInput[];
  readonly quantities: readonly MathEvidenceQuantityInput[];
  readonly note: string | null;
}

export interface WhitehackMathAxesBundle {
  readonly observation: MathEvidenceAxisInput;
  readonly hypothesis: MathEvidenceAxisInput;
  readonly reproduction: MathEvidenceAxisInput;
  readonly impact: MathEvidenceAxisInput;
  readonly provenance: MathEvidenceAxisInput;
  readonly authorization: MathEvidenceAxisInput;
}

function intQuantity(name: string, count: number, unit: string): MathEvidenceQuantityInput {
  return {
    name,
    value: { kind: "integer", integer: String(Math.max(0, Math.trunc(count))) },
    unit,
    scale: { base_unit: unit, numerator: "1", denominator: "1" },
  };
}

function unassessed(note: string | null = null): MathEvidenceAxisInput {
  return {
    disposition: "unknown",
    claim: null,
    support: [],
    refute: [],
    quantities: [],
    note,
  };
}

/**
 * Projects a verified audit run + findings into the exact 6-axis caller assertion shape
 * accepted by `@agenttool/whitehack-scan/math-evidence`'s `createMathEvidence({ capsule, axes })`.
 *
 * Notice:
 * - Every finding is redacted before summaries/counts are emitted.
 * - Counts use exact integer strings (`kind: "integer"`), NEVER risk scores or floats.
 * - `authorization` is recorded as `assessed` ONLY with a digest pointer to the scope/warrant
 *   record (or `unknown` if plan-only/unscoped), honoring Whitehack's rule that the axis
 *   itself cannot establish authorization (`authorization_effect: "none"`).
 */
export function projectToWhitehackMathAxes(params: {
  readonly run: WhitehackRunV1;
  readonly findings: readonly WhitehackFindingV1[];
  readonly scopeDigest?: string;
  readonly warrantDigest?: string | null;
}): WhitehackMathAxesBundle {
  const safeFindings = params.findings.map((f) => redactFindingForSharing(validateWhitehackFinding(f)));
  const highCount = safeFindings.filter((f) => f.confidence === "high").length;
  const medHighCount = safeFindings.filter((f) => f.confidence === "medium-high").length;
  const heuristicCount = safeFindings.filter((f) => f.confidence === "heuristic" || f.confidence === "medium").length;
  const reproducedCount = safeFindings.filter(
    (f) => f.reproduction_state === "reproduced-locally" || f.reproduction_state === "reproduced-owned-edge",
  ).length;
  const refutedCount = safeFindings.filter((f) => f.reproduction_state === "refuted").length;

  const runDigest = digestRecord(params.run);
  const supportRefs: MathEvidenceReferenceInput[] = [
    { id: `urn:kingdom-netsec:run:${params.run.run_id}`, digest: runDigest },
    ...safeFindings.slice(0, 15).map((f) => ({
      id: `urn:kingdom-netsec:finding:${f.finding_id}`,
      digest: digestRecord(f),
    })),
  ];

  const observation: MathEvidenceAxisInput = {
    disposition: "assessed",
    claim: `Observed ${safeFindings.length} network/host review prompt(s) in run ${params.run.run_id} (status=${params.run.status}, probes_executed=${params.run.probes_executed}${params.run.halt_observed ? "; HALT gate triggered mid-run, observation partial" : ""}).`,
    support: supportRefs,
    refute: [],
    quantities: [
      intQuantity("findings-total", safeFindings.length, "finding"),
      intQuantity("findings-high-label", highCount, "finding"),
      intQuantity("findings-medium-high-label", medHighCount, "finding"),
      intQuantity("findings-heuristic-label", heuristicCount, "finding"),
      intQuantity("probes-executed", params.run.probes_executed, "probe"),
      intQuantity("probes-skipped", params.run.probes_skipped, "probe"),
    ],
    note: null,
  };

  const hypothesis: MathEvidenceAxisInput =
    safeFindings.length > 0
      ? {
          disposition: "assessed",
          claim: `Bounded surface audit identified ${new Set(safeFindings.map((f) => f.check_id)).size} distinct check class(es) requiring human or purple-team verification (review prompts, not proof of exploitability).`,
          support: supportRefs.slice(0, 8),
          refute: [],
          quantities: [
            intQuantity("distinct-check-classes", new Set(safeFindings.map((f) => f.check_id)).size, "check-class"),
            intQuantity("distinct-rings", new Set(safeFindings.map((f) => f.ring)).size, "ring"),
          ],
          note: null,
        }
      : unassessed("No check rules triggered; absence of findings is not security proof.");

  const reproduction: MathEvidenceAxisInput =
    reproducedCount > 0 || refutedCount > 0
      ? {
          disposition: "assessed",
          claim: `Bounded reproduction status across findings: ${reproducedCount} reproduced, ${refutedCount} refuted.`,
          support: safeFindings
            .filter((f) => f.reproduction_state === "reproduced-locally" || f.reproduction_state === "reproduced-owned-edge")
            .slice(0, 16)
            .map((f) => ({ id: `urn:kingdom-netsec:repro:${f.finding_id}`, digest: digestRecord(f) })),
          refute: safeFindings
            .filter((f) => f.reproduction_state === "refuted")
            .slice(0, 16)
            .map((f) => ({ id: `urn:kingdom-netsec:refute:${f.finding_id}`, digest: digestRecord(f) })),
          quantities: [
            intQuantity("reproduced-findings", reproducedCount, "finding"),
            intQuantity("refuted-findings", refutedCount, "finding"),
          ],
          note: null,
        }
      : unassessed("Static/baseline audit only; active reproduction was not executed in this run.");

  const impact = unassessed(
    "Impact assessment remains external to automated static/baseline collectors.",
  );

  const provenance: MathEvidenceAxisInput = {
    disposition: "assessed",
    claim: `Produced by @agenttool/kingdom-netsec run ${params.run.run_id} against scope digest ${params.run.scope_digest} and plan digest ${params.run.plan_digest} (locally asserted provenance; verify signatures externally).`,
    support: [
      { id: `urn:kingdom-netsec:scope:${params.run.run_id}`, digest: params.run.scope_digest },
      { id: `urn:kingdom-netsec:plan:${params.run.run_id}`, digest: params.run.plan_digest },
    ],
    refute: [],
    quantities: [
      intQuantity("pinned-tool-digests", Object.keys(params.run.pinned_tools).length, "digest"),
    ],
    note: null,
  };

  const authRefs: MathEvidenceReferenceInput[] = [];
  if (params.scopeDigest) {
    authRefs.push({ id: `urn:kingdom-netsec:scope-consent:${params.run.run_id}`, digest: params.scopeDigest });
  }
  if (params.warrantDigest) {
    authRefs.push({ id: `urn:kingdom-netsec:netcred-warrant:${params.run.run_id}`, digest: params.warrantDigest });
  }
  const authorization: MathEvidenceAxisInput =
    authRefs.length > 0
      ? {
          disposition: "assessed",
          claim: "Caller-supplied scope and netcred warrant digests recorded; this math-evidence axis itself grants no authorization (verify Ed25519 signatures and owner consent independently).",
          support: authRefs,
          refute: [],
          quantities: [intQuantity("authorization-refs", authRefs.length, "ref")],
          note: null,
        }
      : unassessed("No external scope or warrant digest attached.");

  return {
    observation,
    hypothesis,
    reproduction,
    impact,
    provenance,
    authorization,
  };
}

export interface SentinelWatchEventV1 {
  readonly document_type: typeof SENTINEL_EVENT_DOCUMENT_TYPE;
  readonly event_id: string;
  readonly observed_at: string;
  readonly channel: "#sentinel-watch";
  readonly authority: "none";
  readonly automatic_action: "never";
  readonly run_id: string;
  readonly run_digest: string;
  readonly status: WhitehackRunV1["status"];
  readonly halt_observed: boolean;
  readonly findings_total: number;
  readonly counts_by_ring: Readonly<Record<string, number>>;
  readonly counts_by_check: Readonly<Record<string, number>>;
  readonly redacted_highlights: readonly {
    readonly finding_id: string;
    readonly ring: string;
    readonly check_id: string;
    readonly confidence: string;
    readonly clear_standard_principle: number;
    readonly target_surface: string;
    readonly summary: string;
    readonly finding_digest: string;
  }[];
  readonly privacy_guarantee: "zero-raw-mac-ip-or-secret-values";
}

/**
 * Projects an audit run into a privacy-safe `#sentinel-watch` event for `agenttool-collab`,
 * `@agenttool/data` CAS envelopes, and `@agenttool/retro-doors` read-only IRCv3/9P2000 feeds.
 */
export function projectToSentinelEvent(params: {
  readonly event_id: string;
  readonly observed_at: string;
  readonly run: WhitehackRunV1;
  readonly findings: readonly WhitehackFindingV1[];
  readonly maxHighlights?: number;
}): { readonly event: SentinelWatchEventV1; readonly digest: string; readonly irc_line: string; readonly collab_note: string } {
  const event_id = assertSafeText(params.event_id, "event_id", { maxBytes: 128 });
  const observed_at = assertIsoUtc(params.observed_at, "observed_at");
  const maxHighlights = params.maxHighlights ?? 12;
  if (!Number.isInteger(maxHighlights) || maxHighlights < 0 || maxHighlights > 50) {
    throw new ValidationError("invalid_max_highlights", "maxHighlights must be an integer in 0..50");
  }

  const redacted = params.findings.map((f) => redactFindingForSharing(validateWhitehackFinding(f)));
  const countsByRing: Record<string, number> = {};
  const countsByCheck: Record<string, number> = {};
  for (const f of redacted) {
    countsByRing[f.ring] = (countsByRing[f.ring] ?? 0) + 1;
    countsByCheck[f.check_id] = (countsByCheck[f.check_id] ?? 0) + 1;
  }

  const highlights = redacted.slice(0, maxHighlights).map((f) => ({
    finding_id: f.finding_id,
    ring: f.ring,
    check_id: f.check_id,
    confidence: f.confidence,
    clear_standard_principle: f.clear_standard_principle,
    target_surface: f.target_surface,
    summary: f.summary,
    finding_digest: digestRecord(f),
  }));

  const event: SentinelWatchEventV1 = {
    document_type: SENTINEL_EVENT_DOCUMENT_TYPE,
    event_id,
    observed_at,
    channel: "#sentinel-watch",
    authority: "none",
    automatic_action: "never",
    run_id: params.run.run_id,
    run_digest: digestRecord(params.run),
    status: params.run.status,
    halt_observed: params.run.halt_observed,
    findings_total: redacted.length,
    counts_by_ring: countsByRing,
    counts_by_check: countsByCheck,
    redacted_highlights: highlights,
    privacy_guarantee: "zero-raw-mac-ip-or-secret-values",
  };

  const digest = canonicalDigest(event);
  const irc_line = `@time=${observed_at};+kingdom/digest=${digest} :sentinel!watch@127.0.0.1 NOTICE #sentinel-watch :run=${params.run.run_id} status=${params.run.status} findings=${redacted.length} halt=${String(params.run.halt_observed)}`;
  const collab_note = `outcome: observation: sentinel run ${params.run.run_id} (${params.run.status}) recorded ${redacted.length} redacted finding(s) | evidence: ${digest} | confidence: high on deterministic snapshot diff; unknown on unprobed live surfaces | limits: privacy-minimized projection only; authority=none, automatic_action=never | next: review local mode-0600 whitehack-finding/v1 records before any manual action`;

  return { event, digest, irc_line, collab_note };
}

export function serializeSentinelEventJsonl(event: SentinelWatchEventV1): string {
  return `${canonicalJson(event)}\n`;
}
