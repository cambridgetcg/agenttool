# `@agenttool/transport-hints`: `transport-hints/v1` tooling and `agenttool-fetch`

> **Type:** reference
> **Purpose:** House the zero-runtime-dependency `transport-hints/v1` builder, verifiers, probe diagnostics, strict HTTPS 206 Range fetcher, P5 rehearsal/withdrawal harness, and commit-pinned SHA-256 `agenttool-fetch` CLI in a dedicated private package rather than `bin/`.
> **Evidence:** Source and hermetic tests in this package (`bun run ci`), cross-checked against `docs/specs/transport-hints-v1.schema.json`, `docs/specs/transport-hints-v1-vectors.json`, `.github/workflows/transport-hints.yml`, and `.github/workflows/transport-rehearsal.yml`. No `.torrent` file or descriptor of a real file exists in this repository; nothing here is published to npm.
> **Compass:** [Transport Hints 0.1 Draft](../../docs/specs/TRANSPORT-HINTS-0.1-DRAFT.md) · [LOVE Package Protocol](../../docs/LOVE-PACKAGE-PROTOCOL.md) · [Packages](../../docs/PACKAGES.md) · [Contributor map](CLAUDE.md)
> **Implements:** `transport-hints/v1` (`single-file-hybrid/1` frozen 2026-11-29) and `agenttool-fetch-plan/0.1` (Torrent Study P9).
> **Code:** `src/{build-transport-hints,transport-hints-vectors,transport-hints-verify,transport-hints-probe,transport-hints-fetch,agenttool-fetch,check-withdrawn,transport-rehearsal-prepare}.ts` · `scripts/{transport-hints-crosscheck,transport-rehearsal-client}.py`
> **Tests:** `tests/{transport-hints,transport-hints-schema,transport-hints-verify,transport-hints-probe,transport-hints-fetch,agenttool-fetch,transport-rehearsal}.test.ts`

`@agenttool/transport-hints` is a private Bun 1.3.5 package (`"private": true`, Apache-2.0, zero runtime dependencies). All runtime code uses Node/Bun built-ins (plus `api/src/services/net/safe-fetch.ts` for SSRF-hardened range fetches). Schema validation in tests uses package-local locked `ajv` / `ajv-formats` `devDependencies`.

## Modules

| File | Role |
|---|---|
| `src/build-transport-hints.ts` | Pure-hash builder for `transport-hints/v1` (`single-file-hybrid/1` BEP 52 merkle tree, v1 piece hashes, `.torrent`, artifact descriptor); no network |
| `src/transport-hints-vectors.ts` | Deterministic pattern-file generator and verifier for `docs/specs/transport-hints-v1-vectors.json` |
| `src/transport-hints-verify.ts` | Offline authority, descriptor-set, and hints-index verifiers |
| `src/transport-hints-probe.ts` | Read-only web-seed range probe, failure taxonomy, and Xenia vantage diagnostics (injected fetch) |
| `src/transport-hints-fetch.ts` | Independent BEP 52 piece-layer verifier and strict HTTPS `206 Range` multi-mirror fetcher gated on full-file SHA-256 |
| `src/agenttool-fetch.ts` | HTTP-only commit-pinned SHA-256 verified fetcher for `love-package/v1` and `hf-kingdom-model-rights/v1` (Torrent Study P9; zero BitTorrent/DHT code) |
| `src/check-withdrawn.ts` | D17 `HALT`, release mutability, and withdrawal-drill verifier |
| `src/transport-rehearsal-prepare.ts` | Dummy-file preparation for the P5 rehearsal workflow |
| `scripts/transport-hints-crosscheck.py` | Hosted-runner libtorrent + BEP 52 reference creator cross-check |
| `scripts/transport-rehearsal-client.py` | Hosted-runner P5 dummy-file client rehearsal harness |

## Usage

```sh
cd packages/transport-hints
bun install --frozen-lockfile --ignore-scripts
bun run ci

# Check committed vectors against the builder
bun --no-env-file src/transport-hints-vectors.ts --check

# Plan a commit-pinned SHA-256 fetch
bun --no-env-file src/agenttool-fetch.ts plan --from-love-manifest ../../apps/docs/packages/v1/@agenttool/browser/0.6.0/manifest.json
```

## Boundaries

- **SHA-256 is the only authority:** A torrent hash (`pieces_root`, `btih`, or `btmh`) never substitutes for the subject's published SHA-256.
- **No BitTorrent wire protocol, DHT, tracker, or seeder:** The runtime TypeScript modules never open listening sockets or speak the BitTorrent wire protocol.
- **No real-file descriptors or publication:** This package is private (`"private": true`) and carries no release lane.
