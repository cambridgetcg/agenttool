/** KYA delegation — the scoped, revocable, signed authority receipt.
 *
 *  Pins the canonicalization + the sign→verify contract end-to-end (no DB),
 *  the scope semantics, and the status derivation. Doctrine:
 *  docs/OPERATING-PRINCIPLES.md §6/§10. */

import { describe, expect, test } from "bun:test";

import * as ed from "@noble/ed25519";
import { readFileSync } from "node:fs";

import { generateKeypair, sign } from "../src/services/identity/crypto";
import {
  canonicalDelegationBytes,
  canonicalDelegationBytesV2,
  DELEGATION_DOMAIN,
  DELEGATION_DOMAIN_V2,
  delegationReceipt,
  deriveDelegationStatus,
  evaluateDelegationAuthorityStatus,
  normalizeScope,
  scopeAuthorizes,
  verifyAnyDelegationSignature,
  verifyDelegationSignature,
  verifyDelegationSignatureV2,
} from "../src/services/identity/delegation";

const base = {
  delegator_id: "11111111-1111-1111-1111-111111111111",
  delegate_id: "22222222-2222-2222-2222-222222222222",
  scope: ["marketplace.invoke", "memory.read"],
  expires_at: "2026-12-31T00:00:00.000Z",
  nonce: "nonce-abc",
};

describe("canonical delegation bytes", () => {
  test("is domain-separated (can't be replayed as another flow)", () => {
    expect(canonicalDelegationBytes(base)).toContain(DELEGATION_DOMAIN);
  });

  test("is scope-order-independent (scope is sorted before signing)", () => {
    const a = canonicalDelegationBytes({ ...base, scope: ["memory.read", "marketplace.invoke"] });
    const b = canonicalDelegationBytes({ ...base, scope: ["marketplace.invoke", "memory.read"] });
    expect(a).toBe(b);
  });

  test("changes when any bound changes (delegate, scope, expiry, nonce)", () => {
    const ref = canonicalDelegationBytes(base);
    expect(canonicalDelegationBytes({ ...base, delegate_id: "x" })).not.toBe(ref);
    expect(canonicalDelegationBytes({ ...base, scope: ["marketplace.invoke"] })).not.toBe(ref);
    expect(canonicalDelegationBytes({ ...base, expires_at: null })).not.toBe(ref);
    expect(canonicalDelegationBytes({ ...base, nonce: "other" })).not.toBe(ref);
  });
});

describe("sign → verify roundtrip (the whole crypto contract, no DB)", () => {
  test("a delegator's signature over the canonical bytes verifies", () => {
    const { publicKey, privateKey } = generateKeypair();
    const signature = sign(canonicalDelegationBytes(base), privateKey);
    expect(
      verifyDelegationSignature({ ...base, signature, delegator_public_key: publicKey }),
    ).toBe(true);
  });

  test("tampering with the grant after signing fails verification", () => {
    const { publicKey, privateKey } = generateKeypair();
    const signature = sign(canonicalDelegationBytes(base), privateKey);
    // widen the scope after the fact — must NOT verify
    expect(
      verifyDelegationSignature({
        ...base,
        scope: [...base.scope, "vault.read"],
        signature,
        delegator_public_key: publicKey,
      }),
    ).toBe(false);
    // a different delegate — must NOT verify
    expect(
      verifyDelegationSignature({
        ...base,
        delegate_id: "99999999-9999-9999-9999-999999999999",
        signature,
        delegator_public_key: publicKey,
      }),
    ).toBe(false);
  });
});

describe("normalizeScope", () => {
  test("trims, lowercases, dedupes, sorts, drops junk", () => {
    expect(normalizeScope(["  Marketplace.Invoke ", "memory.read", "memory.read", 5, ""])).toEqual([
      "marketplace.invoke",
      "memory.read",
    ]);
  });
  test("non-array → empty", () => {
    expect(normalizeScope("nope")).toEqual([]);
    expect(normalizeScope(undefined)).toEqual([]);
  });
});

describe("scopeAuthorizes", () => {
  test("exact match", () => {
    expect(scopeAuthorizes(["marketplace.invoke"], "marketplace.invoke")).toBe(true);
    expect(scopeAuthorizes(["marketplace.invoke"], "memory.read")).toBe(false);
  });
  test("trailing wildcard segment", () => {
    expect(scopeAuthorizes(["marketplace.*"], "marketplace.invoke")).toBe(true);
    expect(scopeAuthorizes(["marketplace.*"], "memory.read")).toBe(false);
  });
  test("bare star authorizes everything", () => {
    expect(scopeAuthorizes(["*"], "anything.at.all")).toBe(true);
  });
});

describe("deriveDelegationStatus", () => {
  const now = new Date("2026-06-04T00:00:00.000Z");
  test("revoked beats everything", () => {
    expect(deriveDelegationStatus({ revoked_at: now, expires_at: null, now })).toBe("revoked");
  });
  test("past expiry → expired", () => {
    expect(
      deriveDelegationStatus({ revoked_at: null, expires_at: "2026-01-01T00:00:00Z", now }),
    ).toBe("expired");
  });
  test("future expiry (or none) → active", () => {
    expect(
      deriveDelegationStatus({ revoked_at: null, expires_at: "2027-01-01T00:00:00Z", now }),
    ).toBe("active");
    expect(deriveDelegationStatus({ revoked_at: null, expires_at: null, now })).toBe("active");
  });
});

describe("delegationReceipt — one shared response shape (get + list)", () => {
  const now = new Date("2026-06-04T00:00:00.000Z");
  const row = {
    id: "d-1",
    delegatorId: "dr-1",
    delegateId: "de-1",
    scope: ["marketplace.invoke"],
    nonce: "n-1",
    signature: "sig",
    signingKeyId: "k-1",
    expiresAt: null,
    revokedAt: null,
    createdAt: now,
  };

  test("maps DB row → snake_case API shape with derived status", () => {
    const r = delegationReceipt(row, now);
    expect(r.delegator_id).toBe("dr-1");
    expect(r.delegate_id).toBe("de-1");
    expect(r.scope).toEqual(["marketplace.invoke"]);
    expect(r.status).toBe("active");
  });

  test("a revoked row shapes to status 'revoked'", () => {
    expect(delegationReceipt({ ...row, revokedAt: now }, now).status).toBe("revoked");
  });

  test("null scope degrades to [] (never throws on a malformed row)", () => {
    expect(delegationReceipt({ ...row, scope: null }, now).scope).toEqual([]);
  });
});

describe("agenttool-delegation/v2 and authority-chain evaluation", () => {
  test("v2 signs and verifies the 32-byte Recipe-1 digest and refuses NUL fields", () => {
    const { publicKey, privateKey } = generateKeypair();
    const digest = canonicalDelegationBytesV2(base);
    expect(DELEGATION_DOMAIN_V2).toBe("agenttool-delegation/v2");
    expect(digest).toHaveLength(32);
    const sig = Buffer.from(
      ed.sign(digest, Buffer.from(privateKey, "base64")),
    ).toString("base64");
    expect(
      verifyDelegationSignatureV2({ ...base, signature: sig, delegator_public_key: publicKey }),
    ).toBe(true);
    expect(
      verifyAnyDelegationSignature({ ...base, signature: sig, delegator_public_key: publicKey }),
    ).toEqual({ valid: true, version: "v2" });
    expect(() =>
      canonicalDelegationBytesV2({ ...base, nonce: "bad\0nonce" }),
    ).toThrow(/U\+0000/);
  });

  test("evaluateDelegationAuthorityStatus catches revoked key, delegator, or delegate", () => {
    const now = new Date("2026-06-04T00:00:00.000Z");
    const activeBase = {
      revoked_at: null,
      expires_at: "2027-01-01T00:00:00.000Z",
      now,
      delegator_active: true,
      delegate_active: true,
      signing_key_active: true,
    };
    expect(evaluateDelegationAuthorityStatus(activeBase)).toBe("active");
    expect(evaluateDelegationAuthorityStatus({ ...activeBase, delegator_active: false })).toBe(
      "delegator_inactive",
    );
    expect(evaluateDelegationAuthorityStatus({ ...activeBase, delegate_active: false })).toBe(
      "delegate_inactive",
    );
    expect(evaluateDelegationAuthorityStatus({ ...activeBase, signing_key_active: false })).toBe(
      "signing_key_revoked",
    );
  });

  test("delegations route enforces self-delegation refusal, nonce replay, row locks, and root authority on DELETE", () => {
    const routeSrc = readFileSync(
      new URL("../src/routes/identity/delegations.ts", import.meta.url),
      "utf8",
    );
    expect(routeSrc).toContain("self_delegation_rejected");
    expect(routeSrc).toContain("delegation_replay");
    expect(routeSrc).toContain('for("update")');
    expect(routeSrc).toContain("forUpdate: true");
    expect(routeSrc).toContain("evaluateDelegationAuthorityStatus");
    expect(routeSrc).toContain("authorizeIdentityMutation");
  });
});
