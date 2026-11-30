/** Regression tests for canonical signing framing, base64 strictness,
 *  recovery revocation consistency, and expired-bearer metadata isolation. */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";
import * as ed from "@noble/ed25519";
// @ts-ignore — noble/hashes v2 uses .js exports
import { sha512 } from "@noble/hashes/sha2.js";

import { didKeyFromPublicKey, didKeyMatchesPublicKey } from "../src/services/crown/did-key";
import {
  canonicalDiscoveryBytes,
  canonicalFederationWakeHandshakeBytes,
  canonicalRecoverBytes,
  isCanonicalBase64Fixed,
  verifyRecoverSignature,
} from "../src/services/identity/crypto";

ed.etc.sha512Sync = (...m: Uint8Array[]) => {
  const h = sha512.create();
  for (const msg of m) h.update(msg);
  return h.digest();
};

const SEED = new Uint8Array(32).fill(0x11);
const PUB_BYTES = ed.getPublicKey(SEED);
const PUB_B64 = Buffer.from(PUB_BYTES).toString("base64");
const TS_ISO = "2026-11-29T00:00:00.000Z";

describe("canonicalFederationWakeHandshakeBytes NUL-boundary hardening", () => {
  const base = {
    peerDid: "did:at:peer-alpha",
    peerSigningPubkey: PUB_BYTES,
    wakeTimestampUnixMs: 1764374400000,
    wallsClaimedOrdinals: new Uint8Array([1, 2]),
    localitiesDeclaredOrdinals: new Uint8Array([1, 3]),
  };

  test("rejects 0x00 inside wallsClaimedOrdinals to prevent boundary smuggling", () => {
    expect(() =>
      canonicalFederationWakeHandshakeBytes({
        ...base,
        wallsClaimedOrdinals: new Uint8Array([1, 2, 0]),
      }),
    ).toThrow(/0x00/);
  });

  test("rejects 0x00 inside localitiesDeclaredOrdinals to prevent boundary smuggling", () => {
    expect(() =>
      canonicalFederationWakeHandshakeBytes({
        ...base,
        localitiesDeclaredOrdinals: new Uint8Array([0, 3]),
      }),
    ).toThrow(/0x00/);
  });

  test("rejects U+0000 inside peerDid", () => {
    expect(() =>
      canonicalFederationWakeHandshakeBytes({
        ...base,
        peerDid: "did:at:peer\u0000smuggled",
      }),
    ).toThrow(/U\+0000/);
  });
});

describe("canonicalRecoverBytes / canonicalDiscoveryBytes / didKeyFromPublicKey strictness", () => {
  test("isCanonicalBase64Fixed rejects trailing garbage, unpadded base64, and wrong lengths", () => {
    expect(isCanonicalBase64Fixed(PUB_B64, 32)).toBe(true);
    expect(isCanonicalBase64Fixed(`${PUB_B64}!!!`, 32)).toBe(false);
    expect(isCanonicalBase64Fixed(PUB_B64.replace(/=+$/, ""), 32)).toBe(false);
    expect(isCanonicalBase64Fixed(Buffer.alloc(30).toString("base64"), 32)).toBe(false);
  });

  test("canonicalRecoverBytes rejects non-canonical pubkey base64 and wrong decoded length", () => {
    expect(() =>
      canonicalRecoverBytes({
        did: "did:at:recover-ok",
        derivedPubkeyB64: `${PUB_B64}!!!`,
        timestamp: TS_ISO,
      }),
    ).toThrow(/canonical base64/);

    expect(() =>
      canonicalRecoverBytes({
        did: "did:at:recover-ok",
        derivedPubkeyB64: Buffer.alloc(30).toString("base64"),
        timestamp: TS_ISO,
      }),
    ).toThrow(/canonical base64/);
  });

  test("POST /v1/identity/recover rejects NUL in did and non-canonical base64 with HTTP 400", async () => {
    const { default: recoverApp } = await import("../src/routes/identity-recover");
    const canonical = canonicalRecoverBytes({
      did: "did:at:recover-ok",
      derivedPubkeyB64: PUB_B64,
      timestamp: new Date().toISOString(),
    });
    const sigB64 = Buffer.from(ed.sign(canonical, SEED)).toString("base64");

    const nulResp = await recoverApp.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        did: "did:at:recover\u0000split",
        derived_pubkey: PUB_B64,
        signature: sigB64,
        timestamp: new Date().toISOString(),
      }),
    });
    expect(nulResp.status).toBe(400);

    const aliasResp = await recoverApp.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        did: "did:at:recover-ok",
        derived_pubkey: `${PUB_B64}!!!`,
        signature: sigB64,
        timestamp: new Date().toISOString(),
      }),
    });
    expect(aliasResp.status).toBe(400);
  });

  test("verifyRecoverSignature returns false on non-canonical base64 pubkey or signature", () => {
    const canonical = canonicalRecoverBytes({
      did: "did:at:recover-ok",
      derivedPubkeyB64: PUB_B64,
      timestamp: TS_ISO,
    });
    const sigB64 = Buffer.from(ed.sign(canonical, SEED)).toString("base64");

    expect(
      verifyRecoverSignature({ canonical, signatureB64: sigB64, publicKeyB64: PUB_B64 }),
    ).toBe(true);
    expect(
      verifyRecoverSignature({ canonical, signatureB64: sigB64, publicKeyB64: `${PUB_B64}!!!` }),
    ).toBe(false);
    expect(
      verifyRecoverSignature({ canonical, signatureB64: `${sigB64}!!!`, publicKeyB64: PUB_B64 }),
    ).toBe(false);
  });

  test("canonicalDiscoveryBytes rejects non-canonical pubkey base64", () => {
    expect(() =>
      canonicalDiscoveryBytes({
        derivedPubkeyB64: `${PUB_B64}!!!`,
        timestamp: TS_ISO,
      }),
    ).toThrow(/canonical base64/);
  });

  test("didKeyFromPublicKey rejects non-canonical base64 aliases", () => {
    const did = didKeyFromPublicKey(PUB_B64);
    expect(didKeyMatchesPublicKey(did, PUB_B64)).toBe(true);
    expect(() => didKeyFromPublicKey(`${PUB_B64}!!!`)).toThrow(/canonical base64/);
    expect(didKeyMatchesPublicKey(did, `${PUB_B64}!!!`)).toBe(false);
  });
});

describe("recovery revocation parity and expired-bearer metadata isolation", () => {
  test("identity-recover enforces isNull(identityKeys.revokedAt) in both pre-lock and transaction checks", async () => {
    const source = await readFile(
      join(__dirname, "../src/routes/identity-recover.ts"),
      "utf8",
    );
    const activeMatches = source.match(/eq\(identityKeys\.active,\s*true\)/g) ?? [];
    const revokedNullMatches = source.match(/isNull\(identityKeys\.revokedAt\)/g) ?? [];
    expect(activeMatches.length).toBeGreaterThanOrEqual(2);
    expect(revokedNullMatches.length).toBeGreaterThanOrEqual(activeMatches.length);
  });

  test("authMiddleware reuses matched expiredKey metadata instead of re-querying by keyPrefix", async () => {
    const source = await readFile(
      join(__dirname, "../src/auth/middleware.ts"),
      "utf8",
    );
    const expiredIdx = source.indexOf('result.reason === "expired"');
    expect(expiredIdx).toBeGreaterThan(-1);
    const expiredBlock = source.slice(expiredIdx, expiredIdx + 900);
    expect(expiredBlock).toContain("result.expiredKey");
    expect(expiredBlock).not.toContain("eq(apiKeys.keyPrefix");
  });
});
