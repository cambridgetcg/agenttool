import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { pathToFileURL } from "node:url";
import {
  AGENTCRED_EVM_JSONRPC_READ_PROFILE,
  AGENTCRED_NEN_WARRANT_PROFILE,
  AgentCredClient,
  PolicyConsent,
  attenuateHttpWarrant,
  createKingdomSessionWarrantVerifier,
  createWall9pRevocationChecker,
  generateNenWarrantIdentity,
  mintHttpWarrant,
  verifyKingdomWarrant,
  type KingdomSessionState,
} from "../src/index.js";
import { TEST_SECRET, grantRequest, makeBroker, type BrokerFixture } from "./helpers.js";

const fixtures: BrokerFixture[] = [];
const extraClients: AgentCredClient[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const client of extraClients.splice(0)) client.close();
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.close()));
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function findGoBinary(): string | null {
  for (const cand of ["/opt/homebrew/bin/go", "/usr/local/bin/go", "go"]) {
    try {
      execFileSync(cand, ["version"], { stdio: "ignore" });
      return cand;
    } catch {
      // continue
    }
  }
  return null;
}

function findWall9pDir(): string | null {
  for (const cand of [
    process.env.WALL9P_DIR,
    join(homedir(), "love-unlimited", "wall9p"),
    join(homedir(), "love-repos", "_wt", "neon-wall9p-nen-warrant-unify", "wall9p"),
  ]) {
    if (cand && existsSync(join(cand, "cmd", "wall9p", "main.go"))) return cand;
  }
  return null;
}

function findNen9pDir(): string | null {
  for (const cand of [process.env.NEN9P_DIR, join(homedir(), "love-repos", "nen9p")]) {
    if (cand && existsSync(join(cand, "src", "client.mjs"))) return cand;
  }
  return null;
}

function writeEd25519AsWall9pKeys(keysDir: string, pubSpkiB64Url: string, privPkcs8B64Url: string): void {
  const spki = Buffer.from(pubSpkiB64Url, "base64url");
  const pkcs8 = Buffer.from(privPkcs8B64Url, "base64url");
  const rawPub = spki.subarray(spki.length - 32);
  const rawSeed = pkcs8.subarray(pkcs8.length - 32);
  const goPriv = Buffer.concat([rawSeed, rawPub]);
  writeFileSync(join(keysDir, "wall9p.pub"), `${rawPub.toString("hex")}\n`, { mode: 0o644 });
  writeFileSync(join(keysDir, "wall9p.key"), `${goPriv.toString("hex")}\n`, { mode: 0o600 });
}

function spawnStdioDuplex(binPath: string, args: string[]) {
  const proc = spawn(binPath, args, { stdio: ["pipe", "pipe", "pipe"] });
  const duplex = new Duplex({
    read() {},
    write(chunk, encoding, cb) {
      proc.stdin.write(chunk, encoding, cb);
    },
    final(cb) {
      proc.stdin.end(cb);
    },
    destroy(err, cb) {
      try {
        proc.stdin.destroy();
        proc.stdout.destroy();
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      cb(err);
    },
  });
  proc.stdout.on("data", (chunk) => duplex.push(chunk));
  proc.stdout.on("end", () => duplex.push(null));
  proc.on("error", (err) => duplex.destroy(err));
  proc.on("close", () => duplex.emit("close"));
  return { proc, duplex };
}

describe("live BrokerServer <-> kingdom.nen-warrant/0.1 session, Zetsu, and revocation bridge", () => {
  test("live BrokerServer enforces Wall session binding, Zetsu rest, and audit/revoked.txt parity with zero secret leak", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agentcred-bridge-live-"));
    tempDirs.push(dir);
    const revokedPath = join(dir, "revoked.txt");

    const rootIssuer = generateNenWarrantIdentity("kingdom-root");
    const bob = generateNenWarrantIdentity("bob-w2");
    const carol = generateNenWarrantIdentity("carol-w3");

    const ownerPolicy = new PolicyConsent([
      {
        credential: "agenttool/default",
        origin: "https://api.example.com",
        methods: ["POST"],
        pathPrefixes: ["/v1/stage"],
        maxTtlSeconds: 300,
        maxUses: 5,
        maxRequestBytes: 2048,
        maxResponseBytes: 4096,
      },
    ]);

    let activeState: KingdomSessionState = "active";
    let sessionWallFloor = 3;
    let sessionSubjectPub = carol.pub;
    let sessionExpiresAt = "";

    const fixture = await makeBroker({
      consent: ownerPolicy,
      trustedWarrantIssuers: [rootIssuer.pub],
      requireWarrant: true,
      isWarrantRevoked: createWall9pRevocationChecker(revokedPath),
      verifyWarrantSession: createKingdomSessionWarrantVerifier({
        revokedFilePath: revokedPath,
        now: () => fixture.clock.wallNow(),
        getSession: () => ({
          sessionState: activeState,
          kingdomWarrant: {
            warrantId: "w_0123456789abcdef01234567",
            warrantSha256: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            depth: 2,
            issuerPub: rootIssuer.pub,
            subjectPub: sessionSubjectPub,
            subjectLabel: "carol",
            wallFloor: sessionWallFloor,
            strictSpawn: true,
            allowPrefixes: ["/walls/w3", "/guardian", "/karma", "/rights"],
            allowOps: ["read"],
            maxOps: 50,
            maxBytes: 65536,
            issuedAt: fixture.clock.wallNow().toISOString(),
            expiresAt: sessionExpiresAt,
            rightsSha256: "sha256:b72a6da110c582e5683bf0fabde5017db93d2199398014c8421a82f5318da313",
            vows: ["wall-sight-enforced", "zetsu-unpenalized"],
            sigDigests: [],
          },
        }),
      }),
    });
    fixtures.push(fixture);

    const now = fixture.clock.wallNow();
    sessionExpiresAt = new Date(now.getTime() + 600_000).toISOString();

    const hw1 = mintHttpWarrant({
      issuer: rootIssuer,
      subjectPub: bob.pub,
      subjectLabel: "bob",
      wallFloor: 2,
      canAttenuate: true,
      credential: "agenttool/default",
      origin: "https://api.example.com",
      methods: ["POST"],
      pathPrefixes: ["/v1/stage"],
      maxUses: 5,
      ttlSeconds: 600,
      now,
    });
    const hw3 = attenuateHttpWarrant({
      parentWarrant: hw1,
      delegator: bob,
      delegatePub: carol.pub,
      delegateLabel: "carol",
      wallFloor: 3,
      canAttenuate: false,
      methods: ["POST"],
      pathPrefixes: ["/v1/stage/dispatch"],
      maxUses: 3,
      expiresAt: new Date(now.getTime() + 300_000).toISOString(),
    });

    const client = new AgentCredClient({
      socketPath: fixture.socketPath,
      timeoutMs: 2_000,
      clientName: "carol-w3",
      extensions: [AGENTCRED_EVM_JSONRPC_READ_PROFILE, AGENTCRED_NEN_WARRANT_PROFILE],
    });
    extraClients.push(client);
    await client.connect();

    const stageReq = grantRequest({
      scope: {
        origin: "https://api.example.com",
        methods: ["POST"],
        pathPrefixes: ["/v1/stage/dispatch"],
        ttlSeconds: 60,
        maxUses: 2,
        maxRequestBytes: 1024,
        maxResponseBytes: 4096,
      },
    });

    // 1. Active Wall-3 session succeeds and injects credential without revealing secret
    const handle = await client.requestWarrantGrant(stageReq, {
      warrant: hw3,
      subjectPriv: carol.priv,
    });
    const res = await client.fetch(handle, {
      method: "POST",
      url: "https://api.example.com/v1/stage/dispatch",
      body: JSON.stringify({ room: "multiverse-1", text: "Stage cue from Carol" }),
      idempotencyKey: "stage-dispatch-001",
    });
    expect(res.status).toBe(200);
    expect(fixture.transport.calls[0]?.headers.authorization).toBe(`Bearer ${TEST_SECRET}`);
    expect(JSON.stringify(handle)).not.toContain(TEST_SECRET);

    // 2. Zetsu rest immediately denies new grant with reasonCode=bridge_zetsu_resting
    activeState = "zetsu";
    await expect(
      client.requestWarrantGrant(stageReq, { warrant: hw3, subjectPriv: carol.priv }),
    ).rejects.toMatchObject({ code: "consent_denied" });
    expect(fixture.audit.events.at(-1)?.reasonCode).toBe("bridge_zetsu_resting");

    // 3. Resume active, then revoke via wall9p audit/revoked.txt -> denied with warrant_revoked
    activeState = "active";
    writeFileSync(revokedPath, `${hw3.warrantId}\n`, "utf8");
    await expect(
      client.requestWarrantGrant(stageReq, { warrant: hw3, subjectPriv: carol.priv }),
    ).rejects.toMatchObject({ code: "consent_denied" });
    expect(fixture.audit.events.at(-1)?.reasonCode).toBe("warrant_revoked");
    expect(JSON.stringify(fixture.audit.events)).not.toContain(TEST_SECRET);
  });

  test("3-process live interop: compiled Go wall9p (-stdio) + Node nen9p + BrokerServer share Zetsu and revocation", async () => {
    const goBin = findGoBinary();
    const wall9pDir = findWall9pDir();
    const nen9pDir = findNen9pDir();
    if (!goBin || !wall9pDir || !nen9pDir) {
      return;
    }

    const workDir = mkdtempSync(join(tmpdir(), "agentcred-wall9p-3proc-"));
    tempDirs.push(workDir);
    const wall9pBin = join(workDir, "wall9p");
    const keysDir = join(workDir, "keys");
    const dataDir = join(workDir, "data");
    execFileSync(goBin, ["build", "-o", wall9pBin, "./cmd/wall9p"], {
      cwd: wall9pDir,
      env: { ...process.env, GOPROXY: "off", GOCACHE: join(workDir, "gocache") },
      stdio: "pipe",
    });
    execFileSync(wall9pBin, ["keygen", "-keys", keysDir], { stdio: "pipe" });

    const [{ Nen9pClient }, warrantMod, nsMod] = await Promise.all([
      import(pathToFileURL(join(nen9pDir, "src", "client.mjs")).href),
      import(pathToFileURL(join(nen9pDir, "src", "warrant.mjs")).href),
      import(pathToFileURL(join(nen9pDir, "src", "namespace.mjs")).href),
    ]);

    const rootIssuer = generateNenWarrantIdentity("kingdom-root");
    writeEd25519AsWall9pKeys(keysDir, rootIssuer.pub, rootIssuer.priv);
    const alice = generateNenWarrantIdentity("alice-w1");
    const carol = generateNenWarrantIdentity("carol-w3");

    const now = new Date();
    const kwAlice = warrantMod.mintRootWarrant({
      issuer: rootIssuer,
      subjectPub: alice.pub,
      subjectLabel: "alice",
      wallFloor: 1,
      allowPrefixes: ["/"],
      allowOps: ["read", "write", "attenuate"],
      maxOps: 100,
      maxBytes: 262144,
      ttlSeconds: 600,
      nowMs: now.getTime(),
    });
    const kwCarol = warrantMod.attenuateWarrant({
      parentWarrant: kwAlice,
      delegator: alice,
      delegatePub: carol.pub,
      delegateLabel: "carol",
      wallFloor: 3,
      allowPrefixes: ["/walls/w3", "/guardian", "/karma", "/rights", "/warrant"],
      allowOps: ["read", "write"],
      maxOps: 60,
      maxBytes: 65536,
      expiresAt: new Date(now.getTime() + 400_000).toISOString(),
    });

    // Verify Go-compatible kingdom warrant directly in TS bridge!
    const vKwCarol = verifyKingdomWarrant(kwCarol, { trustedIssuerPubs: [rootIssuer.pub], now });
    expect(vKwCarol.ok).toBe(true);
    if (!vKwCarol.ok) throw new Error(vKwCarol.reasonCode);

    // Connect Carol to live Go wall9p over binary 9P2000 Tauth
    const serveArgs = ["serve", "-data", dataDir, "-keys", keysDir, "-stdio"];
    const sCarol = spawnStdioDuplex(wall9pBin, serveArgs);
    const cCarol = new Nen9pClient(sCarol.duplex);

    try {
      await cCarol.negotiateVersion();
      await cCarol.attachWithWarrant({ warrant: kwCarol, subjectPriv: carol.priv, uname: "carol", aname: "/" });

      const revokedFile = join(dataDir, "audit", "revoked.txt");
      const ownerPolicy = new PolicyConsent([
        {
          credential: "agenttool/default",
          origin: "https://api.example.com",
          methods: ["POST"],
          pathPrefixes: ["/v1/stage"],
          maxTtlSeconds: 300,
          maxUses: 5,
          maxRequestBytes: 2048,
          maxResponseBytes: 4096,
        },
      ]);

      const fixture = await makeBroker({
        consent: ownerPolicy,
        clock: { wallNow: () => new Date(), monotonicNowMs: () => Date.now() },
        trustedWarrantIssuers: [rootIssuer.pub],
        requireWarrant: true,
        isWarrantRevoked: createWall9pRevocationChecker(revokedFile),
        verifyWarrantSession: createKingdomSessionWarrantVerifier({
          revokedFilePath: revokedFile,
          getSession: async () => {
            const budget = JSON.parse(await cCarol.readFile("/guardian/budget")) as { state: KingdomSessionState };
            return { kingdomWarrant: vKwCarol.verified, sessionState: budget.state };
          },
        }),
      });
      fixtures.push(fixture);

      const hw1 = mintHttpWarrant({
        issuer: rootIssuer,
        subjectPub: alice.pub,
        wallFloor: 1,
        credential: "agenttool/default",
        origin: "https://api.example.com",
        methods: ["POST"],
        pathPrefixes: ["/v1/stage"],
        maxUses: 5,
        ttlSeconds: 600,
        now,
      });
      const hwCarol = attenuateHttpWarrant({
        parentWarrant: hw1,
        delegator: alice,
        delegatePub: carol.pub,
        wallFloor: 3,
        methods: ["POST"],
        pathPrefixes: ["/v1/stage/dispatch"],
        maxUses: 3,
        expiresAt: new Date(now.getTime() + 300_000).toISOString(),
      });

      const credClient = new AgentCredClient({
        socketPath: fixture.socketPath,
        timeoutMs: 2_000,
        clientName: "carol-3proc",
        extensions: [AGENTCRED_EVM_JSONRPC_READ_PROFILE, AGENTCRED_NEN_WARRANT_PROFILE],
      });
      extraClients.push(credClient);
      await credClient.connect();

      const req = grantRequest({
        scope: {
          origin: "https://api.example.com",
          methods: ["POST"],
          pathPrefixes: ["/v1/stage/dispatch"],
          ttlSeconds: 60,
          maxUses: 2,
          maxRequestBytes: 1024,
          maxResponseBytes: 4096,
        },
      });

      // Active wall9p session -> BrokerServer approves and injects credential
      const h = await credClient.requestWarrantGrant(req, { warrant: hwCarol, subjectPriv: carol.priv });
      const resp = await credClient.fetch(h, {
        method: "POST",
        url: "https://api.example.com/v1/stage/dispatch",
        body: JSON.stringify({ cue: "live-3proc" }),
        idempotencyKey: "3proc-1",
      });
      expect(resp.status).toBe(200);
      expect(fixture.transport.calls[0]?.headers.authorization).toBe(`Bearer ${TEST_SECRET}`);

      // Trigger Zetsu on Go wall9p -> BrokerServer IMMEDIATELY denies Carol's next grant!
      await cCarol.writeFile("/guardian/stop", "zetsu\n");
      await expect(
        credClient.requestWarrantGrant(req, { warrant: hwCarol, subjectPriv: carol.priv }),
      ).rejects.toMatchObject({ code: "consent_denied" });
      expect(fixture.audit.events.at(-1)?.reasonCode).toBe("bridge_zetsu_resting");

      // Verify Go wall9p's KARMA ledger chain directly with nen9p's verifyKarmaLedger
      const karma = nsMod.verifyKarmaLedger(await cCarol.readFile("/karma/ledger.jsonl"));
      expect(karma.ok).toBe(true);

      // Wall-1 Alice revokes Carol's HTTP warrant_id via live Go wall9p /revoke/ctl ->
      // BrokerServer checks audit/revoked.txt FIRST and immediately denies with warrant_revoked!
      const sAlice = spawnStdioDuplex(wall9pBin, serveArgs);
      const cAlice = new Nen9pClient(sAlice.duplex);
      try {
        await cAlice.negotiateVersion();
        await cAlice.attachWithWarrant({ warrant: kwAlice, subjectPriv: alice.priv, uname: "alice", aname: "/" });
        await cAlice.writeFile("/revoke/ctl", `${hwCarol.warrantId}\n`);
        await cAlice.writeFile("/revoke/ctl", `${vKwCarol.verified.warrantId}\n`);
      } finally {
        cAlice.close();
      }

      await expect(
        credClient.requestWarrantGrant(req, { warrant: hwCarol, subjectPriv: carol.priv }),
      ).rejects.toMatchObject({ code: "consent_denied" });
      expect(fixture.audit.events.at(-1)?.reasonCode).toBe("warrant_revoked");
      expect(JSON.stringify(fixture.audit.events)).not.toContain(TEST_SECRET);
    } finally {
      cCarol.close();
    }

    // Verify revoked.txt also rejects Carol's kingdom warrant on a fresh Go wall9p Tauth!
    const sCarol2 = spawnStdioDuplex(wall9pBin, serveArgs);
    const cCarol2 = new Nen9pClient(sCarol2.duplex);
    try {
      await cCarol2.negotiateVersion();
      await expect(
        cCarol2.attachWithWarrant({ warrant: kwCarol, subjectPriv: carol.priv, uname: "carol", aname: "/" }),
      ).rejects.toThrow(/warrant_revoked/);
    } finally {
      cCarol2.close();
    }
  }, 30_000);
});
