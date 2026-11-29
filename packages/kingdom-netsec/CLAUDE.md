# `@agenttool/kingdom-netsec` package orientation

> **Type:** guide · **Purpose:** orient contributors to the source layout and non-negotiable security boundaries of `@agenttool/kingdom-netsec`.
> **Evidence:** current package paths and `tests/boundary.test.ts`; run `bun run ci` before handoff.

## Source layout

- `src/canonical.ts` — canonical JSON, SHA-256 digests, plain-object and safe-text guards (blocks control/bidi/unpaired surrogates).
- `src/ip.ts` — strict IPv4/IPv6 parser, IPv4-mapped IPv6 (`::ffff:0:0/96`) normalization, CIDR containment math (`isIpInCidr`, `isCidrSubset`), private/public classification, bounded host matcher.
- `src/records.ts` — closed runtime validators for `whitehack-scope/v1`, `whitehack-run/v1`, `whitehack-finding/v1`, and `whitehack-disclosure/v1`.
- `src/warrant.ts` — `netcred.nen-warrant/0.1` offline-attenuatable Ed25519 capability warrants, nonce proof-of-possession, replay defense, and revocation.
- `src/runner.ts` — hard `plan` / `run` split, fail-closed `lstat` HALT/KILL gate checked before every probe, injected `ProbeTransport`.
- `src/edge-audit.ts` — offline multi-zone Cloudflare/DNS/Fly/Zerone desired-state & dangling-origin analyzer.
- `src/lan-audit.ts` — offline `baseline.tsv` + `lab-watch`-style LAN/host drift analyzer and `redactFindingForSharing()`.
- `src/evidence.ts` — Whitehack `whitehack-math-evidence/v1` 6-axis projector and privacy-safe `#sentinel-watch` / Collab event projector.
- `src/cf-adapter.ts` — offline `cloudflare-surface-observation/1` + `agenttool.cloudflare-zone-desired-state/1` + `agenttool.cloudflare-zone-audit/1` multi-zone adapter.
- `src/labwatch-adapter.ts` — offline `lab-watch` v2 snapshot & baseline-diff adapter into `LanAndHostSnapshot` + host posture/surveillance findings.
- `src/sentinel-sink.ts` — pure `agent-data/v1` CAS `RecordEnvelope` builder (`rec_<sha256>`), `@agenttool/retro-doors`-compatible IRCv3 `BATCH` formatter, and Collab report builder.
- `src/profiles.ts` — KINGDOM Ring `R1`–`R5` fail-closed `whitehack-scope/v1` template builders and unified offline Sentinel Digest orchestrator (`buildKingdomSentinelDigest`).
- `bin/kingdom-netsec.ts` — read-only local CLI (`init-scope`, `plan`, `audit-edge`, `audit-cf-surfaces`, `audit-lan`, `audit-lab-watch`, `sentinel-digest`, `sentinel-batch`, `verify-warrant`).

## Load-bearing invariants

- Never import or invoke ambient network/socket/HTTP/shell/process-spawning APIs (`fetch`, `node:net`, `node:dgram`, `node:http`, `node:https`, `node:child_process`, `Bun.spawn`, `Bun.$`). Enforced by `tests/boundary.test.ts`.
- Never widen caveats across warrant attenuation hops or beyond `whitehack-scope/v1`; `allowPrivateNetwork` never flips `false -> true`, `strictSpawn` never flips `true -> false`, and `rightsSha256` is unwaivable.
- Always check `halt_file` fail-closed (`lstat`, symlinks and non-`ENOENT` errors halt) before every probe.
- Always redact raw MACs, private IPs, ULA IPv6, and host suffixes before emitting Sentinel/Collab/math-evidence outputs.
- Run `bun run ci` before handoff. Root `AGENTS.md` and `CLAUDE.md` also apply.
