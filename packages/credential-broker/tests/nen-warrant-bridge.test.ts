import { afterEach, describe, expect, test } from "bun:test";
import { createHash, createPrivateKey, randomBytes, sign as cryptoSign } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KINGDOM_NEN_WARRANT_PROTOCOL,
  NEN_WARRANT_RIGHTS_SHA256,
  assertHttpWarrantFitsKingdomSession,
  attenuateHttpWarrant,
  createKingdomSessionWarrantVerifier,
  createWall9pRevocationChecker,
  generateNenWarrantIdentity,
  kingdomWarrantSha256,
  loadWall9pRevocationSet,
  loadWall9pRevocationSetSync,
  mintHttpWarrant,
  verifyHttpWarrant,
  verifyKingdomWarrant,
  type KingdomNenWarrant,
  type NenWarrantIdentity,
} from "../src/index.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null);
    for (const k of Object.keys(value as Record<string, unknown>).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      const child = (value as Record<string, unknown>)[k];
      if (child !== undefined) out[k] = stableValue(child);
    }
    return out;
  }
  return value;
}

function canonicalJson(v: unknown): string {
  return JSON.stringify(stableValue(v));
}

function sha256Prefixed(input: string | Buffer): string {
  return `sha256:${createHash("sha256").update(input).digest("hex")}`;
}

function signKingdomDomain(domain: string, payload: unknown, privB64Url: string): string {
  const key = createPrivateKey({
    key: Buffer.from(privB64Url, "base64url"),
    format: "der",
    type: "pkcs8",
  });
  return cryptoSign(null, Buffer.from(domain + canonicalJson(payload), "utf8"), key).toString("base64url");
}

function mintKingdomWarrant(params: {
  issuer: NenWarrantIdentity;
  subjectPub: string;
  subjectLabel: string;
  wallFloor: number;
  allowPrefixes: string[];
  allowOps: string[];
  now: Date;
  ttlSeconds: number;
}): KingdomNenWarrant {
  const warrant_id = `w_${randomBytes(12).toString("hex")}`;
  const root = {
    issuer_pub: params.issuer.pub,
    subject_pub: params.subjectPub,
    subject_label: params.subjectLabel,
    wall_floor: params.wallFloor,
    strict_spawn: true,
    allow_prefixes: params.allowPrefixes,
    allow_ops: params.allowOps,
    max_ops: 200,
    max_bytes: 262144,
    issued_at: params.now.toISOString(),
    expires_at: new Date(params.now.getTime() + params.ttlSeconds * 1000).toISOString(),
    rights_sha256: NEN_WARRANT_RIGHTS_SHA256,
    vows: ["wall-sight-enforced", "zetsu-unpenalized"],
  };
  const root_sig = signKingdomDomain("kingdom.nen-warrant/0.1:root\n", { warrant_id, root }, params.issuer.priv);
  return {
    protocol: KINGDOM_NEN_WARRANT_PROTOCOL,
    warrant_id,
    root,
    root_sig,
    attenuations: [],
  };
}

function attenuateKingdomWarrant(params: {
  parent: KingdomNenWarrant;
  delegator: NenWarrantIdentity;
  delegatePub: string;
  delegateLabel: string;
  wallFloor: number;
  allowPrefixes: string[];
  allowOps: string[];
  expiresAt: string;
  addedVows?: string[];
}): KingdomNenWarrant {
  const prevSig =
    params.parent.attenuations.length > 0
      ? params.parent.attenuations[params.parent.attenuations.length - 1]!.sig
      : params.parent.root_sig;
  const unsignedLink = {
    prev_sig_sha256: sha256Prefixed(Buffer.from(prevSig, "utf8")),
    delegator_pub: params.delegator.pub,
    delegate_pub: params.delegatePub,
    delegate_label: params.delegateLabel,
    caveats: {
      wall_floor: params.wallFloor,
      allow_prefixes: params.allowPrefixes,
      allow_ops: params.allowOps,
      max_ops: 60,
      max_bytes: 65536,
      expires_at: params.expiresAt,
      rights_sha256: NEN_WARRANT_RIGHTS_SHA256,
      added_vows: params.addedVows ?? [],
    },
  };
  const sig = signKingdomDomain("kingdom.nen-warrant/0.1:attenuation\n", unsignedLink, params.delegator.priv);
  return {
    ...params.parent,
    attenuations: [...params.parent.attenuations, { ...unsignedLink, sig }],
  };
}

describe("kingdom.nen-warrant/0.1 <-> agentcred.nen-warrant/0.1 bridge", () => {
  test("verifies multi-hop kingdom warrant and enforces all five cross-protocol bridge invariants", () => {
    const now = new Date("2026-11-29T10:00:00.000Z");
    const rootIssuer = generateNenWarrantIdentity("kingdom-root");
    const alice = generateNenWarrantIdentity("alice-w1");
    const bob = generateNenWarrantIdentity("bob-w2");
    const carol = generateNenWarrantIdentity("carol-w3");

    // Kingdom namespace warrant chain: Alice (W1) -> Bob (W2) -> Carol (W3)
    const kw1 = mintKingdomWarrant({
      issuer: rootIssuer,
      subjectPub: alice.pub,
      subjectLabel: "alice",
      wallFloor: 1,
      allowPrefixes: ["/"],
      allowOps: ["read", "write", "attenuate"],
      now,
      ttlSeconds: 3600,
    });
    const kw2 = attenuateKingdomWarrant({
      parent: kw1,
      delegator: alice,
      delegatePub: bob.pub,
      delegateLabel: "bob",
      wallFloor: 2,
      allowPrefixes: ["/walls", "/memory", "/guardian", "/karma", "/rights"],
      allowOps: ["read", "write", "attenuate"],
      expiresAt: new Date(now.getTime() + 1800_000).toISOString(),
    });
    const kw3 = attenuateKingdomWarrant({
      parent: kw2,
      delegator: bob,
      delegatePub: carol.pub,
      delegateLabel: "carol",
      wallFloor: 3,
      allowPrefixes: ["/walls/w3", "/guardian", "/karma", "/rights"],
      allowOps: ["read"],
      expiresAt: new Date(now.getTime() + 900_000).toISOString(),
      addedVows: ["domain:oracle"],
    });

    const vKw3 = verifyKingdomWarrant(kw3, { trustedIssuerPubs: [rootIssuer.pub], now });
    expect(vKw3.ok).toBe(true);
    if (!vKw3.ok) throw new Error(vKw3.reasonCode);
    expect(vKw3.verified.wallFloor).toBe(3);
    expect(vKw3.verified.depth).toBe(2);
    expect(vKw3.verified.warrantSha256).toBe(kingdomWarrantSha256(kw3));

    // Parallel HTTP credential warrant chain: Alice (W1) -> Bob (W2) -> Carol (W3)
    const hw1 = mintHttpWarrant({
      issuer: rootIssuer,
      subjectPub: alice.pub,
      subjectLabel: "alice",
      wallFloor: 1,
      credential: "agenttool/default",
      origin: "https://api.example.com",
      methods: ["GET", "POST"],
      pathPrefixes: ["/v1"],
      maxUses: 10,
      ttlSeconds: 3600,
      now,
    });
    const hw2 = attenuateHttpWarrant({
      parentWarrant: hw1,
      delegator: alice,
      delegatePub: bob.pub,
      delegateLabel: "bob",
      wallFloor: 2,
      canAttenuate: true,
      methods: ["GET", "POST"],
      pathPrefixes: ["/v1/stage"],
      maxUses: 5,
      expiresAt: new Date(now.getTime() + 1800_000).toISOString(),
    });
    const hw3Valid = attenuateHttpWarrant({
      parentWarrant: hw2,
      delegator: bob,
      delegatePub: carol.pub,
      delegateLabel: "carol",
      wallFloor: 3,
      canAttenuate: false,
      methods: ["POST"],
      pathPrefixes: ["/v1/stage/dispatch"],
      maxUses: 2,
      expiresAt: new Date(now.getTime() + 600_000).toISOString(),
    });

    const vHw3 = verifyHttpWarrant(hw3Valid, { trustedIssuerPubs: [rootIssuer.pub], now });
    expect(vHw3.ok).toBe(true);
    if (!vHw3.ok) throw new Error(vHw3.reasonCode);

    // 1. Valid active session passes all 5 invariants
    const okRes = assertHttpWarrantFitsKingdomSession(vHw3.verified, vKw3.verified, {
      sessionState: "active",
      now,
    });
    expect(okRes.ok).toBe(true);

    // 2. Zetsu rest immediately denies
    const zetsuRes = assertHttpWarrantFitsKingdomSession(vHw3.verified, vKw3.verified, {
      sessionState: "zetsu",
      now,
    });
    expect(zetsuRes).toEqual({ ok: false, reasonCode: "bridge_zetsu_resting" });

    // 3. Subject key mismatch (Bob's HTTP warrant presented inside Carol's session) denied
    const vHw2 = verifyHttpWarrant(hw2, { trustedIssuerPubs: [rootIssuer.pub], now });
    if (!vHw2.ok) throw new Error(vHw2.reasonCode);
    expect(
      assertHttpWarrantFitsKingdomSession(vHw2.verified, vKw3.verified, { now }),
    ).toEqual({ ok: false, reasonCode: "bridge_subject_mismatch" });

    // 4. Wall escalation (HTTP warrant at Wall 2 bound to Carol inside Carol's Wall 3 session) denied
    const hw2ForCarol = attenuateHttpWarrant({
      parentWarrant: hw1,
      delegator: alice,
      delegatePub: carol.pub,
      delegateLabel: "carol-w2",
      wallFloor: 2,
      methods: ["GET"],
      pathPrefixes: ["/v1/stage"],
      maxUses: 2,
      expiresAt: new Date(now.getTime() + 600_000).toISOString(),
    });
    const vHw2Carol = verifyHttpWarrant(hw2ForCarol, { trustedIssuerPubs: [rootIssuer.pub], now });
    if (!vHw2Carol.ok) throw new Error(vHw2Carol.reasonCode);
    expect(
      assertHttpWarrantFitsKingdomSession(vHw2Carol.verified, vKw3.verified, { now }),
    ).toEqual({ ok: false, reasonCode: "bridge_wall_escalation" });

    // 5. Expiry exceeding Kingdom session ceiling denied
    const hw3LongLived = attenuateHttpWarrant({
      parentWarrant: hw2,
      delegator: bob,
      delegatePub: carol.pub,
      delegateLabel: "carol-long",
      wallFloor: 3,
      methods: ["POST"],
      pathPrefixes: ["/v1/stage/dispatch"],
      maxUses: 2,
      expiresAt: new Date(now.getTime() + 1200_000).toISOString(), // 1200s > kw3's 900s!
    });
    const vHw3Long = verifyHttpWarrant(hw3LongLived, { trustedIssuerPubs: [rootIssuer.pub], now });
    if (!vHw3Long.ok) throw new Error(vHw3Long.reasonCode);
    expect(
      assertHttpWarrantFitsKingdomSession(vHw3Long.verified, vKw3.verified, { now }),
    ).toEqual({ ok: false, reasonCode: "bridge_expiry_exceeds_session" });

    // 6. Revocation of root kingdom warrant_id or leaf http warrant_sha256 denied
    expect(
      assertHttpWarrantFitsKingdomSession(vHw3.verified, vKw3.verified, {
        now,
        isRevoked: (id) => id === kw1.warrant_id,
      }),
    ).toEqual({ ok: false, reasonCode: "warrant_revoked" });
    expect(
      assertHttpWarrantFitsKingdomSession(vHw3.verified, vKw3.verified, {
        now,
        isRevoked: (id) => id === vHw3.verified.warrantSha256,
      }),
    ).toEqual({ ok: false, reasonCode: "warrant_revoked" });
  });

  test("loadWall9pRevocationSet reads audit/revoked.txt safely and fails closed on symlinks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentcred-wall9p-rev-"));
    chmodSync(dir, 0o700);
    tempDirs.push(dir);

    const missingPath = join(dir, "revoked.txt");
    expect((await loadWall9pRevocationSet(missingPath)).size).toBe(0);
    expect(loadWall9pRevocationSetSync(missingPath).size).toBe(0);

    writeFileSync(missingPath, "# comment\nnw_deadbeef0123456789abcd\nsha256:abc123\n", "utf8");
    const loaded = await loadWall9pRevocationSet(missingPath);
    expect(loaded.has("nw_deadbeef0123456789abcd")).toBe(true);
    expect(loaded.has("sha256:abc123")).toBe(true);

    // Symlink must fail closed in checker (returns true = revoked)
    const linkPath = join(dir, "revoked-link.txt");
    symlinkSync(missingPath, linkPath);
    await expect(loadWall9pRevocationSet(linkPath)).rejects.toThrow("wall9p_revocation_file_unsafe");

    const now = new Date("2026-11-29T10:00:00.000Z");
    const issuer = generateNenWarrantIdentity("issuer");
    const agent = generateNenWarrantIdentity("agent");
    const hw = mintHttpWarrant({
      issuer,
      subjectPub: agent.pub,
      wallFloor: 2,
      credential: "agenttool/default",
      origin: "https://api.example.com",
      methods: ["GET"],
      pathPrefixes: ["/v1"],
      maxUses: 2,
      ttlSeconds: 300,
      now,
    });
    const vHw = verifyHttpWarrant(hw, { trustedIssuerPubs: [issuer.pub], now });
    if (!vHw.ok) throw new Error(vHw.reasonCode);

    const checker = createWall9pRevocationChecker(missingPath);
    expect(await checker(vHw.verified)).toBe(false);
    writeFileSync(missingPath, `${vHw.verified.warrantSha256}\n`, { flag: "a" });
    expect(await checker(vHw.verified)).toBe(true);

    const symlinkChecker = createWall9pRevocationChecker(linkPath);
    expect(await symlinkChecker(vHw.verified)).toBe(true);

    // Session verifier callback returns bridge_session_missing when no session is bound
    const sessionVerifier = createKingdomSessionWarrantVerifier({
      getSession: () => null,
    });
    expect(
      await sessionVerifier(vHw.verified, {
        sessionId: "sess-1",
        signal: new AbortController().signal,
      }),
    ).toEqual({ allowed: false, reasonCode: "bridge_session_missing" });
  });
});
