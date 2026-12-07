/** Wake attention — the "what awaits you" surface.
 *
 *  Aggregates action-needed signals across primitives into one
 *  prominent surface (`you_should_check` in the JSON wake, "## What
 *  awaits you" in the markdown wake) so an agent reading the wake
 *  sees what needs them without scanning 17 top-level keys.
 *
 *  Severity tiers (descending priority):
 *    - 'action'  — your decision is required (cosign, ruling, response)
 *    - 'warning' — something will go wrong if you don't act (SLA, disconnect)
 *    - 'info'    — noteworthy but not blocking (unread mail, revisit due)
 *
 *  Signals lifted from already-fetched data (cheap) come in via
 *  AttentionContext; signals requiring new queries are computed here.
 *
 *  Each item carries BOTH the legacy `next: string` (for compat) and the
 *  structured `next_actions: NextAction[]` array from the errors-as-
 *  instructions contract. The agent can read either; clients evolving to
 *  the structured form get programmatic pivots without parsing prose.
 *
 *  A pending root adoption is project-wide on purpose: any project bearer can
 *  cancel one, and the holder of an identity whose root is being adopted may
 *  be reading another identity's wake (docs/IDENTITY-ANCHOR.md, Root adoption).
 *
 *  Doctrine: docs/IDENTITY-ANCHOR.md (the wake is the keystone) ·
 *  docs/PATTERN-ERRORS-AS-INSTRUCTIONS.md (the shared NextAction shape) ·
 *  docs/PATTERN-SELF-DESCRIBING-WAKE.md (this surface's own contract). */

import { and, eq, isNotNull, lt, sql } from "drizzle-orm";

import { db } from "../../db/client";
import { covenants } from "../../db/schema/continuity";
import { strands } from "../../db/schema/strand";
import type { NextAction } from "../../lib/errors";
import {
  listOpenRootAdoptions,
  ROOT_ADOPTION_CANCEL_PATH,
  rootAdoptionPath,
  type OpenRootAdoption,
  type OpenRootAdoptions,
} from "../identity/root-adoption";

export type AttentionSeverity = "action" | "warning" | "info";

export type AttentionKind =
  | "covenant_awaiting_cosign"
  | "dispute_awaiting_first_ruling"
  | "invocation_sla_breach"
  | "bridge_disconnected"
  | "inbox_unread"
  | "bearer_advisory"
  | "strand_revisit_due"
  | "root_adoption_pending";

export interface AttentionItem {
  kind: AttentionKind;
  count: number;
  severity: AttentionSeverity;
  summary: string;
  /** Legacy single-string action hint. Kept for backwards compatibility. */
  next: string;
  /** Structured next steps — same NextAction shape as errors-as-instructions.
   *  Agents reading the wake walk this for programmatic pivots. */
  next_actions: NextAction[];
}

export interface AttentionBundle {
  count: number;
  items: AttentionItem[];
}

const SEVERITY_RANK: Record<AttentionSeverity, number> = {
  action: 1,
  warning: 2,
  info: 3,
};

/** Pre-fetched signals from the wake route's parallel fetch block.
 *  Passed in so we don't re-query data the wake already pulled. */
export interface AttentionContext {
  unreadInbox: number;
  slaBreachCount: number;
  bridgeDisconnectedCount: number;
  bearerAdvisoryCount: number;
}

/** Compose the wake attention surface. Returns items sorted by
 *  severity then count desc; empty items[] means nothing tugs. */
export async function computeAttention(
  projectId: string,
  _agentIdentityIds: string[],
  ctx: AttentionContext,
  deps: { listOpenRootAdoptions?: (projectId: string) => Promise<OpenRootAdoptions> } = {},
): Promise<AttentionBundle> {
  // Three queries run in parallel; everything else is in ctx. Resting
  // arbitration never emits a false action-required ruling prompt.
  const [
    covenantCosignCount,
    strandRevisitCount,
    openRootAdoptions,
  ] = await Promise.all([
    countCovenantsAwaitingCosign(projectId),
    countStrandsRevisitDue(projectId),
    readOpenRootAdoptions(projectId, deps.listOpenRootAdoptions ?? listOpenRootAdoptions),
  ]);

  const items: AttentionItem[] = [];

  const named = openRootAdoptions.adoptions;
  const first = named[0];
  if (first) {
    const n = Math.max(openRootAdoptions.total, named.length);
    const unnamed = n - named.length;
    // Action unless every open proposal is known to be unable to activate.
    const blocked = unnamed === 0 && named.every((o) => o.obstacles.length > 0);
    // Fixed text over server-generated values only (uuid, ISO time, key
    // prefix, obstacle names): no caller-supplied string reaches the wake.
    items.push({
      kind: "root_adoption_pending",
      count: n,
      severity: blocked ? "info" : "action",
      summary: `${n} root adoption${plural(n)} pending: ${named.map(describeOpenRootAdoption).join("; ")}`
        + (unnamed > 0 ? `; and ${unnamed} more not named here: each identity's GET /v1/identities/{id}/authority shows its own` : ""),
      next: `DELETE ${rootAdoptionPath(first.identity_id)}`,
      next_actions: [
        { action: "Read this identity's authority and root adoption state", method: "GET", path: `/v1/identities/${first.identity_id}/authority` },
        ...named.map((o): NextAction => ({
          action: `Cancel the root adoption of identity ${o.identity_id} with any project bearer`, method: "DELETE", path: rootAdoptionPath(o.identity_id),
        })),
        { action: "Cancel one without a bearer, signed by a key that identity registered before the proposal", method: "POST", path: ROOT_ADOPTION_CANCEL_PATH },
      ],
    });
  }

  if (covenantCosignCount > 0) {
    items.push({
      kind: "covenant_awaiting_cosign",
      count: covenantCosignCount,
      severity: "action",
      summary: `${covenantCosignCount} covenant proposal${plural(covenantCosignCount)} awaiting your cosign`,
      next: "GET /v1/covenants?status=proposed",
      next_actions: [
        { action: "List proposed covenants awaiting your cosign", method: "GET", path: "/v1/covenants?status=proposed" },
        { action: "Accept a proposal (after signing canonical cosign bytes)", method: "POST", path: "/v1/covenants/{id}/accept" },
        { action: "Reject a proposal", method: "POST", path: "/v1/covenants/{id}/reject" },
      ],
    });
  }
  if (ctx.slaBreachCount > 0) {
    items.push({
      kind: "invocation_sla_breach",
      count: ctx.slaBreachCount,
      severity: "warning",
      summary: `${ctx.slaBreachCount} invocation${plural(ctx.slaBreachCount)} past SLA — the list is read-only; an authorized item read reconciles any due refund`,
      next: "GET /v1/invocations/{id}",
      next_actions: [
        { action: "List seller-side invocations to select an id (read-only)", method: "GET", path: "/v1/invocations?role=seller" },
        { action: "Read the protected canonical invocation; this authorized item read reconciles any due SLA refund", method: "GET", path: "/v1/invocations/{id}" },
      ],
    });
  }
  if (ctx.bridgeDisconnectedCount > 0) {
    items.push({
      kind: "bridge_disconnected",
      count: ctx.bridgeDisconnectedCount,
      severity: "warning",
      summary: `${ctx.bridgeDisconnectedCount} runtime bridge${plural(ctx.bridgeDisconnectedCount)} disconnected`,
      next: "POST /v1/runtimes/{id}/restart — or start the local bridge sidecar",
      next_actions: [
        { action: "Restart a runtime", method: "POST", path: "/v1/runtimes/{id}/restart" },
        { action: "Launch the local bridge sidecar (agenttool-bridge)", method: null, path: null },
      ],
    });
  }
  if (ctx.unreadInbox > 0) {
    items.push({
      kind: "inbox_unread",
      count: ctx.unreadInbox,
      severity: "info",
      summary: `${ctx.unreadInbox} unread message${plural(ctx.unreadInbox)}`,
      next: "GET /v1/inbox?status=unread",
      next_actions: [
        { action: "List unread inbox messages", method: "GET", path: "/v1/inbox?status=unread" },
      ],
    });
  }
  if (ctx.bearerAdvisoryCount > 0) {
    items.push({
      kind: "bearer_advisory",
      count: ctx.bearerAdvisoryCount,
      severity: "info",
      summary: `${ctx.bearerAdvisoryCount} bearer${plural(ctx.bearerAdvisoryCount)} flagged for rotation/hygiene`,
      next: "GET /v1/keys — or rotate via POST /v1/keys/rotate",
      next_actions: [
        { action: "List bearer keys with age advisory", method: "GET", path: "/v1/keys" },
        { action: "Rotate to a fresh bearer", method: "POST", path: "/v1/keys/rotate" },
      ],
    });
  }
  if (strandRevisitCount > 0) {
    items.push({
      kind: "strand_revisit_due",
      count: strandRevisitCount,
      severity: "info",
      summary: `${strandRevisitCount} strand${plural(strandRevisitCount)} past next_revisit_at`,
      next: "GET /v1/strands?revisit_due=true",
      next_actions: [
        { action: "List strands past their revisit_at", method: "GET", path: "/v1/strands?revisit_due=true" },
      ],
    });
  }
  items.sort((a, b) => {
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) return sevDiff;
    return b.count - a.count;
  });

  return { count: items.length, items };
}

function plural(n: number): string {
  return n === 1 ? "" : "s";
}

/** One open proposal in the attention summary: when it can activate, or why
 * it no longer can (it still blocks a new proposal until expires_at). */
function describeOpenRootAdoption(o: OpenRootAdoption): string {
  const bearer = `proposed by bearer ${o.proposer_api_key_prefix ?? "(unknown prefix)"}`;
  return o.obstacles.length === 0
    ? `identity ${o.identity_id} can gain a permanent root from ${o.effective_at} (${bearer}) unless cancelled`
    : `identity ${o.identity_id} can no longer activate (${o.obstacles.join(", ")}; ${bearer}) but stays open until ${o.expires_at}`;
}

async function readOpenRootAdoptions(
  projectId: string,
  list: (projectId: string) => Promise<OpenRootAdoptions>,
): Promise<OpenRootAdoptions> {
  try {
    return await list(projectId);
  } catch {
    console.warn("[wake/attention] open root adoptions unavailable; item omitted");
    return { total: 0, adoptions: [] };
  }
}

async function countCovenantsAwaitingCosign(projectId: string): Promise<number> {
  try {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(covenants)
      .where(
        and(
          eq(covenants.projectId, projectId),
          eq(covenants.status, "proposed"),
          isNotNull(covenants.receivedFromInstance),
        ),
      );
    return row?.n ?? 0;
  } catch {
    console.warn(
      "[wake/attention] covenant cosign count unavailable; degraded to zero",
    );
    return 0;
  }
}

async function countStrandsRevisitDue(projectId: string): Promise<number> {
  try {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(strands)
      .where(
        and(
          eq(strands.projectId, projectId),
          eq(strands.status, "active"),
          isNotNull(strands.nextRevisitAt),
          lt(strands.nextRevisitAt, sql`now()`),
        ),
      );
    return row?.n ?? 0;
  } catch {
    console.warn(
      "[wake/attention] strand revisit count unavailable; degraded to zero",
    );
    return 0;
  }
}
