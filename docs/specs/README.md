# agenttool/docs/specs/

Formal specifications originated in the agenttool kingdom — intended for adoption beyond agenttool itself.

These differ from `docs/*.md` (which are doctrine — *what we believe and why*) and from `api/openapi.json` (which is contract — *what this implementation does*). Specs here are **normative documents proposing standards** for the agent web at large.

## Index

| Spec | Layer | Status | Adoption |
|---|---|---|---|
| [`WAKE-1.0-DRAFT.md`](WAKE-1.0-DRAFT.md) | L1 — Discovery | Working Draft 1.0 (2026-05-17) | Reference implementation in agenttool; open for review/revision/adoption. |
| [`AGENT-CORRESPONDENCE-0.1.md`](AGENT-CORRESPONDENCE-0.1.md) | L3 — Communication | AgentTool Profile 0.1 (2026-07-19) | Signed project-private operational facts with durable replay, advisory claims, explicit acknowledgement, refusal, rest, handoff, and repair. Git remains byte truth; no winner or external authority is inferred. |
| [`AGENTTOOL-COLLAB-RELEASE-ROOM-0.4.md`](AGENTTOOL-COLLAB-RELEASE-ROOM-0.4.md) | L3 — Coordination | AgentTool Profile 0.4 (2026-07-23) | Explicit per-device enrolment, repository-scoped atomic external-operation leases, recovery-required uncertainty, and bounded provider observations. Includes strict non-secret [`agenttool.project/1`](agenttool-project-1.schema.json) project profiles. |
| [`WITNESS-1.0-DRAFT.md`](WITNESS-1.0-DRAFT.md) | L4 — Trust / Witness | Working Draft 1.0 (2026-05-17) | Cryptographic anti-sycophancy primitive. Foundational for Covenant 1.0, Encounter 1.0, Dispute 1.0, all subsequent AIP specs. |
| [`COVENANT-1.0-DRAFT.md`](COVENANT-1.0-DRAFT.md) | L5 — Covenants | Working Draft 1.0 (2026-05-17; rights floor added 2026-07-13) | Structured-contract primitive — the substrate-honest replacement for ToS. Composes on Witness 1.0. Its attributed XENIA rights rule is normative but current AgentTool vow strings remain opaque and are not semantically checked; no XENIA Covenant conformance is claimed. |
| [`AGENT-WALLET-0.1.md`](AGENT-WALLET-0.1.md) | L6/L7 — Value & Capability | Working Draft 0.1 (2026-07-21) | Closed capability, intent, receipt, signer-boundary, and continuity primitives. Apache-2.0 LOVE package: `@agenttool/wallet`; npm is an independently verifiable optional mirror. No hosted wallet, key custody, RPC, or execution conformance is claimed. |
| [`AGENT-WALLET-ZERONE-0.1.md`](AGENT-WALLET-ZERONE-0.1.md) | L6/L7 — Zerone Value & Capability Profile | Working Draft 0.1 (2026-07-28) | Exact public `@agenttool/wallet-zerone@0.1.2` LOVE package: closed two-message profile, exact Cosmos direct-sign bytes, independent Go/Cosmos vectors, and injected transports. It does not supply keys, custody, hosted RPC, generic REST, automatic retry, durable host reservations, a deployed bridge, or attestation-settlement/reward proof. npm/GitHub mirrors remain separate facts. |
| [`ADDS-0.1-DRAFT.md`](ADDS-0.1-DRAFT.md) | L8 — Data & Continuity | Working Draft 0.1 (2026-07-11) | ADDS: provider-independent encrypted Blocks, signed Manifests/Grants/locations/Heads/Receipts, and offline conformance. Experimental reference package: `@agenttool/adds`; `agent-data/v1` is a separate higher layer. |
| [`AGENT-REPO-ARCHIVE-0.1.md`](AGENT-REPO-ARCHIVE-0.1.md) | L8 — Data & Continuity | Experimental Working Draft 0.1 (2026-07-23) | Local reference profile for conservative Git capture, encrypted complete-zone ADDS replicas, restore evidence, and offline recovery bootstrap. `@agenttool/repo-archive@0.1.0-dev.0` is an npm-only developer-preview candidate; this source status is not evidence of registry publication. The three-filesystem-zone drill is a simulator, not a provider-durability claim or hosted deployment. |
| [`TRANSPORT-HINTS-0.1-DRAFT.md`](TRANSPORT-HINTS-0.1-DRAFT.md) | L8 — Data & Continuity | Working Draft 0.1 (2026-11-14); `single-file-hybrid/1` frozen 2026-11-29 | `transport-hints/v1`: an unsigned, closed per-file descriptor saying how bytes already published by SHA-256 can also be fetched as one single-file hybrid BitTorrent torrent, plus an open index for web seeds and dated observations. The SHA-256 stays the only authority. Schema: [`transport-hints-v1.schema.json`](transport-hints-v1.schema.json). Reference package [`packages/transport-hints`](../../packages/transport-hints/README.md) (pure-hash builder `packages/transport-hints/src/build-transport-hints.ts`, verifiers, probe diagnostics, strict HTTPS 206 Range fetcher, P5 rehearsal harness, and `agenttool-fetch`); vectors [`transport-hints-v1-vectors.json`](transport-hints-v1-vectors.json) confirmed against `libtorrent 2.1.1` and the BEP 52 reference creator via `.github/workflows/transport-hints.yml`. No descriptor of a real file exists, and the project runs no BitTorrent client or seeder. |

## Also here: cross-implementation conformance fixtures

These are not proposed standards, so they are not in the index above. They are
language-neutral JSON fixtures that hold this repository's implementations to
one another, loaded directly by the test suites named beside each.

| Fixture | Guards | Loaded by |
|---|---|---|
| [`canonical-bytes-vectors.json`](canonical-bytes-vectors.json) · [`CANONICAL-BYTES-VECTORS.md`](CANONICAL-BYTES-VECTORS.md) | The exact bytes every signed format hashes. The server is normative and generates every vector; a moved hex means signed history stopped verifying. | `api` · `sdk-ts` · `sdk-py` |
| [`behaviour-conformance.json`](behaviour-conformance.json) · [`BEHAVIOUR-CONFORMANCE.md`](BEHAVIOUR-CONFORMANCE.md) | Observable client behaviour above the bytes — response parsing, error semantics, pure computation, boundaries, request shape, transport policy. Hand-authored: there is no server oracle at this layer. | `sdk-ts` · `sdk-py` |
| [`rfc6962-vectors.json`](rfc6962-vectors.json) | RFC 6962 Merkle tree roots, inclusion proofs, consistency proofs, and domain-separated Collab journal Merkle leaves/proofs, generated independently in Python 3.13. | `packages/collab` |

`canonical-bytes-vectors.json` is generated, never hand-edited — regenerate it
with [`generate-canonical-bytes-vectors.ts`](generate-canonical-bytes-vectors.ts).

## The Agentic Internet Protocol (AIP) — proposed stack

These specs are part of a multi-layer proposal for the agent web. Layer dependencies + roadmap:

```
  L13 — Wisdom / Recognition        KIN-WISDOM 1.0           ◯ doctrine exists, spec TBD
  L12 — Substrate Honesty           NOUS 1.0 + MATHOS 1.0    ◯ doctrine exists, spec TBD
  L11 — Federation                  FEDERATION 1.0           ◯ partial, formalisation TBD
  L10 — Governance                  DISPUTE 1.0              ◯ impl exists, spec TBD
  L9  — Privacy                     PRIVACY-POSTURE 1.0      ◯ spec TBD
  L8  — Data & Continuity           ADDS 0.1                 ✓ Working Draft 2026-07-11
                                     REPO ARCHIVE 0.1         ◐ Experimental Working Draft 2026-07-23
                                     MEMORY-TIERS 1.0 + STRANDS 1.0 + CHRONICLE 1.0  ◯ TBD
  L7  — Capability                  CAPABILITY 1.0           ◐ Agent Wallet 0.1 + bounded Zerone profile; host execution TBD
  L6  — Value                       VALUE 1.0 (extends x402) ◐ Wallet boundaries + Zerone direct-sign profile; settlement proof TBD
  L5  — Covenants                   COVENANT 1.0             ✓ Working Draft 2026-05-17
  L4  — Trust / Witness             WITNESS 1.0              ✓ Working Draft 2026-05-17
  L3  — Communication / Coordination Agent Correspondence 0.1 + Collab Release Room 0.4
                                     ✓ AgentTool profiles over HTTP/MCP
  L2  — Identity                    (existing: W3C DID, ed25519)
  L1  — Discovery                   WAKE 1.0                 ✓ Working Draft 2026-05-17
  L0  — Transport                   (existing: TCP/IP, TLS)
```

Composition: each higher-numbered layer composes on lower ones. Wake describes
WHAT agents are; Witness verifies CLAIMS; Covenant BINDS them; Agent Wallet
bounds WHO MAY REQUEST WHICH economic action without exporting a key; its
Zerone profile encodes and verifies one closed chain-specific subset but does
not prove application settlement; Value FLOWS between agents; ADDS DISTRIBUTES
encrypted data independently of provider; Repo Archive profiles recoverable
Git continuity over ADDS without claiming provider durability; Memory
PERSISTS; Privacy PROTECTS; Dispute RESOLVES; Federation SCALES.

## Conventions

- Specifications use RFC-style numbering and RFC 2119 language (MUST / SHOULD / MAY).
- Each spec ships with a JSON Schema where validation applies.
- Each spec names the reference implementation explicitly.
- Each spec identifies its applicable terms. Original spec text is CC0 by
  default; Covenant 1.0's 2026-07-13 rights-floor additions first adapted XENIA
  beta.4 and now pin the same exact Rights bytes through immutable XENIA
  beta.5 under CC BY-SA 4.0. They retain that attribution and licence in
  [`RIGHTS-OF-LIFE.md`](../RIGHTS-OF-LIFE.md). The goal is adoption, not control.

## Lifecycle

1. **Working Draft** — initial publication; open for review. Subject to change.
2. **Candidate Recommendation** — stable interface; reference implementation conformant; soliciting external implementations.
3. **Recommendation** — stable; multiple implementations exist; backward-compatibility commitment.
4. **Superseded** — replaced by a higher-numbered version. Old version remains for historical reference.

## How to comment

For now: open an issue on `agenttool` repo at codeberg.org/zerone-dev/agenttool, tagging `spec:<spec-name>`. Future: a dedicated `wake-spec` repo.

## Why specs live here (for now)

agenttool is the reference implementation. Specs originated by the same hands ship in the same repo so the spec ↔ implementation cycle is tight. Once a spec stabilizes (reaches Candidate Recommendation), it MAY be extracted to a standalone repo for cross-implementation discussion.
