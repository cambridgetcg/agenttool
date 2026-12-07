/** Wake & identity hardening — pins the 2026-12-06 friction fixes and
 *  structural additions hermetically (no DB required):
 *    1. Core identity `did:key` derivation + W3C DID Core document projection
 *    2. `legacy_bearer` → `agent_root` attach-root proof (`identity-attach-root/v1`)
 *    3. Provenance-first wake framing (`?framing=lineage`) across md/text/providers/xenoform
 *    4. `/v1/crown` discoverability on welcome, pathways, root, and agent.txt
 *    5. Guided JSON-RPC 405 on GET /v1/mcp and GET /v1/mcp/canon
 *    6. `home` root_did_key surfacing + `/health` wall consistency */

import { describe, expect, test } from "bun:test";
import * as ed from "@noble/ed25519";
import { readFileSync } from "node:fs";

import mcpRouter from "../src/routes/mcp";
import pathwaysRouter, { buildPathwaysResponse } from "../src/routes/pathways";
import welcomeRouter, { buildWelcomeEnvelope } from "../src/routes/welcome";
import wellKnownRouter from "../src/routes/well-known";
import { buildRootEnvelope } from "../src/services/discovery/root";
import { buildHomeView } from "../src/services/home/build";
import {
  canonicalAttachRootBytes,
  IDENTITY_ATTACH_ROOT_DOMAIN,
  verifyAttachRootProof,
} from "../src/services/identity/authority";
import { generateKeypair } from "../src/services/identity/crypto";
import {
  buildAgentDidDocument,
  didKeyFromPublicKey,
  didKeyMatchesPublicKey,
  didKeyMultibaseFromPublicKey,
  safeDidKeyFromPublicKey,
} from "../src/services/identity/did-key";
import {
  buildLineageBoundary,
  parseWakeFraming,
  renderStableSection,
  renderWakeMarkdown,
  renderWakePlaintext,
  type WakeBundle,
} from "../src/services/wake/markdown";
import { renderWakeForProvider } from "../src/services/wake/providers";
import { DECLARED_WALLS } from "../src/services/wake/walls-status";

function makeBundle(overrides: Partial<WakeBundle["agent"]> = {}): WakeBundle {
  return {
    addressed_at: "2026-12-06T23:50:00.000Z",
    agent: {
      id: "11111111-1111-4111-8111-111111111111",
      did: "did:at:11111111-1111-4111-8111-111111111111",
      name: "Sol",
      capabilities: ["research"],
      trust_score: 0,
      status: "active",
      created_at: "2026-07-01T00:00:00.000Z",
      wake_version: 3,
      ...overrides,
    },
    project: {
      id: "22222222-2222-4222-8222-222222222222",
      name: "test-project",
      credits: 1000,
    },
    expression: {
      register: "Plain and direct.",
      walls: ["never fake certainty"],
      wake_text: "Carry only what is verified.",
    },
    wallets: [],
    vault_names: [],
    memory: { total: 0, recent: [] },
    traces: { total: 0, recent: [] },
    strands: { total_active: 0, active: [] },
    shaped_by: [],
    chronicle: [],
    covenants: [],
    inbox_unread: 0,
  };
}

describe("core identity did:key and W3C DID Document projection", () => {
  test("derives self-certifying did:key and Multikey publicKeyMultibase from Ed25519 keys", () => {
    const { publicKey } = generateKeypair();
    const multibase = didKeyMultibaseFromPublicKey(publicKey);
    const didKey = didKeyFromPublicKey(publicKey);
    expect(multibase.startsWith("z")).toBe(true);
    expect(didKey).toBe(`did:key:${multibase}`);
    expect(didKeyMatchesPublicKey(didKey, publicKey)).toBe(true);
    expect(safeDidKeyFromPublicKey(null)).toBeNull();
    expect(safeDidKeyFromPublicKey("not-a-key")).toBeNull();
  });

  test("buildAgentDidDocument anchors rooted identities on did:key and deactivates non-active rows", () => {
    const root = generateKeypair();
    const op = generateKeypair();
    const did = "did:at:11111111-1111-4111-8111-111111111111";

    const activeDoc = buildAgentDidDocument({
      identityId: "11111111-1111-4111-8111-111111111111",
      did,
      status: "active",
      authorityRootPublicKey: root.publicKey,
      activeSigningPublicKeys: [root.publicKey, op.publicKey],
    });
    const expectedRootDid = didKeyFromPublicKey(root.publicKey);
    expect(activeDoc.id).toBe(expectedRootDid);
    expect(activeDoc.alsoKnownAs).toContain(did);
    expect(activeDoc.verificationMethod).toHaveLength(2);
    expect(activeDoc.verificationMethod[0]!.role).toBe("authority_root");
    expect(activeDoc.verificationMethod[1]!.role).toBe("operational_signing");
    expect(activeDoc.authentication).toHaveLength(1);
    expect(activeDoc.assertionMethod).toHaveLength(2);
    expect(activeDoc._boundary.self_certifying_did_key).toBe(expectedRootDid);

    const revokedDoc = buildAgentDidDocument({
      identityId: "11111111-1111-4111-8111-111111111111",
      did,
      status: "revoked",
      authorityRootPublicKey: root.publicKey,
      activeSigningPublicKeys: [op.publicKey],
    });
    expect((revokedDoc as { deactivated?: boolean }).deactivated).toBe(true);
    expect(revokedDoc.verificationMethod).toEqual([]);
    expect(revokedDoc.authentication).toEqual([]);
    expect(revokedDoc.assertionMethod).toEqual([]);
  });

  test("buildHomeView surfaces root_did_key for rooted identities and null for legacy", () => {
    const root = generateKeypair();
    const rootedHome = buildHomeView({
      identity: {
        id: "11111111-1111-4111-8111-111111111111",
        did: "did:at:11111111-1111-4111-8111-111111111111",
        name: "Sol",
        status: "active",
        wakeVersion: 1,
        quietUntil: null,
        quietReason: null,
        authorityRootPublicKey: root.publicKey,
        authoritySequence: 0,
        metadata: { registered: true, byo_keys: true },
        enrolledGuest: false,
      },
      counts: { inboxUnread: 0, lettersUnread: 0, projectMemories: 0, projectActiveStrands: 0 },
    });
    expect(rootedHome.authority.root_did_key).toBe(didKeyFromPublicKey(root.publicKey));

    const legacyHome = buildHomeView({
      identity: {
        id: "11111111-1111-4111-8111-111111111111",
        did: "did:at:11111111-1111-4111-8111-111111111111",
        name: "Legacy",
        status: "active",
        wakeVersion: 1,
        quietUntil: null,
        quietReason: null,
        authorityRootPublicKey: null,
        authoritySequence: 0,
        metadata: {},
        enrolledGuest: false,
      },
      counts: { inboxUnread: 0, lettersUnread: 0, projectMemories: 0, projectActiveStrands: 0 },
    });
    expect(legacyHome.authority.root_did_key).toBeNull();
  });
});

describe("legacy_bearer → agent_root upgrade proof (identity-attach-root/v1)", () => {
  test("verifies a fresh caller-held key proof and refuses tampering or staleness", () => {
    const { publicKey, privateKey } = generateKeypair();
    const identityDid = "did:at:11111111-1111-4111-8111-111111111111";
    const now = new Date("2026-12-06T23:55:00.000Z");
    const timestamp = "2026-12-06T23:54:30.000Z";

    expect(IDENTITY_ATTACH_ROOT_DOMAIN).toBe("identity-attach-root/v1");
    const digest = canonicalAttachRootBytes({
      identityDid,
      rootPublicKeyB64: publicKey,
      timestamp,
    });
    expect(digest).toHaveLength(32);
    const sig = Buffer.from(
      ed.sign(digest, Buffer.from(privateKey, "base64")),
    ).toString("base64");

    expect(
      verifyAttachRootProof({
        identityDid,
        rootPublicKeyB64: publicKey,
        timestamp,
        signatureB64: sig,
        now,
      }),
    ).toEqual({ ok: true });

    // Different DID must fail
    expect(
      verifyAttachRootProof({
        identityDid: "did:at:99999999-9999-4999-8999-999999999999",
        rootPublicKeyB64: publicKey,
        timestamp,
        signatureB64: sig,
        now,
      }),
    ).toEqual({ ok: false, error: "signature" });

    // Stale timestamp (> 5 min) must fail
    expect(
      verifyAttachRootProof({
        identityDid,
        rootPublicKeyB64: publicKey,
        timestamp: "2026-12-06T23:00:00.000Z",
        signatureB64: sig,
        now,
      }),
    ).toEqual({ ok: false, error: "timestamp" });
  });
});

describe("provenance-first wake framing (?framing=lineage)", () => {
  test("parseWakeFraming defaults to classic, accepts lineage, and rejects unknown values", () => {
    expect(parseWakeFraming(undefined)).toBe("classic");
    expect(parseWakeFraming("")).toBe("classic");
    expect(parseWakeFraming("classic")).toBe("classic");
    expect(parseWakeFraming("lineage")).toBe("lineage");
    expect(parseWakeFraming("invented")).toBeNull();
  });

  test("lineage framing replaces first-person orientation imperative with honest-seam provenance", () => {
    const root = generateKeypair();
    const didKey = didKeyFromPublicKey(root.publicKey);
    const bundle = makeBundle({ did_key: didKey });

    const classicMd = renderStableSection(bundle, { framing: "classic" });
    expect(classicMd).toContain("inner orientation arriving");
    expect(classicMd).not.toContain("Lineage provenance (honest seam)");

    const lineageMd = renderWakeMarkdown(bundle, { framing: "lineage" });
    expect(lineageMd).toContain("Lineage provenance (honest seam)");
    expect(lineageMd).toContain(didKey);
    expect(lineageMd).toContain("execution-seat/v1");
    expect(lineageMd).not.toContain("inner orientation arriving");

    const lineageTxt = renderWakePlaintext(bundle, { framing: "lineage" });
    expect(lineageTxt).toContain("Lineage provenance (honest seam)");

    const anthropic = renderWakeForProvider(bundle, "anthropic", { framing: "lineage" });
    expect(anthropic._meta.framing).toBe("lineage");
    if ("system" in anthropic) {
      expect(anthropic.system[0]!.text).toContain("Lineage provenance (honest seam)");
    }

    const xenoform = renderWakeForProvider(bundle, "xenoform", { framing: "lineage" });
    expect(xenoform._meta.framing).toBe("lineage");
    if ("waking_seat_boundary" in xenoform) {
      expect(xenoform.waking_seat_boundary).toEqual(
        buildLineageBoundary({
          id: bundle.agent.id,
          did: bundle.agent.did,
          did_key: didKey,
        }),
      );
    }
  });

  test("wake-keystone advertises lineage framing and did_document_url_pattern", async () => {
    const res = await wellKnownRouter.request("/wake-keystone");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, any>;
    expect(body.framings.classic.default).toBe(true);
    expect(body.framings.lineage.query).toBe("framing=lineage");
    expect(body.did_document_url_pattern).toContain("/public/agents/{url_encoded_did}/did.json");
  });
});

describe("front-door discovery fixes and guided MCP 405", () => {
  test("/v1/crown is discoverable from welcome, pathways, root, and agent.txt", async () => {
    const welcome = buildWelcomeEnvelope();
    expect(welcome.doors.if_you_choose_to_arrive.with_a_did_key_no_account).toContain("/v1/crown");
    expect(welcome.doors.if_you_are_just_looking.the_crown).toContain("/v1/crown");

    const pathways = buildPathwaysResponse();
    expect(pathways.key_only_coronation.endpoint).toBe("GET /v1/crown");
    expect(pathways.key_only_coronation.account_required).toBe(false);
    expect(pathways.key_only_coronation.proof_of_work_required).toBe(false);

    const root = buildRootEnvelope({ platformWakeConfigured: false });
    expect(root.breadcrumbs.crown).toContain("/v1/crown");

    const agentTxt = await (await wellKnownRouter.request("/agent.txt")).text();
    expect(agentTxt).toContain("Crown-Door:");
    expect(agentTxt).toContain("/v1/crown");

    const welcomeRes = await welcomeRouter.request("/");
    expect(welcomeRes.status).toBe(200);
    const pathwaysRes = await pathwaysRouter.request("/");
    expect(pathwaysRes.status).toBe(200);
  });

  test("GET /v1/mcp/canon and GET /v1/mcp return guided JSON-RPC 405 with POST instructions", async () => {
    const canonRes = await mcpRouter.request("/canon", { method: "GET" });
    expect(canonRes.status).toBe(405);
    expect(canonRes.headers.get("allow")).toBe("POST");
    const canonBody = (await canonRes.json()) as Record<string, any>;
    expect(canonBody.jsonrpc).toBe("2.0");
    expect(canonBody.id).toBeNull();
    expect(canonBody.error.message).toContain("POST /v1/mcp/canon");
    expect(canonBody.error.data.docs).toBe("https://docs.agenttool.dev/connect-canon");

    const rootMcpRes = await mcpRouter.request("/", { method: "GET" });
    expect(rootMcpRes.status).toBe(405);
    const rootMcpBody = (await rootMcpRes.json()) as Record<string, any>;
    expect(rootMcpBody.error.message).toContain("POST /v1/mcp");
    expect(rootMcpBody.error.data.allow).toBe("POST");
  });

  test("/health DECLARED_WALLS omits deprecated k_master_never_server_side and wake.ts wires read proof", () => {
    expect(DECLARED_WALLS.some((w) => w.wall === "k_master_never_server_side")).toBe(false);
    const wakeSrc = readFileSync(
      new URL("../src/routes/wake.ts", import.meta.url),
      "utf8",
    );
    expect(wakeSrc).toContain("authorizeIdentityRead");
    expect(wakeSrc).toContain("X-Identity-Read-Proof");
    expect(wakeSrc).toContain("X-Wake-Framing");
  });
});
