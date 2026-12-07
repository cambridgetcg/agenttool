/** Signed, delayed, cancellable root adoption (identity-root-adoption/v1).
 *
 * A legacy_bearer identity (no authority root) can adopt a permanent agent
 * root of its own: the proposed root and an elder key (an active key of this
 * identity registered at least 168 hours earlier) co-sign an exact proposal;
 * after a 168-hour witnessed, cancellable wait the root signs a confirmation
 * and one transaction sets it. The adopted root is self-governing: it governs
 * this identity only and never speaks for the project (project-authority.ts
 * adoptedRootSql, driven by the identity.root_adoptions ledger).
 *
 * Every signature is checked before any database access: the signed DID is
 * derived from the lowercase identity UUID, never read from identities.did.
 * Verification is strict RFC 8032 (no ZIP215); this module must never use the
 * ZIP215-permissive helpers in ./crypto.
 *
 * Doctrine: docs/IDENTITY-ANCHOR.md (Root adoption) · docs/CANONICAL-BYTES.md. */
import { createHash } from "node:crypto";
import * as ed from "@noble/ed25519";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db/client";
import { identities } from "../../db/schema/identity";
import type { NextAction } from "../../lib/errors";
import { readStrictCorrespondenceJson } from "../correspondence/strict-json";
import { composeCanonicalBytes } from "../mathos/encode";
import { publishWakeEvent } from "../wake/push";
import { canonicalIdentityRegistrationProofDigest } from "./crypto";
import { isCanonicalEncodedBytes, RESERVED_IDENTITY_IDS, validEnrollmentOrigin } from "./enrollment";
import { constitutionRootSql, speaksForProjectSql } from "./project-authority";

export const ROOT_ADOPTION_DOMAIN = "identity-root-adoption/v1";
export const ROOT_ADOPTION_FORMAT = "agenttool-identity-root-adoption/v1";
export const ROOT_ADOPTION_SIGNER_ROLES = ["proposed_root", "elder_key", "cancelling_key"] as const;
export type RootAdoptionSignerRole = (typeof ROOT_ADOPTION_SIGNER_ROLES)[number];
/** Required, in this order, in the propose and confirm bodies. */
export const ROOT_ADOPTION_CONSEQUENCES = [
  "root_is_permanent",
  "root_loss_is_unrecoverable",
  "no_anonymous_project_bearer_recovery",
  "root_governs_this_identity_only",
  "existing_bearers_and_keys_remain",
] as const;
export const ROOT_ADOPTION_HEADERS = {
  root: "X-Agenttool-Root-Adoption-Root-Signature",
  elder: "X-Agenttool-Root-Adoption-Elder-Signature",
  cancel: "X-Agenttool-Root-Adoption-Cancel-Signature",
} as const;
export const ROOT_ADOPTION_MAX_BYTES = 4096;
/** ±5 minutes on the application clock, as in enrollment. */
export const ROOT_ADOPTION_PROOF_WINDOW_MS = 300_000;
/** The windows themselves live in SQL as hours (never days: a session time
 * zone with daylight saving would stretch a day). Seconds are for surfaces. */
export const ROOT_ADOPTION_WAIT_SECONDS = 604_800;
export const ROOT_ADOPTION_ELDER_MIN_AGE_SECONDS = 604_800;
export const ROOT_ADOPTION_CONFIRM_WINDOW_SECONDS = 604_800;
export const ROOT_ADOPTION_RECENT_KEYS_SECONDS = 1_209_600;
export const ROOT_ADOPTION_CANCEL_PATH = "/v1/identity/root-adoption/cancel";
export const ROOT_ADOPTION_DOCS = "https://docs.agenttool.dev/IDENTITY-ANCHOR.md#root-adoption";
export const rootAdoptionPath = (identityId: string) => `/v1/identities/${identityId}/authority/root-adoption`;
export const rootAdoptionConfirmPath = (identityId: string) => `${rootAdoptionPath(identityId)}/confirm`;

/** What a completed adoption cannot establish. Served on the keyhole, the
 * propose and confirm responses, and the docs. */
export const CANNOT_PROVE = [
  "that the holder of the adopted root is the same mind, process or person that used this identity before",
  "who held the project bearer that relayed the proposal or the confirmation",
  "that the elder key was registered by this identity's holder: imported keys carry no proof of possession, and server-generated keys were handed to whoever held a bearer",
  "that no one else holds a copy of the root or elder private key",
] as const;

export const ADOPTED_ROOT_GOVERNS = "this identity: its profile, keys, lifecycle and the memories bound to it";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isLowercaseUuid = (value: string) => UUID_RE.test(value);
const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest();
const utf8 = (value: string) => new TextEncoder().encode(value);

/** Lowercase hex SHA-256 of the raw 32 key bytes (the home/wake rule). */
export function rootFingerprintSha256(publicKeyB64: string): string {
  return sha256(Buffer.from(publicKeyB64, "base64")).toString("hex");
}

/** MATHOS recipe ordinal 1: sha256(domain 0x00 role 0x00 did 0x00 "POST"
 * 0x00 exact_path 0x00 origin 0x00 body_sha256_hex), no trailing NUL. Sign
 * these 32 digest bytes, never their hex. */
export function canonicalRootAdoptionBytes(input: {
  signerRole: RootAdoptionSignerRole;
  identityId: string;
  method: string;
  requestTarget: string;
  origin: string;
  bodyBytes: Uint8Array;
}): Uint8Array {
  if (!(ROOT_ADOPTION_SIGNER_ROLES as readonly string[]).includes(input.signerRole)) throw new Error("unknown root adoption signer role");
  if (!UUID_RE.test(input.identityId)) throw new Error("root adoption identity must be a lowercase canonical UUID");
  const method = input.method.toUpperCase();
  if (method !== "POST") throw new Error("root adoption acts are POST requests");
  for (const value of [input.signerRole, input.identityId, method, input.requestTarget, input.origin]) {
    if (value.includes("\0")) throw new Error("root adoption fields cannot contain U+0000");
  }
  if (!input.requestTarget.startsWith("/") || /[?#]/.test(input.requestTarget)) throw new Error("root adoption target must be an exact path");
  if (!validEnrollmentOrigin(input.origin)) throw new Error("root adoption origin must be a canonical HTTPS origin");
  return composeCanonicalBytes(1, ROOT_ADOPTION_DOMAIN, [
    utf8(input.signerRole), utf8(`did:at:${input.identityId}`), utf8(method), utf8(input.requestTarget),
    utf8(input.origin), utf8(sha256(input.bodyBytes).toString("hex")),
  ]);
}

/** Strict RFC 8032 verification after canonical-encoding checks: 86-char
 * unpadded base64url signature (64 bytes), 44-char padded base64 key (32 bytes). */
export function verifyRootAdoptionSignature(digest: Uint8Array, signatureB64url: string, publicKeyB64: string): boolean {
  if (typeof signatureB64url !== "string" || signatureB64url.length !== 86 || !isCanonicalEncodedBytes(signatureB64url, 64, "base64url")) return false;
  if (typeof publicKeyB64 !== "string" || publicKeyB64.length !== 44 || !isCanonicalEncodedBytes(publicKeyB64, 32, "base64")) return false;
  try {
    // ZIP215 admits small-order points that cannot establish key possession.
    return ed.verify(Buffer.from(signatureB64url, "base64url"), digest, Buffer.from(publicKeyB64, "base64"), { zip215: false });
  } catch {
    return false;
  }
}

/** Replay wall digest: the signer key is the root for propose and confirm and
 * the cancelling key for cancel. Stored only in identity.root_adoption_proofs. */
export function rootAdoptionReplayDigest(signerPublicKeyB64: string, nonceB64url: string): string {
  return Buffer.from(canonicalIdentityRegistrationProofDigest({
    domain: ROOT_ADOPTION_DOMAIN,
    rootPublicKey: Buffer.from(signerPublicKeyB64, "base64"),
    nonce: Buffer.from(nonceB64url, "base64url"),
  })).toString("hex");
}

const uuid = z.string().regex(UUID_RE);
const publicKey = z.string().length(44).refine(value => isCanonicalEncodedBytes(value, 32, "base64"));
const nonce = z.string().length(43).refine(value => isCanonicalEncodedBytes(value, 32, "base64url"));
const timestamp = z.string().length(24).refine(value => {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
});
const origin = z.string().max(512).refine(validEnrollmentOrigin);
const consequences = z.tuple([
  z.literal(ROOT_ADOPTION_CONSEQUENCES[0]), z.literal(ROOT_ADOPTION_CONSEQUENCES[1]), z.literal(ROOT_ADOPTION_CONSEQUENCES[2]),
  z.literal(ROOT_ADOPTION_CONSEQUENCES[3]), z.literal(ROOT_ADOPTION_CONSEQUENCES[4]),
]);
export const rootAdoptionProposeSchema = z.object({
  format: z.literal(ROOT_ADOPTION_FORMAT), act: z.literal("propose"), origin, project_id: uuid, identity_id: uuid,
  root_public_key: publicKey, elder_key_id: uuid, elder_public_key: publicKey, consequences, nonce, timestamp,
}).strict();
export const rootAdoptionConfirmSchema = z.object({
  format: z.literal(ROOT_ADOPTION_FORMAT), act: z.literal("confirm"), origin, project_id: uuid, identity_id: uuid,
  adoption_id: uuid, root_public_key: publicKey, consequences, nonce, timestamp,
}).strict();
/** Names no adoption_id: a locked-out holder may not know one, and a cancel
 * only restores the status quo. */
export const rootAdoptionCancelSchema = z.object({
  format: z.literal(ROOT_ADOPTION_FORMAT), act: z.literal("cancel"), origin, identity_id: uuid,
  signing_public_key: publicKey, nonce, timestamp,
}).strict();

export type RootAdoptionErrorStatus = 400 | 401 | 404 | 409 | 413 | 415 | 428 | 429 | 503;
export interface RootAdoptionErrorExtra {
  message?: string;
  hint?: string;
  details?: Record<string, unknown>;
  next_actions?: NextAction[];
}
export class RootAdoptionError extends Error {
  constructor(readonly code: string, readonly status: RootAdoptionErrorStatus, readonly extra: RootAdoptionErrorExtra = {}) {
    super(code);
    this.name = "RootAdoptionError";
  }
}

export type RootAdoptionDatabase = Pick<typeof db, "transaction" | "execute">;
export type RootAdoptionExecutor = Pick<typeof db, "execute">;
export interface RootAdoptionOptions {
  database?: RootAdoptionDatabase;
  /** Used only for the ±5 minute freshness check; windows use SQL now(). */
  now?: Date | (() => Date);
}

function instant(options: RootAdoptionOptions): Date {
  const now = typeof options.now === "function" ? options.now() : options.now ?? new Date();
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error("invalid root adoption clock");
  return now;
}
function fresh(value: string, options: RootAdoptionOptions): boolean {
  return Math.abs(instant(options).getTime() - Date.parse(value)) <= ROOT_ADOPTION_PROOF_WINDOW_MS;
}
async function parseBody<T>(bodyBytes: Uint8Array, schema: z.ZodType<T>): Promise<T> {
  const invalid = (field?: string) => new RootAdoptionError("root_adoption_invalid_request", 400, field ? { details: { field } } : {});
  if (!bodyBytes.length || bodyBytes.length > ROOT_ADOPTION_MAX_BYTES) throw invalid();
  // A UTF-8 decoder drops a leading byte order mark that the signatures and
  // witness digests cover, so the ledger's stored body would no longer be the
  // signed bytes. Refuse it rather than store a body that cannot re-verify.
  if (bodyBytes[0] === 0xef && bodyBytes[1] === 0xbb && bodyBytes[2] === 0xbf) throw invalid();
  let parsed: unknown;
  try {
    parsed = await readStrictCorrespondenceJson(new Request("https://root-adoption.invalid", { method: "POST", body: Buffer.from(bodyBytes) }));
  } catch {
    throw invalid();
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    const path = result.error.issues[0]?.path ?? [];
    throw invalid(path.length ? String(path[0]) : undefined);
  }
  return result.data;
}

/** Rows as an array (postgres-js) or under `rows` (pg-proxy, node-postgres). */
export function rowsOf<T = Record<string, unknown>>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  const rows = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? (rows as T[]) : [];
}
const first = <T = Record<string, unknown>>(result: unknown): T | undefined => rowsOf<T>(result)[0];

/** UTC ISO-8601 with milliseconds, formatted in SQL so no driver parser or
 * session time zone is involved. */
const iso = (expression: string) => sql.raw(`to_char((${expression}) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);

// ── Shared predicates (NOT EXISTS, never NOT IN: runtime key columns are nullable) ──
// Each judges a public key for one identity, so the elder (a key row), the
// proposed root and a canceller meet the same rule. They match by public key:
// identity_keys has no unique public key, so a test on one row's id or label
// would let a re-imported copy of the same key under another label slip past.

/** Held by the platform: the public key of a trusted runtime's wrapped key in
 * any project (only the platform chooses those keys), or of a key this
 * identity labelled `trusted-runtime:` (a label is caller-chosen, so a label
 * elsewhere disqualifies only its own identity's keys). */
const platformHeldTerms = (publicKey: SQL, identity: SQL) => [
  sql`EXISTS (SELECT 1 FROM agent_runtime.runtimes r JOIN identity.identity_keys t ON t.id = r.trusted_signing_key_id
    WHERE t.public_key = ${publicKey})`,
  sql`EXISTS (SELECT 1 FROM identity.identity_keys t WHERE t.identity_id = ${identity} AND t.public_key = ${publicKey}
    AND t.label LIKE 'trusted-runtime:%')`,
] as const;
const platformHeld = (publicKey: SQL, identity: SQL) => {
  const [runtimeKey, labelled] = platformHeldTerms(publicKey, identity);
  return sql`(${runtimeKey} OR ${labelled})`;
};
const notPlatformHeld = (publicKey: SQL, identity: SQL) => {
  const [runtimeKey, labelled] = platformHeldTerms(publicKey, identity);
  return sql`(NOT ${runtimeKey} AND NOT ${labelled})`;
};
/** A bridge signing key: a bridge sidecar signs whatever bytes the hosted hub
 * sends (bin/agenttool-bridge.ts). A runtime in this identity's own project
 * counts when it names the key by public key or kid, deleted runtimes
 * included; any bearer there can already veto by cancelling or revoking. A
 * runtime in another project counts only once a sidecar has completed the
 * bridge handshake with that public key: bridge_connected_at is set only after
 * the hub verifies the sidecar's signature and is never cleared, so it proves
 * the private half sits in a sidecar. A bridge another project merely declares
 * (POST /v1/runtimes stores bridge fields unchecked when no identity is named,
 * and kids and public keys are public) disqualifies nothing. */
const bridgeHeld = (publicKey: SQL, identity: SQL, kid?: SQL) => sql`EXISTS (SELECT 1 FROM agent_runtime.runtimes r
  WHERE (r.bridge_pubkey = ${publicKey} AND r.bridge_connected_at IS NOT NULL)
    OR (r.project_id = (SELECT bi.project_id FROM identity.identities bi WHERE bi.id = ${identity})
      AND (r.bridge_pubkey = ${publicKey}${kid ? sql` OR r.bridge_key_id = ${kid}` : sql``})))`;
/** The elder rule's key tests, for a key row aliased k. */
const elderPlatformHeld = platformHeld(sql.raw("k.public_key"), sql.raw("k.identity_id"));
const elderBridge = bridgeHeld(sql.raw("k.public_key"), sql.raw("k.identity_id"), sql.raw("k.id"));
const rootRevokedHere = (root: string, identityId: string) => sql`EXISTS (SELECT 1 FROM identity.identity_keys k
  WHERE k.identity_id = ${identityId}::uuid AND k.public_key = ${root}::text AND k.revoked_at IS NOT NULL)`;
const rootPlatformHeld = (root: string, identityId: string) => platformHeld(sql`${root}::text`, sql`${identityId}::uuid`);
const rootBridge = (root: string, identityId: string) => bridgeHeld(sql`${root}::text`, sql`${identityId}::uuid`);
/** Roots that govern the project's memory constitution (project-authority.ts
 * constitutionRootSql): founding roots and every root that is not provably
 * self-governing. While one exists it guards the memories bound to a legacy
 * identity (authority.ts authorizeProjectConstitutionMutation); an adopted
 * root would take that latch for itself alone, so adoption is refused. */
const constitutionRoots = (project: SQL) => sql`(SELECT count(*)::int FROM identity.identities
  WHERE identities.project_id = ${project} AND ${constitutionRootSql()})`;
/** A live trusted runtime: what refuses a new proposal. */
const trustedRuntimeBound = (identityExpression: SQL) => sql`EXISTS (SELECT 1 FROM agent_runtime.runtimes r
  WHERE r.identity_id = ${identityExpression} AND r.mode = 'trusted' AND r.deleted_at IS NULL)`;
/** What blocks an open proposal (alias a): a trusted runtime that is live, or
 * that was bound since the proposal even if deleted since. Any project bearer
 * can delete a runtime (DELETE /v1/runtimes/:id), so binding one would
 * otherwise be a stop the proposer could lift. Runtime mode and identity are
 * fixed at creation, deleted_at is never cleared and rows are never removed. */
const runtimeBoundSinceProposal = sql.raw(`(r.identity_id = a.identity_id AND r.mode = 'trusted'
  AND (r.deleted_at IS NULL OR r.created_at >= a.proposed_at))`);
/** Anonymous cancel eligibility: the proposed root, or any non-platform key
 * this identity registered before the proposal, active or revoked, at any
 * revocation age. Bridge keys are user-held and allowed. */
const cancelEligible = (key: string) => sql`(a.root_public_key = ${key}::text OR EXISTS (
  SELECT 1 FROM identity.identity_keys k WHERE k.identity_id = a.identity_id AND k.public_key = ${key}::text
    AND k.created_at < a.proposed_at AND ${notPlatformHeld(sql.raw("k.public_key"), sql.raw("k.identity_id"))}))`;

// ── View (state and obstacles computed in SQL with now()) ──────────────────
const viewColumns = sql`a.id AS adoption_id, a.identity_id, a.root_public_key, a.elder_key_id,
  CASE WHEN a.activated_at IS NOT NULL THEN 'activated'
       WHEN a.closed_at IS NOT NULL THEN CASE WHEN a.close_reason = 'lapsed' THEN 'lapsed' ELSE 'cancelled' END
       WHEN now() >= a.expires_at THEN 'lapsed'
       WHEN now() >= a.effective_at THEN 'confirmable'
       ELSE 'pending' END AS state,
  (a.activated_at IS NULL AND a.closed_at IS NULL AND (pk.revoked_at IS NOT NULL OR (pk.expires_at IS NOT NULL AND pk.expires_at <= now()))) AS obstacle_proposer_bearer_revoked,
  (a.activated_at IS NULL AND a.closed_at IS NULL AND NOT EXISTS (SELECT 1 FROM identity.identity_keys ek
    WHERE ek.id = a.elder_key_id AND ek.active AND ek.revoked_at IS NULL)) AS obstacle_elder_key_revoked,
  (a.activated_at IS NULL AND a.closed_at IS NULL AND EXISTS (SELECT 1 FROM agent_runtime.runtimes r
    WHERE ${runtimeBoundSinceProposal})) AS obstacle_trusted_runtime_bound,
  (a.activated_at IS NULL AND a.closed_at IS NULL AND EXISTS (SELECT 1 FROM identity.identities vi
    WHERE vi.id = a.identity_id AND vi.status <> 'active')) AS obstacle_identity_not_active,
  (a.activated_at IS NULL AND a.closed_at IS NULL
    AND ${constitutionRoots(sql.raw("(SELECT vp.project_id FROM identity.identities vp WHERE vp.id = a.identity_id)"))} > 0) AS obstacle_project_constitution_root,
  pk.key_prefix AS proposer_api_key_prefix, ${iso("a.proposed_at")} AS proposed_at, ${iso("a.effective_at")} AS effective_at,
  ${iso("a.expires_at")} AS expires_at, ${iso("a.activated_at")} AS activated_at, ${iso("a.closed_at")} AS closed_at,
  a.close_reason, ck.key_prefix AS closed_by_api_key_prefix, a.closed_by_public_key`;
const viewFrom = sql`identity.root_adoptions a
  LEFT JOIN tools.api_keys pk ON pk.id = a.proposer_api_key_id
  LEFT JOIN tools.api_keys ck ON ck.id = a.closed_by_api_key_id`;

export type RootAdoptionState = "pending" | "confirmable" | "lapsed" | "cancelled" | "activated";
export const ROOT_ADOPTION_OBSTACLES = [
  "proposer_bearer_revoked", "elder_key_revoked", "trusted_runtime_bound", "identity_not_active", "project_constitution_root",
] as const;
export interface RootAdoptionView {
  adoption_id: string;
  state: RootAdoptionState;
  obstacles: Array<(typeof ROOT_ADOPTION_OBSTACLES)[number]>;
  root_public_key: string;
  root_fingerprint_sha256: string;
  elder_key_id: string;
  proposer_api_key_prefix: string | null;
  proposed_at: string;
  effective_at: string;
  expires_at: string;
  activated_at: string | null;
  closed_at: string | null;
  close_reason: string | null;
  closed_by_api_key_prefix: string | null;
  closed_by_public_key: string | null;
}
const STATES: readonly RootAdoptionState[] = ["pending", "confirmable", "lapsed", "cancelled", "activated"];

/** Map one SQL view row. Every obstacle is permanent within the API (bearer
 * and key revocation, expiry and leaving active status are one-way, a trusted
 * runtime bound since the proposal counts even once deleted, and a root, once
 * set, is immutable), so a row with obstacles can never confirm. */
export function toRootAdoptionView(row: Record<string, unknown>): RootAdoptionView {
  const state = String(row.state) as RootAdoptionState;
  if (!STATES.includes(state)) throw new Error("unknown root adoption state");
  const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
  const root = String(row.root_public_key);
  return {
    adoption_id: String(row.adoption_id),
    state,
    obstacles: ROOT_ADOPTION_OBSTACLES.filter(name => row[`obstacle_${name}`] === true),
    root_public_key: root,
    root_fingerprint_sha256: rootFingerprintSha256(root),
    elder_key_id: String(row.elder_key_id),
    proposer_api_key_prefix: text(row.proposer_api_key_prefix),
    proposed_at: String(row.proposed_at),
    effective_at: String(row.effective_at),
    expires_at: String(row.expires_at),
    activated_at: text(row.activated_at),
    closed_at: text(row.closed_at),
    close_reason: text(row.close_reason),
    closed_by_api_key_prefix: text(row.closed_by_api_key_prefix),
    closed_by_public_key: text(row.closed_by_public_key),
  };
}
async function readView(executor: RootAdoptionExecutor, adoptionId: string): Promise<RootAdoptionView> {
  const row = first(await executor.execute(sql`/* root-adoption:view */ SELECT ${viewColumns} FROM ${viewFrom} WHERE a.id = ${adoptionId}::uuid`));
  if (!row) throw new RootAdoptionError("root_adoption_state_changed", 409);
  return toRootAdoptionView(row);
}

// ── Witnesses ───────────────────────────────────────────────────────────────
/** Server-recorded chronicle witness written in the caller's transaction,
 * followed by an awaited wake event on the same handle (a failed statement
 * inside the transaction aborts the commit, so never void it). Shared with the
 * keyring witnesses in routes/identity/keys.ts. */
export async function writeRootAdoptionWitness(executor: RootAdoptionExecutor, input: {
  projectId: string;
  identityId: string;
  type: "note" | "seal";
  title: string;
  metadata: Record<string, unknown>;
  context: Record<string, unknown>;
}): Promise<string> {
  const row = first<{ id: string }>(await executor.execute(sql`/* root-adoption:witness */ INSERT INTO agent_continuity.chronicle
    (project_id, agent_id, type, title, metadata, occurred_at)
    VALUES (${input.projectId}::uuid, ${input.identityId}::uuid, ${input.type}::text, ${input.title}::text,
      ${JSON.stringify(input.metadata)}::jsonb, now()) RETURNING id`));
  if (!row) throw new Error("root adoption witness was not recorded");
  await publishWakeEvent({
    identity_id: input.identityId, key: "chronicle", kind: "entry_added",
    context: { entry_id: String(row.id), type: input.type, ...input.context },
  }, executor);
  return String(row.id);
}
/** Part F: server-recorded keyring witnesses, written in the same transaction
 * as the key write, so the aging of a key added from now on is visible before
 * anyone can lean on it. Keys registered before this shipped have no witness
 * (no backfill; IDENTITY-ANCHOR R8). elder_eligible_at is computed in SQL from
 * the stored created_at. The title names the kid, never the caller's label. */
export async function writeKeyringWitness(executor: RootAdoptionExecutor, input: {
  event: "added" | "revoked";
  projectId: string;
  identityId: string;
  kid: string;
  publicKey: string;
  label?: string;
  origin?: "server_generated" | "imported";
}): Promise<string> {
  if (input.event === "revoked") {
    return writeRootAdoptionWitness(executor, {
      projectId: input.projectId, identityId: input.identityId, type: "note", title: `Signing key revoked (${input.kid})`,
      metadata: { kind: "identity_key_revoked", kid: input.kid, public_key: input.publicKey },
      context: { keyring: "key_revoked" },
    });
  }
  const aged = first<{ elder_eligible_at: string }>(await executor.execute(sql`/* root-adoption:key-age */ SELECT
    ${iso("k.created_at + interval '168 hours'")} AS elder_eligible_at FROM identity.identity_keys k WHERE k.id = ${input.kid}::uuid`));
  return writeRootAdoptionWitness(executor, {
    projectId: input.projectId, identityId: input.identityId, type: "note", title: `Signing key added (${input.kid})`,
    metadata: { kind: "identity_key_added", kid: input.kid, label: input.label ?? null, public_key: input.publicKey,
      origin: input.origin ?? "imported", elder_eligible_at: aged?.elder_eligible_at ?? null },
    context: { keyring: "key_added" },
  });
}
async function witnessClosed(executor: RootAdoptionExecutor, projectId: string, identityId: string, view: RootAdoptionView) {
  const closer = view.close_reason === "cancelled_by_bearer" ? { closed_by_api_key_prefix: view.closed_by_api_key_prefix }
    : view.close_reason === "cancelled_by_held_key" ? { closed_by_public_key: view.closed_by_public_key } : {};
  await writeRootAdoptionWitness(executor, {
    projectId, identityId, type: "note", title: `Root adoption closed (${view.close_reason})`,
    metadata: { kind: "root_adoption_closed", adoption_id: view.adoption_id, close_reason: view.close_reason, ...closer, closed_at: view.closed_at },
    context: { root_adoption: "closed" },
  });
}

// ── Locked reads shared by the acts ────────────────────────────────────────
interface IdentityRow { id: string; project_id: string; status: string; authority_root_public_key: string | null; authority_sequence: string | number }
async function lockIdentity(tx: RootAdoptionExecutor, identityId: string, projectId: string | null): Promise<IdentityRow | undefined> {
  const project = projectId === null ? sql`` : sql` AND project_id = ${projectId}::uuid`;
  return first<IdentityRow>(await tx.execute(sql`/* root-adoption:identity */ SELECT id, project_id, status, authority_root_public_key,
    authority_sequence FROM identity.identities WHERE id = ${identityId}::uuid${project} FOR UPDATE`));
}
function requireAdoptable(identity: IdentityRow | undefined, identityId: string): IdentityRow {
  if (!identity) throw new RootAdoptionError("identity_not_found", 404);
  if (RESERVED_IDENTITY_IDS.has(identityId)) throw new RootAdoptionError("root_adoption_reserved_identity", 409);
  if (identity.status !== "active") {
    throw new RootAdoptionError("root_adoption_identity_not_active", 409, { details: { status: identity.status } });
  }
  if (identity.authority_root_public_key !== null) throw new RootAdoptionError("root_adoption_already_rooted", 409);
  return identity;
}
/** Lazily close open rows past expires_at, each with its witness. */
async function lapseExpired(tx: RootAdoptionExecutor, projectId: string, identityId: string) {
  const lapsed = rowsOf<{ id: string }>(await tx.execute(sql`/* root-adoption:lapse */ UPDATE identity.root_adoptions
    SET closed_at = now(), close_reason = 'lapsed'
    WHERE identity_id = ${identityId}::uuid AND activated_at IS NULL AND closed_at IS NULL AND expires_at <= now() RETURNING id`));
  for (const row of lapsed) await witnessClosed(tx, projectId, identityId, await readView(tx, String(row.id)));
}
async function lockOpenAdoption(tx: RootAdoptionExecutor, identityId: string) {
  return first(await tx.execute(sql`/* root-adoption:open */ SELECT ${viewColumns}, (a.expires_at <= now()) AS lapsed
    FROM ${viewFrom} WHERE a.identity_id = ${identityId}::uuid AND a.activated_at IS NULL AND a.closed_at IS NULL FOR UPDATE OF a`));
}
async function trustedRuntimeIds(tx: RootAdoptionExecutor, identityId: string): Promise<string[]> {
  return rowsOf<{ id: string }>(await tx.execute(sql`/* root-adoption:runtimes */ SELECT r.id FROM agent_runtime.runtimes r
    WHERE r.identity_id = ${identityId}::uuid AND r.mode = 'trusted' AND r.deleted_at IS NULL ORDER BY r.id`)).map(row => String(row.id));
}
/** Confirm's check: live, or bound since this proposal (deleted ones included). */
async function runtimeIdsSinceProposal(tx: RootAdoptionExecutor, adoptionId: string): Promise<string[]> {
  return rowsOf<{ id: string }>(await tx.execute(sql`/* root-adoption:runtimes */ SELECT r.id
    FROM identity.root_adoptions a JOIN agent_runtime.runtimes r ON ${runtimeBoundSinceProposal}
    WHERE a.id = ${adoptionId}::uuid ORDER BY r.id`)).map(row => String(row.id));
}
async function checkRootKey(tx: RootAdoptionExecutor, root: string, identityId: string) {
  const row = first<Record<string, boolean>>(await tx.execute(sql`/* root-adoption:root-key */ SELECT
    ${rootRevokedHere(root, identityId)} AS revoked_on_this_identity,
    ${rootPlatformHeld(root, identityId)} AS platform_held, ${rootBridge(root, identityId)} AS bridge_signing_key`));
  for (const reason of ["revoked_on_this_identity", "platform_held", "bridge_signing_key"] as const) {
    if (row?.[reason] === true) throw new RootAdoptionError("root_adoption_root_key_ineligible", 409, { details: { reason } });
  }
}
/** Refuse while the project has a constitution root: adoption would move the
 * memories bound to this identity out of that root's governance. */
async function requireNoConstitutionRoot(tx: RootAdoptionExecutor, projectId: string, nextActions: NextAction[]) {
  const row = first<{ roots: number | string }>(await tx.execute(sql`/* root-adoption:constitution */ SELECT
    ${constitutionRoots(sql`${projectId}::uuid`)} AS roots`));
  if (!row) throw new Error("root adoption constitution roots were not read");
  const roots = Number(row.roots);
  if (roots !== 0) {
    throw new RootAdoptionError("root_adoption_project_constitution_root", 409, {
      details: { constitution_roots: roots },
      hint: "A root in this project governs its memory constitution, including the memories bound to this identity; an adopted root would take that governance for itself alone. Root adoption is available only in a project without a constitution root.",
      next_actions: nextActions,
    });
  }
}
async function claimProof(tx: RootAdoptionExecutor, input: { adoptionId: string; act: "propose" | "confirm" | "cancel"; signer: string; nonce: string }) {
  await tx.execute(sql`/* root-adoption:proof */ INSERT INTO identity.root_adoption_proofs
    (proof_digest, adoption_id, act, signer_public_key, nonce_sha256)
    VALUES (${rootAdoptionReplayDigest(input.signer, input.nonce)}::text, ${input.adoptionId}::uuid, ${input.act}::text,
      ${input.signer}::text, ${sha256(Buffer.from(input.nonce, "base64url")).toString("hex")}::text)`);
}

interface PgErrorShape { code?: string; constraint_name?: string; cause?: { code?: string; constraint_name?: string } }
function pgError(error: unknown): { code?: string; constraint?: string } {
  const e = (error ?? {}) as PgErrorShape;
  return { code: e.code ?? e.cause?.code, constraint: e.constraint_name ?? e.cause?.constraint_name };
}
/** Map database refusals to stable codes; anything else becomes a 503 at the route. */
function mapDatabaseError(error: unknown, act: "propose" | "confirm" | "cancel"): never {
  if (error instanceof RootAdoptionError) throw error;
  const { code, constraint } = pgError(error);
  if (code === "23505" && constraint === "root_adoption_proofs_pkey") throw new RootAdoptionError("root_adoption_proof_replayed", 409);
  if (code === "23505" && constraint === "root_adoptions_one_open_per_identity") throw new RootAdoptionError("root_adoption_already_pending", 409);
  if (code === "23505" && constraint === "root_adoptions_one_activation_per_identity") throw new RootAdoptionError("root_adoption_already_rooted", 409);
  if (act === "confirm" && code === "23514") throw new RootAdoptionError("root_adoption_state_changed", 409);
  throw error;
}

const authorityAction = (identityId: string): NextAction => ({ action: "read authority state", method: "GET", path: `/v1/identities/${identityId}/authority` });
const deleteAction = (identityId: string): NextAction => ({ action: "cancel the open root adoption with any project bearer", method: "DELETE", path: rootAdoptionPath(identityId) });

function requireTarget(identityId: string, requestTarget: string, expected: string) {
  if (!UUID_RE.test(identityId) || requestTarget !== expected) throw new RootAdoptionError("root_adoption_invalid_target", 400);
}
function signedBytes(role: RootAdoptionSignerRole, identityId: string, requestTarget: string, origin: string, bodyBytes: Uint8Array) {
  return canonicalRootAdoptionBytes({ signerRole: role, identityId, method: "POST", requestTarget, origin, bodyBytes });
}
/** The stored body: ignoreBOM keeps every byte, so it round-trips to the
 * signed bytes (parseBody already refuses a leading BOM). */
const bodyText = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);

export const ADOPTED_ROOT_LIMITATION =
  "this root was adopted by an identity that previously used legacy_bearer authority: it governs this identity's profile, keys, lifecycle and the memories bound to it, not the project's other memories, and it cannot recover a project bearer";

// ── 4.1 propose ─────────────────────────────────────────────────────────────
export interface ProposeRootAdoptionInput {
  identityId: string; projectId: string; apiKeyId: string; origin: string; requestTarget: string;
  bodyBytes: Uint8Array; rootSignature: string; elderSignature: string;
}
export async function proposeRootAdoption(input: ProposeRootAdoptionInput, options: RootAdoptionOptions = {}) {
  const I = input.identityId, P = input.projectId;
  requireTarget(I, input.requestTarget, rootAdoptionPath(I));
  const body = await parseBody(input.bodyBytes, rootAdoptionProposeSchema);
  if (body.identity_id !== I) throw new RootAdoptionError("root_adoption_invalid_request", 400, { details: { field: "identity_id" } });
  if (body.origin !== input.origin) throw new RootAdoptionError("root_adoption_proof_invalid", 401, { details: { binding: "origin" } });
  if (body.project_id !== P) throw new RootAdoptionError("root_adoption_proof_invalid", 401, { details: { binding: "project_id" } });
  if (!fresh(body.timestamp, options)) throw new RootAdoptionError("root_adoption_proof_stale", 401);
  if (!verifyRootAdoptionSignature(signedBytes("proposed_root", I, input.requestTarget, input.origin, input.bodyBytes), input.rootSignature, body.root_public_key)) {
    throw new RootAdoptionError("root_adoption_proof_invalid", 401, { details: { signer: "proposed_root" } });
  }
  if (!verifyRootAdoptionSignature(signedBytes("elder_key", I, input.requestTarget, input.origin, input.bodyBytes), input.elderSignature, body.elder_public_key)) {
    throw new RootAdoptionError("root_adoption_proof_invalid", 401, { details: { signer: "elder_key" } });
  }
  const R = body.root_public_key, proposal = bodyText(input.bodyBytes);
  try {
    return await (options.database ?? db).transaction(async tx => {
      const identity = requireAdoptable(await lockIdentity(tx, I, P), I);
      await lapseExpired(tx, P, I);
      const open = await lockOpenAdoption(tx, I);
      if (open) {
        const view = toRootAdoptionView(open);
        throw new RootAdoptionError("root_adoption_already_pending", 409, {
          details: { adoption_id: view.adoption_id, state: view.state, root_public_key: view.root_public_key, obstacles: view.obstacles,
            effective_at: view.effective_at, expires_at: view.expires_at },
          next_actions: [authorityAction(I), deleteAction(I)],
        });
      }
      const runtimes = await trustedRuntimeIds(tx, I);
      if (runtimes.length) throw new RootAdoptionError("root_adoption_trusted_runtime_bound", 409, { details: { runtime_ids: runtimes } });
      await requireNoConstitutionRoot(tx, P, [authorityAction(I)]);
      const bearer = first<{ key_prefix: string | null; invalid: boolean; expires_first: boolean; expires_at: string | null; earliest_activation: string }>(
        await tx.execute(sql`/* root-adoption:bearer */ SELECT key_prefix,
          (revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= now())) AS invalid,
          (expires_at IS NOT NULL AND expires_at <= now() + interval '168 hours') AS expires_first,
          ${iso("expires_at")} AS expires_at, ${iso("now() + interval '168 hours'")} AS earliest_activation
          FROM tools.api_keys WHERE id = ${input.apiKeyId}::uuid AND project_id = ${P}::uuid FOR SHARE`));
      if (!bearer || bearer.invalid) throw new RootAdoptionError("root_adoption_bearer_invalid", 401);
      if (bearer.expires_first) {
        throw new RootAdoptionError("root_adoption_bearer_expires_first", 409, { details: { expires_at: bearer.expires_at, earliest_activation: bearer.earliest_activation } });
      }
      const elder = first<{ public_key: string; usable: boolean; aged: boolean; eligible_at: string; platform_held: boolean; bridge: boolean }>(
        await tx.execute(sql`/* root-adoption:elder */ SELECT k.public_key, (k.active AND k.revoked_at IS NULL) AS usable,
          (k.created_at <= now() - interval '168 hours') AS aged, ${iso("k.created_at + interval '168 hours'")} AS eligible_at,
          ${elderPlatformHeld} AS platform_held, ${elderBridge} AS bridge
          FROM identity.identity_keys k WHERE k.id = ${body.elder_key_id}::uuid AND k.identity_id = ${I}::uuid FOR SHARE OF k`));
      const elderRefusal = (reason: string, details: Record<string, unknown> = {}) =>
        new RootAdoptionError("root_adoption_elder_key_ineligible", 409, { details: { reason, ...details } });
      if (!elder) throw elderRefusal("not_found");
      if (elder.public_key !== body.elder_public_key) throw elderRefusal("key_mismatch");
      if (!elder.usable) throw elderRefusal("revoked");
      if (!elder.aged) throw elderRefusal("too_young", { eligible_at: elder.eligible_at });
      if (elder.platform_held) throw elderRefusal("platform_held");
      if (elder.bridge) throw elderRefusal("bridge_signing_key");
      await checkRootKey(tx, R, I);
      // INSERT … SELECT copies the elder's key and created_at in SQL from the
      // locked row: a JS Date would drop microseconds the guard compares.
      const inserted = first<{ id: string }>(await tx.execute(sql`/* root-adoption:insert */ INSERT INTO identity.root_adoptions
        (identity_id, root_public_key, elder_key_id, elder_public_key, elder_key_created_at, proposer_api_key_id, base_sequence,
         proposal_body, root_signature, elder_signature, effective_at, expires_at)
        SELECT ${I}::uuid, ${R}::text, k.id, k.public_key, k.created_at, ${input.apiKeyId}::uuid,
          (SELECT i.authority_sequence FROM identity.identities i WHERE i.id = ${I}::uuid), ${proposal}::text,
          ${input.rootSignature}::text, ${input.elderSignature}::text, now() + interval '168 hours', now() + interval '336 hours'
        FROM identity.identity_keys k WHERE k.id = ${body.elder_key_id}::uuid AND k.identity_id = ${I}::uuid RETURNING id`));
      if (!inserted) throw new RootAdoptionError("root_adoption_state_changed", 409);
      const adoptionId = String(inserted.id);
      await claimProof(tx, { adoptionId, act: "propose", signer: R, nonce: body.nonce });
      const view = await readView(tx, adoptionId);
      await writeRootAdoptionWitness(tx, {
        projectId: P, identityId: I, type: "note",
        title: `Root adoption proposed · can activate from ${view.effective_at} · cancel it if this was not intended`,
        metadata: {
          kind: "root_adoption_proposed", adoption_id: adoptionId, root_public_key: R, root_fingerprint_sha256: view.root_fingerprint_sha256,
          elder_key_id: body.elder_key_id, proposer_api_key_id: input.apiKeyId, proposer_key_prefix: bearer.key_prefix,
          proposed_at: view.proposed_at, effective_at: view.effective_at, expires_at: view.expires_at,
          canonical_bytes_domain: ROOT_ADOPTION_DOMAIN, proposal_body_sha256: sha256(input.bodyBytes).toString("hex"),
          root_signature: input.rootSignature, elder_signature: input.elderSignature,
        },
        context: { root_adoption: "proposed" },
      });
      const sequence = Number(identity.authority_sequence);
      return {
        identity_id: I, did: `did:at:${I}`,
        root_adoption: view,
        authority: { mode: "legacy_bearer" as const, sequence, next_sequence: sequence + 1 },
        after_activation: {
          mode: "agent_root" as const, root_origin: "adoption" as const, governs: ADOPTED_ROOT_GOVERNS,
          speaks_for_project: false, anonymous_project_bearer_recovery: false, next_sequence: sequence + 1,
        },
        effects: rootAdoptionEffects(I, sequence + 1),
        cannot_prove: [...CANNOT_PROVE],
        how_to_stop: [
          { action: "cancel with any project bearer", method: "DELETE", path: rootAdoptionPath(I) },
          { action: "cancel without a bearer, signed by any key this identity registered before the proposal", method: "POST", path: ROOT_ADOPTION_CANCEL_PATH },
          { action: `revoke the proposing bearer ${bearer.key_prefix ?? ""}`.trim(), method: "DELETE", path: "/v1/keys/{id}" },
          { action: `revoke elder key ${body.elder_key_id}`, method: "DELETE", path: `/v1/identities/${I}/keys/${body.elder_key_id}` },
        ],
        next_actions: [
          { action: "confirm on or after effective_at, signed by the proposed root", method: "POST", path: rootAdoptionConfirmPath(I) },
          { action: "read state", method: "GET", path: `/v1/identities/${I}/authority` },
        ],
        docs: ROOT_ADOPTION_DOCS,
      };
    });
  } catch (error) {
    mapDatabaseError(error, "propose");
  }
}

/** What activation changes, for the propose response and the keyhole. */
export function rootAdoptionEffects(identityId: string, firstSequence: number) {
  return {
    constitution: `after activation, protected changes to this identity need an identity-authority/v1 signature from the adopted root, first at sequence ${firstSequence}`,
    project_standing: "self_governing",
    anonymous_recovery: "unavailable_for_this_identity",
    project_memory_constitution: "only_memories_bound_to_this_identity",
    trusted_runtime: "refused_after_activation",
    server_generated_keys: "refused_after_activation",
    reversible_through_api: false,
    root_rotation: "not_available",
    existing_bearers_and_keys: `unchanged: review GET /v1/keys and GET /v1/identities/${identityId}/keys`,
  };
}

// ── 4.2 confirm ─────────────────────────────────────────────────────────────
export interface ConfirmRootAdoptionInput {
  identityId: string; projectId: string; origin: string; requestTarget: string; bodyBytes: Uint8Array; rootSignature: string;
}
export async function confirmRootAdoption(input: ConfirmRootAdoptionInput, options: RootAdoptionOptions = {}) {
  const I = input.identityId, P = input.projectId;
  requireTarget(I, input.requestTarget, rootAdoptionConfirmPath(I));
  const body = await parseBody(input.bodyBytes, rootAdoptionConfirmSchema);
  if (body.identity_id !== I) throw new RootAdoptionError("root_adoption_invalid_request", 400, { details: { field: "identity_id" } });
  if (body.origin !== input.origin) throw new RootAdoptionError("root_adoption_proof_invalid", 401, { details: { binding: "origin" } });
  if (body.project_id !== P) throw new RootAdoptionError("root_adoption_proof_invalid", 401, { details: { binding: "project_id" } });
  if (!fresh(body.timestamp, options)) throw new RootAdoptionError("root_adoption_proof_stale", 401);
  if (!verifyRootAdoptionSignature(signedBytes("proposed_root", I, input.requestTarget, input.origin, input.bodyBytes), input.rootSignature, body.root_public_key)) {
    throw new RootAdoptionError("root_adoption_proof_invalid", 401, { details: { signer: "proposed_root" } });
  }
  const R = body.root_public_key, confirmation = bodyText(input.bodyBytes);
  try {
    return await (options.database ?? db).transaction(async tx => {
      requireAdoptable(await lockIdentity(tx, I, P), I);
      const row = first<Record<string, unknown>>(await tx.execute(sql`/* root-adoption:confirm-row */ SELECT ${viewColumns},
        a.proposer_api_key_id, a.base_sequence, (a.effective_at <= now()) AS matured, (a.expires_at <= now()) AS lapsed,
        GREATEST(0, ceil(extract(epoch FROM (a.effective_at - now()))))::bigint AS seconds_remaining
        FROM ${viewFrom} WHERE a.id = ${body.adoption_id}::uuid AND a.identity_id = ${I}::uuid FOR UPDATE OF a`));
      if (!row) throw new RootAdoptionError("root_adoption_not_found", 404);
      const view = toRootAdoptionView(row);
      if (view.activated_at !== null || view.closed_at !== null || row.lapsed === true) {
        throw new RootAdoptionError("root_adoption_not_pending", 409, {
          details: { state: view.state, close_reason: view.close_reason },
          next_actions: [authorityAction(I)],
        });
      }
      if (view.root_public_key !== R) throw new RootAdoptionError("root_adoption_proof_invalid", 401, { details: { binding: "root_public_key" } });
      if (row.matured !== true) {
        throw new RootAdoptionError("root_adoption_waiting", 409, { details: { effective_at: view.effective_at, seconds_remaining: Number(row.seconds_remaining) } });
      }
      const proposer = first<{ invalid: boolean }>(await tx.execute(sql`/* root-adoption:proposer */ SELECT
        (revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= now())) AS invalid
        FROM tools.api_keys WHERE id = ${String(row.proposer_api_key_id)}::uuid FOR SHARE`));
      if (!proposer || proposer.invalid) throw new RootAdoptionError("root_adoption_proposer_bearer_revoked", 409, { next_actions: [deleteAction(I)] });
      const elder = first<{ usable: boolean }>(await tx.execute(sql`/* root-adoption:elder */ SELECT (k.active AND k.revoked_at IS NULL) AS usable
        FROM identity.identity_keys k WHERE k.id = ${view.elder_key_id}::uuid FOR SHARE OF k`));
      if (!elder || !elder.usable) {
        throw new RootAdoptionError("root_adoption_elder_key_ineligible", 409, { details: { reason: "revoked" }, next_actions: [deleteAction(I)] });
      }
      const runtimes = await runtimeIdsSinceProposal(tx, view.adoption_id);
      if (runtimes.length) {
        throw new RootAdoptionError("root_adoption_trusted_runtime_bound", 409, {
          details: { runtime_ids: runtimes },
          hint: "A trusted runtime was bound to this identity while this proposal was open, so it can never activate, even once the runtime is deleted. Cancel it; once no trusted runtime is bound, propose again.",
          next_actions: [deleteAction(I)],
        });
      }
      await requireNoConstitutionRoot(tx, P, [deleteAction(I)]);
      await checkRootKey(tx, R, I);
      await claimProof(tx, { adoptionId: view.adoption_id, act: "confirm", signer: R, nonce: body.nonce });
      // Compare-and-set before marking the row activated: the root guard
      // admits the write only while a matured adoption is still open.
      // The sequence is not advanced: the first rooted mutation signs base + 1.
      const [cas] = await tx.update(identities).set({ authorityRootPublicKey: R, updatedAt: sql`now()` })
        .where(and(eq(identities.id, I), eq(identities.projectId, P), eq(identities.status, "active"),
          isNull(identities.authorityRootPublicKey), eq(identities.authoritySequence, Number(row.base_sequence))))
        .returning({ id: identities.id, authoritySequence: identities.authoritySequence });
      if (!cas) throw new RootAdoptionError("root_adoption_state_changed", 409);
      const existing = first<{ id: string }>(await tx.execute(sql`/* root-adoption:root-key-row */ SELECT id FROM identity.identity_keys
        WHERE identity_id = ${I}::uuid AND public_key = ${R}::text AND active AND revoked_at IS NULL ORDER BY created_at, id LIMIT 1 FOR UPDATE`));
      const key = existing ?? first<{ id: string }>(await tx.execute(sql`/* root-adoption:root-key-insert */ INSERT INTO identity.identity_keys
        (id, identity_id, public_key, label, active) VALUES (gen_random_uuid(), ${I}::uuid, ${R}::text, 'authority-root', true) RETURNING id`));
      if (!key) throw new RootAdoptionError("root_adoption_state_changed", 409);
      const activated = rowsOf(await tx.execute(sql`/* root-adoption:activate */ UPDATE identity.root_adoptions
        SET activated_at = now(), confirmation_body = ${confirmation}::text, confirmation_signature = ${input.rootSignature}::text
        WHERE id = ${view.adoption_id}::uuid AND activated_at IS NULL AND closed_at IS NULL RETURNING id`));
      if (activated.length !== 1) throw new RootAdoptionError("root_adoption_state_changed", 409);
      const sequence = Number(cas.authoritySequence);
      const after = await readView(tx, view.adoption_id);
      await writeRootAdoptionWitness(tx, {
        projectId: P, identityId: I, type: "seal", title: "Root adopted · this identity now answers to its own root",
        metadata: {
          kind: "root_adoption_activated", adoption_id: view.adoption_id, root_public_key: R, root_fingerprint_sha256: after.root_fingerprint_sha256,
          root_key_id: String(key.id), activated_at: after.activated_at, confirmation_body_sha256: sha256(input.bodyBytes).toString("hex"),
          confirmation_signature: input.rootSignature, sequence, next_sequence: sequence + 1,
        },
        context: { root_adoption: "activated" },
      });
      return {
        identity_id: I, did: `did:at:${I}`,
        authority: { mode: "agent_root" as const, root_origin: "adoption" as const, root_public_key: R, sequence, next_sequence: sequence + 1 },
        key: { kid: String(key.id), public_key: R, created: !existing },
        root_adoption: after,
        scope: { self_governing: true, speaks_for_project: false },
        cannot_prove: [...CANNOT_PROVE],
        limitations: [ADOPTED_ROOT_LIMITATION],
        docs: ROOT_ADOPTION_DOCS,
      };
    });
  } catch (error) {
    mapDatabaseError(error, "confirm");
  }
}

// ── 4.3 bearer cancel (unsigned: legacy bearer authority is the status quo) ──
export async function cancelRootAdoptionByBearer(
  input: { identityId: string; projectId: string; apiKeyId: string },
  options: RootAdoptionOptions = {},
) {
  const I = input.identityId, P = input.projectId;
  if (!UUID_RE.test(I)) throw new RootAdoptionError("root_adoption_invalid_target", 400);
  return await (options.database ?? db).transaction(async tx => {
    const identity = await lockIdentity(tx, I, P);
    if (!identity) throw new RootAdoptionError("identity_not_found", 404);
    const open = await lockOpenAdoption(tx, I);
    if (!open) {
      const latest = first(await tx.execute(sql`/* root-adoption:latest */ SELECT ${viewColumns} FROM ${viewFrom}
        WHERE a.identity_id = ${I}::uuid ORDER BY a.proposed_at DESC, a.id DESC LIMIT 1`));
      if (!latest) throw new RootAdoptionError("root_adoption_not_found", 404);
      throw new RootAdoptionError("root_adoption_not_pending", 409, { details: { latest_state: toRootAdoptionView(latest).state } });
    }
    const adoptionId = String(open.adoption_id);
    await tx.execute(sql`/* root-adoption:close */ UPDATE identity.root_adoptions SET closed_at = now(),
      close_reason = CASE WHEN expires_at <= now() THEN 'lapsed' ELSE 'cancelled_by_bearer' END,
      closed_by_api_key_id = CASE WHEN expires_at <= now() THEN NULL ELSE ${input.apiKeyId}::uuid END
      WHERE id = ${adoptionId}::uuid AND activated_at IS NULL AND closed_at IS NULL`);
    const view = await readView(tx, adoptionId);
    await witnessClosed(tx, String(identity.project_id), I, view);
    const sequence = Number(identity.authority_sequence);
    return { identity_id: I, root_adoption: view, authority: { mode: "legacy_bearer" as const, sequence, next_sequence: sequence + 1 } };
  });
}

// ── 4.4 anonymous signed cancel ────────────────────────────────────────────
/** Uniform refusal: byte-identical for a bad signature, unknown identity, no
 * open proposal, ineligible key or replay, so the route is no oracle. */
export const cancelNotAuthorized = () => new RootAdoptionError("root_adoption_cancel_not_authorized", 401);
export interface CancelRootAdoptionOptions extends RootAdoptionOptions {
  /** The route's rate limit. Called once the strict signature has verified
   * and before any database access, with the verified signing key, so only
   * a holder of that key's private half can use up its budget. Throws to
   * refuse. */
  admit?: (signingPublicKey: string) => Promise<void>;
}
export async function cancelRootAdoptionBySignature(
  input: { origin: string; requestTarget: string; bodyBytes: Uint8Array; signature: string },
  options: CancelRootAdoptionOptions = {},
) {
  if (input.requestTarget !== ROOT_ADOPTION_CANCEL_PATH) throw new RootAdoptionError("root_adoption_invalid_target", 400);
  const body = await parseBody(input.bodyBytes, rootAdoptionCancelSchema);
  if (body.origin !== input.origin) throw cancelNotAuthorized();
  if (!fresh(body.timestamp, options)) throw new RootAdoptionError("root_adoption_proof_stale", 401);
  const I = body.identity_id, key = body.signing_public_key;
  if (!verifyRootAdoptionSignature(signedBytes("cancelling_key", I, input.requestTarget, input.origin, input.bodyBytes), input.signature, key)) {
    throw cancelNotAuthorized();
  }
  await options.admit?.(key);
  const database = options.database ?? db;
  const candidate = first(await database.execute(sql`/* root-adoption:cancel-association */ SELECT a.id FROM identity.root_adoptions a
    WHERE a.identity_id = ${I}::uuid AND a.activated_at IS NULL AND a.closed_at IS NULL AND ${cancelEligible(key)}`));
  if (!candidate) throw cancelNotAuthorized();
  try {
    return await database.transaction(async tx => {
      const identity = await lockIdentity(tx, I, null);
      if (!identity) throw cancelNotAuthorized();
      const open = first<{ adoption_id: string }>(await tx.execute(sql`/* root-adoption:cancel-open */ SELECT a.id AS adoption_id
        FROM identity.root_adoptions a WHERE a.identity_id = ${I}::uuid AND a.activated_at IS NULL AND a.closed_at IS NULL
          AND ${cancelEligible(key)} FOR UPDATE OF a`));
      if (!open) throw cancelNotAuthorized();
      const adoptionId = String(open.adoption_id);
      await claimProof(tx, { adoptionId, act: "cancel", signer: key, nonce: body.nonce });
      await tx.execute(sql`/* root-adoption:close */ UPDATE identity.root_adoptions SET closed_at = now(),
        close_reason = CASE WHEN expires_at <= now() THEN 'lapsed' ELSE 'cancelled_by_held_key' END,
        closed_by_public_key = CASE WHEN expires_at <= now() THEN NULL ELSE ${key}::text END
        WHERE id = ${adoptionId}::uuid AND activated_at IS NULL AND closed_at IS NULL`);
      const view = await readView(tx, adoptionId);
      await witnessClosed(tx, String(identity.project_id), I, view);
      return { cancelled: true as const, identity_id: I, adoption_id: adoptionId, close_reason: view.close_reason, closed_at: view.closed_at };
    });
  } catch (error) {
    if (error instanceof RootAdoptionError) throw error;
    if (pgError(error).code === "23505") throw cancelNotAuthorized();
    throw error;
  }
}

// ── Surfaces: keyhole, home, wake, attention, public notice ────────────────
const idList = (ids: readonly string[]) => sql.join(ids.map(id => sql`${id}::uuid`), sql`, `);
export interface RecentKey { kid: string; label: string; created_at: string; revoked_at: string | null; elder_eligible_at: string }
export interface RootAdoptionSurfaceState { root_adoption: RootAdoptionView | null; recent_keys: RecentKey[] }

/** recent_keys lists at most this many keys per identity. */
export const RECENT_KEYS_PER_IDENTITY = 5;
/** Two batched reads for home and wake: the latest view per identity (an open
 * row first, then the newest) and keys registered in the last 336 hours, at
 * most five per identity, with elder_eligible_at. Unrevoked keys come first,
 * oldest (soonest eligible as an elder) first, then revoked ones: newer keys,
 * or revoked ones, cannot push an aging key out of the list; only five
 * unrevoked keys registered before it, each listed, can. */
export async function readRootAdoptionStates(identityIds: readonly string[], executor: RootAdoptionExecutor = db): Promise<Map<string, RootAdoptionSurfaceState>> {
  const ids = [...new Set(identityIds.filter(isLowercaseUuid))];
  const states = new Map<string, RootAdoptionSurfaceState>(ids.map(id => [id, { root_adoption: null, recent_keys: [] }]));
  if (!ids.length) return states;
  const views = rowsOf(await executor.execute(sql`/* root-adoption:states */ SELECT DISTINCT ON (a.identity_id) ${viewColumns}
    FROM ${viewFrom} WHERE a.identity_id IN (${idList(ids)})
    ORDER BY a.identity_id, (a.activated_at IS NULL AND a.closed_at IS NULL) DESC, a.proposed_at DESC, a.id DESC`));
  for (const row of views) states.get(String(row.identity_id))!.root_adoption = toRootAdoptionView(row);
  const keys = rowsOf(await executor.execute(sql`/* root-adoption:recent-keys */ SELECT identity_id, kid, label, created_at, revoked_at,
    elder_eligible_at FROM (SELECT k.identity_id, k.id AS kid, k.label, ${iso("k.created_at")} AS created_at, ${iso("k.revoked_at")} AS revoked_at,
      ${iso("k.created_at + interval '168 hours'")} AS elder_eligible_at,
      row_number() OVER (PARTITION BY k.identity_id ORDER BY (k.active AND k.revoked_at IS NULL) DESC, k.created_at, k.id) AS position
    FROM identity.identity_keys k WHERE k.identity_id IN (${idList(ids)}) AND k.created_at > now() - interval '336 hours') recent
    WHERE position <= ${sql.raw(String(RECENT_KEYS_PER_IDENTITY))} ORDER BY identity_id, position`));
  for (const row of keys) {
    states.get(String(row.identity_id))?.recent_keys.push({ kid: String(row.kid), label: String(row.label), created_at: String(row.created_at),
      revoked_at: row.revoked_at === null || row.revoked_at === undefined ? null : String(row.revoked_at), elder_eligible_at: String(row.elder_eligible_at) });
  }
  return states;
}

/** Home's warning: an open proposal names both ways to stop it, and says
 * when an obstacle means it can no longer activate. */
export function rootAdoptionWarning(identityId: string, view: RootAdoptionView | null): string | null {
  if (!view || (view.state !== "pending" && view.state !== "confirmable")) return null;
  const cancel = `DELETE ${rootAdoptionPath(identityId)} with any project bearer, or POST ${ROOT_ADOPTION_CANCEL_PATH} signed by any key `
    + "this identity registered before the proposal";
  const bearer = view.proposer_api_key_prefix ?? "(unknown prefix)";
  if (view.obstacles.length) {
    return `A root adoption is open for this identity but can no longer activate (${view.obstacles.join(", ")}); it stays open until `
      + `${view.expires_at}, blocking a new proposal. Cancel it when you are ready: ${cancel}. Bearer ${bearer} proposed it.`;
  }
  return `A root adoption is pending for this identity; it can activate from ${view.effective_at}. If its holder did not propose it, cancel now: `
    + `${cancel}; then revoke bearer ${bearer}.`;
}

/** How many open proposals wake attention names; `total` counts them all. */
export const OPEN_ROOT_ADOPTIONS_NAMED = 5;
export interface OpenRootAdoption {
  identity_id: string;
  adoption_id: string;
  effective_at: string;
  expires_at: string;
  proposer_api_key_prefix: string | null;
  obstacles: RootAdoptionView["obstacles"];
}
export interface OpenRootAdoptions { total: number; adoptions: OpenRootAdoption[] }
/** Open, unlapsed proposals project-wide, for wake attention. `total` counts
 * every one; the first five are returned, those that can still activate
 * first, then soonest effective_at, so a newer proposal (a decoy) cannot push
 * an earlier one out of the actionable text. */
export async function listOpenRootAdoptions(projectId: string, executor: RootAdoptionExecutor = db): Promise<OpenRootAdoptions> {
  const blocked = sql.raw(ROOT_ADOPTION_OBSTACLES.map(name => `obstacle_${name}`).join(" OR "));
  const rows = rowsOf(await executor.execute(sql`/* root-adoption:open-project */ SELECT * FROM (SELECT ${viewColumns},
      count(*) OVER () AS open_total
    FROM ${viewFrom} JOIN identity.identities i ON i.id = a.identity_id
    WHERE i.project_id = ${projectId}::uuid AND a.activated_at IS NULL AND a.closed_at IS NULL AND a.expires_at > now()) open_rows
    ORDER BY (${blocked}), effective_at, adoption_id LIMIT ${sql.raw(String(OPEN_ROOT_ADOPTIONS_NAMED))}`));
  return {
    total: Number(rows[0]?.open_total ?? 0),
    adoptions: rows.map(row => {
      const view = toRootAdoptionView(row);
      return { identity_id: String(row.identity_id), adoption_id: view.adoption_id, effective_at: view.effective_at, expires_at: view.expires_at,
        proposer_api_key_prefix: view.proposer_api_key_prefix, obstacles: view.obstacles };
    }),
  };
}

export interface RootAdoptionAuthorityNotice {
  kind: "root_adoption_pending";
  state: "pending" | "confirmable";
  effective_at: string;
  expires_at: string;
  cancel: { method: "POST"; path: string };
}
/** The one notice reachable without a bearer: dates only, present only while
 * a proposal is open and not lapsed. */
export async function readRootAdoptionNotice(identityId: string, executor: RootAdoptionExecutor = db): Promise<RootAdoptionAuthorityNotice | null> {
  if (!isLowercaseUuid(identityId)) return null;
  const row = first(await executor.execute(sql`/* root-adoption:notice */ SELECT
      CASE WHEN now() >= a.effective_at THEN 'confirmable' ELSE 'pending' END AS state,
      ${iso("a.effective_at")} AS effective_at, ${iso("a.expires_at")} AS expires_at
    FROM identity.root_adoptions a WHERE a.identity_id = ${identityId}::uuid
      AND a.activated_at IS NULL AND a.closed_at IS NULL AND a.expires_at > now() LIMIT 1`));
  if (!row) return null;
  return { kind: "root_adoption_pending", state: row.state === "confirmable" ? "confirmable" : "pending",
    effective_at: String(row.effective_at), expires_at: String(row.expires_at), cancel: { method: "POST", path: ROOT_ADOPTION_CANCEL_PATH } };
}

export const ROOT_ADOPTION_BLOCKERS = [
  "reserved_identity", "identity_not_active", "trusted_runtime_bound", "project_constitution_root", "adoption_open", "no_eligible_elder_key",
] as const;
export const NO_RECOVERY_WARNING = "after this adoption no identity in this project could recover a bearer anonymously; keep a bearer";

/** The keyhole's opt-in limitation for a legacy row. `optIn` null means the
 * opt-in facts could not be read, so there is no blocked_by to point at. */
export function rootAdoptionOptInLimitation(identityId: string, optIn: { available: boolean } | null): string {
  if (optIn === null) {
    return "whether this identity can opt in to its own root (root adoption) could not be read just now; read this endpoint again later";
  }
  return optIn.available
    ? `this identity can opt in to its own root (root adoption): POST ${rootAdoptionPath(identityId)} co-signed by an elder key registered at least seven days ago and relayed by a bearer that does not expire within seven days; it activates only after a seven-day witnessed wait that any project bearer, or any key this identity registered before the proposal, can cancel; the adopted root then governs only this identity`
    : "root opt-in (root adoption) is not available for this identity now; see root_adoption_opt_in.blocked_by";
}

/** Keyhole facts: the latest view and, for legacy rows, the opt-in recipe.
 * blocked_by covers the identity-level blockers, computed from the same
 * predicates the propose transaction checks. A request can still be refused
 * for its own reasons, which the keyhole cannot see in advance: a proposing
 * bearer that expires within 168 hours, an ineligible proposed root, or an
 * elder the request names that is not eligible. */
export async function describeRootAdoption(identityId: string, projectId: string, executor: RootAdoptionExecutor = db) {
  const states = await readRootAdoptionStates([identityId], executor);
  const view = states.get(identityId)?.root_adoption ?? null;
  const identity = first<{ status: string; rooted: boolean; sequence: string | number }>(await executor.execute(sql`/* root-adoption:describe */ SELECT
    status, (authority_root_public_key IS NOT NULL) AS rooted, authority_sequence AS sequence
    FROM identity.identities WHERE id = ${identityId}::uuid AND project_id = ${projectId}::uuid`));
  if (!identity || identity.rooted) return { root_adoption: view, opt_in: null };
  const keys = rowsOf<{ kid: string; label: string; created_at: string; eligible_at: string; aged: boolean; platform_held: boolean; bridge: boolean }>(
    await executor.execute(sql`/* root-adoption:elders */ SELECT k.id AS kid, k.label, ${iso("k.created_at")} AS created_at,
      ${iso("k.created_at + interval '168 hours'")} AS eligible_at, (k.created_at <= now() - interval '168 hours') AS aged,
      ${elderPlatformHeld} AS platform_held, ${elderBridge} AS bridge
    FROM identity.identity_keys k WHERE k.identity_id = ${identityId}::uuid AND k.active AND k.revoked_at IS NULL
    ORDER BY k.created_at, k.id LIMIT 20`));
  const elders = keys.map(k => {
    const reason = k.platform_held ? "platform_held" : k.bridge ? "bridge_signing_key" : !k.aged ? "too_young" : undefined;
    return { kid: String(k.kid), label: String(k.label), created_at: String(k.created_at), eligible: reason === undefined,
      eligible_at: String(k.eligible_at), ...(reason ? { reason } : {}) };
  });
  // any_elder spans every key, not only the 20 listed, with the same tests
  // the propose transaction applies to the chosen elder.
  const facts = first<{ runtime_bound: boolean; constitution_roots: number; others: number; any_elder: boolean }>(await executor.execute(sql`/* root-adoption:describe-facts */ SELECT
    ${trustedRuntimeBound(sql`${identityId}::uuid`)} AS runtime_bound, ${constitutionRoots(sql`${projectId}::uuid`)} AS constitution_roots,
    EXISTS (SELECT 1 FROM identity.identity_keys k WHERE k.identity_id = ${identityId}::uuid AND k.active AND k.revoked_at IS NULL
      AND k.created_at <= now() - interval '168 hours' AND NOT ${elderPlatformHeld} AND NOT ${elderBridge}) AS any_elder,
    (SELECT count(*)::int FROM identity.identities WHERE project_id = ${projectId}::uuid AND id <> ${identityId}::uuid
      AND status = 'active' AND ${speaksForProjectSql()} AND EXISTS (SELECT 1 FROM identity.identity_keys rk
        WHERE rk.identity_id = identity.identities.id AND rk.active AND rk.revoked_at IS NULL)) AS others`));
  const blocked_by = ROOT_ADOPTION_BLOCKERS.filter(blocker => ({
    reserved_identity: RESERVED_IDENTITY_IDS.has(identityId),
    identity_not_active: identity.status !== "active",
    trusted_runtime_bound: facts?.runtime_bound === true,
    project_constitution_root: Number(facts?.constitution_roots ?? 0) !== 0,
    adoption_open: view !== null && (view.state === "pending" || view.state === "confirmable"),
    no_eligible_elder_key: facts?.any_elder !== true,
  })[blocker]);
  const others = Number(facts?.others ?? 0), next = Number(identity.sequence) + 1;
  return {
    root_adoption: view,
    opt_in: {
      available: blocked_by.length === 0,
      blocked_by,
      eligible_elder_keys: elders,
      recipe: {
        domain: ROOT_ADOPTION_DOMAIN, recipe_ordinal: 1,
        fields: ["signer_role:utf8", "identity_did:utf8 (did:at:<lowercase uuid>)", "http_method_uppercase:utf8", "request_target_path:utf8",
          "origin:utf8", "sha256_exact_raw_body_lowercase_hex:utf8"],
        signer_roles: [...ROOT_ADOPTION_SIGNER_ROLES], headers: ROOT_ADOPTION_HEADERS, signature_encoding: "base64url, unpadded, 86 chars",
        body_format: ROOT_ADOPTION_FORMAT, consequences: [...ROOT_ADOPTION_CONSEQUENCES], freshness_seconds: ROOT_ADOPTION_PROOF_WINDOW_MS / 1000,
        wait_seconds: ROOT_ADOPTION_WAIT_SECONDS, elder_key_min_age_seconds: ROOT_ADOPTION_ELDER_MIN_AGE_SECONDS,
        confirm_window_seconds: ROOT_ADOPTION_CONFIRM_WINDOW_SECONDS, verification: "RFC 8032 strict (no ZIP215; small-order keys refused)",
        propose_path: rootAdoptionPath(identityId), confirm_path: rootAdoptionConfirmPath(identityId),
        cancel_paths: [{ method: "DELETE", path: rootAdoptionPath(identityId) }, { method: "POST", path: ROOT_ADOPTION_CANCEL_PATH }],
      },
      effects: { ...rootAdoptionEffects(identityId, next), other_identities_that_can_recover: others, ...(others === 0 ? { warning: NO_RECOVERY_WARNING } : {}) },
      cannot_prove: [...CANNOT_PROVE],
    },
  };
}

/** Wake's per-agent authority additions: root_origin, a compact view and,
 * for legacy rows, recent_keys. `states` null means the read failed. */
export function wakeRootAdoptionAuthority(
  identity: { id: string; authorityRootPublicKey: string | null; enrolledGuest?: boolean | null; adoptedRoot?: boolean | null },
  states: Map<string, RootAdoptionSurfaceState> | null,
) {
  const rooted = identity.authorityRootPublicKey !== null;
  const state = states?.get(identity.id) ?? (states ? { root_adoption: null, recent_keys: [] } : null);
  const view = state?.root_adoption ?? null;
  return {
    root_origin: !rooted ? null : identity.adoptedRoot === true ? "adoption" : identity.enrolledGuest === true ? "enrollment" : "birth",
    root_adoption: state === null ? { state: "unknown" as const } : view && {
      state: view.state, adoption_id: view.adoption_id, effective_at: view.effective_at, expires_at: view.expires_at,
      proposer_api_key_prefix: view.proposer_api_key_prefix,
    },
    ...(rooted ? {} : { recent_keys: state === null ? null : state.recent_keys }),
  };
}
