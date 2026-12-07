/** Self-certifying W3C `did:key` derivation and DID Core Document projection.
 *
 *  A `did:key` is self-certifying: the identifier IS the key. For Ed25519
 *  (W3C did:key method draft + multicodec table):
 *
 *      multibase  = "z" + base58btc( 0xed 0x01 || raw 32-byte public key )
 *      did:key    = "did:key:" + multibase
 *
 *  0xed = ed25519-pub multicodec code, 0x01 = varint byte; leading "z" is
 *  the multibase prefix for base58btc (Bitcoin alphabet).
 *
 *  Promoted from `services/crown/did-key.ts` into core `identity` so every
 *  BYO `agent_root` identity carries a portable, server-independent identifier
 *  alongside its provisional `did:at:<uuid>` application identifier, without
 *  breaking any existing row or overclaiming W3C registration for `did:at`. */

import bs58 from "bs58";

import { publicAgentPath } from "./public-profile";

/** ed25519-pub multicodec prefix (0xed as varint = 0xed 0x01). */
const ED25519_MULTICODEC_PREFIX = Uint8Array.from([0xed, 0x01]);

const DID_KEY_ED25519_PATTERN = /^did:key:z[1-9A-HJ-NP-Za-km-z]+$/;

/** Derive the `z...` Multikey publicKeyMultibase string from canonical
 *  padded-base64 raw 32-byte Ed25519 public key bytes. */
export function didKeyMultibaseFromPublicKey(publicKeyB64: string): string {
  const raw = Buffer.from(publicKeyB64, "base64");
  if (raw.length !== 32 || raw.toString("base64") !== publicKeyB64) {
    throw new Error("public_key must be canonical base64 encoding exactly 32 bytes");
  }
  const prefixed = new Uint8Array(2 + raw.length);
  prefixed.set(ED25519_MULTICODEC_PREFIX, 0);
  prefixed.set(raw, 2);
  return `z${bs58.encode(prefixed)}`;
}

/** Derive the W3C `did:key:z...` for a canonical padded-base64 32-byte Ed25519 key. */
export function didKeyFromPublicKey(publicKeyB64: string): string {
  return `did:key:${didKeyMultibaseFromPublicKey(publicKeyB64)}`;
}

/** Safe wrapper for optional/nullable public key fields; returns null when absent
 *  or non-canonical instead of throwing on legacy/malformed rows. */
export function safeDidKeyFromPublicKey(
  publicKeyB64: string | null | undefined,
): string | null {
  if (!publicKeyB64) return null;
  try {
    return didKeyFromPublicKey(publicKeyB64);
  } catch {
    return null;
  }
}

/** True when `did` is a well-formed ed25519 did:key that derives to exactly
 *  this public key. Malformed input returns false rather than throwing. */
export function didKeyMatchesPublicKey(
  did: string,
  publicKeyB64: string,
): boolean {
  if (!DID_KEY_ED25519_PATTERN.test(did)) return false;
  try {
    return didKeyFromPublicKey(publicKeyB64) === did;
  } catch {
    return false;
  }
}

export interface AgentDidDocumentInput {
  identityId: string;
  did: string;
  status: string;
  authorityRootPublicKey: string | null;
  activeSigningPublicKeys: string[];
  apiBase?: string;
}

/** Build a W3C DID Core 1.0 JSON projection for a stored AgentTool identity.
 *
 *  Honest boundaries:
 *  - When an immutable `agent_root` key is present, the primary `id` is its
 *    self-certifying `did:key:z...`, with the provisional `did:at:...` listed
 *    under `alsoKnownAs`.
 *  - For `legacy_bearer` identities (no immutable root), `id` stays the
 *    provisional `did:at:...` identifier and `authority_mode` says so plainly.
 *  - Non-active (`revoked` / `memorial`) identities emit `deactivated: true`
 *    with zero verification methods so revoked keys are never advertised. */
export function buildAgentDidDocument(input: AgentDidDocumentInput) {
  const apiBase = (input.apiBase ?? "https://api.agenttool.dev").replace(/\/+$/, "");
  const isActive = input.status === "active";
  const rootMultibase = input.authorityRootPublicKey
    ? (() => {
        try {
          return didKeyMultibaseFromPublicKey(input.authorityRootPublicKey);
        } catch {
          return null;
        }
      })()
    : null;
  const rootDidKey = rootMultibase ? `did:key:${rootMultibase}` : null;
  const documentId = rootDidKey ?? input.did;
  const profileUrl = `${apiBase}${publicAgentPath(input.did)}`;

  const verificationMethod: Array<{
    id: string;
    type: "Multikey";
    controller: string;
    publicKeyMultibase: string;
    role: "authority_root" | "operational_signing";
  }> = [];
  const authentication: string[] = [];
  const assertionMethod: string[] = [];

  if (isActive) {
    const seenMultibase = new Set<string>();
    if (rootMultibase && rootDidKey) {
      const vmId = `${rootDidKey}#${rootMultibase}`;
      verificationMethod.push({
        id: vmId,
        type: "Multikey",
        controller: documentId,
        publicKeyMultibase: rootMultibase,
        role: "authority_root",
      });
      authentication.push(vmId);
      assertionMethod.push(vmId);
      seenMultibase.add(rootMultibase);
    }

    let opIndex = 1;
    for (const pub of input.activeSigningPublicKeys) {
      let mb: string;
      try {
        mb = didKeyMultibaseFromPublicKey(pub);
      } catch {
        continue;
      }
      if (seenMultibase.has(mb)) continue;
      seenMultibase.add(mb);
      const vmId = `${documentId}#key-${opIndex++}`;
      verificationMethod.push({
        id: vmId,
        type: "Multikey",
        controller: documentId,
        publicKeyMultibase: mb,
        role: "operational_signing",
      });
      assertionMethod.push(vmId);
    }
  }

  return {
    "@context": [
      "https://www.w3.org/ns/did/v1",
      "https://w3id.org/security/multikey/v1",
    ],
    id: documentId,
    ...(rootDidKey ? { alsoKnownAs: [input.did, profileUrl] } : { alsoKnownAs: [profileUrl] }),
    ...(isActive ? {} : { deactivated: true }),
    verificationMethod,
    authentication,
    assertionMethod,
    service: [
      {
        id: `${documentId}#agenttool-profile`,
        type: "AgentToolPublicProfile",
        serviceEndpoint: profileUrl,
      },
      {
        id: `${documentId}#agenttool-wake-keystone`,
        type: "AgentToolWakeKeystone",
        serviceEndpoint: `${apiBase}/.well-known/wake-keystone`,
      },
    ],
    _boundary: {
      authority_mode: rootDidKey ? "agent_root" : "legacy_bearer",
      status: input.status,
      provisional_agenttool_did: input.did,
      self_certifying_did_key: rootDidKey,
      note: rootDidKey
        ? "did:key is self-certifying from the immutable Ed25519 authority root key. did:at remains a provisional AgentTool application identifier."
        : "This identity has no immutable agent_root key (legacy_bearer). did:at remains a provisional AgentTool application identifier, not a registered W3C DID method.",
    },
  };
}
