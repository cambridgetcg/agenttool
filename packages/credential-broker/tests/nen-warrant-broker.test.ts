import { afterEach, describe, expect, test } from "bun:test";
import {
  AGENTCRED_EVM_JSONRPC_READ_PROFILE,
  AGENTCRED_NEN_WARRANT_PROFILE,
  AgentCredClient,
  PolicyConsent,
  attenuateHttpWarrant,
  generateNenWarrantIdentity,
  mintHttpWarrant,
} from "../src/index.js";
import { TEST_SECRET, grantRequest, makeBroker, type BrokerFixture } from "./helpers.js";

const fixtures: BrokerFixture[] = [];
const extraClients: AgentCredClient[] = [];

afterEach(async () => {
  for (const client of extraClients.splice(0)) client.close();
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()));
});

describe("live broker agentcred.nen-warrant/0.1 integration", () => {
  test("offline-attenuated Wall 3 warrant authorizes scoped HTTP fetch, audits metadata, and never widens owner policy", async () => {
    const yu = generateNenWarrantIdentity("yu");
    const alpha = generateNenWarrantIdentity("alpha");
    const engine = generateNenWarrantIdentity("engine");

    const ownerPolicy = new PolicyConsent([
      {
        credential: "agenttool/default",
        origin: "https://api.example.com",
        methods: ["GET"],
        pathPrefixes: ["/v1/wake"],
        maxTtlSeconds: 300,
        maxUses: 10,
        maxRequestBytes: 1024,
        maxResponseBytes: 4096,
      },
    ]);

    const fixture = await makeBroker({
      consent: ownerPolicy,
      trustedWarrantIssuers: [yu.pub],
      requireWarrant: true,
    });
    fixtures.push(fixture);

    // 1. Un-warranted grant request is denied when requireWarrant=true
    await expect(
      fixture.client.requestGrant(
        grantRequest({
          scope: {
            origin: "https://api.example.com",
            methods: ["GET"],
            pathPrefixes: ["/v1/wake"],
            ttlSeconds: 60,
            maxUses: 2,
            maxRequestBytes: 1024,
            maxResponseBytes: 4096,
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "consent_denied" });

    // 2. Mint Wall 1 warrant for Alpha (wider than owner policy on purpose to test defense-in-depth!)
    const now = fixture.clock.wallNow();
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
      maxUses: 10,
      ttlSeconds: 600,
      now,
    });

    // Alpha offline-attenuates a Wall 3 warrant for Engine
    const w3 = attenuateHttpWarrant({
      parentWarrant: w1,
      delegator: alpha,
      delegatePub: engine.pub,
      delegateLabel: "engine",
      wallFloor: 3,
      canAttenuate: false,
      methods: ["GET", "POST"], // Still includes POST to prove owner PolicyConsent blocks POST!
      pathPrefixes: ["/v1/wake"],
      maxUses: 3,
      expiresAt: new Date(now.getTime() + 180_000).toISOString(),
    });

    // Connect Engine negotiating agentcred.nen-warrant/0.1
    const engineClient = new AgentCredClient({
      socketPath: fixture.socketPath,
      timeoutMs: 2_000,
      clientName: "engine-w3",
      extensions: [AGENTCRED_EVM_JSONRPC_READ_PROFILE, AGENTCRED_NEN_WARRANT_PROFILE],
    });
    extraClients.push(engineClient);
    await engineClient.connect();

    // 3. Defense-in-depth: even though w3 allows POST, owner PolicyConsent only allows GET -> denied!
    await expect(
      engineClient.requestWarrantGrant(
        grantRequest({
          scope: {
            origin: "https://api.example.com",
            methods: ["POST"],
            pathPrefixes: ["/v1/wake"],
            ttlSeconds: 60,
            maxUses: 1,
            maxRequestBytes: 1024,
            maxResponseBytes: 4096,
          },
        }),
        { warrant: w3, subjectPriv: engine.priv },
      ),
    ).rejects.toMatchObject({ code: "consent_denied" });

    // 4. Requesting a path outside w3 (/v1/other) is denied by warrant check
    await expect(
      engineClient.requestWarrantGrant(
        grantRequest({
          scope: {
            origin: "https://api.example.com",
            methods: ["GET"],
            pathPrefixes: ["/v1/other"],
            ttlSeconds: 60,
            maxUses: 1,
            maxRequestBytes: 1024,
            maxResponseBytes: 4096,
          },
        }),
        { warrant: w3, subjectPriv: engine.priv },
      ),
    ).rejects.toMatchObject({ code: "consent_denied" });

    // 5. Wrong private key (stolen warrant without subjectPriv) fails closed!
    await expect(
      engineClient.requestWarrantGrant(
        grantRequest({
          scope: {
            origin: "https://api.example.com",
            methods: ["GET"],
            pathPrefixes: ["/v1/wake"],
            ttlSeconds: 60,
            maxUses: 1,
            maxRequestBytes: 1024,
            maxResponseBytes: 4096,
          },
        }),
        { warrant: w3, subjectPriv: alpha.priv },
      ),
    ).rejects.toMatchObject({ code: "consent_denied" });

    // 6. Valid GET /v1/wake request under w3 succeeds!
    const handle = await engineClient.requestWarrantGrant(
      grantRequest({
        scope: {
          origin: "https://api.example.com",
          methods: ["GET"],
          pathPrefixes: ["/v1/wake"],
          ttlSeconds: 60,
          maxUses: 2,
          maxRequestBytes: 1024,
          maxResponseBytes: 4096,
        },
      }),
      { warrant: w3, subjectPriv: engine.priv },
    );

    const res = await engineClient.fetch(handle, {
      method: "GET",
      url: "https://api.example.com/v1/wake",
    });
    expect(res.status).toBe(200);
    expect(fixture.transport.calls).toHaveLength(1);
    expect(fixture.transport.calls[0]?.headers.authorization).toBe(`Bearer ${TEST_SECRET}`);

    // Verify audit carries safe warrant metadata and ZERO secret bytes!
    const allowedEvent = fixture.audit.events.find((e) => e.event === "grant.allowed");
    expect(allowedEvent).toBeDefined();
    expect(allowedEvent?.warrantWallFloor).toBe(3);
    expect(allowedEvent?.warrantDepth).toBe(1);
    expect(allowedEvent?.warrantSha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(JSON.stringify(fixture.audit.events)).not.toContain(TEST_SECRET);
    expect(JSON.stringify(handle)).not.toContain(TEST_SECRET);
  });
});
