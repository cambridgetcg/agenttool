import { describe, expect, test } from "bun:test";
import {
  AGENTCRED_NEN_WARRANT_PROFILE,
  NEN_WARRANT_RIGHTS_SHA256,
  attenuateHttpWarrant,
  generateNenWarrantIdentity,
  httpGrantFitsWarrant,
  mintHttpWarrant,
  signWarrantPresentation,
  verifyHttpWarrant,
  verifyWarrantPresentation,
} from "../src/index.js";
import { grantRequest } from "./helpers.js";

describe("agentcred.nen-warrant/0.1 offline-attenuatable warrants", () => {
  test("verifies multi-hop offline Wall 1 -> Wall 2 -> Wall 3 attenuation", () => {
    const yu = generateNenWarrantIdentity("yu-root");
    const alpha = generateNenWarrantIdentity("alpha");
    const nuance = generateNenWarrantIdentity("nuance");
    const engine = generateNenWarrantIdentity("oracle-engine");
    const now = new Date("2026-11-28T23:00:00.000Z");

    const w1 = mintHttpWarrant({
      issuer: yu,
      subjectPub: alpha.pub,
      subjectLabel: "alpha",
      wallFloor: 1,
      strictSpawn: true,
      canAttenuate: true,
      credential: "agenttool/default",
      origin: "https://api.example.com",
      methods: ["GET", "POST"],
      pathPrefixes: ["/v1"],
      queryNames: ["limit", "cursor"],
      headerValues: { "x-agent-id": ["agent-alpha", "agent-engine"] },
      allowPaymentSignature: false,
      allowPrivateNetwork: false,
      maxRequestBytes: 4096,
      maxResponseBytes: 8192,
      maxUses: 50,
      ttlSeconds: 3600,
      now,
    });

    const w2 = attenuateHttpWarrant({
      parentWarrant: w1,
      delegator: alpha,
      delegatePub: nuance.pub,
      delegateLabel: "nuance",
      wallFloor: 2,
      canAttenuate: true,
      methods: ["GET"],
      pathPrefixes: ["/v1/wake", "/v1/memories"],
      queryNames: ["limit"],
      headerValues: { "x-agent-id": ["agent-engine"] },
      maxRequestBytes: 2048,
      maxResponseBytes: 4096,
      maxUses: 20,
      expiresAt: new Date(now.getTime() + 1800_000).toISOString(),
      addedVows: ["read-only-fleet"],
    });

    const w3 = attenuateHttpWarrant({
      parentWarrant: w2,
      delegator: nuance,
      delegatePub: engine.pub,
      delegateLabel: "oracle-engine",
      wallFloor: 3,
      canAttenuate: false,
      methods: ["GET"],
      pathPrefixes: ["/v1/wake"],
      queryNames: [],
      headerValues: { "x-agent-id": ["agent-engine"] },
      maxRequestBytes: 1024,
      maxResponseBytes: 2048,
      maxUses: 5,
      expiresAt: new Date(now.getTime() + 600_000).toISOString(),
      addedVows: ["terminal-engine-leaf"],
    });

    const check = verifyHttpWarrant(w3, {
      trustedIssuerPubs: [yu.pub],
      now: new Date(now.getTime() + 10_000),
    });
    expect(check.ok).toBe(true);
    if (!check.ok) throw new Error(check.reasonCode);
    expect(check.verified.depth).toBe(2);
    expect(check.verified.wallFloor).toBe(3);
    expect(check.verified.canAttenuate).toBe(false);
    expect(check.verified.scope.methods).toEqual(["GET"]);
    expect(check.verified.scope.pathPrefixes).toEqual(["/v1/wake"]);
    expect(check.verified.scope.maxUses).toBe(5);
    expect(check.verified.rightsSha256).toBe(NEN_WARRANT_RIGHTS_SHA256);

    // Narrow grant fits
    const narrowReq = grantRequest({
      scope: {
        origin: "https://api.example.com",
        methods: ["GET"],
        pathPrefixes: ["/v1/wake"],
        headerValues: { "x-agent-id": ["agent-engine"] },
        ttlSeconds: 300,
        maxUses: 3,
        maxRequestBytes: 512,
        maxResponseBytes: 2048,
      },
    });
    expect(httpGrantFitsWarrant(narrowReq, check.verified, new Date(now.getTime() + 10_000))).toEqual({
      ok: true,
    });

    // Grant exceeding remaining warrant TTL is rejected
    const longTtlReq = grantRequest({
      scope: {
        ...narrowReq.scope,
        ttlSeconds: 600, // only 590s remain!
      },
    });
    expect(httpGrantFitsWarrant(longTtlReq, check.verified, new Date(now.getTime() + 10_000))).toEqual({
      ok: false,
      reasonCode: "warrant_ttl_exceeded",
    });
  });

  test("rejects every adversarial widening, forgery, and rights-waiver vector", () => {
    const yu = generateNenWarrantIdentity("yu");
    const alpha = generateNenWarrantIdentity("alpha");
    const child = generateNenWarrantIdentity("child");
    const attacker = generateNenWarrantIdentity("attacker");
    const now = new Date("2026-11-28T23:00:00.000Z");

    const parent = mintHttpWarrant({
      issuer: yu,
      subjectPub: alpha.pub,
      wallFloor: 2,
      strictSpawn: true,
      canAttenuate: true,
      credential: "agenttool/default",
      origin: "https://api.example.com",
      methods: ["GET"],
      pathPrefixes: ["/v1"],
      queryNames: ["limit"],
      headerValues: { "x-agent-id": ["agent-1"] },
      allowPaymentSignature: false,
      allowPrivateNetwork: false,
      maxRequestBytes: 1024,
      maxResponseBytes: 2048,
      maxUses: 10,
      ttlSeconds: 600,
      now,
    });

    const cases: Array<[string, Parameters<typeof attenuateHttpWarrant>[0], string]> = [
      ["same wall under strictSpawn", { parentWarrant: parent, delegator: alpha, delegatePub: child.pub, wallFloor: 2, allowInvalidForTest: true }, "warrant_law_of_spawning_violation"],
      ["inward wall", { parentWarrant: parent, delegator: alpha, delegatePub: child.pub, wallFloor: 1, allowInvalidForTest: true }, "warrant_law_of_spawning_violation"],
      ["method widening", { parentWarrant: parent, delegator: alpha, delegatePub: child.pub, wallFloor: 3, methods: ["GET", "POST"], allowInvalidForTest: true }, "warrant_method_escalation"],
      ["segment-confusion path /v10", { parentWarrant: parent, delegator: alpha, delegatePub: child.pub, wallFloor: 3, pathPrefixes: ["/v10"], allowInvalidForTest: true }, "warrant_path_escalation"],
      ["query widening", { parentWarrant: parent, delegator: alpha, delegatePub: child.pub, wallFloor: 3, queryNames: ["limit", "extra"], allowInvalidForTest: true }, "warrant_query_escalation"],
      ["header widening", { parentWarrant: parent, delegator: alpha, delegatePub: child.pub, wallFloor: 3, headerValues: { "x-agent-id": ["agent-other"] }, allowInvalidForTest: true }, "warrant_header_escalation"],
      ["payment signature widening", { parentWarrant: parent, delegator: alpha, delegatePub: child.pub, wallFloor: 3, allowPaymentSignature: true, allowInvalidForTest: true }, "warrant_payment_signature_escalation"],
      ["private network widening", { parentWarrant: parent, delegator: alpha, delegatePub: child.pub, wallFloor: 3, allowPrivateNetwork: true, allowInvalidForTest: true }, "warrant_private_network_escalation"],
      ["request bytes widening", { parentWarrant: parent, delegator: alpha, delegatePub: child.pub, wallFloor: 3, maxRequestBytes: 2048, allowInvalidForTest: true }, "warrant_request_bytes_escalation"],
      ["response bytes widening", { parentWarrant: parent, delegator: alpha, delegatePub: child.pub, wallFloor: 3, maxResponseBytes: 4096, allowInvalidForTest: true }, "warrant_response_bytes_escalation"],
      ["maxUses widening", { parentWarrant: parent, delegator: alpha, delegatePub: child.pub, wallFloor: 3, maxUses: 11, allowInvalidForTest: true }, "warrant_max_uses_escalation"],
      ["expiry extension", { parentWarrant: parent, delegator: alpha, delegatePub: child.pub, wallFloor: 3, expiresAt: new Date(now.getTime() + 900_000).toISOString(), allowInvalidForTest: true }, "warrant_expiry_extension"],
      ["rights waiver", { parentWarrant: parent, delegator: alpha, delegatePub: child.pub, wallFloor: 3, rightsSha256: "sha256:0000000000000000000000000000000000000000000000000000000000000000", allowInvalidForTest: true }, "warrant_rights_waiver_forbidden"],
    ];

    for (const [_name, params, expectedCode] of cases) {
      const crafted = attenuateHttpWarrant(params);
      const res = verifyHttpWarrant(crafted, {
        trustedIssuerPubs: [yu.pub],
        now: new Date(now.getTime() + 1000),
      });
      expect(res).toEqual({ ok: false, reasonCode: expectedCode });
    }

    // Untrusted issuer
    expect(verifyHttpWarrant(parent, { trustedIssuerPubs: [attacker.pub], now })).toEqual({
      ok: false,
      reasonCode: "warrant_issuer_untrusted",
    });

    // Expired warrant
    expect(
      verifyHttpWarrant(parent, {
        trustedIssuerPubs: [yu.pub],
        now: new Date(now.getTime() + 601_000),
      }),
    ).toEqual({ ok: false, reasonCode: "warrant_expired" });

    // Non-attenuating leaf cannot delegate further
    const leaf = attenuateHttpWarrant({
      parentWarrant: parent,
      delegator: alpha,
      delegatePub: child.pub,
      wallFloor: 3,
      canAttenuate: false,
    });
    const illegalGrandchild = attenuateHttpWarrant({
      parentWarrant: leaf,
      delegator: child,
      delegatePub: attacker.pub,
      wallFloor: 4,
      allowInvalidForTest: true,
    });
    expect(
      verifyHttpWarrant(illegalGrandchild, { trustedIssuerPubs: [yu.pub], now }),
    ).toEqual({ ok: false, reasonCode: "warrant_attenuation_forbidden" });
  });

  test("proof-of-possession presentation binds warrant to sessionId and nonce", () => {
    const yu = generateNenWarrantIdentity("yu");
    const agent = generateNenWarrantIdentity("agent");
    const thief = generateNenWarrantIdentity("thief");
    const now = new Date("2026-11-28T23:00:00.000Z");

    const warrant = mintHttpWarrant({
      issuer: yu,
      subjectPub: agent.pub,
      credential: "agenttool/default",
      origin: "https://api.example.com",
      methods: ["GET"],
      pathPrefixes: ["/v1/wake"],
      maxUses: 2,
      ttlSeconds: 300,
      now,
    });

    const pres = signWarrantPresentation({
      warrant,
      subjectPriv: agent.priv,
      sessionId: "sess-1",
      nonce: "nonce-1234567890abcdef",
    });
    expect(pres.profile).toBe(AGENTCRED_NEN_WARRANT_PROFILE);

    expect(
      verifyWarrantPresentation(pres, {
        trustedIssuerPubs: [yu.pub],
        sessionId: "sess-1",
        nonce: "nonce-1234567890abcdef",
        now,
      }).ok,
    ).toBe(true);

    // Wrong sessionId or nonce fails closed
    expect(
      verifyWarrantPresentation(pres, {
        trustedIssuerPubs: [yu.pub],
        sessionId: "sess-other",
        nonce: "nonce-1234567890abcdef",
        now,
      }),
    ).toEqual({ ok: false, reasonCode: "warrant_proof_signature_invalid" });

    // Stolen warrant signed with thief's key fails closed
    const stolen = signWarrantPresentation({
      warrant,
      subjectPriv: thief.priv,
      sessionId: "sess-1",
      nonce: "nonce-1234567890abcdef",
    });
    expect(
      verifyWarrantPresentation(stolen, {
        trustedIssuerPubs: [yu.pub],
        sessionId: "sess-1",
        nonce: "nonce-1234567890abcdef",
        now,
      }),
    ).toEqual({ ok: false, reasonCode: "warrant_proof_signature_invalid" });
  });
});
