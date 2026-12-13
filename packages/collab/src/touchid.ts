/**
 * Bridge to the native macOS Secure Enclave Touch ID signer (`agenttool-touchid`).
 *
 * The native helper (packages/collab/native/touchid/) keeps an ES256 (P-256)
 * hardware key in macOS's Secure Enclave gated by `.userPresence`, displays
 * the act and proposal summary directly inside macOS's Touch ID dialog, and
 * emits a standard WebAuthn-shaped assertion that passes `verifyPasskeyAssertion`
 * without browser passkey/Google Password Manager sign-in popups.
 */
import { spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CollabError } from "./errors.js";
import type { PasskeyAssertion } from "./protocol.js";
import { terminalRendering } from "./tty.js";

export const DEFAULT_TOUCHID_PORT = 17778;
const STATUS_TIMEOUT_MS = 3_000;
const INIT_TIMEOUT_MS = 15_000;
const SIGN_TIMEOUT_MS = 125_000;

export interface TouchIdStatus {
  available: boolean;
  bin: string | null;
  keyFile: string;
  kind: string | null;
  hasKey: boolean;
  credentialId: string | null;
  publicKeySpki: string | null;
  rpId: string | null;
  origin: string | null;
}

export interface TouchIdInitResult {
  kind: string;
  keyFile: string;
  credential_id: string;
  public_key_spki: string;
  algorithm: -7;
  rp_id: string;
  origin: string;
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function resolveTouchIdBinary(env: Record<string, string | undefined> = process.env): string | null {
  const override = env.AGENTOOL_TOUCHID_BIN;
  if (override !== undefined) {
    const trimmed = override.trim();
    if (!trimmed || trimmed === "off" || trimmed === "0") return null;
    const candidate = resolve(trimmed);
    return isExecutableFile(candidate) ? candidate : null;
  }
  if (process.platform !== "darwin") return null;
  const home = env.HOME || homedir();
  const installed = join(home, ".local", "bin", "agenttool-touchid");
  return isExecutableFile(installed) ? installed : null;
}

export function resolveTouchIdKeyFile(env: Record<string, string | undefined> = process.env): string {
  const override = env.AGENTOOL_TOUCHID_KEY_FILE;
  if (override && override.trim()) return resolve(override.trim());
  const home = env.HOME || homedir();
  return join(home, ".local", "share", "agenttool", "touchid-key.json");
}

function cleanHelperEnv(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of [
    "PATH",
    "HOME",
    "TMPDIR",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "AGENTOOL_TOUCHID_KEY_FILE",
    "AGENTOOL_TOUCHID_TEST_CANCEL",
    "AGENTOOL_TOUCHID_TEST_REASON_FILE",
  ]) {
    const val = env[key];
    if (typeof val === "string") out[key] = val;
  }
  return out;
}

function parseHelperJson(stdout: string): Record<string, unknown> | null {
  const line = stdout.trim().split("\n").at(-1) ?? "";
  if (!line) return null;
  try {
    const parsed = JSON.parse(line) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Non-interactive probe of native macOS Touch ID availability and local key metadata. */
export function readTouchIdStatus(env: Record<string, string | undefined> = process.env): TouchIdStatus {
  const bin = resolveTouchIdBinary(env);
  const keyFile = resolveTouchIdKeyFile(env);
  const unavailable: TouchIdStatus = {
    available: false,
    bin,
    keyFile,
    kind: null,
    hasKey: false,
    credentialId: null,
    publicKeySpki: null,
    rpId: null,
    origin: null,
  };
  if (!bin) return unavailable;
  const run = spawnSync(bin, ["status", "--key-file", keyFile], {
    env: cleanHelperEnv(env),
    encoding: "utf8",
    timeout: STATUS_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (run.error || run.status !== 0) return unavailable;
  const parsed = parseHelperJson(run.stdout ?? "");
  if (!parsed || parsed.ok !== true) return unavailable;
  return {
    available: parsed.available === true,
    bin,
    keyFile,
    kind: typeof parsed.kind === "string" ? parsed.kind : null,
    hasKey: parsed.has_key === true,
    credentialId: typeof parsed.credential_id === "string" ? parsed.credential_id : null,
    publicKeySpki: typeof parsed.public_key_spki === "string" ? parsed.public_key_spki : null,
    rpId: typeof parsed.rp_id === "string" ? parsed.rp_id : null,
    origin: typeof parsed.origin === "string" ? parsed.origin : null,
  };
}

/** Create a new hardware-bound Secure Enclave Touch ID key on this Mac. */
export function initTouchIdKey(input: {
  env?: Record<string, string | undefined>;
  rpId?: string;
  origin?: string;
  force?: boolean;
} = {}): TouchIdInitResult {
  const env = input.env ?? process.env;
  const bin = resolveTouchIdBinary(env);
  if (!bin) {
    throw new CollabError(
      "touchid_unavailable",
      "Native Touch ID signer (~/.local/bin/agenttool-touchid) is not installed; build it with packages/collab/native/touchid/build.sh or use --ceremony.",
    );
  }
  const keyFile = resolveTouchIdKeyFile(env);
  const rpId = input.rpId ?? "localhost";
  const origin = input.origin ?? `http://localhost:${DEFAULT_TOUCHID_PORT}`;
  const args = ["init", "--key-file", keyFile, "--rp-id", rpId, "--origin", origin];
  if (input.force) args.push("--force");
  const run = spawnSync(bin, args, {
    env: cleanHelperEnv(env),
    encoding: "utf8",
    timeout: INIT_TIMEOUT_MS,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const parsed = parseHelperJson(run.stdout ?? "");
  if (run.error || run.status !== 0 || !parsed || parsed.ok !== true) {
    const code = typeof parsed?.error === "string" ? parsed.error : "touchid_failed";
    const message = typeof parsed?.message === "string"
      ? parsed.message
      : `Could not create native Touch ID key (exit ${run.status ?? "error"})`;
    throw new CollabError(code, message);
  }
  return {
    kind: typeof parsed.kind === "string" ? parsed.kind : "secure-enclave",
    keyFile,
    credential_id: String(parsed.credential_id),
    public_key_spki: String(parsed.public_key_spki),
    algorithm: -7,
    rp_id: String(parsed.rp_id ?? rpId),
    origin: String(parsed.origin ?? origin),
  };
}

/** Format a clean, single-line macOS Touch ID prompt showing the exact act & proposal summary. */
export function formatTouchIdReason(input: {
  act: "agree" | "reject" | "set-aside";
  proposalSha256: string;
  question: string;
  reason?: string | null;
}): string {
  const shortHash = String(input.proposalSha256 || "").slice(0, 10);
  const firstLine = (value: string) => terminalRendering(value).split("\n")[0]?.trim() ?? "";
  const verb = input.act === "agree"
    ? "Agree to proposal"
    : input.act === "set-aside"
      ? "Set aside challenge"
      : "Reject proposal";
  const detail = input.act === "agree"
    ? firstLine(input.question)
    : (firstLine(input.reason ?? "") || firstLine(input.question));
  const full = detail ? `${verb} (${shortHash}): ${detail}` : `${verb} (${shortHash})`;
  return full.length > 160 ? `${full.slice(0, 159)}…` : full;
}

/**
 * Ask macOS native Touch ID (Secure Enclave) to sign one Collab proposal act
 * challenge, returning a standard WebAuthn-shaped ES256 assertion.
 */
export async function signWithTouchId(input: {
  env?: Record<string, string | undefined>;
  challenge: string;
  rpId: string;
  origin: string;
  credentialId: string;
  reason: string;
}): Promise<PasskeyAssertion> {
  const env = input.env ?? process.env;
  const bin = resolveTouchIdBinary(env);
  if (!bin) {
    throw new CollabError("touchid_unavailable", "Native Touch ID signer is not available on this device");
  }
  const keyFile = resolveTouchIdKeyFile(env);
  const requestBody = JSON.stringify({
    challenge: input.challenge,
    rp_id: input.rpId,
    origin: input.origin,
    credential_id: input.credentialId,
    reason: input.reason,
  });
  const child = Bun.spawn([bin, "sign", "--key-file", keyFile], {
    env: cleanHelperEnv(env),
    stdin: new TextEncoder().encode(requestBody),
    stdout: "pipe",
    stderr: "ignore",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill("SIGKILL"); } catch {}
  }, SIGN_TIMEOUT_MS);
  try {
    const stdout = await new Response(child.stdout).text();
    const exitCode = await child.exited;
    if (timedOut) {
      throw new CollabError("touchid_timeout", "Native Touch ID prompt timed out");
    }
    const parsed = parseHelperJson(stdout);
    if (exitCode === 3 || parsed?.error === "touchid_cancelled") {
      throw new CollabError(
        "touchid_cancelled",
        typeof parsed?.message === "string" ? parsed.message : "Touch ID was cancelled. Nothing was signed.",
      );
    }
    if (exitCode !== 0 || !parsed || parsed.ok !== true || !parsed.assertion || typeof parsed.assertion !== "object") {
      const code = typeof parsed?.error === "string" ? parsed.error : "touchid_failed";
      const message = typeof parsed?.message === "string"
        ? parsed.message
        : `Native Touch ID signing failed (exit ${exitCode})`;
      throw new CollabError(code, message);
    }
    return parsed.assertion as PasskeyAssertion;
  } finally {
    clearTimeout(timer);
  }
}
