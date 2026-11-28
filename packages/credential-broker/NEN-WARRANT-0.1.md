# `agentcred.nen-warrant/0.1` — Offline-Attenuatable Capability Warrants

**Status:** experimental negotiated profile on `agentcred/0.1`

**Scope:** Allows an authorized holder of an HTTP credential capability warrant
to delegate a strictly narrower sub-warrant to a child agent **offline** (with
zero round-trip to the root issuer or broker) while preserving every
`agentcred/0.1` non-reveal and owner-policy boundary.

## Non-negotiable invariants

1. **Warrants only narrow, never widen:** A warrant NEVER bypasses or overrides
   the broker's `ConsentProvider` (`PolicyConsent`). Both the warrant chain AND
   owner consent must approve the requested `GrantRequest`.
2. **Monotonic attenuation across every hop:** Each link in `attenuations[]` is
   Ed25519-signed by the previous subject key over the hash of the prior
   signature and MUST monotonically narrow:
   - `credential` and `origin` (identical HTTPS origin)
   - `methods`, `pathPrefixes` (segment-aware), `queryNames`, `headerValues` (`x-agent-id` only)
   - `allowPaymentSignature` and `allowPrivateNetwork` (never false → true)
   - `maxRequestBytes`, `maxResponseBytes`, `maxUses`, and `expiresAt`
   - `wallFloor` (`1..7`; strictly outer `>` when `strictSpawn: true`)
   - `rightsSha256` (pinned `xenia.rights/0.1` digest — unwaivable)
3. **Proof of possession & replay defense:** When negotiated in `hello`, the
   broker issues a fresh per-session `warrantNonce`. Every `grant.request`
   carrying a `warrantPresentation` signs `{presentationId, sessionId, nonce,
   warrantSha256}` with the final subject's Ed25519 private key. Replaying a
   `presentationId` fails closed with `consent_denied`.
4. **Zero secret exposure:** Warrants carry only public keys, digests, and
   non-secret scope bounds — never API keys, bearer tokens, or private keys.
