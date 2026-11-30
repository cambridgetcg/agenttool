# `@agenttool/transport-hints` — Contributor Map

> **Type:** orientation · [Reading labels](../../docs/DOCUMENTATION.md)

Private Bun 1.3.5 package holding the `transport-hints/v1` reference tooling,
rehearsal harness, and HTTP-only `agenttool-fetch` CLI graduated out of `bin/`.

## Layout

- `src/build-transport-hints.ts` — pure-hash `single-file-hybrid/1` builder and descriptor checker
- `src/transport-hints-vectors.ts` — vector regeneration (`--write`) and check (`--check`) for `docs/specs/transport-hints-v1-vectors.json`
- `src/transport-hints-verify.ts` — offline authority, descriptor-set, and hints-index verifiers
- `src/transport-hints-probe.ts` — read-only web-seed range probe and failure taxonomy
- `src/transport-hints-fetch.ts` — independent BEP 52 piece-layer verifier and strict HTTPS `206 Range` fetcher (reuses `api/src/services/net/safe-fetch.ts`)
- `src/agenttool-fetch.ts` — HTTP-only commit-pinned SHA-256 fetcher (`agenttool-fetch-plan/0.1`)
- `src/check-withdrawn.ts` & `src/transport-rehearsal-prepare.ts` — P5 withdrawal drill and rehearsal helpers
- `scripts/transport-hints-crosscheck.py` & `scripts/transport-rehearsal-client.py` — hosted-runner Python harnesses
- `tests/` — seven hermetic test suites covering schema, vectors, builder, verifier, probe, fetcher, `agenttool-fetch`, and P5 rehearsal

## Verification

```sh
cd packages/transport-hints
bun install --frozen-lockfile --ignore-scripts
bun run ci
```

Also check `.github/workflows/transport-hints.yml` and
`.github/workflows/transport-rehearsal.yml` when changing entrypoints or
vector regeneration paths.
