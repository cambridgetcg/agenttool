import { describe, expect, test } from "bun:test";
import {
  auditEdgeEstate,
  auditLanAndHostPosture,
  parseLanBaselineTsv,
  redactFindingForSharing,
  type EdgeEstateSnapshot,
  type LanAndHostSnapshot,
} from "../src/index.ts";

describe("Multi-zone KINGDOM edge, DNS, bypass & Zerone exposure auditor", () => {
  test("detects recycled IP, orphan tunnel, direct bypass, plaintext validator RPC, and fence leaks", () => {
    const snapshot: EdgeEstateSnapshot = {
      snapshot_id: "kingdom-edge-fixture",
      observed_at: "2026-11-28T23:30:00Z",
      zones: [
        {
          zone: "agenttool.dev",
          dnssec_active: false,
          ssl_mode: "strict",
          min_tls_version: "1.2",
          zero_rtt: "off",
          hsts_enabled: true,
          wake_cache_bypass_last: false,
        },
      ],
      dns_records: [
        {
          zone: "example-legacy.test",
          name: "old.example-legacy.test",
          type: "A",
          target: "203.0.113.100",
          proxied: false,
        },
        {
          zone: "example.test",
          name: "alpha.example.test",
          type: "CNAME",
          target: "00000000-example.cfargotunnel.com",
          proxied: true,
        },
        {
          zone: "example.test",
          name: "cpanel.example.test",
          type: "A",
          target: "198.51.100.10",
          proxied: false,
        },
      ],
      workers: [
        {
          name: "example-worker",
          custom_hostnames: ["speak.example.test"],
          workers_dev_enabled: true,
          source_attributed: false,
        },
      ],
      pages: [
        {
          name: "legacy-demo",
          custom_domain: null,
          production_fail_open: true,
          preview_fail_open: false,
          source_attributed: false,
        },
      ],
      origins: [
        {
          id: "api-origin",
          provider: "fly",
          direct_hostname: "api-origin.fly.dev",
          exposed_ports: [80, 443],
          origin_auth_required: false,
        },
        {
          id: "chain-validator-1",
          provider: "fly",
          public_ip: "93.184.216.34",
          exposed_ports: [26656, 26657, 1317],
          plaintext_http_endpoints: ["http://93.184.216.34:26657/status"],
          origin_auth_required: false,
          is_chain_validator: true,
        },
      ],
      retired_ips: ["203.0.113.100"],
      sensitive_path_probes: [
        { hostname: "example.agenttool.dev", path: "/.git/HEAD", status: 200, cache_status: "HIT" },
        { hostname: "app.agenttool.dev", path: "/.env", status: 404, cache_status: "DYNAMIC" },
      ],
    };

    const res = auditEdgeEstate(snapshot, "run-edge-test");
    const ids = new Set(res.findings.map((f) => f.check_id));

    expect(ids.has("edge-dnssec-inactive")).toBe(true);
    expect(ids.has("edge-wake-cache-unsafe")).toBe(true);
    expect(ids.has("edge-dangling-recycled-ip")).toBe(true);
    expect(ids.has("edge-dangling-cname-or-tunnel")).toBe(true);
    expect(ids.has("edge-legacy-admin-dns")).toBe(true);
    expect(ids.has("edge-workers-dev-bypass")).toBe(true);
    expect(ids.has("edge-unattributed-worker")).toBe(true);
    expect(ids.has("edge-pages-fail-open")).toBe(true);
    expect(ids.has("edge-unattributed-pages")).toBe(true);
    expect(ids.has("edge-direct-origin-bypass")).toBe(true);
    expect(ids.has("edge-plaintext-rpc-exposed")).toBe(true);
    expect(ids.has("edge-sensitive-path-exposed")).toBe(true);
    expect(res.counts_by_check["edge-sensitive-path-exposed"]).toBe(1);
  });
});

describe("Privacy-minimized LAN & host posture analyzer", () => {
  test("parses baseline.tsv, detects flat-LAN/unmatched/open-port/host gaps, and scrubs raw MACs/IPs", () => {
    const syntheticBaselineTsv = [
      "ip\tmac\tname\tidentified_as\tstatus_2026-11-27",
      ".1\t02:00:00:00:00:01\tRouter\tGateway router\tUPnP on, WPS on",
      ".19\t02:00:00:00:00:19\tKINGDOM-ALPHA\tMac, Ollama :11434 open to LAN\tnamed",
      ".88\t02:00:00:00:00:88\tLabMac\tthis lab Mac\towner",
      ".210\t02:00:00:00:02:10\t-\tEmbedded module, JSON API :8888\tUNMATCHED; top priority",
    ].join("\n");

    const prevDevices = parseLanBaselineTsv(syntheticBaselineTsv);
    expect(prevDevices.length).toBe(4);
    expect(prevDevices.find((d) => d.ip_suffix === ".19")?.open_ports).toEqual([11434]);
    expect(prevDevices.find((d) => d.ip_suffix === ".210")?.zone_tier).toBe("unmatched");

    const curDevices = [
      ...prevDevices,
      {
        ip_suffix: ".244",
        mac: "aa:bb:cc:dd:ee:ff",
        name: "-",
        identified_as: "New unknown node",
        status_note: "UNMATCHED",
        zone_tier: "unmatched" as const,
        open_ports: [5555],
      },
    ];

    const snap: LanAndHostSnapshot = {
      snapshot_id: "lan-fixture-01",
      observed_at: "2026-11-28T23:35:00Z",
      router: {
        subnet_cidr: "10.50.0.0/24",
        upnp_enabled: true,
        wps_enabled: true,
        wifi_security: "wpa2-psk",
        pmf_required: false,
        vlan_or_guest_segmented: false,
        dhcp_reserved_for_ssh_peers: false,
      },
      devices: curDevices,
      hosts: [
        {
          host_label: "LabMac",
          role: "trading-vault",
          os_security_updates_pending: true,
          firewall_enabled: false,
          stealth_mode_enabled: false,
          filevault_enabled: false,
          immediate_screen_lock: false,
          sshd_password_auth_allowed: true,
          sshd_forwarding_allowed: true,
          sshd_ipv6_wildcard: true,
          sshd_has_tcc_ui_grants: true,
          airdrop_everyone: true,
          non_loopback_listeners: [
            { process: "custom-dev", port: 7777, is_apple_signed: false },
          ],
          lab_watch_installed: false,
        },
      ],
    };

    const res = auditLanAndHostPosture(snap, "run-lan-test", prevDevices);
    const ids = new Set(res.findings.map((f) => f.check_id));

    expect(ids.has("lan-router-upnp-or-wps-enabled")).toBe(true);
    expect(ids.has("lan-wifi-wpa2-no-pmf")).toBe(true);
    expect(ids.has("lan-flat-segmentation-violation")).toBe(true);
    expect(ids.has("lan-dhcp-unpinned-ssh")).toBe(true);
    expect(ids.has("lan-unmatched-device")).toBe(true);
    expect(ids.has("lan-open-inference-or-admin-port")).toBe(true);
    expect(ids.has("lan-baseline-new-device-drift")).toBe(true);
    expect(ids.has("host-firewall-disabled")).toBe(true);
    expect(ids.has("host-sshd-hardening-gap")).toBe(true);
    expect(ids.has("host-os-physical-hygiene-gap")).toBe(true);
    expect(ids.has("host-sentinel-watcher-not-installed")).toBe(true);
    expect(ids.has("host-unexpected-wildcard-listener")).toBe(true);
    expect(res.drift_added_macs).toEqual(["aa:bb:cc:dd:ee:ff"]);

    // Verify redaction strips EVERY raw MAC, IP, and .210/.244 suffix!
    const redacted = res.findings.map(redactFindingForSharing);
    const serialized = JSON.stringify(redacted);
    expect(serialized).not.toContain("aa:bb:cc:dd:ee:ff");
    expect(serialized).not.toContain("02:00:00:00:02:10");
    expect(serialized).not.toContain(".210");
    expect(serialized).not.toContain(".244");
    expect(serialized).not.toContain("10.50.0");
    expect(serialized).not.toContain("LabMac");
    expect(redacted.every((f) => f.privacy_tier === "shareable-redacted")).toBe(true);
  });
});
