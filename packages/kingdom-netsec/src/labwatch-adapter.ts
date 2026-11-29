/**
 * Offline `lab-watch` (version 2) snapshot & baseline-diff adapter for
 * `@agenttool/kingdom-netsec`.
 *
 * Pure offline analyzer: consumes `lab-watch` JSON snapshots (`{ version: 2, taken_at, items }`),
 * an optional baseline `lab-watch` snapshot for pure diffing, an optional LAN `baseline.tsv`,
 * and an optional `RouterPosture`. Zero shell calls, zero filesystem mutations, zero sockets.
 *
 * Privacy invariant:
 * - Local findings carry `privacy_tier: "local-private"` for operator review.
 * - Home directory prefixes (`/Users/<name>/`) are scrubbed from emitted findings, and
 *   passing findings through `redactFindingForSharing()` removes all MACs, private IPs,
 *   host labels, and home paths before sharing to Collab or `#sentinel-watch`.
 */
import {
  assertPlainObject,
  assertSafeText,
  ValidationError,
} from "./canonical.ts";
import { normalizeUtcIso } from "./cf-adapter.ts";
import {
  auditLanAndHostPosture,
  parseLanBaselineTsv,
  type HostPostureSnapshot,
  type LanAndHostSnapshot,
  type LanAuditSummary,
  type LanDeviceEntry,
  type RouterPosture,
} from "./lan-audit.ts";
import {
  FINDING_DOCUMENT_TYPE,
  validateWhitehackFinding,
  type WhitehackFindingV1,
} from "./records.ts";

export type LabWatchSeverity = "HIGH" | "MEDIUM" | "LOW";

export interface LabWatchItemV2 {
  readonly key: string;
  readonly category: string;
  readonly severity: LabWatchSeverity;
  readonly value: string;
  readonly probe?: string;
  readonly detail?: string;
}

export interface LabWatchSnapshotV2 {
  readonly version: 2;
  readonly taken_at: string;
  readonly items: Readonly<Record<string, LabWatchItemV2>>;
  readonly probe_ms?: Readonly<Record<string, number>>;
}

export interface LabWatchDiffEntry {
  readonly key: string;
  readonly kind: "new" | "changed" | "removed";
  readonly category: string;
  readonly severity: LabWatchSeverity;
  readonly baseline: string | null;
  readonly now: string | null;
  readonly probe: string;
}

export interface LabWatchAdapterInput {
  readonly snapshot: LabWatchSnapshotV2;
  readonly baselineSnapshot?: LabWatchSnapshotV2;
  readonly hostLabel?: string;
  readonly hostRole?: HostPostureSnapshot["role"];
  readonly router?: RouterPosture;
  readonly lanBaselineTsv?: string;
  readonly previousLanBaselineTsv?: string;
  readonly sshdHardeningHints?: {
    readonly password_auth_allowed?: boolean;
    readonly forwarding_allowed?: boolean;
    readonly ipv6_wildcard?: boolean;
    readonly has_tcc_ui_grants?: boolean;
    readonly os_security_updates_pending?: boolean;
    readonly airdrop_everyone?: boolean;
  };
  readonly snapshotId?: string;
}

export interface AdaptedLabWatchState {
  readonly lan_snapshot: LanAndHostSnapshot;
  readonly previous_lan_devices?: readonly LanDeviceEntry[];
  readonly diffs: readonly LabWatchDiffEntry[];
  readonly extra_findings: readonly WhitehackFindingV1[];
}

export interface LabWatchAuditSummary extends LanAuditSummary {
  readonly labwatch_diffs: readonly LabWatchDiffEntry[];
  readonly labwatch_item_count: number;
  readonly labwatch_probe_errors: number;
}

const SEV_RANK: Readonly<Record<LabWatchSeverity, number>> = {
  HIGH: 3,
  MEDIUM: 2,
  LOW: 1,
};

const TRANSIENT_PREFIXES = ["listen:", "tap:", "remote:proc:"];
const HOME_DIR_RE = /\/Users\/[^/\s:;]+/gu;

const DEFAULT_ROUTER_POSTURE: RouterPosture = {
  subnet_cidr: "10.0.0.0/24",
  upnp_enabled: false,
  wps_enabled: false,
  wifi_security: "wpa3-sae",
  pmf_required: true,
  vlan_or_guest_segmented: true,
  dhcp_reserved_for_ssh_peers: true,
};

function scrubUserPath(text: string): string {
  return text.replace(HOME_DIR_RE, "~");
}

function isErrorValue(val: string): boolean {
  const lower = val.trim().toLowerCase();
  return lower.startsWith("error:") || lower.startsWith("refused:");
}

export function validateLabWatchSnapshot(raw: unknown): LabWatchSnapshotV2 {
  const obj = assertPlainObject(raw, "labWatchSnapshot");
  if (obj.version !== 2) {
    throw new ValidationError("invalid_version", "labWatchSnapshot.version must be 2");
  }
  normalizeUtcIso(obj.taken_at, "labWatchSnapshot.taken_at");
  const itemsObj = assertPlainObject(obj.items, "labWatchSnapshot.items");
  const validatedItems: Record<string, LabWatchItemV2> = {};

  for (const [k, rawItem] of Object.entries(itemsObj)) {
    const it = assertPlainObject(rawItem, `items.${k}`);
    const key = assertSafeText(it.key ?? k, `items.${k}.key`, { maxBytes: 512 });
    const category = assertSafeText(it.category, `items.${k}.category`, { maxBytes: 64 });
    const sev = it.severity;
    if (sev !== "HIGH" && sev !== "MEDIUM" && sev !== "LOW") {
      throw new ValidationError("invalid_severity", `items.${k}.severity must be HIGH, MEDIUM, or LOW`);
    }
    const value = typeof it.value === "string"
      ? assertSafeText(it.value, `items.${k}.value`, { allowEmpty: true, maxBytes: 4096 })
      : String(it.value ?? "");
    const probe = typeof it.probe === "string"
      ? assertSafeText(it.probe, `items.${k}.probe`, { maxBytes: 256 })
      : undefined;
    const detail = typeof it.detail === "string"
      ? assertSafeText(it.detail, `items.${k}.detail`, { allowEmpty: true, maxBytes: 1024 })
      : undefined;

    validatedItems[k] = {
      key,
      category,
      severity: sev,
      value,
      ...(probe !== undefined ? { probe } : {}),
      ...(detail !== undefined ? { detail } : {}),
    };
  }

  return {
    version: 2,
    taken_at: normalizeUtcIso(obj.taken_at, "labWatchSnapshot.taken_at"),
    items: validatedItems,
  };
}

/**
 * Pure TypeScript mirror of `lab-watch`'s `diff_snapshots(base_items, cur_items)`.
 */
export function diffLabWatchSnapshots(
  baseline: LabWatchSnapshotV2,
  current: LabWatchSnapshotV2,
): readonly LabWatchDiffEntry[] {
  const baseItems = baseline.items;
  const curItems = current.items;

  const erroredNow = new Set<string>();
  for (const [k, it] of Object.entries(curItems)) {
    if (k.startsWith("probe-error:") && it.probe) {
      erroredNow.add(it.probe);
    }
  }

  const allKeys = [...new Set([...Object.keys(baseItems), ...Object.keys(curItems)])].sort();
  const diffs: LabWatchDiffEntry[] = [];

  for (const key of allKeys) {
    const b = baseItems[key];
    const c = curItems[key];

    if (b !== undefined && c !== undefined) {
      if (b.value === c.value) continue;
      if (isErrorValue(b.value) && isErrorValue(c.value)) continue;
      diffs.push({
        key,
        kind: "changed",
        category: c.category,
        severity: c.severity,
        baseline: b.value,
        now: c.value,
        probe: c.probe ?? "?",
      });
    } else if (c !== undefined) {
      diffs.push({
        key,
        kind: "new",
        category: c.category,
        severity: c.severity,
        baseline: null,
        now: c.value,
        probe: c.probe ?? "?",
      });
    } else if (b !== undefined) {
      if (b.probe && erroredNow.has(b.probe)) continue;
      let sev: LabWatchSeverity = b.severity;
      if (TRANSIENT_PREFIXES.some((p) => key.startsWith(p))) {
        sev = "LOW";
      }
      diffs.push({
        key,
        kind: "removed",
        category: b.category,
        severity: sev,
        baseline: b.value,
        now: null,
        probe: b.probe ?? "?",
      });
    }
  }

  diffs.sort((a, b) => {
    const rankDiff = SEV_RANK[b.severity] - SEV_RANK[a.severity];
    if (rankDiff !== 0) return rankDiff;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });

  return diffs;
}

function parseListenerItem(
  key: string,
  value: string,
): { process: string; port: number; is_apple_signed: boolean } | null {
  // Format: listen:<name>:<family>:<port> or listen:<name>:<family> (dynamic Apple daemon)
  const parts = key.split(":");
  if (parts.length < 3 || parts[0] !== "listen") return null;
  const proc = parts[1] ?? "unknown";
  const portRaw = parts.length >= 4 ? parts[3] : undefined;
  const port = portRaw && /^\d{1,5}$/u.test(portRaw) ? Number(portRaw) : 0;
  if (port < 1 || port > 65535) return null;

  const lowerVal = value.toLowerCase();
  const isApple =
    lowerVal.startsWith("apple ") && !lowerVal.includes("owner unknown") && !lowerVal.includes("third-party");
  return { process: proc, port, is_apple_signed: isApple };
}

function isEnabledText(val: string | undefined, enabledToken: RegExp, disabledToken: RegExp): boolean | null {
  if (!val) return null;
  if (disabledToken.test(val)) return false;
  if (enabledToken.test(val)) return true;
  return null;
}

/**
 * Adapts a real `lab-watch` v2 snapshot (+ optional baseline snapshot & LAN baseline.tsv)
 * into a `LanAndHostSnapshot` plus host-level `whitehack-finding/v1` findings covering
 * SIP, Gatekeeper, proxies, custom trust roots, third-party keystroke event taps, kexts,
 * MDM/profiles, remote daemons, malformed SSH keys, probe errors, and HIGH/MEDIUM baseline drift.
 */
export function adaptLabWatchSnapshot(
  input: LabWatchAdapterInput,
  runId = "labwatch",
): AdaptedLabWatchState {
  const cur = validateLabWatchSnapshot(input.snapshot);
  const base = input.baselineSnapshot ? validateLabWatchSnapshot(input.baselineSnapshot) : undefined;
  const hostLabel = assertSafeText(input.hostLabel ?? "lab-host", "hostLabel", { maxBytes: 64 });
  const hostRole = input.hostRole ?? "trading-vault";
  const hints = input.sshdHardeningHints ?? {};

  const items = cur.items;
  const extraFindings: WhitehackFindingV1[] = [];
  let seq = 0;
  const pushExtra = (f: Omit<WhitehackFindingV1, "document_type" | "finding_id" | "run_id">) => {
    seq += 1;
    extraFindings.push(
      validateWhitehackFinding({
        document_type: FINDING_DOCUMENT_TYPE,
        finding_id: `${runId}-lw-${String(seq).padStart(3, "0")}`,
        run_id: runId,
        ...f,
      }),
    );
  };

  // 1. Derive core HostPostureSnapshot fields from `posture:*`, `listen:*`, `self:*`
  const fw = isEnabledText(
    items["posture:firewall"]?.value,
    /enabled|state\s*=\s*[12]/iu,
    /disabled|state\s*=\s*0/iu,
  );
  const stealth = isEnabledText(
    items["posture:stealth"]?.value,
    /stealth mode (?:is )?enabled|state\s*=\s*1/iu,
    /disabled|state\s*=\s*0/iu,
  );
  const fv = isEnabledText(
    items["posture:filevault"]?.value,
    /filevault is on/iu,
    /filevault is off/iu,
  );
  const screenLockVal = items["posture:screenlock"]?.value ?? "";
  const immediateLock = /immediate/iu.test(screenLockVal);

  const nonLoopbackListeners: Array<{ process: string; port: number; is_apple_signed: boolean }> = [];
  let ipv6SshWildcard = hints.ipv6_wildcard ?? false;

  for (const [key, item] of Object.entries(items)) {
    if (key.startsWith("listen:")) {
      const parsed = parseListenerItem(key, item.value);
      if (parsed) {
        nonLoopbackListeners.push(parsed);
        if (parsed.port === 22 && key.includes(":tcp6:")) {
          ipv6SshWildcard = true;
        }
      }
      if (item.value.toLowerCase().includes("launchd-held socket, owner unknown")) {
        pushExtra({
          ring: "R2-host-containment",
          check_id: "host-launchd-unknown-socket",
          clear_standard_principle: 4,
          confidence: "high",
          summary: `Host ${hostLabel} has launchd-held non-loopback socket with unknown owner (${key})`,
          observed_evidence: [`key=${key} value=${scrubUserPath(item.value)}`],
          inference: "An unattributed launchd socket can expose an unexpected daemon across the LAN.",
          unknowns: ["Which LaunchDaemon/LaunchAgent plist owns this Sockets entry."],
          reproduction_state: "not-attempted",
          remediation: "Inspect /Library/LaunchDaemons and ~/Library/LaunchAgents for unexpected Sockets keys.",
          target_surface: `host:${hostRole}:launchd`,
          privacy_tier: "local-private",
        });
      }
    }
  }

  const selfBinVal = items["self:bin"]?.value ?? "";
  const selfPlistVal = items["self:plist"]?.value ?? "";
  const labWatchInstalled =
    selfBinVal.length > 0 &&
    !selfBinVal.toLowerCase().includes("missing") &&
    !selfPlistVal.toLowerCase().includes("missing");

  const hostPosture: HostPostureSnapshot = {
    host_label: hostLabel,
    role: hostRole,
    os_security_updates_pending: hints.os_security_updates_pending ?? false,
    firewall_enabled: fw ?? false,
    stealth_mode_enabled: stealth ?? false,
    filevault_enabled: fv ?? false,
    immediate_screen_lock: immediateLock,
    sshd_password_auth_allowed: hints.password_auth_allowed ?? false,
    sshd_forwarding_allowed: hints.forwarding_allowed ?? false,
    sshd_ipv6_wildcard: ipv6SshWildcard,
    sshd_has_tcc_ui_grants: hints.has_tcc_ui_grants ?? false,
    airdrop_everyone: hints.airdrop_everyone ?? false,
    non_loopback_listeners: nonLoopbackListeners,
    lab_watch_installed: labWatchInstalled,
  };

  // 2. Host-level macOS security & surveillance checks unique to `lab-watch`
  const sipVal = items["posture:sip"]?.value;
  if (sipVal && /disabled/iu.test(sipVal)) {
    pushExtra({
      ring: "R2-host-containment",
      check_id: "host-sip-disabled",
      clear_standard_principle: 2,
      confidence: "high",
      summary: `Host ${hostLabel} has System Integrity Protection (SIP) disabled`,
      observed_evidence: [`posture:sip=${sipVal}`],
      inference: "Disabling SIP removes kernel-enforced protection over system binaries and TCC databases.",
      unknowns: ["Whether SIP was intentionally weakened during recovery."],
      reproduction_state: "not-attempted",
      remediation: "Re-enable SIP in macOS Recovery (`csrutil enable`) at the machine's keyboard.",
      target_surface: `host:${hostRole}:sip`,
      privacy_tier: "local-private",
    });
  }

  const gkVal = items["posture:gatekeeper"]?.value;
  if (gkVal && /disabled/iu.test(gkVal)) {
    pushExtra({
      ring: "R2-host-containment",
      check_id: "host-gatekeeper-disabled",
      clear_standard_principle: 2,
      confidence: "high",
      summary: `Host ${hostLabel} has Gatekeeper assessments disabled`,
      observed_evidence: [`posture:gatekeeper=${gkVal}`],
      inference: "Disabling Gatekeeper allows unsigned downloaded apps to execute without notarization checks.",
      unknowns: ["Whether Gatekeeper was paused temporarily."],
      reproduction_state: "not-attempted",
      remediation: "Re-enable Gatekeeper (`spctl --master-enable`) at the keyboard.",
      target_surface: `host:${hostRole}:gatekeeper`,
      privacy_tier: "local-private",
    });
  }

  const proxyVal = items["proxy:system"]?.value;
  if (proxyVal && proxyVal.toLowerCase() !== "none") {
    pushExtra({
      ring: "R2-host-containment",
      check_id: "host-system-proxy-configured",
      clear_standard_principle: 1,
      confidence: "high",
      summary: `Host ${hostLabel} has a system HTTP/SOCKS/PAC proxy configured`,
      observed_evidence: [`proxy:system=${scrubUserPath(proxyVal)}`],
      inference: "Unexpected system proxies or WPAD/PAC entries can intercept or redirect outbound traffic.",
      unknowns: ["Whether this proxy was intentionally enabled by the owner."],
      reproduction_state: "not-attempted",
      remediation: "Verify network proxy settings in System Settings (owner action per Rule 5).",
      target_surface: `host:${hostRole}:proxy`,
      privacy_tier: "local-private",
    });
  }

  const vpnVal = items["vpn:services"]?.value;
  if (vpnVal && vpnVal.toLowerCase() !== "none" && !vpnVal.toLowerCase().includes("0 services")) {
    pushExtra({
      ring: "R2-host-containment",
      check_id: "host-vpn-service-present",
      clear_standard_principle: 2,
      confidence: "medium-high",
      summary: `Host ${hostLabel} lists a configured VPN/network-controller service`,
      observed_evidence: [`vpn:services=${scrubUserPath(vpnVal)}`],
      inference: "Lab Rule 5 prohibits unexpected VPNs or exit nodes on the live trading Mac.",
      unknowns: ["Whether the listed VPN service is disconnected or active."],
      reproduction_state: "not-attempted",
      remediation: "Confirm VPN service state with the owner before any live trading session.",
      target_surface: `host:${hostRole}:vpn`,
      privacy_tier: "local-private",
    });
  }

  for (const trustKey of ["trust:user", "trust:admin"] as const) {
    const tv = items[trustKey]?.value;
    if (tv && tv.toLowerCase() !== "no trust settings" && !isErrorValue(tv)) {
      pushExtra({
        ring: "R2-host-containment",
        check_id: "host-custom-trust-root",
        clear_standard_principle: 1,
        confidence: "high",
        summary: `Host ${hostLabel} has custom TLS trust settings (${trustKey})`,
        observed_evidence: [`${trustKey}=${scrubUserPath(tv)}`],
        inference: "Custom root CAs in user or admin trust stores allow silent TLS MITM interception.",
        unknowns: ["Whether every listed certificate is an explicitly approved local dev CA."],
        reproduction_state: "not-attempted",
        remediation: "Audit custom trust settings in Keychain Access and remove unapproved certificates.",
        target_surface: `host:${hostRole}:${trustKey}`,
        privacy_tier: "local-private",
      });
    }
  }

  for (const [key, item] of Object.entries(items)) {
    if (key.startsWith("tap:") && key.endsWith(":keys") && item.value.toLowerCase().includes("third-party")) {
      pushExtra({
        ring: "R2-host-containment",
        check_id: "host-third-party-keystroke-tap",
        clear_standard_principle: 2,
        confidence: "high",
        summary: `Host ${hostLabel} has a third-party keystroke CGEventTap active`,
        observed_evidence: [`key=${scrubUserPath(key)} value=${scrubUserPath(item.value)}`],
        inference: "Third-party keystroke event taps can observe passwords and keyboard-only consent words.",
        unknowns: ["Whether this tap belongs to an explicitly trusted input utility."],
        reproduction_state: "not-attempted",
        remediation: "Review Input Monitoring and Accessibility grants in System Settings immediately.",
        target_surface: `host:${hostRole}:event-tap`,
        privacy_tier: "local-private",
      });
    }

    if (key.startsWith("kext:")) {
      pushExtra({
        ring: "R2-host-containment",
        check_id: "host-third-party-kext",
        clear_standard_principle: 2,
        confidence: "high",
        summary: `Host ${hostLabel} has third-party kernel extension loaded (${key.slice(5)})`,
        observed_evidence: [`key=${key} value=${scrubUserPath(item.value)}`],
        inference: "Third-party kernel extensions run with full ring-0 privileges outside userland sandboxes.",
        unknowns: ["Whether this kext is required by known hardware."],
        reproduction_state: "not-attempted",
        remediation: "Verify vendor provenance and unload/uninstall unnecessary third-party kexts.",
        target_surface: `host:${hostRole}:kext`,
        privacy_tier: "local-private",
      });
    }

    if (key === "profiles:user" && item.value.toLowerCase() !== "none" && !isErrorValue(item.value)) {
      pushExtra({
        ring: "R2-host-containment",
        check_id: "host-config-profile-installed",
        clear_standard_principle: 2,
        confidence: "high",
        summary: `Host ${hostLabel} has macOS configuration profile(s) installed`,
        observed_evidence: [`profiles:user=${scrubUserPath(item.value)}`],
        inference: "Configuration profiles can silently inject certificates, VPNs, proxies, or TCC overrides.",
        unknowns: ["Who signed and installed the profile."],
        reproduction_state: "not-attempted",
        remediation: "Inspect installed profiles in System Settings > Device Management.",
        target_surface: `host:${hostRole}:profiles`,
        privacy_tier: "local-private",
      });
    }

    if (key.startsWith("remote:proc:") && item.value.toLowerCase() === "running") {
      pushExtra({
        ring: "R2-host-containment",
        check_id: "host-remote-daemon-running",
        clear_standard_principle: 2,
        confidence: "high",
        summary: `Host ${hostLabel} has remote access daemon running (${key.slice("remote:proc:".length)})`,
        observed_evidence: [`${key}=running`],
        inference: "Running Screen Sharing, ARD, SMB, or VNC daemons expose remote control/file surfaces on the LAN.",
        unknowns: ["Whether the daemon is intentionally enabled for a temporary session."],
        reproduction_state: "not-attempted",
        remediation: "Disable Screen Sharing, Remote Management, and File Sharing unless explicitly required.",
        target_surface: `host:${hostRole}:remote:${key.slice("remote:proc:".length)}`,
        privacy_tier: "local-private",
      });
    }

    if (key.startsWith("sshkey:") && key.includes(":malformed:")) {
      pushExtra({
        ring: "R2-host-containment",
        check_id: "host-ssh-authorized-keys-malformed",
        clear_standard_principle: 1,
        confidence: "high",
        summary: `Host ${hostLabel} has unparsed/malformed line in SSH authorized_keys`,
        observed_evidence: [`key=${key} value=${scrubUserPath(item.value)}`],
        inference: "Malformed authorized_keys lines can bypass automated key audits while sshd still parses options.",
        unknowns: ["Exact key material on the malformed line."],
        reproduction_state: "not-attempted",
        remediation: "Inspect ~/.ssh/authorized_keys at the Mac keyboard and remove unattributed lines.",
        target_surface: `host:${hostRole}:sshkeys`,
        privacy_tier: "local-private",
      });
    }

    if (key.startsWith("probe-error:")) {
      pushExtra({
        ring: "R2-host-containment",
        check_id: "host-labwatch-probe-error",
        clear_standard_principle: 6,
        confidence: "medium-high",
        summary: `Host ${hostLabel} lab-watch probe failed (${key.slice("probe-error:".length)})`,
        observed_evidence: [`${key}=${scrubUserPath(item.value)}`],
        inference: "A failing lab-watch probe leaves its monitored security surface unverified in this snapshot.",
        unknowns: ["Whether the failure is transient or indicates tampering/permission change."],
        reproduction_state: "not-attempted",
        remediation: "Run `lab-watch check` locally to verify whether the probe failure persists.",
        target_surface: `host:${hostRole}:probe:${key.slice("probe-error:".length)}`,
        privacy_tier: "local-private",
      });
    }
  }

  // 3. Baseline diff against previous `lab-watch` snapshot (if supplied)
  const diffs = base ? diffLabWatchSnapshots(base, cur) : [];
  for (const d of diffs) {
    if (d.severity === "LOW") continue;
    pushExtra({
      ring: "R2-host-containment",
      check_id: "host-labwatch-baseline-drift",
      clear_standard_principle: 4,
      confidence: d.severity === "HIGH" ? "high" : "medium-high",
      summary: `Host ${hostLabel} lab-watch ${d.severity} drift (${d.kind}) in ${d.category}: ${scrubUserPath(d.key)}`,
      observed_evidence: [
        `kind=${d.kind} category=${d.category} severity=${d.severity} probe=${d.probe}`,
        `baseline=${d.baseline === null ? "(absent)" : scrubUserPath(d.baseline)}`,
        `now=${d.now === null ? "(removed)" : scrubUserPath(d.now)}`,
      ],
      inference: "Host persistence, listener, interception, or posture state changed relative to the approved baseline.",
      unknowns: ["Whether this change matches an intentional software update or operator edit."],
      reproduction_state: "not-attempted",
      remediation: "Review the diff with `lab-watch show`; only run `lab-watch accept` after verifying provenance.",
      target_surface: `host:${hostRole}:drift:${d.category}`,
      privacy_tier: "local-private",
    });
  }

  const devices = input.lanBaselineTsv ? parseLanBaselineTsv(input.lanBaselineTsv) : [];
  const prevDevices = input.previousLanBaselineTsv
    ? parseLanBaselineTsv(input.previousLanBaselineTsv)
    : undefined;

  const lanSnapshot: LanAndHostSnapshot = {
    snapshot_id: input.snapshotId ?? `labwatch-${cur.taken_at.slice(0, 10)}`,
    observed_at: cur.taken_at,
    router: input.router ?? DEFAULT_ROUTER_POSTURE,
    devices,
    hosts: [hostPosture],
  };

  return {
    lan_snapshot: lanSnapshot,
    ...(prevDevices ? { previous_lan_devices: prevDevices } : {}),
    diffs,
    extra_findings: extraFindings,
  };
}

/**
 * End-to-end offline `lab-watch` + LAN baseline audit.
 */
export function auditLabWatchSnapshot(
  input: LabWatchAdapterInput,
  runId: string,
): LabWatchAuditSummary {
  const adapted = adaptLabWatchSnapshot(input, runId);
  const baseSummary = auditLanAndHostPosture(
    adapted.lan_snapshot,
    runId,
    adapted.previous_lan_devices,
  );
  const combined = [...baseSummary.findings, ...adapted.extra_findings];
  const countsByCheck: Record<string, number> = {};
  for (const f of combined) {
    countsByCheck[f.check_id] = (countsByCheck[f.check_id] ?? 0) + 1;
  }

  const probeErrors = Object.keys(input.snapshot.items).filter((k) =>
    k.startsWith("probe-error:"),
  ).length;

  return {
    ...baseSummary,
    findings: combined,
    counts_by_check: countsByCheck,
    labwatch_diffs: adapted.diffs,
    labwatch_item_count: Object.keys(input.snapshot.items).length,
    labwatch_probe_errors: probeErrors,
  };
}
