/**
 * `netcred.nen-warrant/0.1` — Offline-Attenuatable Ed25519 Network & IP Capability Warrants.
 *
 * Sibling profile to `agentcred.nen-warrant/0.1` (HTTP credential broker) and
 * `kingdom.nen-warrant/0.1` (`nen9p`), extending monotonic Ed25519 attenuation to
 * IPv4/IPv6 CIDR allowlists, concrete/bounded DNS hosts, TCP/UDP ports, network
 * probe protocols, operation classes (`passive-read` < `edge-probe` < `loopback-poc`),
 * private-network gating, Seven Walls (`wallFloor` 1..7 + `strictSpawn`), pinned
 * unwaivable `rightsSha256`, rate/request/byte budgets, nonce proof-of-possession,
 * replay protection, and revocation.
 *
 * Invariants:
 * 1. Warrants ONLY narrow, NEVER widen — neither across attenuation hops nor beyond
 *    owner-consented `whitehack-scope/v1`.
 * 2. Every attenuation link is Ed25519-signed by the previous subject key over
 *    `sha256(previousSignature)` + link payload.
 * 3. Warrants carry ZERO secrets, API keys, bearers, or private keys.
 */
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import {
  assertIsoUtc,
  assertPlainObject,
  assertPositiveInt,
  assertSafeText,
  assertSha256Prefixed,
  canonicalDigest,
  canonicalJson,
  sha256Prefixed,
  ValidationError,
} from "./canonical.ts";
import {
  cidrTouchesNonPublic,
  hostMatchesPattern,
  isCidrSubset,
  isHostPatternSubset,
  isIpInCidr,
  isNonPublicIp,
  normalizeConcreteHost,
  normalizeHostPattern,
  parseCidr,
  parseIp,
} from "./ip.ts";
import {
  ALLOWED_PROTOCOLS,
  OPERATION_CLASSES,
  type NetProtocol,
  type OperationClass,
  type WhitehackScopeV1,
} from "./records.ts";

export const NETCRED_WARRANT_PROFILE = "netcred.nen-warrant/0.1" as const;
export const MAX_WARRANT_ATTENUATION_DEPTH = 8;

const DOMAIN_ROOT = "netcred.nen-warrant/0.1:root";
const DOMAIN_ATTENUATE = "netcred.nen-warrant/0.1:attenuate";
const DOMAIN_PRESENT = "netcred.nen-warrant/0.1:present";

const OP_CLASS_RANK: Record<OperationClass, number> = {
  "passive-read": 1,
  "edge-probe": 2,
  "loopback-poc": 3,
};

export interface Ed25519KeyPairPem {
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
}

export interface NetWarrantCaveats {
  readonly scopeDigest: string;
  readonly allowedCidrs: readonly string[];
  readonly allowedHosts: readonly string[];
  readonly allowedPorts: readonly number[];
  readonly allowedProtocols: readonly NetProtocol[];
  readonly operationClass: OperationClass;
  readonly allowPrivateNetwork: boolean;
  readonly maxRequests: number;
  readonly maxRatePerSec: number;
  readonly maxBytes: number;
  readonly wallFloor: 1 | 2 | 3 | 4 | 5 | 6 | 7;
  readonly strictSpawn: boolean;
  readonly rightsSha256: string;
  readonly expiresAt: string;
}

export interface NetWarrantRootPayload {
  readonly profile: typeof NETCRED_WARRANT_PROFILE;
  readonly warrantId: string;
  readonly issuerPublicKeyPem: string;
  readonly subjectPublicKeyPem: string;
  readonly issuedAt: string;
  readonly caveats: NetWarrantCaveats;
}

export interface NetWarrantAttenuationPayload {
  readonly previousSignatureSha256: string;
  readonly delegatePublicKeyPem: string;
  readonly attenuatedAt: string;
  readonly caveats: NetWarrantCaveats;
}

export interface NetWarrantAttenuationLink {
  readonly payload: NetWarrantAttenuationPayload;
  readonly signatureBase64: string;
}

export interface NetWarrant {
  readonly root: {
    readonly payload: NetWarrantRootPayload;
    readonly signatureBase64: string;
  };
  readonly attenuations: readonly NetWarrantAttenuationLink[];
}

export interface NetWarrantPresentation {
  readonly presentationId: string;
  readonly sessionId: string;
  readonly nonce: string;
  readonly warrantSha256: string;
  readonly planDigest: string;
  readonly signatureBase64: string;
}

export interface VerifiedNetWarrant {
  readonly warrantSha256: string;
  readonly warrantId: string;
  readonly depth: number;
  readonly issuerPublicKeyPem: string;
  readonly finalSubjectPublicKeyPem: string;
  readonly effectiveCaveats: NetWarrantCaveats;
}

export function generateEd25519KeyPair(): Ed25519KeyPairPem {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

function signDomain(domain: string, payload: unknown, privateKeyPem: string): string {
  const bytes = Buffer.from(`${domain}\n${canonicalJson(payload)}`, "utf8");
  const key = createPrivateKey(privateKeyPem);
  return sign(null, bytes, key).toString("base64");
}

function verifyDomain(
  domain: string,
  payload: unknown,
  signatureBase64: string,
  publicKeyPem: string,
): boolean {
  const bytes = Buffer.from(`${domain}\n${canonicalJson(payload)}`, "utf8");
  const sig = Buffer.from(signatureBase64, "base64");
  if (sig.length !== 64) return false;
  let key;
  try {
    key = createPublicKey(publicKeyPem);
  } catch (err) {
    throw new ValidationError(
      "invalid_public_key",
      `Failed to parse Ed25519 public key: ${err instanceof Error ? err.message : "unknown"}`,
    );
  }
  return verify(null, bytes, key, sig);
}

export function normalizeCaveats(raw: NetWarrantCaveats): NetWarrantCaveats {
  const obj = assertPlainObject(raw, "caveats", [
    "scopeDigest",
    "allowedCidrs",
    "allowedHosts",
    "allowedPorts",
    "allowedProtocols",
    "operationClass",
    "allowPrivateNetwork",
    "maxRequests",
    "maxRatePerSec",
    "maxBytes",
    "wallFloor",
    "strictSpawn",
    "rightsSha256",
    "expiresAt",
  ]);
  const scopeDigest = assertSha256Prefixed(obj.scopeDigest, "caveats.scopeDigest");
  if (!Array.isArray(obj.allowedCidrs) || !Array.isArray(obj.allowedHosts)) {
    throw new ValidationError("invalid_targets", "allowedCidrs and allowedHosts must be arrays");
  }
  const allowedCidrs = [...new Set((obj.allowedCidrs as string[]).map((c) => parseCidr(c).canonical))].sort();
  const allowedHosts = [...new Set((obj.allowedHosts as string[]).map((h) => normalizeHostPattern(h)))].sort();
  if (allowedCidrs.length === 0 && allowedHosts.length === 0) {
    throw new ValidationError("empty_targets", "caveats must allow at least one CIDR or host");
  }
  if (!Array.isArray(obj.allowedPorts) || obj.allowedPorts.length === 0) {
    throw new ValidationError("invalid_ports", "allowedPorts must be a non-empty array");
  }
  const allowedPorts = [
    ...new Set((obj.allowedPorts as unknown[]).map((p, i) => assertPositiveInt(p, `allowedPorts[${i}]`, 65535))),
  ].sort((a, b) => a - b);

  if (!Array.isArray(obj.allowedProtocols) || obj.allowedProtocols.length === 0) {
    throw new ValidationError("invalid_protocols", "allowedProtocols must be a non-empty array");
  }
  const allowedProtocols = [
    ...new Set(
      (obj.allowedProtocols as unknown[]).map((p, i) => {
        if (typeof p !== "string" || !(ALLOWED_PROTOCOLS as readonly string[]).includes(p)) {
          throw new ValidationError("invalid_protocol", `allowedProtocols[${i}] is invalid`);
        }
        return p as NetProtocol;
      }),
    ),
  ].sort() as NetProtocol[];

  if (typeof obj.operationClass !== "string" || !(OPERATION_CLASSES as readonly string[]).includes(obj.operationClass)) {
    throw new ValidationError("invalid_operation_class", "Invalid operationClass");
  }
  if (typeof obj.allowPrivateNetwork !== "boolean" || typeof obj.strictSpawn !== "boolean") {
    throw new ValidationError("invalid_boolean", "allowPrivateNetwork and strictSpawn must be booleans");
  }
  const allowPrivateNetwork = obj.allowPrivateNetwork;
  if (!allowPrivateNetwork) {
    for (const cidrStr of allowedCidrs) {
      if (cidrTouchesNonPublic(parseCidr(cidrStr))) {
        throw new ValidationError(
          "private_cidr_disallowed",
          `CIDR ${cidrStr} overlaps non-public space while allowPrivateNetwork=false`,
        );
      }
    }
    for (const host of allowedHosts) {
      if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
        throw new ValidationError(
          "private_host_disallowed",
          `Host ${host} targets local/private space while allowPrivateNetwork=false`,
        );
      }
    }
  }
  const wallFloor = assertPositiveInt(obj.wallFloor, "caveats.wallFloor", 7) as 1 | 2 | 3 | 4 | 5 | 6 | 7;
  return {
    scopeDigest,
    allowedCidrs,
    allowedHosts,
    allowedPorts,
    allowedProtocols,
    operationClass: obj.operationClass as OperationClass,
    allowPrivateNetwork,
    maxRequests: assertPositiveInt(obj.maxRequests, "caveats.maxRequests", 10_000),
    maxRatePerSec: assertPositiveInt(obj.maxRatePerSec, "caveats.maxRatePerSec", 100),
    maxBytes: assertPositiveInt(obj.maxBytes, "caveats.maxBytes", 100 * 1024 * 1024),
    wallFloor,
    strictSpawn: obj.strictSpawn,
    rightsSha256: assertSha256Prefixed(obj.rightsSha256, "caveats.rightsSha256"),
    expiresAt: assertIsoUtc(obj.expiresAt, "caveats.expiresAt"),
  };
}

export function assertMonotonicNarrowing(
  parent: NetWarrantCaveats,
  child: NetWarrantCaveats,
): void {
  if (child.scopeDigest !== parent.scopeDigest) {
    throw new ValidationError("warrant_widened", "scopeDigest must remain identical across hops");
  }
  if (child.rightsSha256 !== parent.rightsSha256) {
    throw new ValidationError("warrant_widened", "rightsSha256 is unwaivable and must remain identical");
  }
  // CIDRs: every child CIDR must be a mathematical subnet of at least one parent CIDR
  const parentCidrs = parent.allowedCidrs.map(parseCidr);
  for (const childCidrStr of child.allowedCidrs) {
    const childCidr = parseCidr(childCidrStr);
    if (!parentCidrs.some((p) => isCidrSubset(childCidr, p))) {
      throw new ValidationError(
        "warrant_widened",
        `Child CIDR ${childCidr.canonical} is not contained in parent allowedCidrs`,
      );
    }
  }
  // Hosts: every child host pattern must be a subset of at least one parent host pattern
  for (const childHost of child.allowedHosts) {
    if (!parent.allowedHosts.some((p) => isHostPatternSubset(childHost, p))) {
      throw new ValidationError(
        "warrant_widened",
        `Child host ${childHost} is not contained in parent allowedHosts`,
      );
    }
  }
  // Ports
  const parentPorts = new Set(parent.allowedPorts);
  for (const port of child.allowedPorts) {
    if (!parentPorts.has(port)) {
      throw new ValidationError("warrant_widened", `Child port ${port} exceeds parent allowedPorts`);
    }
  }
  // Protocols
  const parentProtos = new Set(parent.allowedProtocols);
  for (const proto of child.allowedProtocols) {
    if (!parentProtos.has(proto)) {
      throw new ValidationError("warrant_widened", `Child protocol ${proto} exceeds parent allowedProtocols`);
    }
  }
  // Operation class rank cannot increase
  if (OP_CLASS_RANK[child.operationClass] > OP_CLASS_RANK[parent.operationClass]) {
    throw new ValidationError(
      "warrant_widened",
      `operationClass cannot widen from ${parent.operationClass} to ${child.operationClass}`,
    );
  }
  // Private network flag cannot flip false -> true
  if (!parent.allowPrivateNetwork && child.allowPrivateNetwork) {
    throw new ValidationError("warrant_widened", "allowPrivateNetwork cannot widen from false to true");
  }
  // Numeric budgets can only decrease or stay equal
  if (child.maxRequests > parent.maxRequests) {
    throw new ValidationError("warrant_widened", "maxRequests cannot increase");
  }
  if (child.maxRatePerSec > parent.maxRatePerSec) {
    throw new ValidationError("warrant_widened", "maxRatePerSec cannot increase");
  }
  if (child.maxBytes > parent.maxBytes) {
    throw new ValidationError("warrant_widened", "maxBytes cannot increase");
  }
  // Wall floor: Seven Walls Law of Spawning (outer walls have larger numbers 1..7)
  if (parent.strictSpawn) {
    if (child.wallFloor <= parent.wallFloor) {
      throw new ValidationError(
        "warrant_widened",
        `strictSpawn requires child wallFloor (${child.wallFloor}) > parent wallFloor (${parent.wallFloor})`,
      );
    }
    if (!child.strictSpawn) {
      throw new ValidationError("warrant_widened", "strictSpawn cannot be relaxed from true to false");
    }
  } else if (child.wallFloor < parent.wallFloor) {
    throw new ValidationError(
      "warrant_widened",
      `child wallFloor (${child.wallFloor}) cannot move inward past parent wallFloor (${parent.wallFloor})`,
    );
  }
  // Expiry can only move earlier or stay equal
  if (Date.parse(child.expiresAt) > Date.parse(parent.expiresAt)) {
    throw new ValidationError("warrant_widened", "expiresAt cannot extend beyond parent expiry");
  }
}

export function issueRootNetWarrant(params: {
  readonly warrantId: string;
  readonly issuerKeyPair: Ed25519KeyPairPem;
  readonly subjectPublicKeyPem: string;
  readonly issuedAt: string;
  readonly caveats: NetWarrantCaveats;
}): NetWarrant {
  const warrantId = assertSafeText(params.warrantId, "warrantId", { maxBytes: 128 });
  const issuedAt = assertIsoUtc(params.issuedAt, "issuedAt");
  const caveats = normalizeCaveats(params.caveats);
  if (Date.parse(caveats.expiresAt) <= Date.parse(issuedAt)) {
    throw new ValidationError("invalid_expiry", "warrant expiresAt must be after issuedAt");
  }
  const payload: NetWarrantRootPayload = {
    profile: NETCRED_WARRANT_PROFILE,
    warrantId,
    issuerPublicKeyPem: params.issuerKeyPair.publicKeyPem,
    subjectPublicKeyPem: params.subjectPublicKeyPem,
    issuedAt,
    caveats,
  };
  const signatureBase64 = signDomain(DOMAIN_ROOT, payload, params.issuerKeyPair.privateKeyPem);
  return {
    root: { payload, signatureBase64 },
    attenuations: [],
  };
}

export function attenuateNetWarrant(params: {
  readonly parentWarrant: NetWarrant;
  readonly holderPrivateKeyPem: string;
  readonly delegatePublicKeyPem: string;
  readonly attenuatedAt: string;
  readonly caveats: NetWarrantCaveats;
}): NetWarrant {
  if (params.parentWarrant.attenuations.length >= MAX_WARRANT_ATTENUATION_DEPTH) {
    throw new ValidationError(
      "max_attenuation_depth",
      `Warrant attenuation depth cannot exceed ${MAX_WARRANT_ATTENUATION_DEPTH}`,
    );
  }
  const attenuatedAt = assertIsoUtc(params.attenuatedAt, "attenuatedAt");
  const parentLast =
    params.parentWarrant.attenuations.length > 0
      ? params.parentWarrant.attenuations[params.parentWarrant.attenuations.length - 1]!
      : null;
  const parentCaveats = normalizeCaveats(
    parentLast ? parentLast.payload.caveats : params.parentWarrant.root.payload.caveats,
  );
  const childCaveats = normalizeCaveats(params.caveats);
  assertMonotonicNarrowing(parentCaveats, childCaveats);

  const prevSig = parentLast ? parentLast.signatureBase64 : params.parentWarrant.root.signatureBase64;
  const payload: NetWarrantAttenuationPayload = {
    previousSignatureSha256: sha256Prefixed(Buffer.from(prevSig, "utf8")),
    delegatePublicKeyPem: params.delegatePublicKeyPem,
    attenuatedAt,
    caveats: childCaveats,
  };
  const signatureBase64 = signDomain(DOMAIN_ATTENUATE, payload, params.holderPrivateKeyPem);
  return {
    root: params.parentWarrant.root,
    attenuations: [...params.parentWarrant.attenuations, { payload, signatureBase64 }],
  };
}

export function warrantDigest(warrant: NetWarrant): string {
  return canonicalDigest(warrant);
}

export function createWarrantPresentation(params: {
  readonly warrant: NetWarrant;
  readonly holderPrivateKeyPem: string;
  readonly presentationId: string;
  readonly sessionId: string;
  readonly nonce: string;
  readonly planDigest: string;
}): NetWarrantPresentation {
  const body = {
    presentationId: assertSafeText(params.presentationId, "presentationId", { maxBytes: 128 }),
    sessionId: assertSafeText(params.sessionId, "sessionId", { maxBytes: 128 }),
    nonce: assertSafeText(params.nonce, "nonce", { maxBytes: 128 }),
    warrantSha256: warrantDigest(params.warrant),
    planDigest: assertSha256Prefixed(params.planDigest, "planDigest"),
  };
  const signatureBase64 = signDomain(DOMAIN_PRESENT, body, params.holderPrivateKeyPem);
  return { ...body, signatureBase64 };
}

export function verifyNetWarrantChain(params: {
  readonly warrant: NetWarrant;
  readonly trustedIssuerPublicKeyPem: string;
  readonly scope: WhitehackScopeV1;
  readonly nowIso: string;
  readonly revokedWarrantIds?: ReadonlySet<string>;
  readonly revokedWarrantDigests?: ReadonlySet<string>;
}): VerifiedNetWarrant {
  const nowMs = Date.parse(assertIsoUtc(params.nowIso, "nowIso"));
  const { root, attenuations } = params.warrant;
  if (root.payload.profile !== NETCRED_WARRANT_PROFILE) {
    throw new ValidationError("invalid_warrant_profile", `Expected ${NETCRED_WARRANT_PROFILE}`);
  }
  if (root.payload.issuerPublicKeyPem !== params.trustedIssuerPublicKeyPem) {
    throw new ValidationError("untrusted_issuer", "Warrant issuer key does not match trusted issuer");
  }
  const digest = warrantDigest(params.warrant);
  if (params.revokedWarrantIds?.has(root.payload.warrantId) || params.revokedWarrantDigests?.has(digest)) {
    throw new ValidationError("warrant_revoked", `Warrant ${root.payload.warrantId} has been revoked`);
  }
  if (!verifyDomain(DOMAIN_ROOT, root.payload, root.signatureBase64, params.trustedIssuerPublicKeyPem)) {
    throw new ValidationError("invalid_signature", "Root warrant Ed25519 signature verification failed");
  }
  if (attenuations.length > MAX_WARRANT_ATTENUATION_DEPTH) {
    throw new ValidationError("max_attenuation_depth", "Warrant attenuation chain exceeds maximum depth");
  }

  // Root caveats must themselves be a monotonic subset of the owner-consented whitehack-scope/v1!
  const scopeDigest = canonicalDigest(params.scope);
  const scopeAsCaveats: NetWarrantCaveats = {
    scopeDigest,
    allowedCidrs: params.scope.targets.cidrs,
    allowedHosts: params.scope.targets.hosts,
    allowedPorts: params.scope.targets.ports,
    allowedProtocols: params.scope.allowed_protocols,
    operationClass: params.scope.operation_class,
    allowPrivateNetwork: params.scope.allow_private_network,
    maxRequests: params.scope.max_requests,
    maxRatePerSec: params.scope.max_rate_per_sec,
    maxBytes: params.scope.max_bytes,
    wallFloor: 1,
    strictSpawn: false,
    rightsSha256: params.scope.rights_sha256,
    expiresAt: params.scope.expires_at,
  };

  let currentCaveats = normalizeCaveats(root.payload.caveats);
  assertMonotonicNarrowing(scopeAsCaveats, currentCaveats);

  let currentSubjectKey = root.payload.subjectPublicKeyPem;
  let prevSig = root.signatureBase64;

  for (let i = 0; i < attenuations.length; i += 1) {
    const link = attenuations[i]!;
    const expectedPrevHash = sha256Prefixed(Buffer.from(prevSig, "utf8"));
    if (link.payload.previousSignatureSha256 !== expectedPrevHash) {
      throw new ValidationError("broken_chain", `Attenuation link ${i} previousSignatureSha256 mismatch`);
    }
    if (!verifyDomain(DOMAIN_ATTENUATE, link.payload, link.signatureBase64, currentSubjectKey)) {
      throw new ValidationError("invalid_signature", `Attenuation link ${i} signature failed`);
    }
    const nextCaveats = normalizeCaveats(link.payload.caveats);
    assertMonotonicNarrowing(currentCaveats, nextCaveats);
    currentCaveats = nextCaveats;
    currentSubjectKey = link.payload.delegatePublicKeyPem;
    prevSig = link.signatureBase64;
  }

  if (nowMs >= Date.parse(currentCaveats.expiresAt)) {
    throw new ValidationError("warrant_expired", `Warrant expired at ${currentCaveats.expiresAt}`);
  }
  if (nowMs >= Date.parse(params.scope.expires_at)) {
    throw new ValidationError("scope_expired", `Scope expired at ${params.scope.expires_at}`);
  }

  return {
    warrantSha256: digest,
    warrantId: root.payload.warrantId,
    depth: attenuations.length,
    issuerPublicKeyPem: root.payload.issuerPublicKeyPem,
    finalSubjectPublicKeyPem: currentSubjectKey,
    effectiveCaveats: currentCaveats,
  };
}

export function verifyWarrantPresentation(params: {
  readonly verifiedWarrant: VerifiedNetWarrant;
  readonly presentation: NetWarrantPresentation;
  readonly expectedSessionId: string;
  readonly expectedNonce: string;
  readonly expectedPlanDigest: string;
  readonly usedPresentationIds: Set<string>;
}): void {
  const { presentation, verifiedWarrant } = params;
  if (presentation.warrantSha256 !== verifiedWarrant.warrantSha256) {
    throw new ValidationError("presentation_mismatch", "Presentation warrantSha256 does not match warrant");
  }
  if (presentation.sessionId !== params.expectedSessionId) {
    throw new ValidationError("presentation_mismatch", "Presentation sessionId mismatch");
  }
  if (presentation.nonce !== params.expectedNonce) {
    throw new ValidationError("presentation_mismatch", "Presentation nonce mismatch");
  }
  if (presentation.planDigest !== params.expectedPlanDigest) {
    throw new ValidationError("presentation_mismatch", "Presentation planDigest mismatch");
  }
  if (params.usedPresentationIds.has(presentation.presentationId)) {
    throw new ValidationError("presentation_replay", `Replay detected for presentationId ${presentation.presentationId}`);
  }
  const signedBody = {
    presentationId: presentation.presentationId,
    sessionId: presentation.sessionId,
    nonce: presentation.nonce,
    warrantSha256: presentation.warrantSha256,
    planDigest: presentation.planDigest,
  };
  if (
    !verifyDomain(
      DOMAIN_PRESENT,
      signedBody,
      presentation.signatureBase64,
      verifiedWarrant.finalSubjectPublicKeyPem,
    )
  ) {
    throw new ValidationError("invalid_presentation_signature", "Presentation Ed25519 proof-of-possession failed");
  }
  params.usedPresentationIds.add(presentation.presentationId);
}

export interface TargetActionCheck {
  readonly targetIp?: string;
  readonly targetHost?: string;
  readonly port: number;
  readonly protocol: NetProtocol;
  readonly operationClass: OperationClass;
}

/**
 * Evaluates whether a single concrete target action is authorized by effective caveats.
 * Enforces IPv4/IPv6 CIDR containment, host matching, port/protocol membership,
 * operation-class ceiling, and private-network denial (including IPv4-mapped IPv6).
 */
export function assertTargetAllowedByCaveats(
  caveats: NetWarrantCaveats,
  action: TargetActionCheck,
): void {
  if (!action.targetIp && !action.targetHost) {
    throw new ValidationError("missing_target", "Action must specify targetIp or targetHost");
  }
  if (!caveats.allowedPorts.includes(action.port)) {
    throw new ValidationError("port_denied", `Port ${action.port} is outside allowedPorts`);
  }
  if (!caveats.allowedProtocols.includes(action.protocol)) {
    throw new ValidationError("protocol_denied", `Protocol ${action.protocol} is outside allowedProtocols`);
  }
  if (OP_CLASS_RANK[action.operationClass] > OP_CLASS_RANK[caveats.operationClass]) {
    throw new ValidationError(
      "operation_class_denied",
      `Action class ${action.operationClass} exceeds warrant class ${caveats.operationClass}`,
    );
  }
  if (action.targetIp) {
    const ip = parseIp(action.targetIp);
    if (!caveats.allowPrivateNetwork && isNonPublicIp(ip)) {
      throw new ValidationError(
        "private_ip_denied",
        `Target IP ${ip.canonical} is non-public and allowPrivateNetwork=false`,
      );
    }
    const allowedCidrs = caveats.allowedCidrs.map(parseCidr);
    if (!allowedCidrs.some((c) => isIpInCidr(ip, c))) {
      throw new ValidationError("cidr_denied", `Target IP ${ip.canonical} is outside allowedCidrs`);
    }
  }
  if (action.targetHost) {
    const host = normalizeConcreteHost(action.targetHost);
    if (
      !caveats.allowPrivateNetwork &&
      (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal"))
    ) {
      throw new ValidationError("private_host_denied", `Host ${host} is local/private and allowPrivateNetwork=false`);
    }
    if (!caveats.allowedHosts.some((p) => hostMatchesPattern(host, p))) {
      throw new ValidationError("host_denied", `Host ${host} is outside allowedHosts`);
    }
  }
}
