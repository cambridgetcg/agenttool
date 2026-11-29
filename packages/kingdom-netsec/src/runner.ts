/**
 * Hard `plan` / `run` split + raise-only HALT/KILL file gate + bounded execution engine.
 *
 * Security invariants (from docs/WHITEHACK.md & kingdom-seat):
 * - `createPlan()` is 100% pure & offline: zero network I/O, zero filesystem I/O,
 *   zero process spawning. It validates every probe against `whitehack-scope/v1` and
 *   emits a canonical `planDigest`.
 * - `executePlan()` requires:
 *   1) valid `whitehack-scope/v1`,
 *   2) valid Ed25519 `netcred.nen-warrant/0.1` chain rooted in trusted issuer,
 *   3) fresh non-replayed Ed25519 `NetWarrantPresentation` bound to exact `planDigest`,
 *   4) raise-only HALT/KILL file check (`lstat` — fail-closed if file exists, is a
 *      symlink, or stat fails with any error other than ENOENT!) BEFORE EVERY PROBE,
 *   5) strict `maxRequests` & `maxBytes` budget enforcement,
 *   6) injected `ProbeTransport` (zero ambient sockets or secret environment reads).
 */
import { lstat } from "node:fs/promises";
import {
  assertIsoUtc,
  assertPositiveInt,
  assertSafeText,
  canonicalDigest,
  ValidationError,
} from "./canonical.ts";
import {
  RUN_DOCUMENT_TYPE,
  validateWhitehackFinding,
  validateWhitehackScope,
  type NetProtocol,
  type OperationClass,
  type WhitehackFindingV1,
  type WhitehackRunV1,
  type WhitehackScopeV1,
} from "./records.ts";
import {
  assertTargetAllowedByCaveats,
  verifyNetWarrantChain,
  verifyWarrantPresentation,
  type NetWarrant,
  type NetWarrantPresentation,
} from "./warrant.ts";

export const PLAN_DOCUMENT_TYPE = "whitehack-plan/v1" as const;

export interface PlannedProbe {
  readonly probe_id: string;
  readonly target_ip?: string;
  readonly target_host?: string;
  readonly port: number;
  readonly protocol: NetProtocol;
  readonly operation_class: OperationClass;
  readonly path?: string;
  readonly purpose: string;
}

export interface WhitehackPlanV1 {
  readonly document_type: typeof PLAN_DOCUMENT_TYPE;
  readonly plan_id: string;
  readonly scope_digest: string;
  readonly created_at: string;
  readonly probes: readonly PlannedProbe[];
  readonly limits: readonly string[];
}

export interface PlanBundle {
  readonly plan: WhitehackPlanV1;
  readonly plan_digest: string;
  readonly scope_digest: string;
}

export interface ProbeTransportResult {
  readonly ok: boolean;
  readonly bytes_read: number;
  readonly findings: readonly WhitehackFindingV1[];
  readonly error_code?: string;
  readonly error_detail?: string;
}

export type ProbeTransport = (probe: PlannedProbe) => Promise<ProbeTransportResult>;

export type HaltCheckFn = (haltFilePath: string) => Promise<{ readonly halted: boolean; readonly reason?: string }>;

/**
 * Default fail-closed raise-only HALT/KILL file probe.
 * - ENOENT => not halted.
 * - Regular file, directory, symlink, FIFO, or permission/I/O error => HALTED (fail closed).
 */
export const defaultHaltCheck: HaltCheckFn = async (haltFilePath: string) => {
  try {
    const st = await lstat(haltFilePath);
    if (st.isSymbolicLink()) {
      return { halted: true, reason: "halt_file_is_symlink_fail_closed" };
    }
    return { halted: true, reason: "halt_file_present" };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      return { halted: false };
    }
    return { halted: true, reason: `halt_file_stat_error:${code ?? "unknown"}` };
  }
};

/**
 * Pure offline planner (`plan` phase). Never touches network, disk, or processes.
 */
export function createPlan(params: {
  readonly plan_id: string;
  readonly scope: WhitehackScopeV1;
  readonly created_at: string;
  readonly probes: readonly PlannedProbe[];
}): PlanBundle {
  const scope = validateWhitehackScope(params.scope);
  const plan_id = assertSafeText(params.plan_id, "plan_id", { maxBytes: 128 });
  const created_at = assertIsoUtc(params.created_at, "created_at");
  if (!Array.isArray(params.probes) || params.probes.length === 0) {
    throw new ValidationError("empty_plan", "Plan must contain at least one bounded probe");
  }
  if (params.probes.length > scope.max_requests) {
    throw new ValidationError(
      "plan_exceeds_scope_budget",
      `Plan has ${params.probes.length} probes but scope max_requests=${scope.max_requests}`,
    );
  }

  const scopeDigest = canonicalDigest(scope);
  const scopeCaveats = {
    scopeDigest,
    allowedCidrs: scope.targets.cidrs,
    allowedHosts: scope.targets.hosts,
    allowedPorts: scope.targets.ports,
    allowedProtocols: scope.allowed_protocols,
    operationClass: scope.operation_class,
    allowPrivateNetwork: scope.allow_private_network,
    maxRequests: scope.max_requests,
    maxRatePerSec: scope.max_rate_per_sec,
    maxBytes: scope.max_bytes,
    wallFloor: 1 as const,
    strictSpawn: false,
    rightsSha256: scope.rights_sha256,
    expiresAt: scope.expires_at,
  };

  const seenIds = new Set<string>();
  const normalizedProbes: PlannedProbe[] = params.probes.map((p, idx) => {
    const probe_id = assertSafeText(p.probe_id, `probes[${idx}].probe_id`, { maxBytes: 128 });
    if (seenIds.has(probe_id)) {
      throw new ValidationError("duplicate_probe_id", `Duplicate probe_id "${probe_id}"`);
    }
    seenIds.add(probe_id);
    const port = assertPositiveInt(p.port, `probes[${idx}].port`, 65535);
    const purpose = assertSafeText(p.purpose, `probes[${idx}].purpose`, { maxBytes: 256 });
    const path = p.path !== undefined ? assertSafeText(p.path, `probes[${idx}].path`, { maxBytes: 512 }) : undefined;
    assertTargetAllowedByCaveats(scopeCaveats, {
      targetIp: p.target_ip,
      targetHost: p.target_host,
      port,
      protocol: p.protocol,
      operationClass: p.operation_class,
    });
    return {
      probe_id,
      ...(p.target_ip !== undefined ? { target_ip: p.target_ip } : {}),
      ...(p.target_host !== undefined ? { target_host: p.target_host } : {}),
      port,
      protocol: p.protocol,
      operation_class: p.operation_class,
      ...(path !== undefined ? { path } : {}),
      purpose,
    };
  });

  const plan: WhitehackPlanV1 = {
    document_type: PLAN_DOCUMENT_TYPE,
    plan_id,
    scope_digest: scopeDigest,
    created_at,
    probes: normalizedProbes,
    limits: [
      "plan-only: zero network, filesystem, or process side effects executed",
      "scope validation checks declaration consistency, not legal target ownership",
    ],
  };

  return {
    plan,
    plan_digest: canonicalDigest(plan),
    scope_digest: scopeDigest,
  };
}

export interface ExecutePlanParams {
  readonly run_id: string;
  readonly planBundle: PlanBundle;
  readonly scope: WhitehackScopeV1;
  readonly warrant: NetWarrant;
  readonly presentation: NetWarrantPresentation;
  readonly trustedIssuerPublicKeyPem: string;
  readonly sessionId: string;
  readonly sessionNonce: string;
  readonly usedPresentationIds: Set<string>;
  readonly revokedWarrantIds?: ReadonlySet<string>;
  readonly revokedWarrantDigests?: ReadonlySet<string>;
  readonly pinnedTools: Readonly<Record<string, string>>;
  readonly transport: ProbeTransport;
  readonly haltCheck?: HaltCheckFn;
  readonly extraHaltFiles?: readonly string[];
  readonly now?: () => string;
}

export interface ExecutePlanOutcome {
  readonly run: WhitehackRunV1;
  readonly findings: readonly WhitehackFindingV1[];
  readonly total_bytes_read: number;
}

/**
 * Executes a previously created plan ONLY after verifying scope, Ed25519 warrant chain,
 * proof-of-possession, replay defense, per-probe HALT/KILL gates, and strict budgets.
 */
export async function executePlan(params: ExecutePlanParams): Promise<ExecutePlanOutcome> {
  const nowFn = params.now ?? (() => new Date().toISOString());
  const startedAt = assertIsoUtc(nowFn(), "started_at");
  const scope = validateWhitehackScope(params.scope);
  const recomputedScopeDigest = canonicalDigest(scope);
  const recomputedPlanDigest = canonicalDigest(params.planBundle.plan);

  if (
    recomputedScopeDigest !== params.planBundle.scope_digest ||
    recomputedScopeDigest !== params.planBundle.plan.scope_digest
  ) {
    throw new ValidationError("scope_digest_mismatch", "Plan does not match provided whitehack-scope/v1");
  }
  if (recomputedPlanDigest !== params.planBundle.plan_digest) {
    throw new ValidationError("plan_digest_mismatch", "Plan digest does not match canonical plan bytes");
  }

  const verifiedWarrant = verifyNetWarrantChain({
    warrant: params.warrant,
    trustedIssuerPublicKeyPem: params.trustedIssuerPublicKeyPem,
    scope,
    nowIso: startedAt,
    revokedWarrantIds: params.revokedWarrantIds,
    revokedWarrantDigests: params.revokedWarrantDigests,
  });

  verifyWarrantPresentation({
    verifiedWarrant,
    presentation: params.presentation,
    expectedSessionId: params.sessionId,
    expectedNonce: params.sessionNonce,
    expectedPlanDigest: recomputedPlanDigest,
    usedPresentationIds: params.usedPresentationIds,
  });

  const haltCheck = params.haltCheck ?? defaultHaltCheck;
  const haltFiles = [scope.halt_file, ...(params.extraHaltFiles ?? [])];
  const checkAllHalts = async (): Promise<{ halted: boolean; reason?: string }> => {
    for (const file of haltFiles) {
      const res = await haltCheck(file);
      if (res.halted) return res;
    }
    return { halted: false };
  };

  const caveats = verifiedWarrant.effectiveCaveats;
  const probes = params.planBundle.plan.probes;

  // Validate EVERY planned probe against the narrowed warrant caveats BEFORE running anything
  for (const probe of probes) {
    assertTargetAllowedByCaveats(caveats, {
      targetIp: probe.target_ip,
      targetHost: probe.target_host,
      port: probe.port,
      protocol: probe.protocol,
      operationClass: probe.operation_class,
    });
  }
  if (probes.length > caveats.maxRequests) {
    throw new ValidationError(
      "plan_exceeds_warrant_budget",
      `Plan has ${probes.length} probes but attenuated warrant maxRequests=${caveats.maxRequests}`,
    );
  }

  const findings: WhitehackFindingV1[] = [];
  let executed = 0;
  let skipped = 0;
  let totalBytes = 0;
  let haltObserved = false;
  let errorCode: string | null = null;
  let errorDetail: string | null = null;
  let status: WhitehackRunV1["status"] = "completed";

  for (let i = 0; i < probes.length; i += 1) {
    const probe = probes[i]!;
    // Re-check expiry & HALT/KILL before EVERY single probe
    const tickIso = assertIsoUtc(nowFn(), "tick_now");
    if (Date.parse(tickIso) >= Date.parse(caveats.expiresAt)) {
      status = "incomplete";
      errorCode = "warrant_expired_mid_run";
      errorDetail = `Warrant expired before probe ${probe.probe_id}`;
      skipped = probes.length - i;
      break;
    }
    const halt = await checkAllHalts();
    if (halt.halted) {
      haltObserved = true;
      status = "halted";
      errorCode = "halt_raised";
      errorDetail = halt.reason ?? "HALT file present";
      skipped = probes.length - i;
      break;
    }

    try {
      const res = await params.transport(probe);
      executed += 1;
      const bytes = Math.max(0, Math.trunc(res.bytes_read));
      totalBytes += bytes;
      for (const f of res.findings) {
        findings.push(validateWhitehackFinding(f));
      }
      if (!res.ok) {
        status = "incomplete";
        errorCode = res.error_code ?? "probe_failed";
        errorDetail = res.error_detail ?? `Probe ${probe.probe_id} reported failure`;
      }
      if (totalBytes > caveats.maxBytes) {
        status = "incomplete";
        errorCode = "byte_budget_exceeded";
        errorDetail = `Total bytes ${totalBytes} exceeded warrant maxBytes=${caveats.maxBytes}`;
        skipped = probes.length - (i + 1);
        break;
      }
    } catch (err) {
      executed += 1;
      status = "error";
      errorCode = "transport_threw";
      errorDetail = assertSafeText(
        err instanceof Error ? err.message.slice(0, 240) : "transport error",
        "error_detail",
        { maxBytes: 512 },
      );
      skipped = probes.length - (i + 1);
      break;
    }
  }

  const endedAt = assertIsoUtc(nowFn(), "ended_at");
  const run: WhitehackRunV1 = {
    document_type: RUN_DOCUMENT_TYPE,
    run_id: assertSafeText(params.run_id, "run_id", { maxBytes: 128 }),
    scope_digest: recomputedScopeDigest,
    plan_digest: recomputedPlanDigest,
    warrant_digest: verifiedWarrant.warrantSha256,
    status,
    mode: "run",
    pinned_tools: params.pinnedTools,
    started_at: startedAt,
    ended_at: endedAt,
    probes_planned: probes.length,
    probes_executed: executed,
    probes_skipped: skipped,
    halt_observed: haltObserved,
    error_code: errorCode,
    error_detail: errorDetail,
    limits: [
      `effective wallFloor=${caveats.wallFloor}, depth=${verifiedWarrant.depth}, class=${caveats.operationClass}`,
      "execution enforces scope/warrant/HALT gates in-process; OS containment requires external Seatbelt/container",
    ],
  };

  return { run, findings, total_bytes_read: totalBytes };
}
