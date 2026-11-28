#!/usr/bin/env bun
/**
 * `kingdom-netsec` — Local-only, zero-network-mutation operator CLI.
 *
 * Subcommands:
 *   plan          --scope <file> --probes <file>             (pure offline plan + canonical plan_digest)
 *   audit-edge    --snapshot <file> [--run-id <id>] [--sentinel] [--math-axes]
 *   audit-lan     --snapshot <file> [--baseline-tsv <file>] [--run-id <id>] [--redact] [--sentinel]
 *   verify-warrant --scope <file> --warrant <file> --issuer-pub <file> [--now <iso>]
 *
 * Invariants:
 * - Read-only on explicit files only (never reads Keychain, Betfair state, or ambient env secrets).
 * - Zero outbound sockets, zero shell calls, zero automatic actions.
 */
import { readFile } from "node:fs/promises";
import {
  auditEdgeEstate,
  auditLanAndHostPosture,
  canonicalJson,
  createPlan,
  digestRecord,
  parseLanBaselineTsv,
  projectToSentinelEvent,
  projectToWhitehackMathAxes,
  redactFindingForSharing,
  RUN_DOCUMENT_TYPE,
  sha256Prefixed,
  validateWhitehackScope,
  verifyNetWarrantChain,
  type EdgeEstateSnapshot,
  type LanAndHostSnapshot,
  type NetWarrant,
  type PlannedProbe,
  type WhitehackRunV1,
} from "../src/index.ts";

const HELP = `kingdom-netsec 0.1.0-dev.0 — local offline KINGDOM network/IP security analyzer

usage:
  kingdom-netsec plan --scope <scope.json> --probes <probes.json> [--plan-id <id>] [--now <iso>]
  kingdom-netsec audit-edge --snapshot <edge.json> [--run-id <id>] [--sentinel] [--math-axes]
  kingdom-netsec audit-lan --snapshot <lan.json> [--baseline-tsv <baseline.tsv>] [--run-id <id>] [--redact] [--sentinel]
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
    if (flags["math-axes"]) {
      out.math_axes = projectToWhitehackMathAxes({ run: runRecord, findings: summary.findings });
    }
    if (flags.sentinel) {
      out.sentinel = projectToSentinelEvent({
        event_id: `sentinel-${runId}`,
        observed_at: snapshot.observed_at,
        run: runRecord,
        findings: summary.findings,
      });
    }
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
    if (flags.sentinel) {
      out.sentinel = projectToSentinelEvent({
        event_id: `sentinel-${runId}`,
        observed_at: snapshot.observed_at,
        run: runRecord,
        findings: summary.findings,
      });
    }
    process.stdout.write(`${canonicalJson(out)}\n`);
    return;
  }

  throw new Error(`Unknown subcommand: ${cmd}`);
}

main().catch((err) => {
  process.stderr.write(`kingdom-netsec error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(2);
});
