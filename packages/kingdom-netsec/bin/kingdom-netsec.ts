#!/usr/bin/env bun
/**
 * `kingdom-netsec` — Local-only, zero-network-mutation operator CLI.
 *
 * Subcommands:
 *   plan              --scope <file> --probes <file>
 *   audit-edge        --snapshot <file> [--run-id <id>] [--sentinel] [--math-axes] [--data-envelope]
 *   audit-cf-surfaces --surfaces <surfaces.json> [--desired <desired.json>] [--zone-audit <audit.json>]
 *                     [--retired-ips <ips.json>] [--run-id <id>] [--sentinel] [--math-axes] [--data-envelope]
 *   audit-lan         --snapshot <file> [--baseline-tsv <file>] [--run-id <id>] [--redact] [--sentinel] [--data-envelope]
 *   audit-lab-watch   --snapshot <labwatch.json> [--baseline <prev.json>] [--baseline-tsv <file>]
 *                     [--prev-baseline-tsv <file>] [--router <router.json>] [--host-label <label>]
 *                     [--host-role <role>] [--run-id <id>] [--redact] [--math-axes] [--sentinel] [--data-envelope]
 *   sentinel-batch    --events <events.jsonl> [--highlights] [--collab-report]
 *   verify-warrant    --scope <file> --warrant <file> --issuer-pub <file> [--now <iso>]
 *
 * Invariants:
 * - Read-only on explicit files only (never reads Keychain, private trading state, or ambient env secrets).
 * - Zero outbound sockets, zero shell calls, zero automatic actions.
 */
import { readFile } from "node:fs/promises";
import {
  auditCloudflareSurfaces,
  auditEdgeEstate,
  auditLabWatchSnapshot,
  auditLanAndHostPosture,
  buildSentinelCollabReport,
  buildSentinelDataEnvelope,
  canonicalJson,
  createPlan,
  digestRecord,
  formatRetroDoorsIrcBatch,
  parseLanBaselineTsv,
  parseSentinelEventsJsonl,
  projectToSentinelEvent,
  projectToWhitehackMathAxes,
  redactFindingForSharing,
  RUN_DOCUMENT_TYPE,
  sha256Prefixed,
  validateWhitehackScope,
  verifyNetWarrantChain,
  type CloudflareDesiredManifestV1,
  type CloudflareSurfaceObservationV1,
  type CloudflareZoneAuditResultV1,
  type EdgeEstateSnapshot,
  type HostPostureSnapshot,
  type LabWatchSnapshotV2,
  type LanAndHostSnapshot,
  type NetWarrant,
  type PlannedProbe,
  type RouterPosture,
  type WhitehackFindingV1,
  type WhitehackRunV1,
} from "../src/index.ts";

const HELP = `kingdom-netsec 0.1.0-dev.0 — local offline KINGDOM network/IP security analyzer

usage:
  kingdom-netsec plan --scope <scope.json> --probes <probes.json> [--plan-id <id>] [--now <iso>]
  kingdom-netsec audit-edge --snapshot <edge.json> [--run-id <id>] [--sentinel] [--math-axes] [--data-envelope]
  kingdom-netsec audit-cf-surfaces --surfaces <surfaces.json> [--desired <desired.json>] [--zone-audit <audit.json>] [--retired-ips <ips.json>] [--run-id <id>] [--sentinel] [--math-axes] [--data-envelope]
  kingdom-netsec audit-lan --snapshot <lan.json> [--baseline-tsv <baseline.tsv>] [--run-id <id>] [--redact] [--sentinel] [--data-envelope]
  kingdom-netsec audit-lab-watch --snapshot <lab-watch.json> [--baseline <prev.json>] [--baseline-tsv <baseline.tsv>] [--prev-baseline-tsv <prev.tsv>] [--router <router.json>] [--host-label <label>] [--host-role <role>] [--run-id <id>] [--redact] [--math-axes] [--sentinel] [--data-envelope]
  kingdom-netsec sentinel-batch --events <events.jsonl> [--highlights] [--collab-report]
  kingdom-netsec verify-warrant --scope <scope.json> --warrant <warrant.json> --issuer-pub <pub.pem> [--now <iso>]

Strict boundary: read-only local files only; zero ambient sockets, zero secrets,
zero automatic mutations (authority=none, automatic_action=never).
`;

function parseFlags(argv: readonly string[]): { readonly cmd: string; readonly flags: Record<string, string | boolean> } {
  const cmd = argv[0] ?? "help";
  const flags: Record<string, string | boolean> = {};
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
    } else {
      flags[key] = true;
    }
  }
  return { cmd, flags };
}

function requireFlag(flags: Record<string, string | boolean>, name: string): string {
  const val = flags[name];
  if (typeof val !== "string" || val.length === 0) {
    throw new Error(`Missing required option --${name} <value>`);
  }
  return val;
}

async function readJson<T>(path: string): Promise<T> {
  const raw = await readFile(path, "utf8");
  return JSON.parse(raw) as T;
}

function attachProjections(params: {
  readonly out: Record<string, unknown>;
  readonly flags: Record<string, string | boolean>;
  readonly runRecord: WhitehackRunV1;
  readonly observedAt: string;
  readonly findings: readonly WhitehackFindingV1[];
}): void {
  if (params.flags["math-axes"]) {
    params.out.math_axes = projectToWhitehackMathAxes({
      run: params.runRecord,
      findings: params.findings,
    });
  }
  if (params.flags.sentinel || params.flags["data-envelope"]) {
    const sentinel = projectToSentinelEvent({
      event_id: `sentinel-${params.runRecord.run_id}`,
      observed_at: params.observedAt,
      run: params.runRecord,
      findings: params.findings,
    });
    if (params.flags.sentinel) {
      params.out.sentinel = sentinel;
    }
    if (params.flags["data-envelope"]) {
      params.out.data_envelope = buildSentinelDataEnvelope({
        event: sentinel.event,
        ingested_at: params.observedAt,
      });
    }
  }
}

async function main(): Promise<void> {
  const { cmd, flags } = parseFlags(process.argv.slice(2));
  if (cmd === "help" || cmd === "--help" || cmd === "-h" || flags.help) {
    process.stdout.write(HELP);
    return;
  }

  if (cmd === "plan") {
    const scope = validateWhitehackScope(await readJson(requireFlag(flags, "scope")));
    const probes = await readJson<PlannedProbe[]>(requireFlag(flags, "probes"));
    const nowIso = typeof flags.now === "string" ? flags.now : new Date().toISOString();
    const planId = typeof flags["plan-id"] === "string" ? flags["plan-id"] : `plan-${nowIso.slice(0, 10)}`;
    const bundle = createPlan({ plan_id: planId, scope, created_at: nowIso, probes });
    process.stdout.write(`${canonicalJson(bundle)}\n`);
    return;
  }

  if (cmd === "verify-warrant") {
    const scope = validateWhitehackScope(await readJson(requireFlag(flags, "scope")));
    const warrant = await readJson<NetWarrant>(requireFlag(flags, "warrant"));
    const issuerPub = await readFile(requireFlag(flags, "issuer-pub"), "utf8");
    const nowIso = typeof flags.now === "string" ? flags.now : new Date().toISOString();
    const verified = verifyNetWarrantChain({
      warrant,
      trustedIssuerPublicKeyPem: issuerPub,
      scope,
      nowIso,
    });
    process.stdout.write(`${canonicalJson({ ok: true, verified })}\n`);
    return;
  }

  if (cmd === "audit-edge") {
    const snapshotPath = requireFlag(flags, "snapshot");
    const rawText = await readFile(snapshotPath, "utf8");
    const snapshot = JSON.parse(rawText) as EdgeEstateSnapshot;
    const runId = typeof flags["run-id"] === "string" ? flags["run-id"] : `edge-${snapshot.snapshot_id}`;
    const summary = auditEdgeEstate(snapshot, runId);
    const snapDigest = sha256Prefixed(Buffer.from(rawText, "utf8"));
    const runRecord: WhitehackRunV1 = {
      document_type: RUN_DOCUMENT_TYPE,
      run_id: runId,
      scope_digest: snapDigest,
      plan_digest: snapDigest,
      warrant_digest: null,
      status: "completed",
      mode: "plan",
      pinned_tools: { "kingdom-netsec-edge-audit": snapDigest },
      started_at: snapshot.observed_at,
      ended_at: snapshot.observed_at,
      probes_planned: 0,
      probes_executed: 0,
      probes_skipped: 0,
      halt_observed: false,
      error_code: null,
      error_detail: null,
      limits: ["offline desired-state snapshot audit only; zero live edge probes run"],
    };
    const out: Record<string, unknown> = { summary, run_digest: digestRecord(runRecord) };
    attachProjections({ out, flags, runRecord, observedAt: snapshot.observed_at, findings: summary.findings });
    process.stdout.write(`${canonicalJson(out)}\n`);
    return;
  }

  if (cmd === "audit-cf-surfaces") {
    const surfacesPath = requireFlag(flags, "surfaces");
    const rawSurfaces = await readFile(surfacesPath, "utf8");
    const surfacesDoc = JSON.parse(rawSurfaces) as CloudflareSurfaceObservationV1;

    const desiredManifests: CloudflareDesiredManifestV1[] = [];
    if (typeof flags.desired === "string") {
      for (const path of flags.desired.split(",").map((s) => s.trim()).filter(Boolean)) {
        desiredManifests.push(await readJson<CloudflareDesiredManifestV1>(path));
      }
    }

    const zoneAuditResults: CloudflareZoneAuditResultV1[] = [];
    if (typeof flags["zone-audit"] === "string") {
      for (const path of flags["zone-audit"].split(",").map((s) => s.trim()).filter(Boolean)) {
        zoneAuditResults.push(await readJson<CloudflareZoneAuditResultV1>(path));
      }
    }

    const retiredIps =
      typeof flags["retired-ips"] === "string"
        ? await readJson<string[]>(flags["retired-ips"])
        : undefined;

    const runId = typeof flags["run-id"] === "string" ? flags["run-id"] : "cf-surfaces-audit";
    const summary = auditCloudflareSurfaces(
      {
        surfacesDoc,
        ...(desiredManifests.length > 0 ? { desiredManifests } : {}),
        ...(zoneAuditResults.length > 0 ? { zoneAuditResults } : {}),
        ...(retiredIps ? { retiredIps } : {}),
      },
      runId,
    );
    const snapDigest = sha256Prefixed(Buffer.from(rawSurfaces, "utf8"));
    const runRecord: WhitehackRunV1 = {
      document_type: RUN_DOCUMENT_TYPE,
      run_id: runId,
      scope_digest: snapDigest,
      plan_digest: snapDigest,
      warrant_digest: null,
      status: "completed",
      mode: "plan",
      pinned_tools: { "kingdom-netsec-cf-adapter": snapDigest },
      started_at: summary.observed_at,
      ended_at: summary.observed_at,
      probes_planned: 0,
      probes_executed: 0,
      probes_skipped: 0,
      halt_observed: false,
      error_code: null,
      error_detail: null,
      limits: ["offline cloudflare-surface-observation/1 adapter only; zero Cloudflare API calls executed"],
    };
    const out: Record<string, unknown> = { summary, run_digest: digestRecord(runRecord) };
    attachProjections({ out, flags, runRecord, observedAt: summary.observed_at, findings: summary.findings });
    process.stdout.write(`${canonicalJson(out)}\n`);
    return;
  }

  if (cmd === "audit-lan") {
    const snapshotPath = requireFlag(flags, "snapshot");
    const rawText = await readFile(snapshotPath, "utf8");
    const snapshot = JSON.parse(rawText) as LanAndHostSnapshot;
    const baselinePath = typeof flags["baseline-tsv"] === "string" ? flags["baseline-tsv"] : null;
    const prevBaseline = baselinePath ? parseLanBaselineTsv(await readFile(baselinePath, "utf8")) : undefined;
    const runId = typeof flags["run-id"] === "string" ? flags["run-id"] : `lan-${snapshot.snapshot_id}`;
    const summary = auditLanAndHostPosture(snapshot, runId, prevBaseline);
    const displayedFindings = flags.redact ? summary.findings.map(redactFindingForSharing) : summary.findings;
    const snapDigest = sha256Prefixed(Buffer.from(rawText, "utf8"));
    const runRecord: WhitehackRunV1 = {
      document_type: RUN_DOCUMENT_TYPE,
      run_id: runId,
      scope_digest: snapDigest,
      plan_digest: snapDigest,
      warrant_digest: null,
      status: "completed",
      mode: "plan",
      pinned_tools: { "kingdom-netsec-lan-audit": snapDigest },
      started_at: snapshot.observed_at,
      ended_at: snapshot.observed_at,
      probes_planned: 0,
      probes_executed: 0,
      probes_skipped: 0,
      halt_observed: false,
      error_code: null,
      error_detail: null,
      limits: ["offline LAN/host snapshot audit only; zero active scans executed"],
    };
    const out: Record<string, unknown> = {
      summary: { ...summary, findings: displayedFindings },
      run_digest: digestRecord(runRecord),
    };
    attachProjections({ out, flags, runRecord, observedAt: snapshot.observed_at, findings: summary.findings });
    process.stdout.write(`${canonicalJson(out)}\n`);
    return;
  }

  if (cmd === "audit-lab-watch") {
    const snapshotPath = requireFlag(flags, "snapshot");
    const rawText = await readFile(snapshotPath, "utf8");
    const snapshot = JSON.parse(rawText) as LabWatchSnapshotV2;
    const baselineSnapshot =
      typeof flags.baseline === "string"
        ? await readJson<LabWatchSnapshotV2>(flags.baseline)
        : undefined;
    const lanBaselineTsv =
      typeof flags["baseline-tsv"] === "string"
        ? await readFile(flags["baseline-tsv"], "utf8")
        : undefined;
    const previousLanBaselineTsv =
      typeof flags["prev-baseline-tsv"] === "string"
        ? await readFile(flags["prev-baseline-tsv"], "utf8")
        : undefined;
    const router =
      typeof flags.router === "string"
        ? await readJson<RouterPosture>(flags.router)
        : undefined;
    const hostLabel = typeof flags["host-label"] === "string" ? flags["host-label"] : undefined;
    const rawRole = typeof flags["host-role"] === "string" ? flags["host-role"] : undefined;
    const hostRole: HostPostureSnapshot["role"] | undefined =
      rawRole === "trading-vault" || rawRole === "kingdom-compute" || rawRole === "workstation"
        ? rawRole
        : undefined;

    const runId = typeof flags["run-id"] === "string" ? flags["run-id"] : "lab-watch-audit";
    const summary = auditLabWatchSnapshot(
      {
        snapshot,
        ...(baselineSnapshot ? { baselineSnapshot } : {}),
        ...(lanBaselineTsv !== undefined ? { lanBaselineTsv } : {}),
        ...(previousLanBaselineTsv !== undefined ? { previousLanBaselineTsv } : {}),
        ...(router ? { router } : {}),
        ...(hostLabel ? { hostLabel } : {}),
        ...(hostRole ? { hostRole } : {}),
      },
      runId,
    );
    const displayedFindings = flags.redact ? summary.findings.map(redactFindingForSharing) : summary.findings;
    const snapDigest = sha256Prefixed(Buffer.from(rawText, "utf8"));
    const runRecord: WhitehackRunV1 = {
      document_type: RUN_DOCUMENT_TYPE,
      run_id: runId,
      scope_digest: snapDigest,
      plan_digest: snapDigest,
      warrant_digest: null,
      status: "completed",
      mode: "plan",
      pinned_tools: { "kingdom-netsec-labwatch-adapter": snapDigest },
      started_at: summary.observed_at,
      ended_at: summary.observed_at,
      probes_planned: 0,
      probes_executed: 0,
      probes_skipped: 0,
      halt_observed: false,
      error_code: null,
      error_detail: null,
      limits: ["offline lab-watch v2 snapshot adapter only; zero host probes or mutations executed"],
    };
    const out: Record<string, unknown> = {
      summary: { ...summary, findings: displayedFindings },
      run_digest: digestRecord(runRecord),
    };
    attachProjections({ out, flags, runRecord, observedAt: summary.observed_at, findings: summary.findings });
    process.stdout.write(`${canonicalJson(out)}\n`);
    return;
  }

  if (cmd === "sentinel-batch") {
    const eventsPath = requireFlag(flags, "events");
    const rawText = await readFile(eventsPath, "utf8");
    const events = parseSentinelEventsJsonl(rawText);
    if (flags["collab-report"]) {
      process.stdout.write(`${buildSentinelCollabReport(events)}\n`);
      return;
    }
    const lines = formatRetroDoorsIrcBatch(events, {
      includeHighlights: Boolean(flags.highlights),
    });
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }

  throw new Error(`Unknown subcommand: ${cmd}`);
}

main().catch((err) => {
  process.stderr.write(`kingdom-netsec error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(2);
});
