/**
 * Multi-zone Cloudflare surface observation & desired-state adapter for
 * `@agenttool/kingdom-netsec`.
 *
 * Pure offline adapter: transforms
 *   1) `cloudflare-surface-observation/1` (`KINGDOM-OS` multi-zone inventory),
 *   2) `agenttool.cloudflare-zone-desired-state/1` (`infra/cloudflare/*.desired.json`), and
 *   3) `agenttool.cloudflare-zone-audit/1` (`bin/cloudflare-zone-audit.ts --json` output)
 * into a unified `EdgeEstateSnapshot` + closed `whitehack-finding/v1` records without
 * reading any API token, making network requests, or mutating any provider state.
 *
 * Security & OPSEC boundary:
 * - Zero secrets, zero Cloudflare account/zone/rule IDs serialized in emitted findings.
 * - Unknown provider records/fields are preserved or ignored rather than silently dropped.
 * - Explicitly reports incomplete DNS/metadata coverage as honest `unknown` / finding items.
 */
import {
  assertIsoUtc,
  assertPlainObject,
  assertSafeText,
  ValidationError,
} from "./canonical.ts";
import {
  auditEdgeEstate,
  type EdgeAuditSummary,
  type EdgeDnsRecord,
  type EdgeEstateSnapshot,
  type EdgePagesEntry,
  type EdgeWorkerEntry,
  type EdgeZonePosture,
  type OriginServiceEntry,
  type SensitivePathProbeObservation,
} from "./edge-audit.ts";
import {
  FINDING_DOCUMENT_TYPE,
  validateWhitehackFinding,
  type WhitehackFindingV1,
} from "./records.ts";

export const CF_SURFACE_OBSERVATION_FORMAT = "cloudflare-surface-observation/1" as const;
export const CF_DESIRED_STATE_SCHEMA = "agenttool.cloudflare-zone-desired-state/1" as const;
export const CF_ZONE_AUDIT_SCHEMA = "agenttool.cloudflare-zone-audit/1" as const;

export interface CloudflareSurfaceSourceInfo {
  readonly repo?: string | null;
  readonly revision?: string | null;
  readonly path?: string | null;
  readonly sha256?: string | null;
  readonly state?: string | null;
}

export interface CloudflareSurfaceHttpObservation {
  readonly url: string;
  readonly observed_at?: string;
  readonly status?: number;
  readonly content_type?: string | null;
  readonly location?: string | null;
  readonly machine_usable?: boolean;
}

export interface CloudflareSurfaceCustomDomain {
  readonly name: string;
  readonly status: string;
  readonly created_on?: string;
}

export interface CloudflareSurfaceEntry {
  readonly id?: string;
  readonly kind: "worker" | "pages";
  readonly name: string;
  readonly state?: string;
  readonly bindings?: readonly string[];
  readonly routes?: readonly string[];
  readonly custom_domains?: readonly CloudflareSurfaceCustomDomain[];
  readonly source?: CloudflareSurfaceSourceInfo | null;
  readonly findings?: readonly string[];
  readonly observations?: readonly CloudflareSurfaceHttpObservation[];
  readonly workers_dev?: {
    readonly script?: string;
    readonly complete?: boolean;
    readonly item?: {
      readonly enabled?: boolean;
      readonly previews_enabled?: boolean;
    } | null;
    readonly errors?: readonly unknown[];
  } | null;
}

export interface CloudflareDnsHostEntry {
  readonly host: string;
  readonly role?: string;
  readonly binding?: string;
  readonly state?: string;
  readonly types?: readonly string[];
  readonly proxied?: readonly boolean[];
}

export interface CloudflareSurfaceObservationV1 {
  readonly format: typeof CF_SURFACE_OBSERVATION_FORMAT;
  readonly visibility?: string;
  readonly as_of: string;
  readonly coverage?: {
    readonly accounts?: number;
    readonly zones?: number;
    readonly pages?: number;
    readonly workers?: number;
    readonly public_requests?: number;
    readonly dns_address_records?: number;
    readonly metadata_complete?: boolean;
    readonly dns_complete?: boolean;
    readonly dns_incomplete_zones?: readonly string[];
    readonly enabled_workers_dev?: number;
    readonly page_custom_domain_states?: Readonly<Record<string, number>>;
  };
  readonly limitations?: readonly string[];
  readonly surfaces: readonly CloudflareSurfaceEntry[];
  readonly dns_hosts: readonly CloudflareDnsHostEntry[];
}

export interface CloudflareDesiredManifestV1 {
  readonly schema: typeof CF_DESIRED_STATE_SCHEMA;
  readonly zone: string;
  readonly provider_bypasses?: readonly {
    readonly hostname: string;
    readonly purpose?: string;
    readonly consequence?: string;
  }[];
  readonly zone_settings?: {
    readonly "0rtt"?: string;
    readonly min_tls_version?: string;
    readonly ssl?: string;
    readonly security_header?: {
      readonly strict_transport_security?: {
        readonly enabled?: boolean;
      };
    };
  };
  readonly dnssec?: {
    readonly desired_api_status?: string;
    readonly status?: string;
  };
  readonly workers_dev?: {
    readonly account_subdomain?: string;
    readonly scripts?: readonly {
      readonly script: string;
      readonly enabled: boolean;
      readonly previews_enabled: boolean;
      readonly status?: string;
    }[];
  };
  readonly pages_projects?: readonly {
    readonly name: string;
    readonly custom_domain: string | null;
    readonly production_fail_open: boolean;
    readonly preview_fail_open: boolean;
  }[];
  readonly rulesets?: readonly {
    readonly ref: string;
    readonly phase: string;
    readonly action?: string;
    readonly action_parameters?: Readonly<Record<string, unknown>>;
    readonly must_be_last_enabled?: boolean;
  }[];
  readonly origin_authentication?: {
    readonly status?: string;
    readonly boundary?: string;
  };
}

export interface CloudflareZoneAuditFindingInput {
  readonly control: string;
  readonly status: "ok" | "drift" | "blocked" | "error" | "deferred" | "inspect";
  readonly detail: string;
}

export interface CloudflareZoneAuditResultV1 {
  readonly schema: typeof CF_ZONE_AUDIT_SCHEMA;
  readonly zone: string;
  readonly mode: "read_only";
  readonly findings: readonly CloudflareZoneAuditFindingInput[];
  readonly provider_writes?: number;
}

export interface CloudflareAdapterInput {
  readonly surfacesDoc: CloudflareSurfaceObservationV1;
  readonly desiredManifests?: readonly CloudflareDesiredManifestV1[];
  readonly zoneAuditResults?: readonly CloudflareZoneAuditResultV1[];
  readonly extraOrigins?: readonly OriginServiceEntry[];
  readonly retiredIps?: readonly string[];
  readonly retiredCnameSuffixes?: readonly string[];
  readonly snapshotId?: string;
}

export interface CloudflareCoverageSummary {
  readonly as_of_utc: string;
  readonly zones_declared: number;
  readonly zones_observed_in_dns: number;
  readonly workers_count: number;
  readonly pages_count: number;
  readonly dns_hosts_count: number;
  readonly workers_dev_enabled_count: number;
  readonly unresolved_source_count: number;
  readonly metadata_complete: boolean;
  readonly dns_complete: boolean;
  readonly dns_incomplete_zones: readonly string[];
  readonly desired_manifests_loaded: readonly string[];
  readonly zone_audits_loaded: readonly string[];
}

export interface AdaptedCloudflareEstate {
  readonly snapshot: EdgeEstateSnapshot;
  readonly extra_findings: readonly WhitehackFindingV1[];
  readonly coverage_summary: CloudflareCoverageSummary;
}

export interface CloudflareSurfaceAuditSummary extends EdgeAuditSummary {
  readonly coverage_summary: CloudflareCoverageSummary;
}

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.jp",
  "co.nz",
  "com.br",
]);

const SENSITIVE_PATH_PREFIXES = [
  "/.env",
  "/.git",
  "/v1/wake",
  "/admin",
  "/debug",
  "/metrics",
  "/wp-admin",
  "/wp-login",
  "/phpinfo",
];

const RFC3339_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;
const HEX_ID_32_RE = /\b[0-9a-f]{32}\b/giu;

/**
 * Normalizes an RFC 3339 timestamp (including `+00:00` or fractional offsets) into
 * canonical `...Z` UTC format validated by `assertIsoUtc`.
 */
export function normalizeUtcIso(raw: unknown, label: string): string {
  if (typeof raw !== "string" || !RFC3339_RE.test(raw)) {
    throw new ValidationError("invalid_timestamp", `${label} must be an RFC 3339 timestamp`);
  }
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    throw new ValidationError("invalid_timestamp", `${label} is not a valid calendar timestamp`);
  }
  return assertIsoUtc(new Date(parsed).toISOString(), label);
}

/**
 * Infers the apex zone from a hostname (best-effort without external PSL).
 */
export function inferApexZone(hostname: string): string {
  const clean = hostname.trim().toLowerCase().replace(/\.$/u, "");
  const parts = clean.split(".").filter((p) => p.length > 0);
  if (parts.length <= 2) return clean;
  const lastTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(lastTwo) && parts.length >= 3) {
    return `${parts[parts.length - 3]}.${lastTwo}`;
  }
  return lastTwo;
}

function sanitizeEdgeDetail(text: string): string {
  return text.replace(HEX_ID_32_RE, "<redacted-cf-id>");
}

function extractHostFromRouteOrBinding(entry: string): string | null {
  const trimmed = entry.trim();
  if (trimmed.length === 0) return null;
  const withoutScheme = trimmed.replace(/^https?:\/\//iu, "");
  const hostPart = withoutScheme.split("/")[0]?.split(":")[0]?.trim().toLowerCase() ?? "";
  if (hostPart.length === 0 || !hostPart.includes(".")) return null;
  return hostPart.replace(/^\*\./u, "");
}

function parseUrlHostAndPath(urlText: string): { host: string; path: string } | null {
  const match = /^https?:\/\/([^/?#]+)(\/[^?#]*)?/iu.exec(urlText.trim());
  if (!match) return null;
  const host = match[1]!.split(":")[0]!.toLowerCase();
  const path = match[2] ?? "/";
  return { host, path };
}

function buildZonePostureFromDesired(manifest: CloudflareDesiredManifestV1): EdgeZonePosture {
  const settings = manifest.zone_settings ?? {};
  const rawSsl = settings.ssl ?? "strict";
  const sslMode: EdgeZonePosture["ssl_mode"] =
    rawSsl === "off" || rawSsl === "flexible" || rawSsl === "full" || rawSsl === "strict"
      ? rawSsl
      : "strict";
  const zeroRtt: EdgeZonePosture["zero_rtt"] = settings["0rtt"] === "on" ? "on" : "off";
  const minTls = typeof settings.min_tls_version === "string" ? settings.min_tls_version : "1.2";
  const hstsEnabled = Boolean(settings.security_header?.strict_transport_security?.enabled);
  const dnssecActive = manifest.dnssec?.desired_api_status === "active";

  const rulesets = Array.isArray(manifest.rulesets) ? manifest.rulesets : [];
  const wakeRule = rulesets.find(
    (r) => r.phase === "http_request_cache_settings" && r.ref.toLowerCase().includes("wake"),
  );
  const wakeBypassLast = wakeRule ? Boolean(wakeRule.must_be_last_enabled) : undefined;

  return {
    zone: manifest.zone.toLowerCase(),
    dnssec_active: dnssecActive,
    ssl_mode: sslMode,
    min_tls_version: minTls,
    zero_rtt: zeroRtt,
    hsts_enabled: hstsEnabled,
    ...(wakeBypassLast !== undefined ? { wake_cache_bypass_last: wakeBypassLast } : {}),
  };
}

function validateSurfacesDoc(raw: unknown): CloudflareSurfaceObservationV1 {
  const obj = assertPlainObject(raw, "surfacesDoc");
  if (obj.format !== CF_SURFACE_OBSERVATION_FORMAT) {
    throw new ValidationError(
      "invalid_format",
      `surfacesDoc.format must be "${CF_SURFACE_OBSERVATION_FORMAT}"`,
    );
  }
  normalizeUtcIso(obj.as_of, "surfacesDoc.as_of");
  if (!Array.isArray(obj.surfaces)) {
    throw new ValidationError("invalid_surfaces", "surfacesDoc.surfaces must be an array");
  }
  if (!Array.isArray(obj.dns_hosts)) {
    throw new ValidationError("invalid_dns_hosts", "surfacesDoc.dns_hosts must be an array");
  }
  return obj as unknown as CloudflareSurfaceObservationV1;
}

function validateDesiredManifest(raw: unknown): CloudflareDesiredManifestV1 {
  const obj = assertPlainObject(raw, "desiredManifest");
  if (obj.schema !== CF_DESIRED_STATE_SCHEMA) {
    throw new ValidationError(
      "invalid_schema",
      `desiredManifest.schema must be "${CF_DESIRED_STATE_SCHEMA}"`,
    );
  }
  assertSafeText(obj.zone, "desiredManifest.zone", { maxBytes: 253 });
  return obj as unknown as CloudflareDesiredManifestV1;
}

function validateZoneAuditResult(raw: unknown): CloudflareZoneAuditResultV1 {
  const obj = assertPlainObject(raw, "zoneAuditResult");
  if (obj.schema !== CF_ZONE_AUDIT_SCHEMA) {
    throw new ValidationError(
      "invalid_schema",
      `zoneAuditResult.schema must be "${CF_ZONE_AUDIT_SCHEMA}"`,
    );
  }
  assertSafeText(obj.zone, "zoneAuditResult.zone", { maxBytes: 253 });
  if (obj.mode !== "read_only") {
    throw new ValidationError("invalid_mode", "zoneAuditResult.mode must be read_only");
  }
  if (!Array.isArray(obj.findings)) {
    throw new ValidationError("invalid_findings", "zoneAuditResult.findings must be an array");
  }
  return obj as unknown as CloudflareZoneAuditResultV1;
}

/**
 * Adapts a real `cloudflare-surface-observation/1` multi-zone snapshot plus optional
 * `agenttool.cloudflare-zone-desired-state/1` manifests and `cloudflare-zone-audit/1`
 * JSON outputs into a validated `EdgeEstateSnapshot` + supplementary `whitehack-finding/v1`
 * findings (desired-vs-observed drift, deactivated/pending Pages domains, incomplete
 * coverage, unpinned/dirty deployments, and audit control drift/blocks).
 */
export function adaptCloudflareSurfaceObservation(
  input: CloudflareAdapterInput,
  runId = "cf-adapt",
): AdaptedCloudflareEstate {
  const doc = validateSurfacesDoc(input.surfacesDoc);
  const observedAt = normalizeUtcIso(doc.as_of, "surfacesDoc.as_of");
  const manifests = (input.desiredManifests ?? []).map(validateDesiredManifest);
  const zoneAudits = (input.zoneAuditResults ?? []).map(validateZoneAuditResult);

  const extraFindings: WhitehackFindingV1[] = [];
  let extraSeq = 0;
  const pushExtra = (f: Omit<WhitehackFindingV1, "document_type" | "finding_id" | "run_id">) => {
    extraSeq += 1;
    extraFindings.push(
      validateWhitehackFinding({
        document_type: FINDING_DOCUMENT_TYPE,
        finding_id: `${runId}-cfx-${String(extraSeq).padStart(3, "0")}`,
        run_id: runId,
        ...f,
      }),
    );
  };

  // Index desired Pages fail-open and desired workers.dev posture by name
  const desiredPagesByName = new Map<
    string,
    { production_fail_open: boolean; preview_fail_open: boolean; custom_domain: string | null }
  >();
  const desiredWorkersDevByScript = new Map<
    string,
    { enabled: boolean; previews_enabled: boolean; zone: string }
  >();

  const zones: EdgeZonePosture[] = [];
  const origins: OriginServiceEntry[] = [...(input.extraOrigins ?? [])];
  const seenOriginIds = new Set(origins.map((o) => o.id));

  for (const m of manifests) {
    zones.push(buildZonePostureFromDesired(m));
    for (const p of m.pages_projects ?? []) {
      desiredPagesByName.set(p.name, {
        production_fail_open: Boolean(p.production_fail_open),
        preview_fail_open: Boolean(p.preview_fail_open),
        custom_domain: p.custom_domain ?? null,
      });
    }
    for (const s of m.workers_dev?.scripts ?? []) {
      desiredWorkersDevByScript.set(s.script, {
        enabled: Boolean(s.enabled),
        previews_enabled: Boolean(s.previews_enabled),
        zone: m.zone,
      });
    }
    for (const bypass of m.provider_bypasses ?? []) {
      const host = bypass.hostname.trim().toLowerCase();
      if (host.endsWith(".fly.dev") && !seenOriginIds.has(`fly:${host}`)) {
        seenOriginIds.add(`fly:${host}`);
        const originAuthEnforced = m.origin_authentication?.status === "enforced";
        origins.push({
          id: `fly:${host}`,
          provider: "fly",
          direct_hostname: host,
          exposed_ports: [443],
          origin_auth_required: originAuthEnforced,
        });
      }
    }
  }

  // Convert surfaces[] -> workers[], pages[], sensitive_path_probes[], and extra findings
  const workers: EdgeWorkerEntry[] = [];
  const pages: EdgePagesEntry[] = [];
  const sensitivePathProbes: SensitivePathProbeObservation[] = [];
  let unresolvedSourceCount = 0;

  for (const s of doc.surfaces) {
    const name = assertSafeText(s.name, "surface.name", { maxBytes: 128 });
    const sourceState = typeof s.source?.state === "string" ? s.source.state : "unresolved";
    const sourceAttributed = sourceState !== "unresolved";
    if (!sourceAttributed) unresolvedSourceCount += 1;

    const surfaceFindings = Array.isArray(s.findings) ? s.findings : [];

    // Inspect recorded HTTP observations for exposed sensitive paths
    for (const obs of s.observations ?? []) {
      if (typeof obs.url !== "string" || typeof obs.status !== "number") continue;
      const parsed = parseUrlHostAndPath(obs.url);
      if (!parsed) continue;
      const lowerPath = parsed.path.toLowerCase();
      if (SENSITIVE_PATH_PREFIXES.some((p) => lowerPath.startsWith(p))) {
        sensitivePathProbes.push({
          hostname: parsed.host,
          path: parsed.path,
          status: obs.status,
          cache_status: null,
        });
      }
    }

    if (s.kind === "worker") {
      const hostSet = new Set<string>();
      for (const entry of [...(s.routes ?? []), ...(s.bindings ?? [])]) {
        const host = extractHostFromRouteOrBinding(entry);
        if (host && !host.endsWith(".workers.dev")) hostSet.add(host);
      }
      const workersDevEnabled = Boolean(s.workers_dev?.item?.enabled);
      const previewsEnabled = Boolean(s.workers_dev?.item?.previews_enabled);

      workers.push({
        name,
        custom_hostnames: [...hostSet].sort(),
        workers_dev_enabled: workersDevEnabled,
        source_attributed: sourceAttributed,
      });

      const desired = desiredWorkersDevByScript.get(name);
      if (desired) {
        if (workersDevEnabled !== desired.enabled || previewsEnabled !== desired.previews_enabled) {
          pushExtra({
            ring: "R3-edge-dns-bypass",
            check_id: "edge-desired-workers-dev-drift",
            clear_standard_principle: 2,
            confidence: "high",
            summary: `Worker ${name} workers.dev posture drifts from ${desired.zone} desired manifest`,
            observed_evidence: [
              `observed enabled=${String(workersDevEnabled)} previews=${String(previewsEnabled)}; desired enabled=${String(desired.enabled)} previews=${String(desired.previews_enabled)}`,
            ],
            inference:
              "Observed provider alias state disagrees with the checked-in Cloudflare desired-state manifest.",
            unknowns: [
              "Whether the surface observation snapshot predates the latest Cloudflare alias change.",
            ],
            reproduction_state: "not-attempted",
            remediation:
              "Re-run read-only cloudflare-zone-audit.ts and align workers.dev + preview toggles with the desired manifest.",
            target_surface: `worker:${name}`,
            privacy_tier: "shareable-redacted",
          });
        }
      } else if (previewsEnabled && !workersDevEnabled) {
        pushExtra({
          ring: "R3-edge-dns-bypass",
          check_id: "edge-workers-preview-urls-enabled",
          clear_standard_principle: 2,
          confidence: "medium-high",
          summary: `Worker ${name} has workers.dev disabled but preview URLs still enabled`,
          observed_evidence: [`worker=${name} workers_dev.enabled=false previews_enabled=true`],
          inference:
            "Enabled Worker preview URLs expose non-zone endpoints outside custom-hostname WAF/cache rules.",
          unknowns: ["Whether preview deployments exist for this script."],
          reproduction_state: "not-attempted",
          remediation: "Disable preview URLs alongside workers.dev for zone-bound Workers.",
          target_surface: `worker:${name}`,
          privacy_tier: "shareable-redacted",
        });
      }
    } else if (s.kind === "pages") {
      const customDomains = Array.isArray(s.custom_domains) ? s.custom_domains : [];
      const activeDomain = customDomains.find((d) => d.status === "active")?.name ?? null;
      const desired = desiredPagesByName.get(name);

      pages.push({
        name,
        custom_domain: activeDomain ?? desired?.custom_domain ?? null,
        production_fail_open: desired?.production_fail_open ?? false,
        preview_fail_open: desired?.preview_fail_open ?? false,
        source_attributed: sourceAttributed,
      });

      const abnormalDomains = customDomains.filter(
        (d) => d.status === "deactivated" || d.status === "pending",
      );
      if (abnormalDomains.length > 0) {
        pushExtra({
          ring: "R3-edge-dns-bypass",
          check_id: "edge-pages-domain-binding-abnormal",
          clear_standard_principle: 4,
          confidence: "medium-high",
          summary: `Pages project ${name} has ${abnormalDomains.length} deactivated/pending custom domain binding(s)`,
          observed_evidence: abnormalDomains.map((d) => `domain=${d.name} status=${d.status}`),
          inference:
            "Stale pending or deactivated Pages custom domains can leave dangling DNS records or confusing routing ownership.",
          unknowns: ["Whether corresponding DNS records have already been removed or repointed."],
          reproduction_state: "not-attempted",
          remediation:
            "Verify each deactivated/pending custom domain against active DNS records and remove abandoned bindings.",
          target_surface: `pages:${name}`,
          privacy_tier: "shareable-redacted",
        });
      }

      if (
        surfaceFindings.includes("deployment-declared-dirty") ||
        surfaceFindings.includes("deployment-without-full-source-pin")
      ) {
        pushExtra({
          ring: "R6-formal-supply-chain",
          check_id: "edge-pages-deployment-unpinned",
          clear_standard_principle: 4,
          confidence: "medium-high",
          summary: `Pages project ${name} production deployment lacks clean git source pin`,
          observed_evidence: surfaceFindings
            .filter((code) => code.startsWith("deployment-"))
            .map((code) => `pages=${name} finding=${code}`),
          inference:
            "Dirty or unpinned production deployments break deterministic artifact-to-commit auditability.",
          unknowns: ["Whether the live bundle matches current main branch."],
          reproduction_state: "not-attempted",
          remediation: "Redeploy from a clean, tagged git commit and record the revision pin.",
          target_surface: `pages:${name}`,
          privacy_tier: "shareable-redacted",
        });
      }
    }
  }

  // Convert dns_hosts[] -> EdgeDnsRecord[] and flag unproxied external/unresolved origins
  const dnsRecords: EdgeDnsRecord[] = [];
  const observedZones = new Set<string>();

  for (const entry of doc.dns_hosts) {
    const host = assertSafeText(entry.host, "dns_host.host", { maxBytes: 253 }).toLowerCase();
    const zone = inferApexZone(host);
    observedZones.add(zone);

    const types = Array.isArray(entry.types) && entry.types.length > 0 ? entry.types : ["A"];
    const proxiedList = Array.isArray(entry.proxied) ? entry.proxied : [false];
    const anyUnproxied = proxiedList.some((p) => p === false);
    const allProxied = proxiedList.length > 0 && proxiedList.every((p) => p === true);
    const target = typeof entry.binding === "string" && entry.binding.length > 0
      ? entry.binding
      : (entry.role ?? "observed-dns-host");

    for (const rawType of types) {
      const upper = rawType.toUpperCase();
      const recType: EdgeDnsRecord["type"] =
        upper === "A" || upper === "AAAA" || upper === "CNAME" || upper === "TXT" || upper === "MX"
          ? upper
          : "A";
      dnsRecords.push({
        zone,
        name: host,
        type: recType,
        target,
        proxied: allProxied,
      });
    }

    if (
      (entry.role === "external-or-unresolved-origin" || entry.role === "operator-or-host-reference") &&
      anyUnproxied
    ) {
      pushExtra({
        ring: "R3-edge-dns-bypass",
        check_id: "edge-dns-unproxied-external-origin",
        clear_standard_principle: 4,
        confidence: "medium-high",
        summary: `Unproxied DNS host ${host} (${entry.role}) bypasses Cloudflare edge`,
        observed_evidence: [
          `host=${host} zone=${zone} types=[${types.join(",")}] proxied=[${proxiedList.join(",")}] state=${entry.state ?? "unknown"}`,
        ],
        inference:
          "Gray-clouded DNS records pointing at external or unresolved origins expose direct IP infrastructure and risk dangling recycled-IP takeover.",
        unknowns: [
          "Whether the underlying origin IP is still owned by KINGDOM and intentionally direct (e.g., validator/SSH/email).",
        ],
        reproduction_state: "not-attempted",
        remediation:
          "Verify ownership of the target origin IP/CNAME; delete retired records or proxy web hosts behind Cloudflare.",
        target_surface: `dns:${host}`,
        privacy_tier: "shareable-redacted",
      });
    }
  }

  // Flag incomplete DNS or metadata coverage honestly (Clear Standard Principle 6)
  const cov = doc.coverage ?? {};
  const incompleteZones = Array.isArray(cov.dns_incomplete_zones) ? cov.dns_incomplete_zones : [];
  if (cov.metadata_complete === false || cov.dns_complete === false || incompleteZones.length > 0) {
    pushExtra({
      ring: "R3-edge-dns-bypass",
      check_id: "edge-inventory-coverage-incomplete",
      clear_standard_principle: 6,
      confidence: "high",
      summary: "Cloudflare estate observation has incomplete DNS or metadata coverage",
      observed_evidence: [
        `metadata_complete=${String(cov.metadata_complete ?? "unknown")} dns_complete=${String(cov.dns_complete ?? "unknown")} incomplete_zones=${incompleteZones.length}`,
      ],
      inference:
        "Missing zone or metadata sets create blind spots where dangling DNS records or enabled aliases go unseen.",
      unknowns: ["Exact surfaces inside unenumerated zones or failed metadata sets."],
      reproduction_state: "not-attempted",
      remediation:
        "Re-run read-only multi-zone observation with full read scopes for the incomplete zones.",
      target_surface: "edge:coverage",
      privacy_tier: "shareable-redacted",
    });
  }

  // Convert live read-only cloudflare-zone-audit/1 results directly into findings
  for (const audit of zoneAudits) {
    for (const f of audit.findings) {
      if (f.status === "ok" || f.status === "deferred") continue;
      const checkId =
        f.status === "drift"
          ? "edge-desired-state-drift"
          : f.status === "blocked"
            ? "edge-audit-control-blocked"
            : f.status === "error"
              ? "edge-audit-control-error"
              : "edge-audit-control-inspect";
      const confidence: WhitehackFindingV1["confidence"] =
        f.status === "drift" || f.status === "error"
          ? "high"
          : f.status === "blocked"
            ? "medium-high"
            : "heuristic";
      const principle = f.status === "blocked" || f.status === "error" ? 6 : 2;
      pushExtra({
        ring: "R3-edge-dns-bypass",
        check_id: checkId,
        clear_standard_principle: principle,
        confidence,
        summary: `Cloudflare zone ${audit.zone} control ${f.control} reported status=${f.status}`,
        observed_evidence: [`zone=${audit.zone} control=${f.control} detail=${sanitizeEdgeDetail(f.detail)}`],
        inference:
          f.status === "drift"
            ? "Live zone configuration diverges from checked-in Cloudflare desired-state manifest."
            : "Control could not be confirmed OK in read-only live audit and requires operator review.",
        unknowns: [
          "Whether an intentional emergency change occurred outside the desired-state manifest.",
        ],
        reproduction_state: "reproduced-owned-edge",
        remediation:
          "Inspect the named control in Cloudflare dashboard or update the desired-state manifest via PR.",
        target_surface: `zone:${audit.zone}:${f.control}`,
        privacy_tier: "shareable-redacted",
      });
    }
  }

  const snapshotId =
    input.snapshotId ??
    `cf-surfaces-${observedAt.slice(0, 10)}-${observedZones.size}z`;

  const snapshot: EdgeEstateSnapshot = {
    snapshot_id: snapshotId,
    observed_at: observedAt,
    zones,
    dns_records: dnsRecords,
    workers,
    pages,
    origins,
    ...(input.retiredIps ? { retired_ips: input.retiredIps } : {}),
    ...(input.retiredCnameSuffixes ? { retired_cname_suffixes: input.retiredCnameSuffixes } : {}),
    ...(sensitivePathProbes.length > 0 ? { sensitive_path_probes: sensitivePathProbes } : {}),
  };

  const coverageSummary: CloudflareCoverageSummary = {
    as_of_utc: observedAt,
    zones_declared: typeof cov.zones === "number" ? cov.zones : observedZones.size,
    zones_observed_in_dns: observedZones.size,
    workers_count: workers.length,
    pages_count: pages.length,
    dns_hosts_count: doc.dns_hosts.length,
    workers_dev_enabled_count: workers.filter((w) => w.workers_dev_enabled).length,
    unresolved_source_count: unresolvedSourceCount,
    metadata_complete: cov.metadata_complete ?? true,
    dns_complete: cov.dns_complete ?? true,
    dns_incomplete_zones: incompleteZones,
    desired_manifests_loaded: manifests.map((m) => m.zone),
    zone_audits_loaded: zoneAudits.map((a) => a.zone),
  };

  return {
    snapshot,
    extra_findings: extraFindings,
    coverage_summary: coverageSummary,
  };
}

/**
 * End-to-end offline multi-zone Cloudflare audit: adapts `cloudflare-surface-observation/1`
 * (+ optional desired-state manifests and read-only zone-audit outputs), runs `auditEdgeEstate()`,
 * and merges supplementary coverage/drift findings deterministically.
 */
export function auditCloudflareSurfaces(
  input: CloudflareAdapterInput,
  runId: string,
): CloudflareSurfaceAuditSummary {
  const adapted = adaptCloudflareSurfaceObservation(input, runId);
  const baseSummary = auditEdgeEstate(adapted.snapshot, runId);

  const merged: WhitehackFindingV1[] = [];
  const seen = new Set<string>();
  for (const f of [...baseSummary.findings, ...adapted.extra_findings]) {
    const key = `${f.check_id}|${f.target_surface}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(f);
  }

  const countsByCheck: Record<string, number> = {};
  for (const f of merged) {
    countsByCheck[f.check_id] = (countsByCheck[f.check_id] ?? 0) + 1;
  }

  return {
    snapshot_id: adapted.snapshot.snapshot_id,
    observed_at: adapted.snapshot.observed_at,
    findings: merged,
    counts_by_check: countsByCheck,
    coverage_summary: adapted.coverage_summary,
  };
}
