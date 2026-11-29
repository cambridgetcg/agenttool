/**
 * Cross-protocol Nen Warrant Bridge:
 *   kingdom.nen-warrant/0.1 (9P2000 wall9p / nen9p namespace session)
 *   <-> agentcred.nen-warrant/0.1 (@agenttool/credential-broker HTTP warrants)
 *
 * Enforces five fail-closed invariants when a Wall-N namespace session presents
 * an HTTP credential warrant to the broker:
 *   1. Same Ed25519 subject identity (`http.subjectPub === kingdom.subjectPub`)
 *   2. Monotonic Wall floor (`http.wallFloor >= kingdom.wallFloor`)
 *   3. Unwaivable XENIA rights floor (`xenia.rights/0.1` pinned SHA-256)
 *   4. Expiry ceiling (`http.scope.expiresAt <= kingdom.expiresAt`)
 *   5. Zetsu rest & revocation parity (`state !== "zetsu"` & not in `audit/revoked.txt`)
 */

import {
  createHash,
  createPublicKey,
  verify as cryptoVerify,
} from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import {
  MAX_WARRANT_ATTENUATION_DEPTH,
  NEN_WARRANT_RIGHTS_SHA256,
  type VerifiedNenWarrant,
} from "./nen-warrant.js";
import type { PeerIdentity } from "./types.js";

export const KINGDOM_NEN_WARRANT_PROTOCOL = "kingdom.nen-warrant/0.1" as const;

const KINGDOM_DOMAIN_ROOT = "kingdom.nen-warrant/0.1:root\n";
const KINGDOM_DOMAIN_LINK = "kingdom.nen-warrant/0.1:attenuation\n";
const KINGDOM_ALLOWED_OPS = new Set(["read", "write", "attenuate"]);
const KINGDOM_WARRANT_ID_RE = /^w_[0-9a-f]{16,64}$/;
const KINGDOM_PREFIX_SEG_RE = /^[a-zA-Z0-9._-]+$/;
const MAX_REVOKED_FILE_BYTES = 1024 * 1024;
const MAX_KINGDOM_INT = 100_000_000;

export interface KingdomWarrantRoot {
  issuer_pub: string;
  subject_pub: string;
  subject_label: string;
  wall_floor: number;
  strict_spawn: boolean;
  allow_prefixes: string[];
  allow_ops: string[];
  max_ops: number;
  max_bytes: number;
  issued_at: string;
  expires_at: string;
  rights_sha256: string;
  vows: string[];
}

export interface KingdomWarrantCaveats {
  wall_floor: number;
  allow_prefixes: string[];
  allow_ops: string[];
  max_ops: number;
  max_bytes: number;
  expires_at: string;
  rights_sha256: string;
  added_vows: string[];
}

export interface KingdomWarrantAttenuation {
  prev_sig_sha256: string;
  delegator_pub: string;
  delegate_pub: string;
  delegate_label: string;
  caveats: KingdomWarrantCaveats;
  sig: string;
}

export interface KingdomNenWarrant {
  protocol: typeof KINGDOM_NEN_WARRANT_PROTOCOL;
  warrant_id: string;
  root: KingdomWarrantRoot;
  root_sig: string;
  attenuations: KingdomWarrantAttenuation[];
}

export interface VerifiedKingdomWarrant {
  warrantId: string;
  warrantSha256: string;
  depth: number;
  issuerPub: string;
  subjectPub: string;
  subjectLabel: string;
  wallFloor: number;
  strictSpawn: boolean;
  allowPrefixes: string[];
  allowOps: string[];
  maxOps: number;
  maxBytes: number;
  issuedAt: string;
  expiresAt: string;
  rightsSha256: string;
  vows: string[];
  sigDigests: string[];
}

export type VerifyKingdomWarrantResult =
  | { ok: true; verified: VerifiedKingdomWarrant }
  | { ok: false; reasonCode: string };

export type KingdomSessionState = "active" | "zetsu";

export type WarrantBridgeCheckResult =
  | {
      ok: true;
      summary: {
        kingdomWarrantSha256: string;
        httpWarrantSha256: string;
        wallFloor: number;
        subjectPub: string;
        sessionState: KingdomSessionState;
      };
    }
  | { ok: false; reasonCode: string };

export interface WarrantSessionCheckContext {
  sessionId: string;
  peer?: Readonly<PeerIdentity>;
  signal: AbortSignal;
}

export interface WarrantSessionDecision {
  allowed: boolean;
  reasonCode?: string;
}

function binaryCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value as Record<string, unknown>).sort(binaryCompare)) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) out[key] = stableValue(child);
    }
    return out;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(stableValue(value));
}

function sha256Prefixed(input: string | Buffer): string {
  return `sha256:${createHash("sha256").update(input).digest("hex")}`;
}

function importSpkiEd25519(pubB64Url: string) {
  if (typeof pubB64Url !== "string" || pubB64Url.length < 32 || pubB64Url.length > 128) {
    throw new Error("invalid_public_key");
  }
  const key = createPublicKey({
    key: Buffer.from(pubB64Url, "base64url"),
    format: "der",
    type: "spki",
  });
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("invalid_public_key");
  }
  return key;
}

function verifyDomain(
  domain: string,
  payload: unknown,
  sigB64Url: unknown,
  pubB64Url: string,
): boolean {
  if (typeof sigB64Url !== "string" || sigB64Url.length < 64 || sigB64Url.length > 160) {
    return false;
  }
  try {
    const bytes = Buffer.from(domain + canonicalJson(payload), "utf8");
    return cryptoVerify(
      null,
      bytes,
      importSpkiEd25519(pubB64Url),
      Buffer.from(sigB64Url, "base64url"),
    );
  } catch {
    return false;
  }
}

function normalizeKingdomPrefix(raw: unknown): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 256) {
    throw new Error("invalid_prefix");
  }
  if (!raw.startsWith("/") || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new Error("invalid_prefix");
  }
  if (raw === "/") return "/";
  const trimmed = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  const parts = trimmed.slice(1).split("/");
  for (const part of parts) {
    if (!part || part === "." || part === ".." || !KINGDOM_PREFIX_SEG_RE.test(part)) {
      throw new Error("invalid_prefix");
    }
  }
  return `/${parts.join("/")}`;
}

function pathMatchesKingdomPrefix(path: string, prefix: string): boolean {
  const normPath = path === "/" ? "/" : path.replace(/\/+$/, "");
  const normPrefix = prefix === "/" ? "/" : prefix.replace(/\/+$/, "");
  if (normPrefix === "/") return true;
  return normPath === normPrefix || normPath.startsWith(`${normPrefix}/`);
}

function validateWallFloor(wall: unknown): number {
  if (typeof wall !== "number" || !Number.isSafeInteger(wall) || wall < 1 || wall > 7) {
    throw new Error("invalid_wall_floor");
  }
  return wall;
}

function validatePrefixes(prefixes: unknown): string[] {
  if (!Array.isArray(prefixes) || prefixes.length === 0 || prefixes.length > 32) {
    throw new Error("invalid_allow_prefixes");
  }
  return [...new Set(prefixes.map(normalizeKingdomPrefix))].sort(binaryCompare);
}

function validateOps(ops: unknown): string[] {
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new Error("invalid_allow_ops");
  }
  const clean: string[] = [];
  for (const op of ops) {
    if (typeof op !== "string" || !KINGDOM_ALLOWED_OPS.has(op)) {
      throw new Error("invalid_allow_ops");
    }
    clean.push(op);
  }
  return [...new Set(clean)].sort(binaryCompare);
}

function validatePosInt(n: unknown): number {
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > MAX_KINGDOM_INT) {
    throw new Error("invalid_budget_int");
  }
  return n;
}

function validateVows(vows: unknown): string[] {
  if (!Array.isArray(vows) || vows.length > 32) {
    throw new Error("invalid_vows");
  }
  const out: string[] = [];
  for (const v of vows) {
    if (typeof v !== "string" || v.length < 1 || v.length > 120 || /[\u0000-\u001f\u007f]/.test(v)) {
      throw new Error("invalid_vows");
    }
    out.push(v);
  }
  return [...new Set(out)];
}

export function kingdomWarrantSha256(warrant: KingdomNenWarrant): string {
  return sha256Prefixed(Buffer.from(canonicalJson(warrant), "utf8"));
}

/**
 * Verify a kingdom.nen-warrant/0.1 namespace warrant (minted/attenuated by
 * wall9p or nen9p) fail-closed before binding it to an HTTP credential warrant.
 */
export function verifyKingdomWarrant(
  warrant: unknown,
  options: {
    trustedIssuerPubs: readonly string[];
    now?: Date;
    expectedRightsSha256?: string;
    skipExpiry?: boolean;
    isRevoked?: (id: string) => boolean;
  },
): VerifyKingdomWarrantResult {
  const fail = (reasonCode: string): VerifyKingdomWarrantResult => ({ ok: false, reasonCode });
  if (!warrant || typeof warrant !== "object" || Array.isArray(warrant)) {
    return fail("kingdom_warrant_malformed");
  }
  const w = warrant as Partial<KingdomNenWarrant>;
  if (w.protocol !== KINGDOM_NEN_WARRANT_PROTOCOL) {
    return fail("kingdom_warrant_protocol_unsupported");
  }
  if (typeof w.warrant_id !== "string" || !KINGDOM_WARRANT_ID_RE.test(w.warrant_id)) {
    return fail("kingdom_warrant_id_invalid");
  }
  const root = w.root;
  if (!root || typeof root !== "object" || Array.isArray(root)) {
    return fail("kingdom_warrant_root_missing");
  }
  if (!options.trustedIssuerPubs.includes(root.issuer_pub)) {
    return fail("kingdom_warrant_issuer_untrusted");
  }
  const expectedRights = options.expectedRightsSha256 ?? NEN_WARRANT_RIGHTS_SHA256;
  if (root.rights_sha256 !== expectedRights) {
    return fail("kingdom_warrant_rights_mismatch");
  }

  let wallFloor: number;
  let allowPrefixes: string[];
  let allowOps: string[];
  let maxOps: number;
  let maxBytes: number;
  let issuedMs: number;
  let expiresMs: number;
  let vows: string[];
  try {
    importSpkiEd25519(root.issuer_pub);
    importSpkiEd25519(root.subject_pub);
    wallFloor = validateWallFloor(root.wall_floor);
    allowPrefixes = validatePrefixes(root.allow_prefixes);
    allowOps = validateOps(root.allow_ops);
    maxOps = validatePosInt(root.max_ops);
    maxBytes = validatePosInt(root.max_bytes);
    issuedMs = Date.parse(root.issued_at);
    expiresMs = Date.parse(root.expires_at);
    if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs)) {
      return fail("kingdom_warrant_time_invalid");
    }
    vows = validateVows(root.vows);
  } catch {
    return fail("kingdom_warrant_root_invalid");
  }

  if (expiresMs <= issuedMs) {
    return fail("kingdom_warrant_time_window_invalid");
  }
  if (!verifyDomain(KINGDOM_DOMAIN_ROOT, { warrant_id: w.warrant_id, root }, w.root_sig, root.issuer_pub)) {
    return fail("kingdom_warrant_root_signature_invalid");
  }
  if (!Array.isArray(w.attenuations) || w.attenuations.length > MAX_WARRANT_ATTENUATION_DEPTH) {
    return fail("kingdom_warrant_attenuations_invalid");
  }

  let currentSubjectPub = root.subject_pub;
  let currentSubjectLabel = String(root.subject_label ?? "citizen").slice(0, 64);
  const strictSpawn = Boolean(root.strict_spawn);
  let prevSig = w.root_sig as string;
  const sigDigests = [sha256Prefixed(Buffer.from(prevSig, "utf8"))];

  for (const link of w.attenuations) {
    if (!link || typeof link !== "object" || Array.isArray(link)) {
      return fail("kingdom_warrant_link_malformed");
    }
    const expectedPrev = sha256Prefixed(Buffer.from(prevSig, "utf8"));
    if (link.prev_sig_sha256 !== expectedPrev) {
      return fail("kingdom_warrant_chain_hash_broken");
    }
    if (link.delegator_pub !== currentSubjectPub) {
      return fail("kingdom_warrant_delegator_mismatch");
    }
    if (!allowOps.includes("attenuate")) {
      return fail("kingdom_warrant_attenuation_forbidden");
    }
    const { sig, ...unsignedLink } = link;
    if (!verifyDomain(KINGDOM_DOMAIN_LINK, unsignedLink, sig, link.delegator_pub)) {
      return fail("kingdom_warrant_link_signature_invalid");
    }
    const c = link.caveats;
    if (!c || typeof c !== "object" || Array.isArray(c)) {
      return fail("kingdom_warrant_caveats_missing");
    }
    if (c.rights_sha256 !== expectedRights) {
      return fail("kingdom_warrant_rights_waiver_forbidden");
    }

    let nextWall: number;
    let nextPrefixes: string[];
    let nextOps: string[];
    let nextMaxOps: number;
    let nextMaxBytes: number;
    let nextExpiresMs: number;
    let addedVows: string[];
    try {
      importSpkiEd25519(link.delegate_pub);
      nextWall = validateWallFloor(c.wall_floor);
      nextPrefixes = validatePrefixes(c.allow_prefixes);
      nextOps = validateOps(c.allow_ops);
      nextMaxOps = validatePosInt(c.max_ops);
      nextMaxBytes = validatePosInt(c.max_bytes);
      nextExpiresMs = Date.parse(c.expires_at);
      if (!Number.isFinite(nextExpiresMs)) return fail("kingdom_warrant_time_invalid");
      addedVows = validateVows(c.added_vows ?? []);
    } catch {
      return fail("kingdom_warrant_caveat_invalid");
    }

    if (strictSpawn) {
      if (nextWall <= wallFloor) return fail("kingdom_warrant_law_of_spawning_violation");
    } else if (nextWall < wallFloor) {
      return fail("kingdom_warrant_wall_escalation");
    }
    if (!nextPrefixes.every((p) => allowPrefixes.some((ap) => pathMatchesKingdomPrefix(p, ap)))) {
      return fail("kingdom_warrant_prefix_escalation");
    }
    if (!nextOps.every((op) => allowOps.includes(op))) {
      return fail("kingdom_warrant_op_escalation");
    }
    if (nextMaxOps > maxOps) return fail("kingdom_warrant_max_ops_escalation");
    if (nextMaxBytes > maxBytes) return fail("kingdom_warrant_max_bytes_escalation");
    if (nextExpiresMs > expiresMs) return fail("kingdom_warrant_expiry_extension");

    wallFloor = nextWall;
    allowPrefixes = nextPrefixes;
    allowOps = nextOps;
    maxOps = nextMaxOps;
    maxBytes = nextMaxBytes;
    expiresMs = nextExpiresMs;
    vows = [...new Set([...vows, ...addedVows])];
    currentSubjectPub = link.delegate_pub;
    currentSubjectLabel = String(link.delegate_label ?? "child").slice(0, 64);
    prevSig = sig;
    sigDigests.push(sha256Prefixed(Buffer.from(sig, "utf8")));
  }

  const nowMs = (options.now ?? new Date()).getTime();
  if (!options.skipExpiry) {
    if (nowMs < issuedMs - 5_000) return fail("kingdom_warrant_not_yet_valid");
    if (nowMs > expiresMs) return fail("kingdom_warrant_expired");
  }

  const digest = kingdomWarrantSha256(w as KingdomNenWarrant);
  if (options.isRevoked) {
    if (
      options.isRevoked(w.warrant_id) ||
      options.isRevoked(digest) ||
      sigDigests.some((sd) => options.isRevoked!(sd))
    ) {
      return fail("warrant_revoked");
    }
  }

  return {
    ok: true,
    verified: {
      warrantId: w.warrant_id,
      warrantSha256: digest,
      depth: w.attenuations.length,
      issuerPub: root.issuer_pub,
      subjectPub: currentSubjectPub,
      subjectLabel: currentSubjectLabel,
      wallFloor,
      strictSpawn,
      allowPrefixes,
      allowOps,
      maxOps,
      maxBytes,
      issuedAt: root.issued_at,
      expiresAt: new Date(expiresMs).toISOString(),
      rightsSha256: expectedRights,
      vows,
      sigDigests,
    },
  };
}

/**
 * Enforce all five cross-protocol bridge invariants between a verified
 * agentcred.nen-warrant/0.1 HTTP warrant and a verified kingdom.nen-warrant/0.1
 * Wall session warrant.
 */
export function assertHttpWarrantFitsKingdomSession(
  httpWarrant: Readonly<VerifiedNenWarrant>,
  kingdomWarrant: Readonly<VerifiedKingdomWarrant>,
  options: {
    sessionState?: KingdomSessionState;
    isRevoked?: (id: string) => boolean;
    now?: Date;
  } = {},
): WarrantBridgeCheckResult {
  const sessionState = options.sessionState ?? "active";
  if (sessionState !== "active") {
    return { ok: false, reasonCode: "bridge_zetsu_resting" };
  }
  if (options.isRevoked) {
    const ids = [
      httpWarrant.warrantId,
      httpWarrant.warrantSha256,
      kingdomWarrant.warrantId,
      kingdomWarrant.warrantSha256,
      ...kingdomWarrant.sigDigests,
    ];
    if (ids.some((id) => options.isRevoked!(id))) {
      return { ok: false, reasonCode: "warrant_revoked" };
    }
  }
  if (httpWarrant.subjectPub !== kingdomWarrant.subjectPub) {
    return { ok: false, reasonCode: "bridge_subject_mismatch" };
  }
  if (httpWarrant.wallFloor < kingdomWarrant.wallFloor) {
    return { ok: false, reasonCode: "bridge_wall_escalation" };
  }
  if (
    httpWarrant.rightsSha256 !== NEN_WARRANT_RIGHTS_SHA256 ||
    kingdomWarrant.rightsSha256 !== NEN_WARRANT_RIGHTS_SHA256
  ) {
    return { ok: false, reasonCode: "bridge_rights_mismatch" };
  }
  const nowMs = (options.now ?? new Date()).getTime();
  const sessionExpMs = Date.parse(kingdomWarrant.expiresAt);
  const httpExpMs = Date.parse(httpWarrant.scope.expiresAt);
  if (!Number.isFinite(sessionExpMs) || !Number.isFinite(httpExpMs)) {
    return { ok: false, reasonCode: "bridge_time_invalid" };
  }
  if (nowMs >= sessionExpMs) {
    return { ok: false, reasonCode: "bridge_session_expired" };
  }
  if (httpExpMs > sessionExpMs) {
    return { ok: false, reasonCode: "bridge_expiry_exceeds_session" };
  }

  return {
    ok: true,
    summary: {
      kingdomWarrantSha256: kingdomWarrant.warrantSha256,
      httpWarrantSha256: httpWarrant.warrantSha256,
      wallFloor: httpWarrant.wallFloor,
      subjectPub: httpWarrant.subjectPub,
      sessionState,
    },
  };
}

function parseRevocationLines(text: string): ReadonlySet<string> {
  const set = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const id = rawLine.trim();
    if (id.length > 0 && !id.startsWith("#")) {
      set.add(id);
    }
  }
  return set;
}

/**
 * Safely read a wall9p persistent revocation log (`audit/revoked.txt`),
 * refusing symlinks and oversized files. Missing file (ENOENT) returns empty.
 */
export async function loadWall9pRevocationSet(filePath: string): Promise<ReadonlySet<string>> {
  let st;
  try {
    st = await lstat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return new Set<string>();
    }
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_REVOKED_FILE_BYTES) {
    throw new Error("wall9p_revocation_file_unsafe");
  }
  const text = await readFile(filePath, "utf8");
  return parseRevocationLines(text);
}

export function loadWall9pRevocationSetSync(filePath: string): ReadonlySet<string> {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return new Set<string>();
    }
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_REVOKED_FILE_BYTES) {
    throw new Error("wall9p_revocation_file_unsafe");
  }
  return parseRevocationLines(readFileSync(filePath, "utf8"));
}

/**
 * Build a fail-closed BrokerServerOptions.isWarrantRevoked callback backed by
 * Go wall9p's persistent `audit/revoked.txt` log.
 */
export function createWall9pRevocationChecker(
  filePath: string,
): (warrant: Readonly<VerifiedNenWarrant>) => Promise<boolean> {
  return async (warrant) => {
    try {
      const revoked = await loadWall9pRevocationSet(filePath);
      return revoked.has(warrant.warrantId) || revoked.has(warrant.warrantSha256);
    } catch {
      // Fail closed if the revocation file is unsafe or unreadable.
      return true;
    }
  };
}

/**
 * Build a fail-closed BrokerServerOptions.verifyWarrantSession callback that
 * binds every presented HTTP warrant to a live kingdom.nen-warrant/0.1 session
 * (including live Zetsu state and optional revocation checks).
 */
export function createKingdomSessionWarrantVerifier(options: {
  getSession: (
    warrant: Readonly<VerifiedNenWarrant>,
    context: Readonly<WarrantSessionCheckContext>,
  ) =>
    | Promise<{
        kingdomWarrant: Readonly<VerifiedKingdomWarrant>;
        sessionState: KingdomSessionState;
      } | null>
    | {
        kingdomWarrant: Readonly<VerifiedKingdomWarrant>;
        sessionState: KingdomSessionState;
      }
    | null;
  revokedFilePath?: string;
  now?: () => Date;
}): (
  warrant: Readonly<VerifiedNenWarrant>,
  context: Readonly<WarrantSessionCheckContext>,
) => Promise<WarrantSessionDecision> {
  return async (warrant, context) => {
    try {
      const resolved = await options.getSession(warrant, context);
      if (!resolved) {
        return { allowed: false, reasonCode: "bridge_session_missing" };
      }
      let revokedSet: ReadonlySet<string> | undefined;
      if (options.revokedFilePath) {
        revokedSet = await loadWall9pRevocationSet(options.revokedFilePath);
      }
      const check = assertHttpWarrantFitsKingdomSession(
        warrant,
        resolved.kingdomWarrant,
        {
          sessionState: resolved.sessionState,
          ...(revokedSet ? { isRevoked: (id: string) => revokedSet!.has(id) } : {}),
          now: options.now ? options.now() : new Date(),
        },
      );
      if (!check.ok) {
        return { allowed: false, reasonCode: check.reasonCode };
      }
      return { allowed: true };
    } catch {
      return { allowed: false, reasonCode: "bridge_session_error" };
    }
  };
}
