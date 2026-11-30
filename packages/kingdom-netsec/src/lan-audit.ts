/**
 * Privacy-minimized Device & Local LAN Baseline Diff Analyzer.
 *
 * Consumes `baseline.tsv`-shaped LAN inventories and `lab-watch`-shaped host posture
 * snapshots completely offline (zero sockets, zero shell calls, zero Betfair state reads).
 *
 * Privacy invariant:
 * - Local findings (`privacy_tier: "local-private"`) keep operator-useful identifiers
 *   for mode-0600 local review ONLY.
 * - `redactFindingForSharing()` strips raw MACs, RFC1918/ULA IPs, hostnames, and
 *   personal names before any finding enters Collab, `#sentinel-watch`, or shared logs.
 */
import {
  FINDING_DOCUMENT_TYPE,
  validateWhitehackFinding,
  type WhitehackFindingV1,
} from "./records.ts";

export type LanZoneTier =
  | "gateway"
  | "trading-vault"
  | "kingdom-compute"
  | "household"
  | "iot-energy"
  | "unmatched";

export interface LanDeviceEntry {
  readonly ip_suffix: string;
  readonly mac: string;
  readonly name: string;
  readonly identified_as: string;
  readonly status_note: string;
  readonly zone_tier: LanZoneTier;
  readonly open_ports?: readonly number[];
}

export interface RouterPosture {
  readonly subnet_cidr: string;
  readonly upnp_enabled: boolean;
  readonly wps_enabled: boolean;
  readonly wifi_security: "open" | "wep" | "wpa2-psk" | "wpa2-wpa3" | "wpa3-sae";
  readonly pmf_required: boolean;
  readonly vlan_or_guest_segmented: boolean;
  readonly dhcp_reserved_for_ssh_peers: boolean;
  readonly ap_country_code?: string;
}

export interface HostPostureSnapshot {
  readonly host_label: string;
  readonly role: "trading-vault" | "kingdom-compute" | "workstation";
  readonly os_security_updates_pending: boolean;
  readonly firewall_enabled: boolean;
  readonly stealth_mode_enabled: boolean;
  readonly filevault_enabled: boolean;
  readonly immediate_screen_lock: boolean;
  readonly sshd_password_auth_allowed: boolean;
  readonly sshd_forwarding_allowed: boolean;
  readonly sshd_ipv6_wildcard: boolean;
  readonly sshd_has_tcc_ui_grants: boolean;
  readonly airdrop_everyone: boolean;
  readonly non_loopback_listeners: readonly {
    readonly process: string;
    readonly port: number;
    readonly is_apple_signed: boolean;
  }[];
  readonly lab_watch_installed: boolean;
}

export interface LanAndHostSnapshot {
  readonly snapshot_id: string;
  readonly observed_at: string;
  readonly router: RouterPosture;
  readonly devices: readonly LanDeviceEntry[];
  readonly hosts: readonly HostPostureSnapshot[];
}

const RISKY_LAN_PORTS: Readonly<Record<number, string>> = {
  11434: "unauthenticated Ollama LLM inference API",
  8888: "embedded HTTP/GoAhead admin or JSON API",
  18789: "agent gateway port (OpenClaw)",
  5555: "Android Debug Bridge (ADB) over TCP",
  23: "plaintext Telnet",
  2375: "unauthenticated Docker daemon",
};

const EXPECTED_APPLE_LISTENER_PORTS = new Set([22, 54394, 54395, 5353]);

/**
 * Parses a tab-separated LAN baseline file (same 5-column shape as
 * `lan-audit-2026-11-27/baseline.tsv`: ip, mac, name, identified_as, status_*).
 */
export function parseLanBaselineTsv(tsvText: string): LanDeviceEntry[] {
  const lines = tsvText
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  if (lines.length <= 1) return [];

  const entries: LanDeviceEntry[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i]!.split("\t");
    if (cols.length < 5) continue;
    const ip_suffix = cols[0]!.trim();
    const mac = cols[1]!.trim();
    const name = cols[2]!.trim();
    const identified_as = cols[3]!.trim();
    const status_note = cols[4]!.trim();

    const lower = `${name} ${identified_as} ${status_note}`.toLowerCase();
    const ports: number[] = [];
    for (const m of lower.matchAll(/:(\d{2,5})\b/gu)) {
      const p = Number(m[1]);
      if (p >= 1 && p <= 65535 && !ports.includes(p)) ports.push(p);
    }
    const parenPorts = /\((\d{2,5}(?:,\s*\d{2,5})+)\)/u.exec(identified_as);
    if (parenPorts) {
      for (const tok of parenPorts[1]!.split(",")) {
        const p = Number(tok.trim());
        if (p >= 1 && p <= 65535 && !ports.includes(p)) ports.push(p);
      }
    }

    let zone_tier: LanZoneTier = "household";
    if (ip_suffix === ".1" || lower.includes("router")) {
      zone_tier = "gateway";
    } else if (lower.includes("this lab mac") || lower.includes("lab mac")) {
      zone_tier = "trading-vault";
    } else if (lower.includes("unmatched") && !lower.includes("likely household") && !lower.includes("asleep")) {
      zone_tier = "unmatched";
    } else if (
      lower.includes("kingdom-alpha") ||
      lower.includes("mac studio") ||
      lower.includes("macbook air") ||
      lower.includes("mac mini")
    ) {
      zone_tier = "kingdom-compute";
    } else if (
      lower.includes("camera") ||
      lower.includes("thread") ||
      lower.includes("matter") ||
      lower.includes("powerwall") ||
      lower.includes("bridge") ||
      lower.includes("fn-link")
    ) {
      zone_tier = "iot-energy";
    }

    entries.push({
      ip_suffix,
      mac,
      name,
      identified_as,
      status_note,
      zone_tier,
      open_ports: ports,
    });
  }
  return entries;
}

export interface LanAuditSummary {
  readonly snapshot_id: string;
  readonly observed_at: string;
  readonly findings: readonly WhitehackFindingV1[];
  readonly drift_added_macs: readonly string[];
  readonly drift_removed_macs: readonly string[];
  readonly counts_by_check: Readonly<Record<string, number>>;
}

export function auditLanAndHostPosture(
  snapshot: LanAndHostSnapshot,
  runId: string,
  previousBaseline?: readonly LanDeviceEntry[],
): LanAuditSummary {
  const findings: WhitehackFindingV1[] = [];
  let seq = 0;
  const push = (f: Omit<WhitehackFindingV1, "document_type" | "finding_id" | "run_id">) => {
    seq += 1;
    findings.push(
      validateWhitehackFinding({
        document_type: FINDING_DOCUMENT_TYPE,
        finding_id: `${runId}-lan-${String(seq).padStart(3, "0")}`,
        run_id: runId,
        ...f,
      }),
    );
  };

  // 1. Router hygiene & flat-LAN segmentation
  const r = snapshot.router;
  if (r.upnp_enabled || r.wps_enabled) {
    push({
      ring: "R1-lan-device",
      check_id: "lan-router-upnp-or-wps-enabled",
      clear_standard_principle: 2,
      confidence: "high",
      summary: "Router has UPnP and/or WPS enabled",
      observed_evidence: [`upnp_enabled=${String(r.upnp_enabled)} wps_enabled=${String(r.wps_enabled)}`],
      inference: "UPnP lets any LAN IoT device open inbound WAN port forwards; WPS weakens Wi-Fi onboarding security.",
      unknowns: ["Whether any household device currently relies on automatic UPnP mappings."],
      reproduction_state: "not-attempted",
      remediation: "Disable WPS and UPnP in router settings (owner action per Rule 5).",
      target_surface: "lan:gateway-router",
      privacy_tier: "local-private",
    });
  }
  if (r.wifi_security === "open" || r.wifi_security === "wep" || r.wifi_security === "wpa2-psk" || !r.pmf_required) {
    push({
      ring: "R1-lan-device",
      check_id: "lan-wifi-wpa2-no-pmf",
      clear_standard_principle: 1,
      confidence: "medium-high",
      summary: `Wi-Fi runs ${r.wifi_security} with PMF required=${String(r.pmf_required)}`,
      observed_evidence: [`wifi_security=${r.wifi_security} pmf_required=${String(r.pmf_required)}`],
      inference: "WPA2-PSK without PMF permits offline handshake capture and unauthenticated deauth/evil-twin attacks.",
      unknowns: ["Whether legacy IoT devices prevent enabling WPA2/WPA3 mixed mode on the main SSID."],
      reproduction_state: "not-attempted",
      remediation: "Move IoT to an isolated 2.4GHz Guest SSID and enable WPA2/WPA3 + PMF on the primary SSID (Rule 5).",
      target_surface: "lan:wifi-ap",
      privacy_tier: "local-private",
    });
  }

  const hasTradingHost = snapshot.devices.some((d) => d.zone_tier === "trading-vault");
  const hasIoTOrUnmatched = snapshot.devices.some(
    (d) => d.zone_tier === "iot-energy" || d.zone_tier === "unmatched",
  );
  if (!r.vlan_or_guest_segmented && hasTradingHost && hasIoTOrUnmatched) {
    push({
      ring: "R1-lan-device",
      check_id: "lan-flat-segmentation-violation",
      clear_standard_principle: 2,
      confidence: "high",
      summary: "Live trading/vault host shares a flat L2 subnet with IoT and unmatched devices",
      observed_evidence: [
        `vlan_or_guest_segmented=false devices_total=${snapshot.devices.length}`,
      ],
      inference: "A compromised IoT camera or unknown module on the same broadcast domain can probe SSH, mDNS, ARP, and LAN APIs directly.",
      unknowns: ["Whether the router supports isolated Guest SSIDs with Intranet Access disabled."],
      reproduction_state: "not-attempted",
      remediation: "Isolate IoT/cameras/household devices onto separate Guest/VLAN SSIDs with Intranet Access OFF (Rule 5).",
      target_surface: "lan:flat-broadcast-domain",
      privacy_tier: "local-private",
    });
  }
  if (!r.dhcp_reserved_for_ssh_peers) {
    push({
      ring: "R1-lan-device",
      check_id: "lan-dhcp-unpinned-ssh",
      clear_standard_principle: 3,
      confidence: "medium-high",
      summary: "SSH peer IPs are not pinned via static DHCP reservations",
      observed_evidence: ["dhcp_reserved_for_ssh_peers=false"],
      inference: "Without static DHCP reservations, sshd AllowUsers must permit the whole /24 subnet instead of one peer IP.",
      unknowns: ["Whether Air uses private Wi-Fi address rotation on the home SSID."],
      reproduction_state: "not-attempted",
      remediation: "Pin DHCP leases for Lab and Air on the router, then narrow AllowUsers to the exact Air IP (Rule 5).",
      target_surface: "lan:dhcp-policy",
      privacy_tier: "local-private",
    });
  }

  // 2. Per-device unmatched hosts & risky LAN-open ports
  for (const dev of snapshot.devices) {
    if (dev.zone_tier === "unmatched") {
      push({
        ring: "R1-lan-device",
        check_id: "lan-unmatched-device",
        clear_standard_principle: 5,
        confidence: "high",
        summary: `Unmatched device on LAN (${dev.ip_suffix}: ${dev.identified_as})`,
        observed_evidence: [
          `ip_suffix=${dev.ip_suffix} ports=[${(dev.open_ports ?? []).join(",")}] status=${dev.status_note}`,
        ],
        inference: "An unattributed device on the flat LAN represents an unknown trust surface.",
        unknowns: ["Physical owner and firmware provenance of this hardware."],
        reproduction_state: "not-attempted",
        remediation: "Identify in router client list; quarantine MAC or move to isolated IoT Guest network.",
        target_surface: `lan:device:${dev.ip_suffix}`,
        privacy_tier: "local-private",
      });
    }
    for (const port of dev.open_ports ?? []) {
      const riskDesc = RISKY_LAN_PORTS[port];
      if (riskDesc) {
        push({
          ring: "R1-lan-device",
          check_id: "lan-open-inference-or-admin-port",
          clear_standard_principle: 2,
          confidence: "high",
          summary: `LAN device ${dev.ip_suffix} exposes port :${port} (${riskDesc})`,
          observed_evidence: [`ip_suffix=${dev.ip_suffix} tier=${dev.zone_tier} open_port=${port}`],
          inference: `Any peer on the flat LAN can reach ${riskDesc} without boundary isolation.`,
          unknowns: ["Whether host firewall filters this port for specific peers."],
          reproduction_state: "not-attempted",
          remediation: `Bind service on :${port} to 127.0.0.1 (or tunnel over key-authenticated SSH) and verify with netstat.`,
          target_surface: `lan:device:${dev.ip_suffix}:${port}`,
          privacy_tier: "local-private",
        });
      }
    }
  }

  // 3. Baseline drift detection (new/removed MACs)
  const driftAdded: string[] = [];
  const driftRemoved: string[] = [];
  if (previousBaseline) {
    const prevMacs = new Set(previousBaseline.map((d) => d.mac.toLowerCase()).filter((m) => m !== "-" && m.includes(":")));
    const curMacs = new Set(snapshot.devices.map((d) => d.mac.toLowerCase()).filter((m) => m !== "-" && m.includes(":")));
    for (const m of curMacs) {
      if (!prevMacs.has(m)) driftAdded.push(m);
    }
    for (const m of prevMacs) {
      if (!curMacs.has(m)) driftRemoved.push(m);
    }
    if (driftAdded.length > 0) {
      push({
        ring: "R1-lan-device",
        check_id: "lan-baseline-new-device-drift",
        clear_standard_principle: 4,
        confidence: "high",
        summary: `${driftAdded.length} new device MAC(s) observed outside approved LAN baseline`,
        observed_evidence: [`added_mac_count=${driftAdded.length} removed_mac_count=${driftRemoved.length}`],
        inference: "A new L2 address joined the LAN since the last approved baseline.",
        unknowns: ["Whether this is an Apple private-MAC rotation of an existing household phone or a rogue device."],
        reproduction_state: "not-attempted",
        remediation: "Verify new client in router table before accepting into baseline.tsv.",
        target_surface: "lan:baseline-diff",
        privacy_tier: "local-private",
      });
    }
  }

  // 4. Host OS, SSH, Firewall, TCC, and Watcher Posture
  for (const h of snapshot.hosts) {
    if (!h.firewall_enabled || !h.stealth_mode_enabled) {
      push({
        ring: "R2-host-containment",
        check_id: "host-firewall-disabled",
        clear_standard_principle: 2,
        confidence: "high",
        summary: `Host ${h.host_label} (${h.role}) has Application Firewall or stealth mode disabled`,
        observed_evidence: [
          `firewall_enabled=${String(h.firewall_enabled)} stealth_mode_enabled=${String(h.stealth_mode_enabled)}`,
        ],
        inference: "Without host firewalling, any newly bound non-loopback listener is immediately reachable on the LAN.",
        unknowns: ["Whether pf rules provide separate packet filtering."],
        reproduction_state: "not-attempted",
        remediation: "Apply staged apply-sshd-firewall.sh at the Mac keyboard when no trading session is armed.",
        target_surface: `host:${h.role}`,
        privacy_tier: "local-private",
      });
    }
    if (h.sshd_password_auth_allowed || h.sshd_forwarding_allowed || h.sshd_ipv6_wildcard || h.sshd_has_tcc_ui_grants) {
      push({
        ring: "R2-host-containment",
        check_id: "host-sshd-hardening-gap",
        clear_standard_principle: 2,
        confidence: "high",
        summary: `Host ${h.host_label} SSH posture leaves default auth/forwarding/IPv6 or UI TCC grants open`,
        observed_evidence: [
          `password_auth=${String(h.sshd_password_auth_allowed)} forwarding=${String(h.sshd_forwarding_allowed)} ipv6_wildcard=${String(h.sshd_ipv6_wildcard)} tcc_ui_grants=${String(h.sshd_has_tcc_ui_grants)}`,
        ],
        inference: "UI Accessibility/Automation grants on sshd-keygen-wrapper let an SSH peer drive local terminals (breaking keyboard-only consent); default sshd settings permit password/tunnel paths.",
        unknowns: ["Whether any legacy workflow still expects SSH Automation."],
        reproduction_state: "not-attempted",
        remediation: "Install 000-lab-hardening.conf and revoke sshd-keygen-wrapper Accessibility, Automation, and Remote Full Disk Access in System Settings.",
        target_surface: `host:${h.role}:sshd`,
        privacy_tier: "local-private",
      });
    }
    if (!h.filevault_enabled || !h.immediate_screen_lock || h.os_security_updates_pending) {
      push({
        ring: "R2-host-containment",
        check_id: "host-os-physical-hygiene-gap",
        clear_standard_principle: 2,
        confidence: "medium-high",
        summary: `Host ${h.host_label} has FileVault, screen lock, or OS security updates pending`,
        observed_evidence: [
          `filevault=${String(h.filevault_enabled)} immediate_lock=${String(h.immediate_screen_lock)} updates_pending=${String(h.os_security_updates_pending)}`,
        ],
        inference: "Physical desk access or unpatched OS vulnerabilities undermine key/consent isolation.",
        unknowns: ["Current armed trading window availability for restart."],
        reproduction_state: "not-attempted",
        remediation: "Enable FileVault + immediate screen lock and install pending security updates when idle.",
        target_surface: `host:${h.role}:os`,
        privacy_tier: "local-private",
      });
    }
    if (!h.lab_watch_installed) {
      push({
        ring: "R2-host-containment",
        check_id: "host-sentinel-watcher-not-installed",
        clear_standard_principle: 4,
        confidence: "medium-high",
        summary: `Host ${h.host_label} does not yet have periodic integrity sentinel (lab-watch) installed`,
        observed_evidence: ["lab_watch_installed=false"],
        inference: "Without continuous baseline diffing, new persistence items, event taps, routes, or listeners go unnoticed.",
        unknowns: ["Whether an external kernel-backed monitor (BlockBlock/LuLu) is installed."],
        reproduction_state: "not-attempted",
        remediation: "Verify reviewed hashes and run lab-watch install.sh at the terminal.",
        target_surface: `host:${h.role}:sentinel`,
        privacy_tier: "local-private",
      });
    }
    if (h.airdrop_everyone) {
      push({
        ring: "R1-lan-device",
        check_id: "host-airdrop-everyone",
        clear_standard_principle: 2,
        confidence: "heuristic",
        summary: `Host ${h.host_label} exposes AirDrop (awdl0) to Everyone`,
        observed_evidence: ["airdrop_everyone=true"],
        inference: "Peer-to-peer AWDL discovery open to Everyone widens local RF/proximity attack surface.",
        unknowns: ["Whether AirDrop is actively used on this host."],
        reproduction_state: "not-attempted",
        remediation: "Set AirDrop to Contacts Only or Receiving Off.",
        target_surface: `host:${h.role}:awdl0`,
        privacy_tier: "local-private",
      });
    }
    for (const l of h.non_loopback_listeners) {
      if (!l.is_apple_signed || !EXPECTED_APPLE_LISTENER_PORTS.has(l.port)) {
        push({
          ring: "R2-host-containment",
          check_id: "host-unexpected-wildcard-listener",
          clear_standard_principle: 2,
          confidence: l.is_apple_signed ? "heuristic" : "high",
          summary: `Non-loopback listener on ${h.host_label}: ${l.process} :${l.port}`,
          observed_evidence: [
            `process=${l.process} port=${l.port} apple_signed=${String(l.is_apple_signed)}`,
          ],
          inference: "A non-loopback listener widens inbound attack surface across the LAN.",
          unknowns: ["Whether this listener is intentionally exposed to trusted LAN peers."],
          reproduction_state: "not-attempted",
          remediation: "Bind local services strictly to 127.0.0.1 or Unix sockets.",
          target_surface: `host:${h.role}:tcp:${l.port}`,
          privacy_tier: "local-private",
        });
      }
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
    drift_added_macs: driftAdded,
    drift_removed_macs: driftRemoved,
    counts_by_check: countsByCheck,
  };
}

const MAC_RE = /\b(?:[0-9a-f]{2}:){5}[0-9a-f]{2}\b/giu;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?\b/gu;
const DOT_SUFFIX_RE = /(?:^|[\s(:=])(\.\d{1,3})(?=$|[\s):,;/])/gu;
const ULA_V6_RE = /\bf[cd][0-9a-f]{2}:[0-9a-f:]+(?:\/\d{1,3})?\b/giu;
const HOST_PREFIX_RE = /\bHost\s+([^\s(:]+)\b/gu;
const LISTENER_HOST_RE = /\bNon-loopback listener on\s+([^\s:]+):/gu;
const HOME_DIR_RE = /\/Users\/[^/\s:;]+/gu;

function scrubPrivateLanText(text: string): string {
  return text
    .replace(MAC_RE, "<redacted-mac>")
    .replace(IPV4_RE, (ip) => (ip === "127.0.0.1" ? ip : "<redacted-ip>"))
    .replace(ULA_V6_RE, "<redacted-ula>")
    .replace(DOT_SUFFIX_RE, (m, suffix: string) => m.replace(suffix, "<redacted-host>"))
    .replace(HOST_PREFIX_RE, "Host <redacted-host>")
    .replace(LISTENER_HOST_RE, "Non-loopback listener on <redacted-host>:")
    .replace(HOME_DIR_RE, "~");
}

/**
 * Strips raw MACs, private IPs, host suffixes, and local device names so a finding
 * can safely be referenced in Collab reports or `#sentinel-watch` read-only streams.
 */
export function redactFindingForSharing(finding: WhitehackFindingV1): WhitehackFindingV1 {
  const valid = validateWhitehackFinding(finding);
  if (valid.privacy_tier === "shareable-redacted") {
    return valid;
  }
  const scrubbedSurface = valid.target_surface.startsWith("lan:device:")
    ? "lan:device:<redacted>"
    : scrubPrivateLanText(valid.target_surface);
  return validateWhitehackFinding({
    ...valid,
    summary: scrubPrivateLanText(valid.summary),
    observed_evidence: valid.observed_evidence.map(scrubPrivateLanText),
    inference: scrubPrivateLanText(valid.inference),
    unknowns: valid.unknowns.map(scrubPrivateLanText),
    remediation: scrubPrivateLanText(valid.remediation),
    target_surface: scrubbedSurface,
    privacy_tier: "shareable-redacted",
  });
}
