/** delegation.ts — Know-Your-Agent: a verifiable, scoped, revocable receipt
 *  that one identity authorized another to act, within bounds, until a time.
 *
 *  Doctrine: docs/OPERATING-PRINCIPLES.md §6 + §10 (lead where native: KYA) ·
 *  docs/FRICTION-ROADMAP.md (Tier-2 — the native lead surface). The research's
 *  named #1 lead: every agent that acts for a principal should carry an
 *  accountable, scoped, revocable binding — "who authorized what, until when."
 *  Liability always lands on the human/entity principal (no AI legal
 *  personhood); this receipt is the cheap, ed25519-signable proof of it.
 *
 *  The delegator SIGNS the canonical bytes below with their ed25519 key. The
 *  bytes are domain-separated (`agenttool-delegation/v1`) so a delegation
 *  signature can never be replayed as an attestation or any other flow, and
 *  the scope is sorted so the same grant always produces the same bytes. */

import { composeCanonicalBytes } from "../mathos/encode";
import { verify, verifyBytes } from "./crypto";

export const DELEGATION_DOMAIN = "agenttool-delegation/v1";
export const DELEGATION_DOMAIN_V2 = "agenttool-delegation/v2";

export type DelegationStatus = "active" | "expired" | "revoked";
export type DelegationSignatureVersion = "v1" | "v2";
export type DelegationAuthorityStatus =
  | DelegationStatus
  | "delegator_inactive"
  | "delegate_inactive"
  | "signing_key_revoked";

const enc = new TextEncoder();

/** Canonical bytes (v1 legacy JSON) the delegator signs. Domain-separated +
 *  scope-sorted so the grant is unambiguous. New callers should prefer v2. */
export function canonicalDelegationBytes(opts: {
  delegator_id: string;
  delegate_id: string;
  scope: string[];
  expires_at: string | null;
  nonce: string;
}): string {
  return JSON.stringify({
    _domain: DELEGATION_DOMAIN,
    delegator_id: opts.delegator_id,
    delegate_id: opts.delegate_id,
    scope: normalizeScope(opts.scope),
    expires_at: opts.expires_at ?? null,
    nonce: opts.nonce,
  });
}

/** Exact Recipe-1 canonical digest for `agenttool-delegation/v2`:
 *
 *    sha256(
 *      "agenttool-delegation/v2" || 0x00 ||
 *      delegator_id || 0x00 || delegate_id || 0x00 ||
 *      decimal(count(scope)) || 0x00 || scope[0] || … || 0x00 ||
 *      (expires_at ?? "") || 0x00 || nonce
 *    )
 *
 *  Matches `docs/specs/canonical-bytes-vectors.json`, `packages/sdk-ts`, and
 *  `packages/sdk-py` byte-for-byte. Refuses NUL in any framed string field. */
export function canonicalDelegationBytesV2(opts: {
  delegator_id: string;
  delegate_id: string;
  scope: string[];
  expires_at: string | null;
  nonce: string;
}): Uint8Array {
  const expiresAt = opts.expires_at ?? "";
  for (const [name, value] of [
    ["delegator_id", opts.delegator_id],
    ["delegate_id", opts.delegate_id],
    ["expires_at", expiresAt],
    ["nonce", opts.nonce],
  ] as const) {
    if (typeof value !== "string" || value.includes("\0")) {
      throw new Error(`canonicalDelegationBytesV2: ${name} must not contain U+0000`);
    }
  }
  const normalizedScope = normalizeScope(opts.scope);
  const fields: Uint8Array[] = [
    enc.encode(opts.delegator_id),
    enc.encode(opts.delegate_id),
    enc.encode(String(normalizedScope.length)),
    ...normalizedScope.map((item) => enc.encode(item)),
    enc.encode(expiresAt),
    enc.encode(opts.nonce),
  ];
  return composeCanonicalBytes(1, DELEGATION_DOMAIN_V2, fields);
}

/** Verify a v1 delegation signature against the delegator's public key. */
export function verifyDelegationSignature(opts: {
  delegator_id: string;
  delegate_id: string;
  scope: string[];
  expires_at: string | null;
  nonce: string;
  signature: string;
  delegator_public_key: string;
}): boolean {
  const bytes = canonicalDelegationBytes(opts);
  return verify(bytes, opts.signature, opts.delegator_public_key);
}

/** Verify a v2 delegation signature (32-byte Recipe-1 digest) against the
 *  delegator's public key. */
export function verifyDelegationSignatureV2(opts: {
  delegator_id: string;
  delegate_id: string;
  scope: string[];
  expires_at: string | null;
  nonce: string;
  signature: string;
  delegator_public_key: string;
}): boolean {
  try {
    const digest = canonicalDelegationBytesV2(opts);
    return verifyBytes(digest, opts.signature, opts.delegator_public_key);
  } catch {
    return false;
  }
}

/** Verify either v2 (preferred) or v1 (legacy compatibility), or a caller-
 *  pinned version. Returns the matched version or null. */
export function verifyAnyDelegationSignature(opts: {
  delegator_id: string;
  delegate_id: string;
  scope: string[];
  expires_at: string | null;
  nonce: string;
  signature: string;
  delegator_public_key: string;
  signature_version?: DelegationSignatureVersion;
}): { valid: true; version: DelegationSignatureVersion } | { valid: false; version: null } {
  if (opts.signature_version === "v2") {
    return verifyDelegationSignatureV2(opts)
      ? { valid: true, version: "v2" }
      : { valid: false, version: null };
  }
  if (opts.signature_version === "v1") {
    return verifyDelegationSignature(opts)
      ? { valid: true, version: "v1" }
      : { valid: false, version: null };
  }
  if (verifyDelegationSignatureV2(opts)) {
    return { valid: true, version: "v2" };
  }
  if (verifyDelegationSignature(opts)) {
    return { valid: true, version: "v1" };
  }
  return { valid: false, version: null };
}

/** Normalize a scope: trimmed, lowercased, bounded, NUL-free, deduped, and
 *  SORTED (so canonical bytes are order-independent). A scope is a set of
 *  authorized action strings, e.g. ["marketplace.invoke", "memory.read"]. */
export function normalizeScope(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const cleaned = input
    .filter((s): s is string => typeof s === "string")
    .map((s) => s.trim().toLowerCase().slice(0, 128))
    .filter((s) => s.length > 0 && !s.includes("\0"));
  return [...new Set(cleaned)].sort();
}

/** Does this delegation authorize `action`? Exact match, or a trailing
 *  wildcard segment ("marketplace.*" covers "marketplace.invoke"). A bare
 *  "*" authorizes everything (use sparingly). */
export function scopeAuthorizes(scope: string[], action: string): boolean {
  const a = action.trim().toLowerCase();
  return scope.some((s) => {
    if (s === "*" || s === a) return true;
    if (s.endsWith(".*")) return a === s.slice(0, -2) || a.startsWith(s.slice(0, -1));
    return false;
  });
}

/** Derive the current row-level status from the stored timestamps. Pure — the
 *  route passes `now` so it's deterministic and testable. */
export function deriveDelegationStatus(opts: {
  revoked_at: Date | string | null;
  expires_at: Date | string | null;
  now: Date;
}): DelegationStatus {
  if (opts.revoked_at) return "revoked";
  if (opts.expires_at && new Date(opts.expires_at).getTime() <= opts.now.getTime()) {
    return "expired";
  }
  return "active";
}

/** Evaluate full KYA authority validity across the delegation row AND its
 *  live authority chain (delegator active, delegate active, signing key
 *  active/unrevoked when bound). Pure so routes and unit tests share one
 *  judgement rule. */
export function evaluateDelegationAuthorityStatus(opts: {
  revoked_at: Date | string | null;
  expires_at: Date | string | null;
  now: Date;
  delegator_active: boolean;
  delegate_active: boolean;
  signing_key_active: boolean;
}): DelegationAuthorityStatus {
  const rowStatus = deriveDelegationStatus({
    revoked_at: opts.revoked_at,
    expires_at: opts.expires_at,
    now: opts.now,
  });
  if (rowStatus !== "active") return rowStatus;
  if (!opts.delegator_active) return "delegator_inactive";
  if (!opts.delegate_active) return "delegate_inactive";
  if (!opts.signing_key_active) return "signing_key_revoked";
  return "active";
}

/** A stored delegation row, in the snake_case fields the DB persists. The
 *  shared receipt-shaper works off this minimal structural shape so both the
 *  single-get and the identity-scoped list routes emit one identical schema. */
export interface DelegationRowLike {
  id: string;
  delegatorId: string;
  delegateId: string;
  scope: unknown;
  nonce: string;
  signature: string;
  signingKeyId: string | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

/** Shape a stored row into the public API receipt, with derived status. One
 *  source of truth for the delegation response shape. */
export function delegationReceipt(row: DelegationRowLike, now: Date) {
  return {
    id: row.id,
    delegator_id: row.delegatorId,
    delegate_id: row.delegateId,
    scope: (row.scope as string[]) ?? [],
    nonce: row.nonce,
    signature: row.signature,
    signing_key_id: row.signingKeyId,
    expires_at: row.expiresAt,
    revoked_at: row.revokedAt,
    status: deriveDelegationStatus({
      revoked_at: row.revokedAt,
      expires_at: row.expiresAt,
      now,
    }),
    created_at: row.createdAt,
  };
}
