# `@agenttool/kingdom-netsec`

> **Type:** reference · **Purpose:** provide local-first, offline-verifiable network/IP security scope, warrant, drift-audit, and Whitehack evidence primitives for KINGDOM defensive (`PROTECTOR`) and authorized red-team (`FALLENANGEL`) operations.
> **Evidence:** source, strict TypeScript typecheck, and hermetic offline tests in this package (`bun run ci`), including static zero-ambient-network boundary scans (`tests/boundary.test.ts`). Nothing here is published, installed as a daemon, or granted live execution authority.
> **Compass:** [Whitehack contract](../../docs/WHITEHACK.md) · [Safety boundaries](../../docs/SAFETY-BOUNDARIES.md) · [Local core](../../docs/LOCAL-CORE.md) · [Packages](../../docs/PACKAGES.md)

`@agenttool/kingdom-netsec` is a private, zero-runtime-dependency Bun 1.3.5 TypeScript package (`"private": true`, Apache-2.0). It implements the local security-research evidence profile and offline-attenuatable network capability boundary connecting AgentTool and Whitehack:

1. **Four closed local security-research records** (`src/records.ts`, from `docs/WHITEHACK.md`):
   - `whitehack-scope/v1` — operator consent, claimed/observed/verified target authorization, IPv4/IPv6 CIDR & host/port/protocol bounds, operation class (`passive-read` | `edge-probe` | `loopback-poc`), private-network flag, request/rate/byte ceilings, expiry, disclosure policy, raise-only `halt_file`, and pinned `rights_sha256`.
   - `whitehack-run/v1` — pinned tool digests, canonical `scope_digest` / `plan_digest` / `warrant_digest`, exact probe counts, `halt_observed`, and explicit `planned | completed | incomplete | halted | error` outcomes (no silent failure).
   - `whitehack-finding/v1` — Clear Standard `CS#1..#6`, security ring (`R1`–`R6`), calibrated confidence label, observed evidence, inference, unknowns, reproduction state, remediation, and `local-private` vs `shareable-redacted` privacy tier.
   - `whitehack-disclosure/v1` — finding digest pins, recipient, channel, disclosure state, and fail-closed `public_disclosure_authorized` guard.
2. **Offline-attenuatable Ed25519 network/IP warrants (`netcred.nen-warrant/0.1`)** (`src/warrant.ts`, `src/ip.ts`):
   - Exact IPv4 & IPv6 CIDR subnet math (`isCidrSubset`), normalizing IPv4-mapped IPv6 (`::ffff:0:0/96`) to IPv4 so loopback/RFC1918 checks cannot be bypassed via IPv6 literals.
   - Monotonic narrowing across up to 8 offline hops (`allowedCidrs`, `allowedHosts`, `allowedPorts`, `allowedProtocols`, `operationClass`, `allowPrivateNetwork`, budgets, `wallFloor` `1..7` + `strictSpawn`, unwaivable `rightsSha256`, `expiresAt`).
   - Per-session challenge-nonce Ed25519 proof-of-possession bound to `planDigest`, replay protection, and shared warrant revocation sets.
3. **Hard `plan` / `run` split + raise-only `HALT` gate** (`src/runner.ts`):
   - `createPlan()` performs zero I/O and emits a canonical `plan_digest`.
   - `executePlan()` checks scope, Ed25519 warrant chain, proof-of-possession, replay defense, budget ceilings, and `lstat`-based fail-closed HALT/KILL files **before every single probe**, calling only an injected `ProbeTransport`.
4. **Defensive & authorized red-team analyzers** (`src/edge-audit.ts`, `src/lan-audit.ts`):
   - **Multi-zone Edge/DNS/Fly/Zerone auditor:** detects DNSSEC/TLS/0-RTT/HSTS/WAKE cache-bypass drift, dangling recycled IPs, orphan tunnel/legacy CNAMEs, `workers.dev`/`.fly.dev` direct-origin bypasses, fail-open Pages, unattributed Workers/Pages, raw plaintext validator RPC/REST ports (`:26657`/`:1317`), and sensitive-path fence leaks.
   - **Privacy-minimized Device & LAN baseline diff analyzer:** parses `baseline.tsv`-shaped LAN tables and `lab-watch`-shaped host posture snapshots to flag unmatched devices, open LAN inference/admin ports (`:11434`, `:8888`, `:18789`, `:5555`), flat-LAN segmentation violations, router UPnP/WPS/WPA2-no-PMF, disabled firewall/stealth, SSH defaults/TCC grants, and baseline MAC drift — plus `redactFindingForSharing()` to strip raw MACs, private IPs, and host suffixes before anything leaves the host.
5. **Whitehack & Sentinel SOC projectors** (`src/evidence.ts`, `src/sentinel-sink.ts`):
   - `projectToWhitehackMathAxes()` emits exact 6-axis caller assertions (`observation`, `hypothesis`, `reproduction`, `impact`, `provenance`, `authorization`) compatible with `@agenttool/whitehack-scan/math-evidence` (`whitehack-math-evidence/v1`), preserving exact integer counts and `authorization_effect: "none"`.
   - `projectToSentinelEvent()` emits privacy-safe `kingdom-sentinel-event/v1` payloads (`authority: "none"`, `automatic_action: "never"`) with IRCv3 `#sentinel-watch` lines and Collab report summaries.
   - `buildSentinelDataEnvelope()` produces spec-compliant `agent-data/v1` immutable `RecordEnvelope` documents (`rec_<sha256>`), and `formatRetroDoorsIrcBatch()` formats RFC 1459 / IRCv3 `BATCH` (`chathistory`) lines compatible with `@agenttool/retro-doors`.
6. **Multi-zone Cloudflare & `lab-watch` offline adapters** (`src/cf-adapter.ts`, `src/labwatch-adapter.ts`):
   - `auditCloudflareSurfaces()` ingests `cloudflare-surface-observation/1` multi-zone snapshots alongside `agenttool.cloudflare-zone-desired-state/1` desired manifests and `agenttool.cloudflare-zone-audit/1` read-only audit JSON outputs to detect desired-vs-observed drift, enabled `workers.dev`/preview aliases, unproxied external/unresolved DNS origins, deactivated/pending Pages domains, unpinned deployments, and incomplete zone coverage without live API tokens.
   - `auditLabWatchSnapshot()` ingests `lab-watch` v2 JSON snapshots (+ optional prior baseline snapshot and LAN `baseline.tsv`) to run pure offline baseline diffs and detect disabled SIP/Gatekeeper/Firewall/FileVault, custom trust roots, system proxies, third-party keystroke taps, third-party kexts, running remote daemons, malformed SSH keys, and probe failures.
7. **Built-in Ring Scope Templates & Unified Sentinel Digest** (`src/profiles.ts`):
   - `buildRingScopeTemplate()` creates schema-valid, fail-closed `whitehack-scope/v1` templates for KINGDOM Rings `R1`–`R5` (`authorization_basis: "claimed"` until signed by the owner).
   - `buildKingdomSentinelDigest()` merges Cloudflare, edge, `lab-watch`, and LAN snapshots into a single deterministic, privacy-minimized Sentinel run bundle (`whitehack-run/v1` + `whitehack-math-evidence/v1` + `kingdom-sentinel-event/v1` + `agent-data/v1` `RecordEnvelope` + IRCv3 `BATCH` + Collab markdown), marking `status: "incomplete"` whenever any input collector reported gaps or probe errors.

## Usage

```sh
cd packages/kingdom-netsec
bun install --frozen-lockfile --ignore-scripts
bun run ci

bun bin/kingdom-netsec.ts help
bun bin/kingdom-netsec.ts init-scope --ring R3 --operator owner --halt-file /tmp/HALT --targets-hosts example.test
bun bin/kingdom-netsec.ts plan --scope scope.json --probes probes.json
bun bin/kingdom-netsec.ts audit-edge --snapshot edge.json --math-axes --sentinel --data-envelope
bun bin/kingdom-netsec.ts audit-cf-surfaces --surfaces surfaces.json --desired agenttool.dev.desired.json --math-axes --sentinel
bun bin/kingdom-netsec.ts audit-lan --snapshot lan.json --baseline-tsv baseline.tsv --redact --sentinel
bun bin/kingdom-netsec.ts audit-lab-watch --snapshot lab-watch.json --baseline prev.json --redact --sentinel --data-envelope
bun bin/kingdom-netsec.ts sentinel-digest --surfaces surfaces.json --lab-watch lab-watch.json --format irc --highlights
bun bin/kingdom-netsec.ts sentinel-batch --events sentinel.jsonl --highlights
```

## Boundaries & Limits

- **No ambient network or shell I/O:** Verified statically in `tests/boundary.test.ts`. Live probing requires an explicitly injected transport and OS-level confinement (such as macOS Seatbelt or container netns) outside this package.
- **No legal or operational authorization:** A signed `whitehack-scope/v1` or `netcred.nen-warrant/0.1` records declared scope and enforces monotonic narrowing; it does not prove third-party target ownership or override human consent.
- **Privacy stays caller-enforced for local files:** Unredacted `local-private` findings must stay in mode-`0600` local storage or ADDS-encrypted envelopes and never be posted raw to public repos or shared journals.
