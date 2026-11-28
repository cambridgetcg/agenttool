import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  attenuateNetWarrant,
  canonicalDigest,
  createPlan,
  createWarrantPresentation,
  executePlan,
  FINDING_DOCUMENT_TYPE,
  generateEd25519KeyPair,
  issueRootNetWarrant,
  MAX_WARRANT_ATTENUATION_DEPTH,
  SCOPE_DOCUMENT_TYPE,
  sha256Prefixed,
  validateWhitehackScope,
  verifyNetWarrantChain,
  warrantDigest,
  type NetWarrantCaveats,
  type WhitehackScopeV1,
} from "../src/index.ts";

const RIGHTS = sha256Prefixed("xenia.rights/0.1:canonical");

function makeScope(haltFile: string, overrides: Partial<WhitehackScopeV1> = {}): WhitehackScopeV1 {
  return validateWhitehackScope({
    document_type: SCOPE_DOCUMENT_TYPE,
    scope_id: "scope-fallenangel-r3",
    operator: "Yu",
    consent_recorded_at: "2026-11-28T22:00:00Z",
    authorization_basis: "verified",
    authorization_note: "Owned KINGDOM test scope.",
    targets: {
      cidrs: ["93.184.216.0/24"],
      hosts: ["*.agenttool.dev", "thekingdom.dev"],
      ports: [80, 443, 26657],
    },
    allowed_protocols: ["dns-read", "https-head-get", "tls-inspect"],
    operation_class: "edge-probe",
    allow_private_network: false,
    max_requests: 20,
    max_rate_per_sec: 5,
    max_bytes: 500_000,
    expires_at: "2026-11-29T22:00:00Z",
    disclosure_policy: "local-only",
    halt_file: haltFile,
    rights_sha256: RIGHTS,
    ...overrides,
  });
}

describe("netcred.nen-warrant/0.1 offline attenuation & verification", () => {
  test("mints root warrant, attenuates offline across hops, and verifies chain", () => {
    const issuer = generateEd25519KeyPair();
    const warden = generateEd25519KeyPair();
    const sentinel = generateEd25519KeyPair();
    const scope = makeScope("/tmp/does-not-exist-halt-1");
    const scopeDig = canonicalDigest(scope);

    const rootCaveats: NetWarrantCaveats = {
      scopeDigest: scopeDig,
      allowedCidrs: ["93.184.216.0/24"],
      allowedHosts: ["*.agenttool.dev", "thekingdom.dev"],
      allowedPorts: [80, 443],
      allowedProtocols: ["dns-read", "https-head-get", "tls-inspect"],
      operationClass: "edge-probe",
      allowPrivateNetwork: false,
      maxRequests: 15,
      maxRatePerSec: 4,
      maxBytes: 250_000,
      wallFloor: 2,
      strictSpawn: true,
      rightsSha256: RIGHTS,
      expiresAt: "2026-11-29T12:00:00Z",
    };

    const root = issueRootNetWarrant({
      warrantId: "w-root-01",
      issuerKeyPair: issuer,
      subjectPublicKeyPem: warden.publicKeyPem,
      issuedAt: "2026-11-28T23:00:00Z",
      caveats: rootCaveats,
    });

    const child = attenuateNetWarrant({
      parentWarrant: root,
      holderPrivateKeyPem: warden.privateKeyPem,
      delegatePublicKeyPem: sentinel.publicKeyPem,
      attenuatedAt: "2026-11-28T23:05:00Z",
      caveats: {
        ...rootCaveats,
        allowedCidrs: ["93.184.216.34/32"],
        allowedHosts: ["api.agenttool.dev"],
        allowedPorts: [443],
        allowedProtocols: ["https-head-get"],
        operationClass: "passive-read",
        maxRequests: 5,
        maxRatePerSec: 2,
        maxBytes: 64_000,
        wallFloor: 3,
        strictSpawn: true,
        expiresAt: "2026-11-29T06:00:00Z",
      },
    });

    const verified = verifyNetWarrantChain({
      warrant: child,
      trustedIssuerPublicKeyPem: issuer.publicKeyPem,
      scope,
      nowIso: "2026-11-28T23:30:00Z",
    });

    expect(verified.depth).toBe(1);
    expect(verified.finalSubjectPublicKeyPem).toBe(sentinel.publicKeyPem);
    expect(verified.effectiveCaveats.allowedCidrs).toEqual(["93.184.216.34/32"]);
    expect(verified.effectiveCaveats.wallFloor).toBe(3);
  });

  test("adversarial: rejects every widening attempt, wrong signer, tampering, depth>8, expiry, and revocation", () => {
    const issuer = generateEd25519KeyPair();
    const warden = generateEd25519KeyPair();
    const rogue = generateEd25519KeyPair();
    const scope = makeScope("/tmp/does-not-exist-halt-2");
    const scopeDig = canonicalDigest(scope);

    const rootCaveats: NetWarrantCaveats = {
      scopeDigest: scopeDig,
      allowedCidrs: ["93.184.216.34/32"],
      allowedHosts: ["api.agenttool.dev"],
      allowedPorts: [443],
      allowedProtocols: ["https-head-get"],
      operationClass: "passive-read",
      allowPrivateNetwork: false,
      maxRequests: 10,
      maxRatePerSec: 2,
      maxBytes: 100_000,
      wallFloor: 3,
      strictSpawn: true,
      rightsSha256: RIGHTS,
      expiresAt: "2026-11-29T12:00:00Z",
    };

    const root = issueRootNetWarrant({
      warrantId: "w-root-adv",
      issuerKeyPair: issuer,
      subjectPublicKeyPem: warden.publicKeyPem,
      issuedAt: "2026-11-28T23:00:00Z",
      caveats: rootCaveats,
    });

    // 1. Widening CIDR (/32 -> /24) fails
    expect(() =>
      attenuateNetWarrant({
        parentWarrant: root,
        holderPrivateKeyPem: warden.privateKeyPem,
        delegatePublicKeyPem: rogue.publicKeyPem,
        attenuatedAt: "2026-11-28T23:05:00Z",
        caveats: { ...rootCaveats, allowedCidrs: ["93.184.216.0/24"], wallFloor: 4 },
      }),
    ).toThrow(/warrant_widened|not contained/u);

    // 2. Flipping allowPrivateNetwork false -> true fails
    expect(() =>
      attenuateNetWarrant({
        parentWarrant: root,
        holderPrivateKeyPem: warden.privateKeyPem,
        delegatePublicKeyPem: rogue.publicKeyPem,
        attenuatedAt: "2026-11-28T23:05:00Z",
        caveats: { ...rootCaveats, allowPrivateNetwork: true, wallFloor: 4 },
      }),
    ).toThrow(/allowPrivateNetwork/u);

    // 3. Keeping same wallFloor under strictSpawn=true fails
    expect(() =>
      attenuateNetWarrant({
        parentWarrant: root,
        holderPrivateKeyPem: warden.privateKeyPem,
        delegatePublicKeyPem: rogue.publicKeyPem,
        attenuatedAt: "2026-11-28T23:05:00Z",
        caveats: { ...rootCaveats, wallFloor: 3 },
      }),
    ).toThrow(/strictSpawn/u);

    // 4. Widening operationClass passive-read -> edge-probe fails
    expect(() =>
      attenuateNetWarrant({
        parentWarrant: root,
        holderPrivateKeyPem: warden.privateKeyPem,
        delegatePublicKeyPem: rogue.publicKeyPem,
        attenuatedAt: "2026-11-28T23:05:00Z",
        caveats: { ...rootCaveats, operationClass: "edge-probe", wallFloor: 4 },
      }),
    ).toThrow(/operationClass/u);

    // 5. Swapping rightsSha256 fails
    expect(() =>
      attenuateNetWarrant({
        parentWarrant: root,
        holderPrivateKeyPem: warden.privateKeyPem,
        delegatePublicKeyPem: rogue.publicKeyPem,
        attenuatedAt: "2026-11-28T23:05:00Z",
        caveats: { ...rootCaveats, rightsSha256: sha256Prefixed("other"), wallFloor: 4 },
      }),
    ).toThrow(/rightsSha256/u);

    // 6. Wrong signer fails verification
    const forgedLink = attenuateNetWarrant({
      parentWarrant: root,
      holderPrivateKeyPem: rogue.privateKeyPem,
      delegatePublicKeyPem: rogue.publicKeyPem,
      attenuatedAt: "2026-11-28T23:05:00Z",
      caveats: { ...rootCaveats, wallFloor: 4 },
    });
    expect(() =>
      verifyNetWarrantChain({
        warrant: forgedLink,
        trustedIssuerPublicKeyPem: issuer.publicKeyPem,
        scope,
        nowIso: "2026-11-28T23:30:00Z",
      }),
    ).toThrow(/signature failed/u);

    // 7. Revocation and expiry fail closed
    expect(() =>
      verifyNetWarrantChain({
        warrant: root,
        trustedIssuerPublicKeyPem: issuer.publicKeyPem,
        scope,
        nowIso: "2026-11-28T23:30:00Z",
        revokedWarrantDigests: new Set([warrantDigest(root)]),
      }),
    ).toThrow(/revoked/u);

    expect(() =>
      verifyNetWarrantChain({
        warrant: root,
        trustedIssuerPublicKeyPem: issuer.publicKeyPem,
        scope,
        nowIso: "2026-11-29T12:00:00Z",
      }),
    ).toThrow(/expired/u);

    // 8. Max depth > 8 fails
    let cur = issueRootNetWarrant({
      warrantId: "w-depth",
      issuerKeyPair: issuer,
      subjectPublicKeyPem: warden.publicKeyPem,
      issuedAt: "2026-11-28T23:00:00Z",
      caveats: { ...rootCaveats, strictSpawn: false, wallFloor: 1 },
    });
    let curKey = warden;
    for (let i = 0; i < MAX_WARRANT_ATTENUATION_DEPTH; i += 1) {
      const nextKey = generateEd25519KeyPair();
      cur = attenuateNetWarrant({
        parentWarrant: cur,
        holderPrivateKeyPem: curKey.privateKeyPem,
        delegatePublicKeyPem: nextKey.publicKeyPem,
        attenuatedAt: "2026-11-28T23:05:00Z",
        caveats: { ...rootCaveats, strictSpawn: false, wallFloor: 1 },
      });
      curKey = nextKey;
    }
    expect(() =>
      attenuateNetWarrant({
        parentWarrant: cur,
        holderPrivateKeyPem: curKey.privateKeyPem,
        delegatePublicKeyPem: rogue.publicKeyPem,
        attenuatedAt: "2026-11-28T23:06:00Z",
        caveats: { ...rootCaveats, strictSpawn: false, wallFloor: 1 },
      }),
    ).toThrow(/exceed 8/u);
  });
});

describe("Hard plan/run split, replay defense, and raise-only HALT gate", () => {
  test("executes bounded plan, blocks replay, and halts mid-run on HALT file or symlink", async () => {
    const dir = await mkdtemp(join(tmpdir(), "kingdom-netsec-halt-"));
    try {
      const haltPath = join(dir, "HALT");
      const issuer = generateEd25519KeyPair();
      const runnerKey = generateEd25519KeyPair();
      const scope = makeScope(haltPath);
      const scopeDig = canonicalDigest(scope);

      const planBundle = createPlan({
        plan_id: "plan-edge-01",
        scope,
        created_at: "2026-11-28T23:10:00Z",
        probes: [
          {
            probe_id: "p1",
            target_host: "api.agenttool.dev",
            port: 443,
            protocol: "https-head-get",
            operation_class: "edge-probe",
            path: "/.git/HEAD",
            purpose: "Verify sensitive-path fence returns 404",
          },
          {
            probe_id: "p2",
            target_host: "thekingdom.dev",
            port: 443,
            protocol: "https-head-get",
            operation_class: "edge-probe",
            path: "/.env",
            purpose: "Verify /.env denial",
          },
        ],
      });

      const warrant = issueRootNetWarrant({
        warrantId: "w-run-01",
        issuerKeyPair: issuer,
        subjectPublicKeyPem: runnerKey.publicKeyPem,
        issuedAt: "2026-11-28T23:00:00Z",
        caveats: {
          scopeDigest: scopeDig,
          allowedCidrs: ["93.184.216.0/24"],
          allowedHosts: ["*.agenttool.dev", "thekingdom.dev"],
          allowedPorts: [443],
          allowedProtocols: ["https-head-get"],
          operationClass: "edge-probe",
          allowPrivateNetwork: false,
          maxRequests: 5,
          maxRatePerSec: 2,
          maxBytes: 100_000,
          wallFloor: 2,
          strictSpawn: false,
          rightsSha256: RIGHTS,
          expiresAt: "2026-11-29T12:00:00Z",
        },
      });

      const usedIds = new Set<string>();
      const pres1 = createWarrantPresentation({
        warrant,
        holderPrivateKeyPem: runnerKey.privateKeyPem,
        presentationId: "pres-001",
        sessionId: "sess-01",
        nonce: "nonce-abc",
        planDigest: planBundle.plan_digest,
      });

      const executedIds: string[] = [];
      const outcome1 = await executePlan({
        run_id: "run-001",
        planBundle,
        scope,
        warrant,
        presentation: pres1,
        trustedIssuerPublicKeyPem: issuer.publicKeyPem,
        sessionId: "sess-01",
        sessionNonce: "nonce-abc",
        usedPresentationIds: usedIds,
        pinnedTools: { "kingdom-netsec": sha256Prefixed("0.1.0-dev.0") },
        now: () => "2026-11-28T23:20:00Z",
        transport: async (probe) => {
          executedIds.push(probe.probe_id);
          return {
            ok: true,
            bytes_read: 512,
            findings: [
              {
                document_type: FINDING_DOCUMENT_TYPE,
                finding_id: `find-${probe.probe_id}`,
                run_id: "run-001",
                ring: "R3-edge-dns-bypass",
                check_id: "edge-sensitive-path-exposed",
                clear_standard_principle: 2,
                confidence: "high",
                summary: `Test finding for ${probe.probe_id}`,
                observed_evidence: ["status=200"],
                inference: "Test inference",
                unknowns: ["Test unknown"],
                reproduction_state: "reproduced-owned-edge",
                remediation: "Return 404",
                target_surface: `https://${probe.target_host}${probe.path ?? "/"}`,
                privacy_tier: "shareable-redacted",
              },
            ],
          };
        },
      });

      expect(outcome1.run.status).toBe("completed");
      expect(executedIds).toEqual(["p1", "p2"]);
      expect(outcome1.findings.length).toBe(2);

      // Replay of same presentationId MUST fail closed!
      await expect(
        executePlan({
          run_id: "run-replay",
          planBundle,
          scope,
          warrant,
          presentation: pres1,
          trustedIssuerPublicKeyPem: issuer.publicKeyPem,
          sessionId: "sess-01",
          sessionNonce: "nonce-abc",
          usedPresentationIds: usedIds,
          pinnedTools: { "kingdom-netsec": sha256Prefixed("0.1.0-dev.0") },
          now: () => "2026-11-28T23:21:00Z",
          transport: async () => ({ ok: true, bytes_read: 0, findings: [] }),
        }),
      ).rejects.toThrow(/Replay/u);

      // Raise HALT mid-run (after p1 executes, before p2): p2 MUST NOT run!
      const pres2 = createWarrantPresentation({
        warrant,
        holderPrivateKeyPem: runnerKey.privateKeyPem,
        presentationId: "pres-002",
        sessionId: "sess-01",
        nonce: "nonce-def",
        planDigest: planBundle.plan_digest,
      });
      const executedMidHalt: string[] = [];
      const outcomeHalt = await executePlan({
        run_id: "run-halt-mid",
        planBundle,
        scope,
        warrant,
        presentation: pres2,
        trustedIssuerPublicKeyPem: issuer.publicKeyPem,
        sessionId: "sess-01",
        sessionNonce: "nonce-def",
        usedPresentationIds: usedIds,
        pinnedTools: { "kingdom-netsec": sha256Prefixed("0.1.0-dev.0") },
        now: () => "2026-11-28T23:22:00Z",
        transport: async (probe) => {
          executedMidHalt.push(probe.probe_id);
          await writeFile(haltPath, "STOP\n", { mode: 0o600 });
          return { ok: true, bytes_read: 128, findings: [] };
        },
      });
      expect(executedMidHalt).toEqual(["p1"]);
      expect(outcomeHalt.run.status).toBe("halted");
      expect(outcomeHalt.run.halt_observed).toBe(true);
      expect(outcomeHalt.run.probes_executed).toBe(1);
      expect(outcomeHalt.run.probes_skipped).toBe(1);

      // Symlink at HALT path MUST also fail closed (never follow symlink to ENOENT target)!
      const symlinkHaltPath = join(dir, "HALT_LINK");
      await symlink(join(dir, "nonexistent-target"), symlinkHaltPath);
      const symScope = makeScope(symlinkHaltPath);
      const symPlan = createPlan({
        plan_id: "plan-sym",
        scope: symScope,
        created_at: "2026-11-28T23:23:00Z",
        probes: [planBundle.plan.probes[0]!],
      });
      const symWarrant = issueRootNetWarrant({
        warrantId: "w-sym",
        issuerKeyPair: issuer,
        subjectPublicKeyPem: runnerKey.publicKeyPem,
        issuedAt: "2026-11-28T23:00:00Z",
        caveats: {
          ...warrant.root.payload.caveats,
          scopeDigest: canonicalDigest(symScope),
        },
      });
      const pres3 = createWarrantPresentation({
        warrant: symWarrant,
        holderPrivateKeyPem: runnerKey.privateKeyPem,
        presentationId: "pres-003",
        sessionId: "sess-01",
        nonce: "nonce-ghi",
        planDigest: symPlan.plan_digest,
      });
      const symOutcome = await executePlan({
        run_id: "run-sym",
        planBundle: symPlan,
        scope: symScope,
        warrant: symWarrant,
        presentation: pres3,
        trustedIssuerPublicKeyPem: issuer.publicKeyPem,
        sessionId: "sess-01",
        sessionNonce: "nonce-ghi",
        usedPresentationIds: usedIds,
        pinnedTools: { "kingdom-netsec": sha256Prefixed("0.1.0-dev.0") },
        now: () => "2026-11-28T23:24:00Z",
        transport: async () => {
          throw new Error("must never execute transport when HALT is a symlink");
        },
      });
      expect(symOutcome.run.status).toBe("halted");
      expect(symOutcome.run.error_detail).toContain("symlink");
      expect(symOutcome.run.probes_executed).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
