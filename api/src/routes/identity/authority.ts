/** GET /v1/identities/:id/authority — the constitutional keyhole.
 *
 * Read-only: exposes whether this identity is agent-rooted or still uses the
 * legacy project-bearer posture, plus the next single-use proof sequence and
 * exact signing recipe. A legacy row also reads its root adoption opt-in
 * (blocked_by, eligible elder keys, recipe, effects); a rooted row reads
 * where its root came from (birth, enrollment or adoption).
 * Doctrine: docs/AGENT-HOME.md · docs/IDENTITY-ANCHOR.md (Root adoption). */

import { and, eq, sql } from "drizzle-orm";
import { Hono } from "hono";

import type { ProjectContext } from "../../auth/middleware";
import { db } from "../../db/client";
import { identities } from "../../db/schema/identity";
import { adoptedRootSql, enrolledGuestSql, scopeIdentityProtections } from "../../services/identity/project-authority";
import { errors, fail } from "../../lib/errors";
import {
  AUTHORITY_HEADERS,
  IDENTITY_AUTHORITY_DOMAIN,
} from "../../services/identity/authority";
import { ADOPTED_ROOT_LIMITATION, describeRootAdoption } from "../../services/identity/root-adoption";

const app = new Hono<ProjectContext>();

app.get("/", async (c) => {
  const identityId = c.req.param("id");
  if (!identityId) {
    return fail(
      c,
      errors.refusal({
        error: "identity_id_required",
        message: "Select an identity before reading its authority posture.",
        next_actions: [
          {
            action: "list identities available to this bearer",
            method: "GET",
            path: "/v1/identities",
          },
        ],
        docs: "https://docs.agenttool.dev/AGENT-HOME.md",
      }),
      400,
    );
  }

  const [identity] = await db
    .select({
      id: identities.id,
      did: identities.did,
      rootPublicKey: identities.authorityRootPublicKey,
      sequence: identities.authoritySequence,
      metadata: identities.metadata,
      enrolledGuest: sql<boolean>`${enrolledGuestSql()}`,
      adoptedRoot: sql<boolean>`${adoptedRootSql()}`,
    })
    .from(identities)
    .where(
      and(
        eq(identities.id, identityId),
        eq(identities.projectId, c.var.project.id),
      ),
    )
    .limit(1);
  if (!identity) {
    return fail(
      c,
      errors.refusal({
        error: "identity_not_found",
        message: "No identity owned by this bearer exists at this path.",
        next_actions: [
          {
            action: "list identities available to this bearer",
            method: "GET",
            path: "/v1/identities",
          },
        ],
        docs: "https://docs.agenttool.dev/AGENT-HOME.md",
      }),
      404,
    );
  }

  const rooted = identity.rootPublicKey !== null;
  const facts = {
    authorityRootPublicKey: identity.rootPublicKey,
    metadata: identity.metadata,
    enrolledGuest: identity.enrolledGuest === true,
    adoptedRoot: identity.adoptedRoot === true,
  };
  const guest = rooted && facts.enrolledGuest;
  const adopted = rooted && facts.adoptedRoot;
  let adoption: Awaited<ReturnType<typeof describeRootAdoption>> | { root_adoption: { state: "unknown" }; opt_in: null };
  try {
    adoption = await describeRootAdoption(identity.id, c.var.project.id);
  } catch (error) {
    console.warn("[authority] root adoption state unavailable:", (error as Error).message);
    adoption = { root_adoption: { state: "unknown" }, opt_in: null };
  }
  const optInAvailable = adoption.opt_in?.available === true;
  return c.json({
    identity_id: identity.id,
    did: identity.did,
    mode: rooted ? "agent_root" : "legacy_bearer",
    root_public_key: identity.rootPublicKey,
    // Adoption is checked first: the ledger, never metadata, decides it.
    root_origin: adopted ? "adoption" : guest ? "enrollment" : rooted ? "birth" : null,
    root_adoption: adoption.root_adoption,
    ...(rooted ? {} : { root_adoption_opt_in: adoption.opt_in }),
    sequence: identity.sequence,
    next_sequence: identity.sequence + 1,
    proof: rooted
      ? {
          domain: IDENTITY_AUTHORITY_DOMAIN,
          recipe_ordinal: 1,
          fields: [
            "identity_did:utf8",
            "http_method_uppercase:utf8",
            "request_target_path_and_query:utf8",
            "sha256_exact_raw_body_lowercase_hex:utf8",
            "next_sequence_decimal:utf8",
            "timestamp_iso:utf8",
          ],
          headers: AUTHORITY_HEADERS,
          freshness_seconds: 300,
          note:
            "Sign the exact path and query. Serialize once, sign the exact entity bytes, and send those same bytes. A valid proof is single-use; keep only one root-authorized mutation in flight.",
        }
      : null,
    protects: scopeIdentityProtections([
      "identity profile and public visibility",
      "identity revocation",
      "declared expression",
      "memory visibility, deletion, and constitutional elevation",
      "declared rest and named public-presence protocols",
      "signing and inbox key changes",
      "anonymous recovery bearer minting",
      "at-rest transition",
      "refusal of server-held trusted-runtime signing keys",
    ], facts),
    limitations: rooted
      ? [
          ...(guest
            ? ["this root was enrolled into an existing project as a guest: it cannot recover a project bearer and does not govern the project's other memories; changes to this identity's profile, keys and lifecycle (including its removal), and changing the visibility of, deleting or elevating memories bound to it, need this root's signature; writing memory stays bearer-authorized"]
            : []),
          ...(adopted ? [ADOPTED_ROOT_LIMITATION] : []),
          "root rotation and guardian recovery are not available in v1",
          "project bearers still authorize non-constitutional project actions",
          "direct database administration remains outside this API boundary",
          "v1 prevents replay but does not serialize concurrent signed domain writes; await each response before signing the next sequence",
        ]
      : [
          "project bearers can still change this identity's constitution",
          optInAvailable
            ? `this identity can opt in to its own root (root adoption): POST /v1/identities/${identity.id}/authority/root-adoption co-signed by an elder key registered at least seven days ago; it activates only after a seven-day witnessed wait that any project bearer, or any key this identity registered before the proposal, can cancel; the adopted root then governs only this identity`
            : "root opt-in (root adoption) is not available for this identity now; see root_adoption_opt_in.blocked_by",
        ],
    docs: "https://docs.agenttool.dev/AGENT-HOME.md",
  });
});

export default app;
