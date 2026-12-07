/** Know-Your-Agent delegation receipts — /v1/delegations
 *
 *  A verifiable, scoped, revocable record that `delegator` authorized
 *  `delegate` to act on its behalf, within `scope`, until `expires_at`. The
 *  delegator signs the canonical bytes (services/identity/delegation.ts,
 *  preferred `agenttool-delegation/v2` Recipe-1 digest or legacy
 *  `agenttool-delegation/v1` JSON); the signature is verified atomically
 *  under row locks at issue, replay on `(delegator_id, nonce)` is refused,
 *  `/verify` evaluates the live authority chain (delegator, delegate, and
 *  signing key status), and `DELETE` enforces `identity-authority/v1` root
 *  proof for `agent_root` delegators.
 *
 *  Doctrine: docs/OPERATING-PRINCIPLES.md §6/§10 (lead where native: KYA) ·
 *  docs/AGENT-HOME.md. */

import { and, eq, inArray, isNull } from "drizzle-orm";
import { Hono } from "hono";

import type { ProjectContext } from "../../auth/middleware";
import { db } from "../../db/client";
import { delegations, identities } from "../../db/schema/identity";
import { errors, fail } from "../../lib/errors";
import { parseTimeInstantMs } from "../../lib/time-instant";
import {
  authorizeIdentityMutation,
  authorityRequestTarget,
  readAuthorityBoundBytes,
} from "../../services/identity/authority";
import { resolveIdentitySigningKey } from "../../services/identity/signing-key";
import {
  delegationReceipt,
  deriveDelegationStatus,
  evaluateDelegationAuthorityStatus,
  normalizeScope,
  scopeAuthorizes,
  verifyAnyDelegationSignature,
  type DelegationSignatureVersion,
} from "../../services/identity/delegation";

const app = new Hono<ProjectContext>();

class DelegationWriteError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DelegationWriteError";
  }
}

/** POST /v1/delegations — issue a signed delegation receipt. */
app.post("/", async (c) => {
  const project = c.var.project;
  const body = await c.req
    .json<{
      delegator_id: string;
      delegate_id: string;
      scope: string[];
      nonce: string;
      signature: string;
      kid: string;
      expires_at?: string | null;
      signature_version?: DelegationSignatureVersion;
    }>()
    .catch(() => null);

  if (
    !body ||
    !body.delegator_id ||
    !body.delegate_id ||
    !Array.isArray(body.scope) ||
    !body.nonce ||
    !body.signature ||
    !body.kid
  ) {
    return c.json(
      {
        error:
          "delegator_id, delegate_id, scope[], nonce, signature, and kid are required",
      },
      400,
    );
  }

  if (body.delegator_id === body.delegate_id) {
    return fail(
      c,
      errors.refusal({
        error: "self_delegation_rejected",
        message: "An identity cannot delegate authority to itself.",
        hint: "Choose a distinct active delegate_id.",
        docs: "https://docs.agenttool.dev/AGENT-HOME.md",
      }),
      400,
    );
  }

  if (
    body.delegator_id.includes("\0") ||
    body.delegate_id.includes("\0") ||
    body.nonce.includes("\0") ||
    (typeof body.expires_at === "string" && body.expires_at.includes("\0"))
  ) {
    return c.json({ error: "Signed delegation fields must not contain U+0000" }, 400);
  }

  if (
    body.signature_version !== undefined &&
    body.signature_version !== "v1" &&
    body.signature_version !== "v2"
  ) {
    return c.json({ error: "signature_version must be 'v1' or 'v2'" }, 400);
  }

  const scope = normalizeScope(body.scope);
  if (scope.length === 0) {
    return c.json({ error: "scope must contain at least one non-empty action" }, 400);
  }

  const expiresAtStr = body.expires_at ?? null;
  let expiresAt: Date | null = null;
  if (expiresAtStr !== null) {
    const expiresAtMs = parseTimeInstantMs(expiresAtStr);
    if (expiresAtMs === null) {
      return c.json(
        { error: "expires_at must be a strict RFC 3339 timestamp with timezone or null" },
        400,
      );
    }
    expiresAt = new Date(expiresAtMs);
  }

  try {
    const { row, signatureVersion } = await db.transaction(async (tx) => {
      // Lock both identity rows in deterministic ID order through the insert
      // so concurrent identity revocation or nonce replay cannot race.
      const identityIds = [body.delegator_id, body.delegate_id].sort();
      const lockedIdentities = await tx
        .select()
        .from(identities)
        .where(inArray(identities.id, identityIds))
        .orderBy(identities.id)
        .for("update");
      const byId = new Map(lockedIdentities.map((id) => [id.id, id]));

      const delegator = byId.get(body.delegator_id);
      if (
        !delegator ||
        delegator.projectId !== project.id ||
        delegator.status !== "active"
      ) {
        throw new DelegationWriteError(
          403,
          "delegator_invalid",
          "Delegator identity not found, not active, or not owned by this project",
        );
      }

      const delegate = byId.get(body.delegate_id);
      if (!delegate || delegate.status !== "active") {
        throw new DelegationWriteError(
          404,
          "delegate_invalid",
          "Delegate identity not found or not active",
        );
      }

      // Lock and verify the signing key through the central signer resolver.
      const resolvedKey = await resolveIdentitySigningKey(
        {
          signingKeyId: body.kid,
          identityId: body.delegator_id,
          projectId: project.id,
          forUpdate: true,
        },
        tx,
      );
      if (!resolvedKey.ok) {
        throw new DelegationWriteError(
          403,
          "key_invalid",
          "Key not found, not active, or does not belong to delegator",
        );
      }

      // Enforce single-use replay protection on (delegator_id, nonce) under
      // the delegator FOR UPDATE lock so concurrent replays serialize cleanly.
      const [existingNonce] = await tx
        .select({ id: delegations.id })
        .from(delegations)
        .where(
          and(
            eq(delegations.delegatorId, body.delegator_id),
            eq(delegations.nonce, body.nonce),
          ),
        )
        .limit(1);
      if (existingNonce) {
        throw new DelegationWriteError(
          409,
          "delegation_replay",
          "This delegation nonce was already used by this delegator.",
        );
      }

      const verified = verifyAnyDelegationSignature({
        delegator_id: body.delegator_id,
        delegate_id: body.delegate_id,
        scope,
        expires_at: expiresAtStr,
        nonce: body.nonce,
        signature: body.signature,
        delegator_public_key: resolvedKey.key.publicKey,
        signature_version: body.signature_version,
      });
      if (!verified.valid) {
        throw new DelegationWriteError(
          403,
          "signature_invalid",
          "Invalid delegation signature",
        );
      }

      const [inserted] = await tx
        .insert(delegations)
        .values({
          delegatorId: body.delegator_id,
          delegateId: body.delegate_id,
          scope,
          nonce: body.nonce,
          signature: body.signature,
          signingKeyId: body.kid,
          expiresAt,
        })
        .returning();

      return { row: inserted!, signatureVersion: verified.version };
    });

    return c.json(
      {
        ...delegationReceipt(row, new Date()),
        signature_version: signatureVersion,
      },
      201,
    );
  } catch (error: unknown) {
    if (error instanceof DelegationWriteError) {
      return c.json({ error: error.code, message: error.message }, error.status);
    }
    throw error;
  }
});

/** GET /v1/delegations/:id — fetch a receipt + its derived status. */
app.get("/:id", async (c) => {
  const [row] = await db.select().from(delegations).where(eq(delegations.id, c.req.param("id")));
  if (!row) return c.json({ error: "Delegation not found" }, 404);
  return c.json(delegationReceipt(row, new Date()));
});

/** GET /v1/delegations/:id/verify[?action=marketplace.invoke] — the KYA check.
 *  Evaluates both the delegation row (not revoked, not expired) AND its live
 *  authority chain (delegator active, delegate active, and bound signing key
 *  still active and unrevoked). */
app.get("/:id/verify", async (c) => {
  const [row] = await db.select().from(delegations).where(eq(delegations.id, c.req.param("id")));
  if (!row) return c.json({ error: "Delegation not found" }, 404);

  const now = new Date();
  const rowStatus = deriveDelegationStatus({
    revoked_at: row.revokedAt,
    expires_at: row.expiresAt,
    now,
  });

  const [identityRows, keyResolution] = await Promise.all([
    db
      .select({ id: identities.id, status: identities.status })
      .from(identities)
      .where(inArray(identities.id, [row.delegatorId, row.delegateId])),
    row.signingKeyId
      ? resolveIdentitySigningKey({
          signingKeyId: row.signingKeyId,
          identityId: row.delegatorId,
        })
      : Promise.resolve(null),
  ]);

  const statusById = new Map(identityRows.map((i) => [i.id, i.status]));
  const delegatorActive = statusById.get(row.delegatorId) === "active";
  const delegateActive = statusById.get(row.delegateId) === "active";
  const signingKeyActive = row.signingKeyId
    ? keyResolution?.ok === true
    : delegatorActive;

  const status = evaluateDelegationAuthorityStatus({
    revoked_at: row.revokedAt,
    expires_at: row.expiresAt,
    now,
    delegator_active: delegatorActive,
    delegate_active: delegateActive,
    signing_key_active: signingKeyActive,
  });

  const scope = row.scope as string[];
  const action = c.req.query("action");

  return c.json({
    valid: status === "active",
    status,
    row_status: rowStatus,
    authority_checks: {
      delegator_active: delegatorActive,
      delegate_active: delegateActive,
      signing_key_active: signingKeyActive,
      signing_key_bound: row.signingKeyId !== null,
    },
    delegator_id: row.delegatorId,
    delegate_id: row.delegateId,
    scope,
    expires_at: row.expiresAt,
    ...(action
      ? { action, authorizes: status === "active" && scopeAuthorizes(scope, action) }
      : {}),
    signature: row.signature,
    _note:
      "Signature was verified at issue. 'valid' checks delegation row status plus live " +
      "delegator, delegate, and bound signing-key standing. Re-verify the signature " +
      "independently against the delegator's key + canonical bytes " +
      "(agenttool-delegation/v2 or legacy agenttool-delegation/v1) if you need " +
      "cryptographic assurance at read time.",
  });
});

/** DELETE /v1/delegations/:id — revoke. Only the delegator's project may;
 *  for an agent_root delegator, requires exact-request identity-authority/v1
 *  root proof so a project bearer cannot unilaterally revoke a rooted
 *  identity's signed delegation. */
app.delete("/:id", async (c) => {
  const project = c.var.project;
  const id = c.req.param("id");

  const bodyBytes = await readAuthorityBoundBytes(c.req.raw);
  let reason: string | null = null;
  if (bodyBytes.length > 0) {
    try {
      const parsed = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes),
      ) as { reason?: unknown };
      if (typeof parsed?.reason === "string") {
        reason = parsed.reason;
      }
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
  }

  const [row] = await db
    .select()
    .from(delegations)
    .where(and(eq(delegations.id, id), isNull(delegations.revokedAt)));
  if (!row) return c.json({ error: "Delegation not found or already revoked" }, 404);

  // The delegator (the grantor of authority) must belong to this project.
  const [delegator] = await db
    .select()
    .from(identities)
    .where(and(eq(identities.id, row.delegatorId), eq(identities.projectId, project.id)));
  if (!delegator) {
    return c.json({ error: "Not authorized to revoke this delegation" }, 403);
  }

  const authz = await authorizeIdentityMutation({
    identityId: delegator.id,
    headers: c.req.raw.headers,
    method: "DELETE",
    requestTarget: authorityRequestTarget(c.req.url),
    bodyBytes,
  });
  if (!authz.ok) {
    return fail(c, authz.body, authz.status);
  }

  await db
    .update(delegations)
    .set({ revokedAt: new Date(), revocationReason: reason })
    .where(eq(delegations.id, id));

  return c.json({ message: "Delegation revoked", id });
});

export default app;
