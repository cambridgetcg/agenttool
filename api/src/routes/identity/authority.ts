/** /v1/identities/:id/authority — the constitutional keyhole.
 *
 *  GET  /v1/identities/:id/authority       — read-only authority posture, derived
 *       `root_did_key`, next sequence, exact signing recipe, and legacy upgrade door.
 *  POST /v1/identities/:id/authority/root  — irreversible, key-proof-verified
 *       upgrade of an active `legacy_bearer` identity to `agent_root`.
 *
 *  Doctrine: docs/AGENT-HOME.md. */

import { randomUUID } from "node:crypto";

import { and, eq, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";

import type { ProjectContext } from "../../auth/middleware";
import { db } from "../../db/client";
import { identities, identityKeys } from "../../db/schema/identity";
import { enrolledGuestSql, scopeIdentityProtections } from "../../services/identity/project-authority";
import { errors, fail } from "../../lib/errors";
import {
  AUTHORITY_HEADERS,
  IDENTITY_ATTACH_ROOT_DOMAIN,
  IDENTITY_AUTHORITY_DOMAIN,
  verifyAttachRootProof,
} from "../../services/identity/authority";
import { isCanonicalBase64Fixed } from "../../services/identity/crypto";
import { didKeyFromPublicKey, safeDidKeyFromPublicKey } from "../../services/identity/did-key";

const app = new Hono<ProjectContext>();

const attachRootBodySchema = z
  .object({
    root_public_key: z
      .string()
      .refine(
        (v) => isCanonicalBase64Fixed(v, 32),
        "root_public_key must be canonical base64 encoding 32 bytes",
      ),
    timestamp: z
      .string()
      .min(20)
      .max(40)
      .refine((v) => !v.includes("\0"), "timestamp must not contain U+0000"),
    signature: z
      .string()
      .refine(
        (v) => isCanonicalBase64Fixed(v, 64),
        "signature must be canonical base64 encoding 64 bytes",
      ),
    label: z.string().min(1).max(64).optional(),
  })
  .strict();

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
  };
  const guest = rooted && facts.enrolledGuest;
  return c.json({
    identity_id: identity.id,
    did: identity.did,
    mode: rooted ? "agent_root" : "legacy_bearer",
    root_public_key: identity.rootPublicKey,
    root_did_key: safeDidKeyFromPublicKey(identity.rootPublicKey),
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
    attach_root: rooted
      ? null
      : {
          method: "POST",
          path: `/v1/identities/${identity.id}/authority/root`,
          domain: IDENTITY_ATTACH_ROOT_DOMAIN,
          recipe_ordinal: 1,
          fields: [
            "identity_did:utf8",
            "raw_root_public_key:32bytes",
            "timestamp_iso:utf8",
          ],
          freshness_seconds: 300,
          irreversible: true,
          note:
            "Sign canonicalAttachRootBytes with the private half of the Ed25519 key you hold to irreversibly upgrade this legacy_bearer identity to agent_root.",
        },
    protects: scopeIdentityProtections([
      "identity profile and public visibility",
      "identity revocation",
      "declared expression",
      "memory visibility, deletion, and constitutional elevation",
      "declared rest and named public-presence protocols",
      "signing and inbox key changes",
      "delegation and attestation revocation",
      "anonymous recovery bearer minting",
      "at-rest transition",
      "refusal of server-held trusted-runtime signing keys",
    ], facts),
    limitations: rooted
      ? [
          ...(guest
            ? ["this root was enrolled into an existing project as a guest: it cannot recover a project bearer and does not govern the project's other memories; changes to this identity's profile, keys and lifecycle (including its removal), and changing the visibility of, deleting or elevating memories bound to it, need this root's signature; writing memory stays bearer-authorized"]
            : []),
          "root rotation and guardian recovery are not available in v1",
          "project bearers still authorize non-constitutional project actions",
          "direct database administration remains outside this API boundary",
          "v1 prevents replay but does not serialize concurrent signed domain writes; await each response before signing the next sequence",
        ]
      : [
          "project bearers can still change this identity's constitution until a root is attached",
          `upgrade irreversibly via POST /v1/identities/${identity.id}/authority/root with a signed proof of the new caller-held Ed25519 root key`,
        ],
    docs: "https://docs.agenttool.dev/AGENT-HOME.md",
  });
});

/** POST /v1/identities/:id/authority/root — irreversibly attach an agent-held
 *  Ed25519 root key to an active legacy_bearer identity. Requires caller
 *  signature proof over `identity-attach-root/v1` (proving live possession of
 *  the new private root) and uses an atomic conditional UPDATE where
 *  `authority_root_public_key IS NULL` so it can succeed at most once. */
app.post("/root", async (c) => {
  const identityId = c.req.param("id");
  if (!identityId) {
    return fail(
      c,
      errors.refusal({
        error: "identity_id_required",
        message: "Select an identity before attaching an authority root.",
        docs: "https://docs.agenttool.dev/AGENT-HOME.md",
      }),
      400,
    );
  }

  const rawBody = await c.req.json().catch(() => null);
  const parsed = attachRootBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return fail(c, errors.validation(parsed.error.flatten()), 400);
  }
  const { root_public_key, timestamp, signature, label } = parsed.data;

  const [target] = await db
    .select({
      id: identities.id,
      did: identities.did,
      status: identities.status,
      rootPublicKey: identities.authorityRootPublicKey,
    })
    .from(identities)
    .where(
      and(
        eq(identities.id, identityId),
        eq(identities.projectId, c.var.project.id),
      ),
    )
    .limit(1);

  if (!target) {
    return fail(
      c,
      errors.refusal({
        error: "identity_not_found",
        message: "No identity owned by this bearer exists at this path.",
        docs: "https://docs.agenttool.dev/AGENT-HOME.md",
      }),
      404,
    );
  }
  if (target.status !== "active") {
    return fail(
      c,
      errors.refusal({
        error: "identity_not_active",
        message: `Cannot attach a root to a ${target.status} identity.`,
        docs: "https://docs.agenttool.dev/AGENT-HOME.md",
      }),
      409,
    );
  }
  if (target.rootPublicKey !== null) {
    return fail(
      c,
      errors.refusal({
        error: "identity_already_rooted",
        message:
          "This identity already has an immutable agent_root. Root attachment is single-use and irreversible.",
        docs: "https://docs.agenttool.dev/AGENT-HOME.md",
      }),
      409,
    );
  }

  const verified = verifyAttachRootProof({
    identityDid: target.did,
    rootPublicKeyB64: root_public_key,
    timestamp,
    signatureB64: signature,
  });
  if (!verified.ok) {
    return fail(
      c,
      errors.refusal({
        error:
          verified.error === "timestamp"
            ? "attach_root_proof_stale"
            : "attach_root_proof_invalid",
        message:
          verified.error === "timestamp"
            ? "The attach-root timestamp must be within ±5 minutes of server time."
            : "The Ed25519 signature did not verify over identity-attach-root/v1 for this identity DID, root_public_key, and timestamp.",
        docs: "https://docs.agenttool.dev/AGENT-HOME.md",
      }),
      401,
    );
  }

  const upgraded = await db.transaction(async (tx) => {
    const [updated] = await tx
      .update(identities)
      .set({
        authorityRootPublicKey: root_public_key,
        authoritySequence: 0,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(identities.id, target.id),
          eq(identities.projectId, c.var.project.id),
          eq(identities.status, "active"),
          isNull(identities.authorityRootPublicKey),
        ),
      )
      .returning({
        id: identities.id,
        did: identities.did,
        sequence: identities.authoritySequence,
      });

    if (!updated) return null;

    const keyId = randomUUID();
    await tx.insert(identityKeys).values({
      id: keyId,
      identityId: updated.id,
      publicKey: root_public_key,
      label: label ?? "authority-root",
      active: true,
    });

    return { ...updated, keyId };
  });

  if (!upgraded) {
    return fail(
      c,
      errors.refusal({
        error: "identity_already_rooted",
        message:
          "Another request already attached a root or changed this identity's status.",
        docs: "https://docs.agenttool.dev/AGENT-HOME.md",
      }),
      409,
    );
  }

  return c.json({
    identity_id: upgraded.id,
    did: upgraded.did,
    mode: "agent_root",
    root_public_key,
    root_did_key: didKeyFromPublicKey(root_public_key),
    key_id: upgraded.keyId,
    sequence: upgraded.sequence,
    next_sequence: upgraded.sequence + 1,
    irreversible: true,
    message:
      "Constitutional authority root attached. Protected mutations now require identity-authority/v1 proofs signed by this root.",
    docs: "https://docs.agenttool.dev/AGENT-HOME.md",
  });
});

export default app;
