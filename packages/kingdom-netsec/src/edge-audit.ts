/**
 * Multi-zone KINGDOM Cloudflare / DNS / Fly / Zerone defensive & authorized red-team
 * (`FALLENANGEL` Ring R3/R5) surface auditor.
 *
 * Pure offline analyzer: inspects declarative estate snapshots and bounded probe
 * observations (zero ambient network calls, zero secret reads, zero provider mutations).
 * Produces closed `whitehack-finding/v1` records with explicit evidence & unknowns.
 */
import { isNonPublicIp, parseIp } from "./ip.ts";
import {
  FINDING_DOCUMENT_TYPE,
  validateWhitehackFinding,
  type WhitehackFindingV1,
} from "./records.ts";

export interface EdgeDnsRecord {
  readonly zone: string;
  readonly name: string;
  readonly type: "A" | "AAAA" | "CNAME" | "TXT" | "MX";
  readonly target: string;
  readonly proxied: boolean;
}

export interface EdgeWorkerEntry {
  readonly name: string;
  readonly custom_hostnames: readonly string[];
  readonly workers_dev_enabled: boolean;
  readonly source_attributed: boolean;
  readonly origin_auth_enforced?: boolean;
}

export interface EdgePagesEntry {
  readonly name: string;
  readonly custom_domain: string | null;
  readonly production_fail_open: boolean;
  readonly preview_fail_open: boolean;
  readonly source_attributed: boolean;
}

export interface EdgeZonePosture {
  readonly zone: string;
  readonly dnssec_active: boolean;
  readonly ssl_mode: "off" | "flexible" | "full" | "strict";
  readonly min_tls_version: string;
  readonly zero_rtt: "on" | "off";
  readonly hsts_enabled: boolean;
  readonly wake_cache_bypass_last?: boolean;
}

export interface OriginServiceEntry {
  readonly id: string;
  readonly provider: "fly" | "vercel" | "aws" | "self-hosted" | "other";
  readonly direct_hostname?: string;
  readonly public_ip?: string;
  readonly exposed_ports: readonly number[];
  readonly plaintext_http_endpoints?: readonly string[];
  readonly origin_auth_required: boolean;
  readonly is_chain_validator?: boolean;
}

export interface SensitivePathProbeObservation {
  readonly hostname: string;
  readonly path: string;
  readonly status: number;
  readonly cache_status?: string | null;
}

export interface EdgeEstateSnapshot {
  readonly snapshot_id: string;
  readonly observed_at: string;
  readonly zones: readonly EdgeZonePosture[];
  readonly dns_records: readonly EdgeDnsRecord[];
  readonly workers: readonly EdgeWorkerEntry[];
  readonly pages: readonly EdgePagesEntry[];
  readonly origins: readonly OriginServiceEntry[];
  readonly retired_ips?: readonly string[];
  readonly retired_cname_suffixes?: readonly string[];
  readonly sensitive_path_probes?: readonly SensitivePathProbeObservation[];
}

const LEGACY_INFRA_HOST_PREFIXES = ["cpanel.", "whm.", "ftp.", "webmail.", "webdisk."];
const CHAIN_PLAINTEXT_PORTS = new Set([1317, 26657]);

export interface EdgeAuditSummary {
  readonly snapshot_id: string;
  readonly observed_at: string;
  readonly findings: readonly WhitehackFindingV1[];
  readonly counts_by_check: Readonly<Record<string, number>>;
}

export function auditEdgeEstate(
  snapshot: EdgeEstateSnapshot,
  runId: string,
): EdgeAuditSummary {
  const findings: WhitehackFindingV1[] = [];
  let seq = 0;
  const push = (f: Omit<WhitehackFindingV1, "document_type" | "finding_id" | "run_id">) => {
    seq += 1;
    findings.push(
      validateWhitehackFinding({
        document_type: FINDING_DOCUMENT_TYPE,
        finding_id: `${runId}-edge-${String(seq).padStart(3, "0")}`,
        run_id: runId,
        ...f,
      }),
    );
  };

  const retiredIpSet = new Set(
    (snapshot.retired_ips ?? []).map((raw) => {
      try {
        return parseIp(raw).canonical;
      } catch {
        return raw.trim().toLowerCase();
      }
    }),
  );
  const retiredCnameSuffixes = (snapshot.retired_cname_suffixes ?? [
    ".cfargotunnel.com",
    ".herokuapp.com",
    ".azurewebsites.net",
  ]).map((s) => s.toLowerCase());

  // 1. Zone TLS / DNSSEC / 0-RTT / HSTS / WAKE bypass checks
  for (const z of snapshot.zones) {
    if (!z.dnssec_active) {
      push({
        ring: "R3-edge-dns-bypass",
        check_id: "edge-dnssec-inactive",
        clear_standard_principle: 1,
        confidence: "high",
        summary: `Zone ${z.zone} does not have active DNSSEC`,
        observed_evidence: [`zone=${z.zone} dnssec_active=false at ${snapshot.observed_at}`],
        inference: "Without DNSSEC DS+DNSKEY chain, recursive resolvers cannot cryptographically reject forged DNS answers.",
        unknowns: ["Whether registrar DS record is staged or parent delegation is pending."],
        reproduction_state: "not-attempted",
        remediation: "Enable DNSSEC in Cloudflare and verify parent registrar DS + DNSKEY resolution.",
        target_surface: `zone:${z.zone}`,
        privacy_tier: "shareable-redacted",
      });
    }
    if (z.ssl_mode !== "strict" || z.min_tls_version === "1.0" || z.min_tls_version === "1.1") {
      push({
        ring: "R3-edge-dns-bypass",
        check_id: "edge-tls-weak",
        clear_standard_principle: 2,
        confidence: "high",
        summary: `Zone ${z.zone} uses non-strict SSL (${z.ssl_mode}) or legacy TLS (${z.min_tls_version})`,
        observed_evidence: [`zone=${z.zone} ssl_mode=${z.ssl_mode} min_tls_version=${z.min_tls_version}`],
        inference: "Flexible/Full (non-strict) SSL or TLS <1.2 allows unauthenticated origin MITM or downgrade.",
        unknowns: ["Whether origin presents a valid CA/Origin certificate."],
        reproduction_state: "not-attempted",
        remediation: "Switch zone SSL to Full (strict) and set min_tls_version to 1.2 or 1.3.",
        target_surface: `zone:${z.zone}`,
        privacy_tier: "shareable-redacted",
      });
    }
    if (z.zero_rtt === "on") {
      push({
        ring: "R3-edge-dns-bypass",
        check_id: "edge-0rtt-enabled",
        clear_standard_principle: 2,
        confidence: "medium-high",
        summary: `Zone ${z.zone} has TLS 1.3 0-RTT enabled (replay surface)`,
        observed_evidence: [`zone=${z.zone} zero_rtt=on`],
        inference: "0-RTT early data is replayable by on-path attackers on state-changing or authenticated routes.",
        unknowns: ["Whether backend routes reject Early-Data headers."],
        reproduction_state: "not-attempted",
        remediation: "Set 0rtt=off on the zone desired-state manifest and Cloudflare dashboard.",
        target_surface: `zone:${z.zone}`,
        privacy_tier: "shareable-redacted",
      });
    }
    if (!z.hsts_enabled) {
      push({
        ring: "R3-edge-dns-bypass",
        check_id: "edge-hsts-disabled",
        clear_standard_principle: 2,
        confidence: "heuristic",
        summary: `Zone ${z.zone} does not emit Strict-Transport-Security`,
        observed_evidence: [`zone=${z.zone} hsts_enabled=false`],
        inference: "Browsers may attempt initial plaintext HTTP navigation before edge redirect.",
        unknowns: ["Whether legacy HTTP-only subdomains still exist under this zone."],
        reproduction_state: "not-attempted",
        remediation: "Roll out host-only HSTS in stages after inventorying HTTP dependencies.",
        target_surface: `zone:${z.zone}`,
        privacy_tier: "shareable-redacted",
      });
    }
    if (z.wake_cache_bypass_last === false) {
      push({
        ring: "R3-edge-dns-bypass",
        check_id: "edge-wake-cache-unsafe",
        clear_standard_principle: 2,
        confidence: "high",
        summary: `Zone ${z.zone} does not enforce bearer-private WAKE cache bypass as last-in-phase rule`,
        observed_evidence: [`zone=${z.zone} wake_cache_bypass_last=false`],
        inference: "Cloudflare last-matching Cache Rule wins; a later cache rule could cache bearer-private /v1/wake responses.",
        unknowns: ["Whether origin emits Cache-Control: private, no-store on every /v1/wake path."],
        reproduction_state: "not-attempted",
        remediation: "Place agenttool_wake_private_cache_bypass_v1 (cache: false) last in http_request_cache_settings.",
        target_surface: `zone:${z.zone}`,
        privacy_tier: "shareable-redacted",
      });
    }
  }

  // 2. DNS dangling/recycled IP & orphan CNAME / legacy cPanel surface checks
  for (const rec of snapshot.dns_records) {
    const lowerName = rec.name.toLowerCase();
    const lowerTarget = rec.target.toLowerCase();

    if (rec.type === "A" || rec.type === "AAAA") {
      let canonicalTarget = lowerTarget;
      try {
        const parsed = parseIp(rec.target);
        canonicalTarget = parsed.canonical;
        if (isNonPublicIp(parsed)) {
          push({
            ring: "R3-edge-dns-bypass",
            check_id: "edge-dns-nonpublic-target",
            clear_standard_principle: 5,
            confidence: "medium-high",
            summary: `Public DNS ${rec.type} record ${rec.name} points to non-public IP class`,
            observed_evidence: [`dns ${rec.type} ${rec.name} in zone=${rec.zone} resolves to non-public space`],
            inference: "Public DNS pointing at loopback/RFC1918 enables DNS-rebinding or leaks internal addressing.",
            unknowns: ["Whether this hostname is intentionally an internal split-horizon record."],
            reproduction_state: "not-attempted",
            remediation: "Remove internal IPs from public DNS zones; use local authoritative .kingdom DNS (KS-001).",
            target_surface: `dns:${rec.name}`,
            privacy_tier: "shareable-redacted",
          });
        }
      } catch {
        // Non-IP placeholder (e.g. redacted external origin) — skip IP parse
      }

      if (retiredIpSet.has(canonicalTarget)) {
        push({
          ring: "R3-edge-dns-bypass",
          check_id: "edge-dangling-recycled-ip",
          clear_standard_principle: 1,
          confidence: "high",
          summary: `DNS ${rec.type} record ${rec.name} still points to a retired/recycled IP`,
          observed_evidence: [`dns ${rec.type} ${rec.name} matches retired_ips inventory`],
          inference: "Recycled cloud IPs (e.g., retired Hetzner/AWS EIPs) may now serve third-party hosts, enabling subdomain takeover or cookie theft.",
          unknowns: ["Whether a third party currently serves HTTP/TLS on the recycled IP."],
          reproduction_state: "not-attempted",
          remediation: "Delete the stale DNS record immediately after verifying no active service uses it.",
          target_surface: `dns:${rec.name}`,
          privacy_tier: "shareable-redacted",
        });
      }
    }

    if (rec.type === "CNAME" && retiredCnameSuffixes.some((sfx) => lowerTarget.endsWith(sfx))) {
      push({
        ring: "R3-edge-dns-bypass",
        check_id: "edge-dangling-cname-or-tunnel",
        clear_standard_principle: 4,
        confidence: "medium-high",
        summary: `CNAME ${rec.name} targets legacy/tunnel suffix (${rec.target})`,
        observed_evidence: [`dns CNAME ${rec.name} -> ${rec.target} (proxied=${String(rec.proxied)})`],
        inference: "Orphan Cloudflare Tunnel or third-party PaaS CNAMEs enlarge takeover/recon surface.",
        unknowns: ["Whether the target tunnel UUID or PaaS tenant is still owned and active."],
        reproduction_state: "not-attempted",
        remediation: "Verify tunnel ownership in Cloudflare Zero Trust; delete unused CNAMEs.",
        target_surface: `dns:${rec.name}`,
        privacy_tier: "shareable-redacted",
      });
    }

    if (LEGACY_INFRA_HOST_PREFIXES.some((prefix) => lowerName.startsWith(prefix))) {
      push({
        ring: "R3-edge-dns-bypass",
        check_id: "edge-legacy-admin-dns",
        clear_standard_principle: 5,
        confidence: "heuristic",
        summary: `Legacy hosting/admin DNS record present: ${rec.name}`,
        observed_evidence: [`dns ${rec.type} ${rec.name} in zone=${rec.zone} proxied=${String(rec.proxied)}`],
        inference: "Leftover cPanel/WHM/FTP/webmail records often expose unproxied origin IPs or dead third-party hosts.",
        unknowns: ["Whether email or legacy hosting still requires this hostname."],
        reproduction_state: "not-attempted",
        remediation: "Audit whether this legacy record is required; remove unused cPanel/FTP/WHM records.",
        target_surface: `dns:${rec.name}`,
        privacy_tier: "shareable-redacted",
      });
    }
  }

  // 3. Cloudflare Workers & Pages bypass / attribution / fail-open checks
  for (const w of snapshot.workers) {
    if (w.workers_dev_enabled) {
      push({
        ring: "R3-edge-dns-bypass",
        check_id: "edge-workers-dev-bypass",
        clear_standard_principle: 2,
        confidence: "medium-high",
        summary: `Worker ${w.name} has public *.workers.dev alias enabled`,
        observed_evidence: [
          `worker=${w.name} workers_dev_enabled=true custom_hostnames=${w.custom_hostnames.join(",") || "none"}`,
        ],
        inference: "Public workers.dev aliases bypass custom-zone WAF, Cloudflare Access, and cache rules.",
        unknowns: ["Whether the Worker enforces independent origin/token authentication internally."],
        reproduction_state: "not-attempted",
        remediation: "Set workers_dev=false and preview_urls=false unless intentionally public on workers.dev.",
        target_surface: `worker:${w.name}`,
        privacy_tier: "shareable-redacted",
      });
    }
    if (!w.source_attributed) {
      push({
        ring: "R6-formal-supply-chain",
        check_id: "edge-unattributed-worker",
        clear_standard_principle: 1,
        confidence: "medium-high",
        summary: `Live Cloudflare Worker ${w.name} has no pinned repository source`,
        observed_evidence: [`worker=${w.name} source_attributed=false`],
        inference: "Unattributed Workers cannot be audited by Whitehack CI or redeployed cleanly after an incident.",
        unknowns: ["Whether deployed script matches an offline backup or holds secrets/bindings."],
        reproduction_state: "not-attempted",
        remediation: "Recover deployed code into a tracked git repo with pinned wrangler config, or retire idle Worker.",
        target_surface: `worker:${w.name}`,
        privacy_tier: "shareable-redacted",
      });
    }
  }

  for (const p of snapshot.pages) {
    if (p.production_fail_open || p.preview_fail_open) {
      push({
        ring: "R3-edge-dns-bypass",
        check_id: "edge-pages-fail-open",
        clear_standard_principle: 2,
        confidence: "high",
        summary: `Pages project ${p.name} allows fail-open Function bypass`,
        observed_evidence: [
          `pages=${p.name} production_fail_open=${String(p.production_fail_open)} preview_fail_open=${String(p.preview_fail_open)}`,
        ],
        inference: "When Workers Free quota exhausts, fail-open serves static assets directly around the sensitive-path fence.",
        unknowns: ["Current daily Pages Function utilization vs plan ceiling."],
        reproduction_state: "not-attempted",
        remediation: "Configure both production_fail_open=false and preview_fail_open=false on the Pages project.",
        target_surface: `pages:${p.name}`,
        privacy_tier: "shareable-redacted",
      });
    }
    if (!p.source_attributed) {
      push({
        ring: "R6-formal-supply-chain",
        check_id: "edge-unattributed-pages",
        clear_standard_principle: 4,
        confidence: "heuristic",
        summary: `Cloudflare Pages project ${p.name} has unresolved source repository`,
        observed_evidence: [`pages=${p.name} custom_domain=${p.custom_domain ?? "none"} source_attributed=false`],
        inference: "Orphan Pages projects keep *.pages.dev live without clear ownership or security patching.",
        unknowns: ["Whether any live traffic or external links still depend on this Pages project."],
        reproduction_state: "not-attempted",
        remediation: "Attribute the owning repo or archive and retire unused Pages projects.",
        target_surface: `pages:${p.name}`,
        privacy_tier: "shareable-redacted",
      });
    }
  }

  // 4. Direct origin bypasses & Zerone plaintext RPC/REST exposures
  for (const o of snapshot.origins) {
    if (!o.origin_auth_required && o.direct_hostname) {
      push({
        ring: "R3-edge-dns-bypass",
        check_id: "edge-direct-origin-bypass",
        clear_standard_principle: 2,
        confidence: "medium-high",
        summary: `Origin ${o.id} (${o.direct_hostname}) accepts requests bypassing Cloudflare edge controls`,
        observed_evidence: [`origin=${o.id} provider=${o.provider} direct_hostname=${o.direct_hostname} origin_auth_required=false`],
        inference: "Attackers hitting the direct provider hostname bypass Cloudflare WAF, rate-limits, and cache rules.",
        unknowns: ["Whether direct-origin reachability is temporarily required for recovery or federation."],
        reproduction_state: "not-attempted",
        remediation: "Deploy Cloudflare-to-Origin authentication (mTLS or Transform Rule shared secret) while keeping a narrow health/rollback path.",
        target_surface: `origin:${o.id}`,
        privacy_tier: "shareable-redacted",
      });
    }

    const plaintextUrls = (o.plaintext_http_endpoints ?? []).filter((u) => u.toLowerCase().startsWith("http://"));
    const exposedChainPorts = o.exposed_ports.filter((port) => CHAIN_PLAINTEXT_PORTS.has(port));
    if (plaintextUrls.length > 0 || (o.is_chain_validator && exposedChainPorts.length > 0)) {
      push({
        ring: "R5-chain-contract-poc",
        check_id: "edge-plaintext-rpc-exposed",
        clear_standard_principle: 2,
        confidence: "high",
        summary: `Origin ${o.id} exposes plaintext HTTP or raw validator RPC/REST ports publicly`,
        observed_evidence: [
          `origin=${o.id} exposed_ports=[${o.exposed_ports.join(",")}] plaintext_endpoints=${plaintextUrls.length} validator=${String(Boolean(o.is_chain_validator))}`,
        ],
        inference: "Public plaintext RPC/REST exposes validator nodes to direct query DoS, traffic inspection, and MITM.",
        unknowns: ["Whether upstream firewalling or IBC-Go migration currently blocks containment rollout."],
        reproduction_state: "not-attempted",
        remediation: "Move validator behind sentry nodes and a private-network (6PN) read-only allowlisted HTTPS RPC gateway.",
        target_surface: `origin:${o.id}`,
        privacy_tier: "shareable-redacted",
      });
    }
  }

  // 5. Sensitive-path fence probe observations (e.g. /.git/HEAD, /.env, %2e%2e)
  for (const probe of snapshot.sensitive_path_probes ?? []) {
    if (probe.status >= 200 && probe.status < 400) {
      push({
        ring: "R3-edge-dns-bypass",
        check_id: "edge-sensitive-path-exposed",
        clear_standard_principle: 2,
        confidence: "high",
        summary: `Sensitive path probe ${probe.hostname}${probe.path} returned HTTP ${probe.status}`,
        observed_evidence: [
          `probe host=${probe.hostname} path=${probe.path} status=${probe.status} cf_cache=${probe.cache_status ?? "unknown"}`,
        ],
        inference: "A 2xx/3xx response on /.git*, /.env*, or traversal aliases indicates sensitive-path fence failure or SPA fallback masking.",
        unknowns: ["Whether response body contains real metadata or an HTML SPA fallback."],
        reproduction_state: "reproduced-owned-edge",
        remediation: "Enforce route-complete /* sensitive-path-worker denial with non-cacheable 404 and purge edge cache.",
        target_surface: `https://${probe.hostname}${probe.path}`,
        privacy_tier: "shareable-redacted",
      });
    }
  }

  const countsByCheck: Record<string, number> = {};
  for (const f of findings) {
    countsByCheck[f.check_id] = (countsByCheck[f.check_id] ?? 0) + 1;
  }

  return {
    snapshot_id: snapshot.snapshot_id,
    observed_at: snapshot.observed_at,
    findings,
    counts_by_check: countsByCheck,
  };
}
