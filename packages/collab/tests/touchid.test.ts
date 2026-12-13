import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CEREMONY_NATIVE_TOUCHID_GUARD, ceremonyPage, runCeremonyCli } from "../src/ceremony.js";
import { runPersonDeskCli } from "../src/person-desk.js";
import { CollabStore } from "../src/store-notes.js";
import { formatTouchIdReason, readTouchIdStatus } from "../src/touchid.js";
import type { TtyPort } from "../src/tty.js";

const PACKAGE_ROOT = resolve(import.meta.dir, "..");
const BUILD_SH = join(PACKAGE_ROOT, "native", "touchid", "build.sh");

function fakeTty(answer: string): { openTty: () => TtyPort; written: () => string } {
  let out = "";
  return {
    openTty: () => ({
      write(text: string) { out += text; },
      readLine() { return answer; },
      close() {},
    }),
    written: () => out,
  };
}

/**
 * Build a hermetic software-key `agenttool-touchid` test helper:
 * - On macOS with swiftc, compiles the real Swift `core.swift + softkeys.swift + main.swift`
 *   so CryptoKit P-256 SPKI & DER signatures are tested end-to-end against `verifyPasskeyAssertion`.
 * - On non-macOS (e.g. Linux CI), writes a Bun P-256 helper speaking the identical JSON protocol.
 */
function buildTestHelper(dir: string): string {
  const bin = join(dir, "agenttool-touchid-test");
  if (process.platform === "darwin" && existsSync(BUILD_SH)) {
    const built = spawnSync("bash", [BUILD_SH, "--test-bin", bin], { encoding: "utf8", timeout: 30_000 });
    if (built.status === 0 && existsSync(bin)) return bin;
  }
  const script = `#!/usr/bin/env bun
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (name, def = null) => {
  const i = args.indexOf("--" + name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def;
};
const keyFile = flag("key-file") || process.env.AGENTOOL_TOUCHID_KEY_FILE;
const out = (obj, code = 0) => { process.stdout.write(JSON.stringify(obj) + "\\n"); process.exit(code); };

if (cmd === "status") {
  const res = { ok: true, available: true, kind: "software-test", key_file: keyFile, has_key: false };
  if (keyFile && existsSync(keyFile)) {
    const rec = JSON.parse(readFileSync(keyFile, "utf8"));
    Object.assign(res, { has_key: true, credential_id: rec.credential_id, public_key_spki: rec.public_key_spki, rp_id: rec.rp_id, origin: rec.origin });
  }
  out(res);
}
if (cmd === "init") {
  if (existsSync(keyFile) && !args.includes("--force")) out({ ok: false, error: "touchid_key_exists", message: "exists" }, 1);
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const spki = publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const priv = privateKey.export({ format: "pem", type: "pkcs8" });
  const cred = randomBytes(16).toString("base64url");
  const rp_id = flag("rp-id", "localhost");
  const origin = flag("origin", "http://localhost:17778");
  mkdirSync(dirname(keyFile), { recursive: true });
  writeFileSync(keyFile, JSON.stringify({ credential_id: cred, public_key_spki: spki, priv, rp_id, origin }));
  out({ ok: true, kind: "software-test", key_file: keyFile, credential_id: cred, public_key_spki: spki, algorithm: -7, rp_id, origin });
}
if (cmd === "sign") {
  const req = JSON.parse(readFileSync(0, "utf8"));
  if (process.env.AGENTOOL_TOUCHID_TEST_CANCEL === "1") out({ ok: false, error: "touchid_cancelled", message: "Simulated cancel" }, 3);
  if (process.env.AGENTOOL_TOUCHID_TEST_REASON_FILE) writeFileSync(process.env.AGENTOOL_TOUCHID_TEST_REASON_FILE, req.reason);
  const rec = JSON.parse(readFileSync(keyFile, "utf8"));
  const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: req.challenge, origin: req.origin, crossOrigin: false }));
  const authData = Buffer.concat([createHash("sha256").update(req.rp_id).digest(), Buffer.from([0x05, 0, 0, 0, 0])]);
  const toSign = Buffer.concat([authData, createHash("sha256").update(clientData).digest()]);
  const sig = sign("sha256", toSign, { key: rec.priv, dsaEncoding: "der" }).toString("base64url");
  out({ ok: true, assertion: { credential_id: rec.credential_id, authenticator_data: authData.toString("base64url"), client_data_json: clientData.toString("base64url"), signature: sig, user_handle: null } });
}
out({ ok: false, error: "usage_error", message: "unknown" }, 2);
`;
  writeFileSync(bin, script);
  chmodSync(bin, 0o755);
  return bin;
}

describe("native macOS Touch ID Secure Enclave signer", () => {
  let helperDir: string;
  let helperBin: string;
  let dir: string;
  let dbPath: string;
  let keyFile: string;
  let workspaceRoot: string;

  beforeAll(() => {
    helperDir = mkdtempSync(join(tmpdir(), "collab-touchid-bin-"));
    helperBin = buildTestHelper(helperDir);
  });

  afterAll(() => {
    rmSync(helperDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "collab-touchid-test-"));
    dbPath = join(dir, "collab.sqlite");
    keyFile = join(dir, "touchid-key.json");
    workspaceRoot = join(dir, "repo");
    mkdirSync(workspaceRoot, { recursive: true });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function setupConsentedProposal(): { proposalId: string; workspaceId: string } {
    const store = new CollabStore(dbPath);
    try {
      const alpha = store.startSession({ root_path: workspaceRoot, actor: "alpha" });
      const beta = store.startSession({ root_path: workspaceRoot, actor: "beta" });
      const opened = store.openProposalForSession({
        ...alpha.credential,
        idempotency_key: "open-touchid-1",
        question: "Ship native Touch ID signing for proposals?",
        criteria: "Hardware-backed P-256 verification passing all tests",
        extent: "packages/collab native Touch ID signer",
      });
      store.appendReportForSession({
        ...beta.credential,
        idempotency_key: "support-touchid-1",
        kind: "inference",
        body: "Looks solid and avoids browser passkey sign-in popups.",
        relation: "supports",
        target_report_id: opened.proposal.id,
      });
      return { proposalId: opened.proposal.id, workspaceId: opened.proposal.workspace_id };
    } finally {
      store.close();
    }
  }

  test("passkey-enroll --touchid requires /dev/tty, respects no/yes confirmation, and enrols a hardware P-256 key", () => {
    setupConsentedProposal();
    const env = {
      ...process.env,
      AGENTOOL_TOUCHID_BIN: helperBin,
      AGENTOOL_TOUCHID_KEY_FILE: keyFile,
    };

    // Refuses without /dev/tty (agents cannot enrol silently).
    const noTty = runPersonDeskCli(["passkey-enroll", "--touchid", `--db=${dbPath}`], env, {
      openTty: () => null,
    });
    expect(noTty.exit_code).toBe(1);
    expect(JSON.parse(noTty.line).error).toBe("tty_unavailable");

    // Cancels cleanly when person types "no".
    const declined = runPersonDeskCli(["passkey-enroll", "--touchid", `--db=${dbPath}`], env, {
      openTty: fakeTty("no").openTty,
    });
    expect(declined.exit_code).toBe(3);

    // Enrols cleanly when person types "yes".
    const tty = fakeTty("yes");
    const enrolled = runPersonDeskCli(["passkey-enroll", "--touchid", "--port=18941", `--db=${dbPath}`], env, {
      openTty: tty.openTty,
    });
    expect(enrolled.exit_code).toBe(0);
    const receipt = JSON.parse(enrolled.line);
    expect(receipt.status).toBe("ok");
    expect(receipt.native_touchid).toBe(true);
    expect(receipt.passkey.label).toBe("Touch ID (Secure Enclave)");
    expect(receipt.passkey.origin).toBe("http://localhost:18941");
    expect(tty.written()).toContain("key fingerprint (sha256):");

    const status = readTouchIdStatus(env);
    expect(status.available).toBe(true);
    expect(status.hasKey).toBe(true);
    expect(status.credentialId).toBe(receipt.passkey.credential_id);
  });

  test("ceremony signs natively via Touch ID helper, recovers cleanly from cancel, and verifies in journal", async () => {
    const { proposalId } = setupConsentedProposal();
    const port = 18942 + Math.floor(Math.random() * 500);
    const reasonFile = join(dir, "touchid-reason.txt");
    const env: Record<string, string | undefined> = {
      ...process.env,
      AGENTOOL_TOUCHID_BIN: helperBin,
      AGENTOOL_TOUCHID_KEY_FILE: keyFile,
      AGENTOOL_TOUCHID_TEST_REASON_FILE: reasonFile,
    };

    const enrolled = runPersonDeskCli(
      ["passkey-enroll", "--touchid", `--port=${port}`, `--db=${dbPath}`],
      env,
      { openTty: fakeTty("yes").openTty },
    );
    expect(enrolled.exit_code).toBe(0);

    // Start ceremony on the enrolled port
    let ceremonyPromise!: ReturnType<typeof runCeremonyCli>;
    const pageUrl = await new Promise<string>((resolveUrl) => {
      ceremonyPromise = runCeremonyCli(
        ["ceremony", `--proposal=${proposalId}`, "--act=agree", "--no-open", `--db=${dbPath}`],
        env,
        { openTty: () => null },
        {
          out: (line) => {
            const parsed = JSON.parse(line);
            if (parsed.status === "open") resolveUrl(parsed.url);
          },
        },
      );
    });
    const origin = new URL(pageUrl).origin;

    // Fetch ceremony HTML and verify native_touchid mode & honest guard text
    const htmlRes = await fetch(pageUrl);
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain(CEREMONY_NATIVE_TOUCHID_GUARD);
    expect(html).toContain('"native_touchid":true');

    // First attempt: simulated Touch ID cancel -> returns 409 cancelled WITHOUT closing ceremony!
    env.AGENTOOL_TOUCHID_TEST_CANCEL = "1";
    const cancelRes = await fetch(`${pageUrl}/done`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ method: "native_touchid" }),
    });
    expect(cancelRes.status).toBe(409);
    const cancelBody = (await cancelRes.json()) as { ok: boolean; cancelled?: boolean; error?: string };
    expect(cancelBody.ok).toBe(false);
    expect(cancelBody.cancelled).toBe(true);
    expect(cancelBody.error).toBe("touchid_cancelled");

    // Second attempt on the SAME ceremony page: succeeds and verifies via verifyPasskeyAssertion!
    delete env.AGENTOOL_TOUCHID_TEST_CANCEL;
    const okRes = await fetch(`${pageUrl}/done`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: origin },
      body: JSON.stringify({ method: "native_touchid" }),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { ok: boolean; recorded?: boolean; person_state?: string; may_proceed?: boolean };
    expect(okBody.ok).toBe(true);
    expect(okBody.recorded).toBe(true);
    expect(okBody.person_state).toBe("agreed");
    expect(okBody.may_proceed).toBe(true);

    const finalOut = await ceremonyPromise;
    expect(finalOut.exit_code).toBe(0);
    const shownReason = readFileSync(reasonFile, "utf8");
    expect(shownReason).toContain("Agree to proposal");
    expect(shownReason).toContain("Ship native Touch ID signing for proposals?");

    // Journal verifies intact with basis=user_verified_passkey
    const store = new CollabStore(dbPath);
    try {
      const st = store.proposalStatusById(proposalId);
      expect(st.person.state).toBe("agreed");
      expect(st.may_proceed).toBe(true);
      expect(store.verifyJournal(st.proposal.workspace_id)).toBe(true);
    } finally {
      store.close();
    }
  });

  test("browser WebAuthn fallback page includes internal transport, client-device hint, and discouraged residentKey", () => {
    const signHtml = ceremonyPage({
      kind: "sign",
      act: "agree",
      table: "this device",
      position: "consented",
      proposal_sha256: "a".repeat(64),
      proposal_bytes: "{}",
      challenge_bytes: "{}",
      challenge: "abc",
      rp_id: "localhost",
      credentials: ["cred1"],
      native_touchid: false,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    }, "nonce123");
    expect(signHtml).toContain('transports: ["internal"]');
    expect(signHtml).toContain('hints: ["client-device"]');

    const enrolHtml = ceremonyPage({
      kind: "enroll",
      table: "this device",
      label: "Touch ID",
      challenge: "abc",
      user_id: "usr",
      rp_id: "localhost",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    }, "nonce123");
    expect(enrolHtml).toContain('residentKey: "discouraged"');
    expect(enrolHtml).toContain('hints: ["client-device"]');

    expect(formatTouchIdReason({
      act: "agree",
      proposalSha256: "0123456789abcdef",
      question: "Line one\nLine two",
    })).toBe("Agree to proposal (0123456789): Line one");
  });
});
