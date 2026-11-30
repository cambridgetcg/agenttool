/**
 * agentcred.nen-warrant/0.1 — Offline-Attenuatable Ed25519 Capability Warrants
 * for @agenttool/credential-broker.
 *
 * Design lineage: 1966 Object Capabilities (Dennis & Van Horn) + 1988 Kerberos
 * time-bounded service tickets + KINGDOM Nen Vows & Limitations (誓約と制約) +
 * WALLS.md Law of Sight & Law of Spawning.
 *
 * Non-negotiable invariant: a warrant can ONLY narrow owner policy, NEVER widen
 * it, and NEVER reveal credential plaintext.
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import { AgentCredError } from "./errors.js";
import { isCredentialAlias } from "./identifiers.js";
import { normalizePathPrefix, pathWithinPrefix } from "./policy.js";
import {
  AGENTCRED_NEN_WARRANT_PROFILE,
  DEFAULT_MAX_BODY_BYTES,
  type HttpGrantRequest,
  type HttpGrantScope,
  type HttpMethod,
} from "./types.js";

export const NEN_WARRANT_RIGHTS_SHA256 =
  "sha256:b72a6da110c582e5683bf0fabde5017db93d2199398014c8421a82f5318da313" as const;
export const MAX_WARRANT_ATTENUATION_DEPTH = 8;

const DOMAIN_ROOT = "agentcred.nen-warrant/0.1:root\n";
const DOMAIN_LINK = "agentcred.nen-warrant/0.1:attenuation\n";
const DOMAIN_PRESENT = "agentcred.nen-warrant/0.1:presentation\n";

const ALLOWED_HTTP_METHODS = new Set<HttpMethod>([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

const FORBIDDEN_QUERY_NAMES = new Set([
  "api_key",
  "apikey",
  "access_token",
  "authorization",
  "auth",
  "token",
  "secret",
  "password",
]);

export interface NenWarrantIdentity {
  readonly label: string;
  readonly pub: string;
  readonly priv: string;
  readonly fingerprint: string;
}

export interface HttpWarrantScope {
  credential: string;
  origin: string;
  methods: HttpMethod[];
  pathPrefixes: string[];
  queryNames: string[];
  headerValues: Record<string, string[]>;
  allowPaymentSignature: boolean;
  allowPrivateNetwork: boolean;
  maxRequestBytes: number;
  maxResponseBytes: number;
  maxUses: number;
  expiresAt: string;
}

export interface NenWarrantRoot {
  issuerPub: string;
  subjectPub: string;
  subjectLabel: string;
  wallFloor: number;
  strictSpawn: boolean;
  canAttenuate: boolean;
  scope: HttpWarrantScope;
  issuedAt: string;
  rightsSha256: string;
  vows: string[];
}

export interface NenWarrantAttenuation {
  prevSigSha256: string;
  delegatorPub: string;
  delegatePub: string;
  delegateLabel: string;
  caveats: {
    wallFloor: number;
    canAttenuate: boolean;
    scope: HttpWarrantScope;
    rightsSha256: string;
    addedVows: string[];
  };
  sig: string;
}

export interface NenWarrant {
  profile: typeof AGENTCRED_NEN_WARRANT_PROFILE;
  warrantId: string;
  root: NenWarrantRoot;
  rootSig: string;
  attenuations: NenWarrantAttenuation[];
}

export interface WarrantPresentation {
  profile: typeof AGENTCRED_NEN_WARRANT_PROFILE;
  presentationId: string;
  warrant: NenWarrant;
  proofSig: string;
}

export interface VerifiedNenWarrant {
  warrantId: string;
  warrantSha256: string;
  depth: number;
  issuerPub: string;
  subjectPub: string;
  subjectLabel: string;
  wallFloor: number;
  strictSpawn: boolean;
  canAttenuate: boolean;
  scope: HttpWarrantScope;
  issuedAt: string;
  rightsSha256: string;
  vows: string[];
}

export type VerifyNenWarrantResult =
  | { ok: true; verified: VerifiedNenWarrant }
  | { ok: false; reasonCode: string };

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

export function warrantSha256(warrant: NenWarrant): string {
  return sha256Prefixed(Buffer.from(canonicalJson(warrant), "utf8"));
}

export function generateNenWarrantIdentity(label = "agent"): NenWarrantIdentity {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubDer = publicKey.export({ type: "spki", format: "der" });
  const privDer = privateKey.export({ type: "pkcs8", format: "der" });
  return Object.freeze({
    label: label.slice(0, 64),
    pub: pubDer.toString("base64url"),
    priv: privDer.toString("base64url"),
    fingerprint: sha256Prefixed(pubDer).slice(7, 23),
  });
}

function importPublicKey(pubB64Url: string) {
  if (typeof pubB64Url !== "string" || pubB64Url.length < 32 || pubB64Url.length > 128) {
    throw new AgentCredError("invalid_request", "Warrant public key is invalid.");
  }
  return createPublicKey({
    key: Buffer.from(pubB64Url, "base64url"),
    format: "der",
    type: "spki",
  });
}

function importPrivateKey(privB64Url: string) {
  if (typeof privB64Url !== "string" || privB64Url.length < 32 || privB64Url.length > 256) {
    throw new AgentCredError("invalid_request", "Warrant private key is invalid.");
  }
  return createPrivateKey({
    key: Buffer.from(privB64Url, "base64url"),
    format: "der",
    type: "pkcs8",
  });
}

function signDomain(domain: string, payload: unknown, privB64Url: string): string {
  const bytes = Buffer.from(domain + canonicalJson(payload), "utf8");
  return cryptoSign(null, bytes, importPrivateKey(privB64Url)).toString("base64url");
}

function verifyDomain(
  domain: string,
  payload: unknown,
  sigB64Url: string,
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
      importPublicKey(pubB64Url),
      Buffer.from(sigB64Url, "base64url"),
    );
  } catch {
    return false;
  }
}

function normalizeHttpsOrigin(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new AgentCredError("invalid_request", "Warrant origin is not a valid URL.");
  }
  if (url.protocol !== "https:") {
    throw new AgentCredError("scope_denied", "Warrant origin requires HTTPS.");
  }
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new AgentCredError("invalid_request", "Warrant origin must be scheme + host + optional port.");
  }
  if (url.hostname.endsWith(".")) {
    throw new AgentCredError("scope_denied", "Trailing-dot hostnames are forbidden.");
  }
  return url.origin;
}

function normalizeQueryNames(names: readonly string[] | undefined): string[] {
  const list = names ?? [];
  if (!Array.isArray(list) || list.length > 64) {
    throw new AgentCredError("scope_denied", "Warrant queryNames is invalid.");
  }
  const out: string[] = [];
  for (const raw of list) {
    if (typeof raw !== "string") throw new AgentCredError("scope_denied", "Warrant queryNames is invalid.");
    const name = raw.trim();
    if (
      !name ||
      name.length > 128 ||
      !/^[A-Za-z0-9_.:-]+$/.test(name) ||
      FORBIDDEN_QUERY_NAMES.has(name.toLowerCase())
    ) {
      throw new AgentCredError("scope_denied", "Warrant queryNames contains an unsafe name.");
    }
    out.push(name);
  }
  return [...new Set(out)].sort(binaryCompare);
}

function normalizeHeaderValues(
  input: Record<string, string[]> | undefined,
): Record<string, string[]> {
  if (input === undefined) return {};
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new AgentCredError("scope_denied", "Warrant headerValues is invalid.");
  }
  const out: Record<string, string[]> = {};
  for (const [rawName, rawValues] of Object.entries(input)) {
    const name = rawName.toLowerCase();
    if (
      name !== "x-agent-id" ||
      out[name] !== undefined ||
      !Array.isArray(rawValues) ||
      rawValues.length === 0 ||
      rawValues.length > 64
    ) {
      throw new AgentCredError("scope_denied", "Warrant headerValues only allows exact x-agent-id values.");
    }
    const clean: string[] = [];
    for (const v of rawValues) {
      if (typeof v !== "string") throw new AgentCredError("scope_denied", "Warrant headerValues is invalid.");
      const t = v.trim();
      if (!t || t.length > 256 || /[\0\r\n]/.test(t)) {
        throw new AgentCredError("scope_denied", "Warrant headerValues contains invalid value.");
      }
      clean.push(t);
    }
    out[name] = [...new Set(clean)].sort(binaryCompare);
  }
  return out;
}

function normalizeWallFloor(wall: number): number {
  if (!Number.isSafeInteger(wall) || wall < 1 || wall > 7) {
    throw new AgentCredError("invalid_request", "Warrant wallFloor must be an integer 1..7.");
  }
  return wall;
}

function normalizeVows(vows: readonly string[] | undefined): string[] {
  const list = vows ?? [];
  if (!Array.isArray(list) || list.length > 32) {
    throw new AgentCredError("invalid_request", "Warrant vows must be a bounded string array.");
  }
  const out: string[] = [];
  for (const v of list) {
    if (typeof v !== "string" || v.length < 1 || v.length > 120 || /[\0-\x1f\x7f]/.test(v)) {
      throw new AgentCredError("invalid_request", "Warrant vow entry is invalid.");
    }
    out.push(v);
  }
  return [...new Set(out)].sort(binaryCompare);
}

function normalizeHttpWarrantScope(scope: {
  credential: string;
  origin: string;
  methods: readonly HttpMethod[];
  pathPrefixes: readonly string[];
  queryNames?: readonly string[];
  headerValues?: Record<string, string[]>;
  allowPaymentSignature?: boolean;
  allowPrivateNetwork?: boolean;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  maxUses: number;
  expiresAt: string;
}): HttpWarrantScope {
  if (!isCredentialAlias(scope.credential)) {
    throw new AgentCredError("invalid_request", "Warrant credential alias is invalid.");
  }
  if (!Array.isArray(scope.methods) || scope.methods.length === 0 || scope.methods.length > 6) {
    throw new AgentCredError("invalid_request", "Warrant methods is invalid.");
  }
  const methods = [...new Set(scope.methods.map((m) => m.toUpperCase() as HttpMethod))].sort(binaryCompare);
  if (methods.some((m) => !ALLOWED_HTTP_METHODS.has(m))) {
    throw new AgentCredError("invalid_request", "Warrant methods contains an unsupported method.");
  }
  if (!Array.isArray(scope.pathPrefixes) || scope.pathPrefixes.length === 0 || scope.pathPrefixes.length > 32) {
    throw new AgentCredError("invalid_request", "Warrant pathPrefixes is invalid.");
  }
  const pathPrefixes = [...new Set(scope.pathPrefixes.map(normalizePathPrefix))].sort(binaryCompare);
  if (!Number.isSafeInteger(scope.maxUses) || scope.maxUses < 1 || scope.maxUses > 10_000) {
    throw new AgentCredError("invalid_request", "Warrant maxUses is outside allowed bounds.");
  }
  const maxRequestBytes = scope.maxRequestBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxResponseBytes = scope.maxResponseBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (
    !Number.isSafeInteger(maxRequestBytes) ||
    maxRequestBytes < 0 ||
    maxRequestBytes > DEFAULT_MAX_BODY_BYTES ||
    !Number.isSafeInteger(maxResponseBytes) ||
    maxResponseBytes < 0 ||
    maxResponseBytes > DEFAULT_MAX_BODY_BYTES
  ) {
    throw new AgentCredError("invalid_request", "Warrant body byte limits are invalid.");
  }
  if (typeof scope.expiresAt !== "string" || !Number.isFinite(Date.parse(scope.expiresAt))) {
    throw new AgentCredError("invalid_request", "Warrant expiresAt must be valid ISO-8601.");
  }
  return {
    credential: scope.credential.trim(),
    origin: normalizeHttpsOrigin(scope.origin),
    methods,
    pathPrefixes,
    queryNames: normalizeQueryNames(scope.queryNames),
    headerValues: normalizeHeaderValues(scope.headerValues),
    allowPaymentSignature: scope.allowPaymentSignature === true,
    allowPrivateNetwork: scope.allowPrivateNetwork === true,
    maxRequestBytes,
    maxResponseBytes,
    maxUses: scope.maxUses,
    expiresAt: new Date(Date.parse(scope.expiresAt)).toISOString(),
  };
}

function isNarrowerOrEqualHttpScope(
  child: HttpWarrantScope,
  parent: HttpWarrantScope,
): { ok: true } | { ok: false; reasonCode: string } {
  if (child.credential !== parent.credential) return { ok: false, reasonCode: "warrant_credential_mismatch" };
  if (child.origin !== parent.origin) return { ok: false, reasonCode: "warrant_origin_mismatch" };
  const parentMethods = new Set(parent.methods);
  if (!child.methods.every((m) => parentMethods.has(m))) {
    return { ok: false, reasonCode: "warrant_method_escalation" };
  }
  if (!child.pathPrefixes.every((p) => parent.pathPrefixes.some((pp) => pathWithinPrefix(p, pp)))) {
    return { ok: false, reasonCode: "warrant_path_escalation" };
  }
  const parentQueries = new Set(parent.queryNames);
  if (!child.queryNames.every((q) => parentQueries.has(q))) {
    return { ok: false, reasonCode: "warrant_query_escalation" };
  }
  for (const [name, values] of Object.entries(child.headerValues)) {
    const allowed = new Set(parent.headerValues[name] ?? []);
    if (!values.every((v) => allowed.has(v))) {
      return { ok: false, reasonCode: "warrant_header_escalation" };
    }
  }
  if (child.allowPaymentSignature && !parent.allowPaymentSignature) {
    return { ok: false, reasonCode: "warrant_payment_signature_escalation" };
  }
  if (child.allowPrivateNetwork && !parent.allowPrivateNetwork) {
    return { ok: false, reasonCode: "warrant_private_network_escalation" };
  }
  if (child.maxRequestBytes > parent.maxRequestBytes) {
    return { ok: false, reasonCode: "warrant_request_bytes_escalation" };
  }
  if (child.maxResponseBytes > parent.maxResponseBytes) {
    return { ok: false, reasonCode: "warrant_response_bytes_escalation" };
  }
  if (child.maxUses > parent.maxUses) {
    return { ok: false, reasonCode: "warrant_max_uses_escalation" };
  }
  if (Date.parse(child.expiresAt) > Date.parse(parent.expiresAt)) {
    return { ok: false, reasonCode: "warrant_expiry_extension" };
  }
  return { ok: true };
}

export function mintHttpWarrant(params: {
  issuer: Pick<NenWarrantIdentity, "pub" | "priv">;
  subjectPub: string;
  subjectLabel?: string;
  wallFloor?: number;
  strictSpawn?: boolean;
  canAttenuate?: boolean;
  credential: string;
  origin: string;
  methods: readonly HttpMethod[];
  pathPrefixes: readonly string[];
  queryNames?: readonly string[];
  headerValues?: Record<string, string[]>;
  allowPaymentSignature?: boolean;
  allowPrivateNetwork?: boolean;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  maxUses: number;
  ttlSeconds: number;
  now?: Date;
  rightsSha256?: string;
  vows?: readonly string[];
}): NenWarrant {
  importPublicKey(params.issuer.pub);
  importPublicKey(params.subjectPub);
  if (!Number.isSafeInteger(params.ttlSeconds) || params.ttlSeconds < 1 || params.ttlSeconds > 86_400) {
    throw new AgentCredError("invalid_request", "Warrant ttlSeconds must be 1..86400.");
  }
  const now = params.now ?? new Date();
  const expiresAt = new Date(now.getTime() + params.ttlSeconds * 1000).toISOString();
  const warrantId = `nw_${randomBytes(12).toString("hex")}`;
  const scope = normalizeHttpWarrantScope({
    credential: params.credential,
    origin: params.origin,
    methods: params.methods,
    pathPrefixes: params.pathPrefixes,
    queryNames: params.queryNames,
    headerValues: params.headerValues,
    allowPaymentSignature: params.allowPaymentSignature,
    allowPrivateNetwork: params.allowPrivateNetwork,
    maxRequestBytes: params.maxRequestBytes,
    maxResponseBytes: params.maxResponseBytes,
    maxUses: params.maxUses,
    expiresAt,
  });

  const root: NenWarrantRoot = {
    issuerPub: params.issuer.pub,
    subjectPub: params.subjectPub,
    subjectLabel: (params.subjectLabel ?? "agent").slice(0, 64),
    wallFloor: normalizeWallFloor(params.wallFloor ?? 1),
    strictSpawn: params.strictSpawn ?? true,
    canAttenuate: params.canAttenuate ?? true,
    scope,
    issuedAt: now.toISOString(),
    rightsSha256: params.rightsSha256 ?? NEN_WARRANT_RIGHTS_SHA256,
    vows: normalizeVows(params.vows ?? ["scope-narrow-only", "no-secret-reveal"]),
  };

  const rootSig = signDomain(DOMAIN_ROOT, { warrantId, root }, params.issuer.priv);
  return {
    profile: AGENTCRED_NEN_WARRANT_PROFILE,
    warrantId,
    root,
    rootSig,
    attenuations: [],
  };
}

/**
 * Offline cryptographic attenuation: any holder of the current subject private
 * key can delegate a strictly narrower warrant to a child without talking to
 * the root issuer or broker.
 */
export function attenuateHttpWarrant(params: {
  parentWarrant: NenWarrant;
  delegator: Pick<NenWarrantIdentity, "pub" | "priv">;
  delegatePub: string;
  delegateLabel?: string;
  wallFloor?: number;
  canAttenuate?: boolean;
  methods?: readonly HttpMethod[];
  pathPrefixes?: readonly string[];
  queryNames?: readonly string[];
  headerValues?: Record<string, string[]>;
  allowPaymentSignature?: boolean;
  allowPrivateNetwork?: boolean;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  maxUses?: number;
  expiresAt?: string;
  rightsSha256?: string;
  addedVows?: readonly string[];
  /** Test-only escape hatch to craft adversarial invalid links for verifier tests. */
  allowInvalidForTest?: boolean;
}): NenWarrant {
  importPublicKey(params.delegatePub);
  const parentCheck = verifyHttpWarrant(params.parentWarrant, {
    trustedIssuerPubs: [params.parentWarrant.root.issuerPub],
    skipExpiry: true,
  });
  if (!parentCheck.ok) {
    throw new AgentCredError("scope_denied", `Parent warrant is invalid (${parentCheck.reasonCode}).`);
  }
  const eff = parentCheck.verified;
  if (eff.subjectPub !== params.delegator.pub) {
    throw new AgentCredError("scope_denied", "Delegator key does not match current warrant subject.");
  }
  if (!eff.canAttenuate && !params.allowInvalidForTest) {
    throw new AgentCredError("scope_denied", "Parent warrant forbids further attenuation.");
  }

  const nextWall = normalizeWallFloor(
    params.wallFloor ?? (eff.strictSpawn ? Math.min(7, eff.wallFloor + 1) : eff.wallFloor),
  );
  const nextScope = normalizeHttpWarrantScope({
    credential: eff.scope.credential,
    origin: eff.scope.origin,
    methods: params.methods ?? eff.scope.methods,
    pathPrefixes: params.pathPrefixes ?? eff.scope.pathPrefixes,
    queryNames: params.queryNames ?? eff.scope.queryNames,
    headerValues: params.headerValues ?? eff.scope.headerValues,
    allowPaymentSignature: params.allowPaymentSignature ?? eff.scope.allowPaymentSignature,
    allowPrivateNetwork: params.allowPrivateNetwork ?? eff.scope.allowPrivateNetwork,
    maxRequestBytes: params.maxRequestBytes ?? eff.scope.maxRequestBytes,
    maxResponseBytes: params.maxResponseBytes ?? eff.scope.maxResponseBytes,
    maxUses: params.maxUses ?? eff.scope.maxUses,
    expiresAt: params.expiresAt ?? eff.scope.expiresAt,
  });

  if (!params.allowInvalidForTest) {
    if (eff.strictSpawn && nextWall <= eff.wallFloor) {
      throw new AgentCredError("scope_denied", "Law of Spawning requires child wallFloor > parent wallFloor.");
    }
    if (!eff.strictSpawn && nextWall < eff.wallFloor) {
      throw new AgentCredError("scope_denied", "Child wallFloor cannot move inward.");
    }
    const narrow = isNarrowerOrEqualHttpScope(nextScope, eff.scope);
    if (!narrow.ok) {
      throw new AgentCredError("scope_denied", `Attenuation cannot widen scope (${narrow.reasonCode}).`);
    }
  }

  const prevSig =
    params.parentWarrant.attenuations.length > 0
      ? params.parentWarrant.attenuations[params.parentWarrant.attenuations.length - 1]!.sig
      : params.parentWarrant.rootSig;
  const prevSigSha256 = sha256Prefixed(Buffer.from(prevSig, "utf8"));

  const unsignedLink = {
    prevSigSha256,
    delegatorPub: params.delegator.pub,
    delegatePub: params.delegatePub,
    delegateLabel: (params.delegateLabel ?? "child").slice(0, 64),
    caveats: {
      wallFloor: nextWall,
      canAttenuate: params.canAttenuate ?? false,
      scope: nextScope,
      rightsSha256: params.rightsSha256 ?? eff.rightsSha256,
      addedVows: normalizeVows(params.addedVows ?? []),
    },
  };

  const sig = signDomain(DOMAIN_LINK, unsignedLink, params.delegator.priv);
  return {
    ...params.parentWarrant,
    attenuations: [...params.parentWarrant.attenuations, { ...unsignedLink, sig }],
  };
}

export function verifyHttpWarrant(
  warrant: unknown,
  options: {
    trustedIssuerPubs: readonly string[];
    now?: Date;
    expectedRightsSha256?: string;
    skipExpiry?: boolean;
  },
): VerifyNenWarrantResult {
  const fail = (reasonCode: string): VerifyNenWarrantResult => ({ ok: false, reasonCode });
  if (!warrant || typeof warrant !== "object" || Array.isArray(warrant)) {
    return fail("warrant_malformed");
  }
  const w = warrant as Partial<NenWarrant>;
  if (w.profile !== AGENTCRED_NEN_WARRANT_PROFILE) {
    return fail("warrant_profile_unsupported");
  }
  if (typeof w.warrantId !== "string" || !/^nw_[0-9a-f]{16,64}$/.test(w.warrantId)) {
    return fail("warrant_id_invalid");
  }
  if (!w.root || typeof w.root !== "object" || Array.isArray(w.root)) {
    return fail("warrant_root_missing");
  }
  const expectedRights = options.expectedRightsSha256 ?? NEN_WARRANT_RIGHTS_SHA256;
  if (!options.trustedIssuerPubs.includes(w.root.issuerPub)) {
    return fail("warrant_issuer_untrusted");
  }
  if (w.root.rightsSha256 !== expectedRights) {
    return fail("warrant_rights_mismatch");
  }

  let wallFloor: number;
  let scope: HttpWarrantScope;
  let vows: string[];
  let issuedMs: number;
  try {
    importPublicKey(w.root.issuerPub);
    importPublicKey(w.root.subjectPub);
    wallFloor = normalizeWallFloor(w.root.wallFloor);
    scope = normalizeHttpWarrantScope(w.root.scope);
    vows = normalizeVows(w.root.vows);
    issuedMs = Date.parse(w.root.issuedAt);
    if (!Number.isFinite(issuedMs)) return fail("warrant_issued_at_invalid");
  } catch {
    return fail("warrant_root_invalid");
  }

  if (Date.parse(scope.expiresAt) <= issuedMs) {
    return fail("warrant_time_window_invalid");
  }
  if (typeof w.rootSig !== "string" || !verifyDomain(DOMAIN_ROOT, { warrantId: w.warrantId, root: w.root }, w.rootSig, w.root.issuerPub)) {
    return fail("warrant_root_signature_invalid");
  }
  if (!Array.isArray(w.attenuations) || w.attenuations.length > MAX_WARRANT_ATTENUATION_DEPTH) {
    return fail("warrant_attenuations_invalid");
  }

  let currentSubjectPub = w.root.subjectPub;
  let currentSubjectLabel = String(w.root.subjectLabel ?? "agent").slice(0, 64);
  const strictSpawn = Boolean(w.root.strictSpawn);
  let canAttenuate = Boolean(w.root.canAttenuate);
  let prevSig = w.rootSig;

  for (let i = 0; i < w.attenuations.length; i += 1) {
    const link = w.attenuations[i];
    if (!link || typeof link !== "object" || Array.isArray(link)) {
      return fail("warrant_link_malformed");
    }
    const expectedPrevHash = sha256Prefixed(Buffer.from(prevSig, "utf8"));
    if (link.prevSigSha256 !== expectedPrevHash) {
      return fail("warrant_chain_hash_broken");
    }
    if (link.delegatorPub !== currentSubjectPub) {
      return fail("warrant_delegator_mismatch");
    }
    if (!canAttenuate) {
      return fail("warrant_attenuation_forbidden");
    }
    const { sig, ...unsigned } = link;
    if (!verifyDomain(DOMAIN_LINK, unsigned, sig, link.delegatorPub)) {
      return fail("warrant_link_signature_invalid");
    }
    if (!link.caveats || typeof link.caveats !== "object") {
      return fail("warrant_caveats_missing");
    }
    if (link.caveats.rightsSha256 !== expectedRights) {
      return fail("warrant_rights_waiver_forbidden");
    }

    let nextWall: number;
    let nextScope: HttpWarrantScope;
    let addedVows: string[];
    try {
      importPublicKey(link.delegatePub);
      nextWall = normalizeWallFloor(link.caveats.wallFloor);
      nextScope = normalizeHttpWarrantScope(link.caveats.scope);
      addedVows = normalizeVows(link.caveats.addedVows);
    } catch {
      return fail("warrant_caveat_invalid");
    }

    if (strictSpawn) {
      if (nextWall <= wallFloor) return fail("warrant_law_of_spawning_violation");
    } else if (nextWall < wallFloor) {
      return fail("warrant_wall_escalation");
    }

    const narrow = isNarrowerOrEqualHttpScope(nextScope, scope);
    if (!narrow.ok) return fail(narrow.reasonCode);

    wallFloor = nextWall;
    scope = nextScope;
    canAttenuate = Boolean(link.caveats.canAttenuate);
    vows = [...new Set([...vows, ...addedVows])].sort(binaryCompare);
    currentSubjectPub = link.delegatePub;
    currentSubjectLabel = String(link.delegateLabel ?? "child").slice(0, 64);
    prevSig = sig;
  }

  const nowMs = (options.now ?? new Date()).getTime();
  if (!options.skipExpiry) {
    if (nowMs < issuedMs - 5_000) return fail("warrant_not_yet_valid");
    if (nowMs >= Date.parse(scope.expiresAt)) return fail("warrant_expired");
  }

  return {
    ok: true,
    verified: {
      warrantId: w.warrantId,
      warrantSha256: warrantSha256(w as NenWarrant),
      depth: w.attenuations.length,
      issuerPub: w.root.issuerPub,
      subjectPub: currentSubjectPub,
      subjectLabel: currentSubjectLabel,
      wallFloor,
      strictSpawn,
      canAttenuate,
      scope,
      issuedAt: w.root.issuedAt,
      rightsSha256: expectedRights,
      vows,
    },
  };
}

/**
 * Verify a normalized HttpGrantRequest fits strictly inside a verified NenWarrant.
 */
export function httpGrantFitsWarrant(
  request: Readonly<HttpGrantRequest>,
  verified: Readonly<VerifiedNenWarrant>,
  now: Date = new Date(),
): { ok: true } | { ok: false; reasonCode: string } {
  const remainingSec = Math.floor((Date.parse(verified.scope.expiresAt) - now.getTime()) / 1000);
  if (remainingSec < 1) return { ok: false, reasonCode: "warrant_expired" };
  if (request.scope.ttlSeconds > remainingSec) {
    return { ok: false, reasonCode: "warrant_ttl_exceeded" };
  }

  const reqScope: HttpWarrantScope = normalizeHttpWarrantScope({
    credential: request.credential,
    origin: request.scope.origin,
    methods: request.scope.methods,
    pathPrefixes: request.scope.pathPrefixes,
    queryNames: request.scope.queryNames,
    headerValues: request.scope.headerValues,
    allowPaymentSignature: request.scope.allowPaymentSignature,
    allowPrivateNetwork: request.scope.allowPrivateNetwork,
    maxRequestBytes: request.scope.maxRequestBytes,
    maxResponseBytes: request.scope.maxResponseBytes,
    maxUses: request.scope.maxUses,
    expiresAt: new Date(now.getTime() + request.scope.ttlSeconds * 1000).toISOString(),
  });
  return isNarrowerOrEqualHttpScope(reqScope, verified.scope);
}

export function signWarrantPresentation(params: {
  warrant: NenWarrant;
  subjectPriv: string;
  sessionId: string;
  nonce: string;
}): WarrantPresentation {
  const presentationId = `np_${randomBytes(12).toString("hex")}`;
  const payload = {
    profile: AGENTCRED_NEN_WARRANT_PROFILE,
    presentationId,
    sessionId: params.sessionId,
    nonce: params.nonce,
    warrantSha256: warrantSha256(params.warrant),
  };
  const proofSig = signDomain(DOMAIN_PRESENT, payload, params.subjectPriv);
  return {
    profile: AGENTCRED_NEN_WARRANT_PROFILE,
    presentationId,
    warrant: params.warrant,
    proofSig,
  };
}

export function verifyWarrantPresentation(
  presentation: unknown,
  options: {
    trustedIssuerPubs: readonly string[];
    sessionId: string;
    nonce: string;
    now?: Date;
  },
): VerifyNenWarrantResult {
  if (!presentation || typeof presentation !== "object" || Array.isArray(presentation)) {
    return { ok: false, reasonCode: "warrant_presentation_malformed" };
  }
  const p = presentation as Partial<WarrantPresentation>;
  if (p.profile !== AGENTCRED_NEN_WARRANT_PROFILE) {
    return { ok: false, reasonCode: "warrant_profile_unsupported" };
  }
  if (typeof p.presentationId !== "string" || !/^np_[0-9a-f]{16,64}$/.test(p.presentationId)) {
    return { ok: false, reasonCode: "warrant_presentation_id_invalid" };
  }
  const wCheck = verifyHttpWarrant(p.warrant, {
    trustedIssuerPubs: options.trustedIssuerPubs,
    now: options.now,
  });
  if (!wCheck.ok) return wCheck;

  const payload = {
    profile: AGENTCRED_NEN_WARRANT_PROFILE,
    presentationId: p.presentationId,
    sessionId: options.sessionId,
    nonce: options.nonce,
    warrantSha256: wCheck.verified.warrantSha256,
  };
  if (
    typeof p.proofSig !== "string" ||
    !verifyDomain(DOMAIN_PRESENT, payload, p.proofSig, wCheck.verified.subjectPub)
  ) {
    return { ok: false, reasonCode: "warrant_proof_signature_invalid" };
  }
  return wCheck;
}

export type HttpGrantScopeWithWarrant = HttpGrantScope;
