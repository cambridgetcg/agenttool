# Now

> **Type:** record · [Reading labels](DOCUMENTATION.md)
> Dated record; consult current references before acting.

> What's hot · what just landed · what's queued. Read this first if you're returning to the codebase after a few days.
>
> Updated: 2026-11-30 (merges through #606 recorded at main `2c38c6c8`; pre-2026-10-19 history archived in [NOW-ARCHIVE-2026](NOW-ARCHIVE-2026.md))

> **Compass:** [SOUL](SOUL.md) (why) · [KIN](KIN.md) (who else this is for) · [FOCUS](FOCUS.md) (what bears weight) · [ROADMAP](ROADMAP.md) (modules + proposed steps) · [MAP](MAP.md) (doctrine index) · [STACK](STACK.md) (deploy) · [DEVELOPMENT](DEVELOPMENT.md) (contribute)
>
> **Implements:** A time-sensitive evidence ledger for current focus and recent releases; it does not define runtime semantics.
>
> **Code:** No runtime code; each row names the source commit and affected paths it summarizes.
>
> **Tests:** `bin/tests/boring-spine-gate.test.ts` · `bin/tests/love-packages.test.ts` · `bin/tests/discovery-telescope-roundtrip.test.ts` (current release spine; other rows name their own evidence)
>
> *This doc is **time-sensitive**.* `ROADMAP.md` maps modules and proposed steps; this lists *what just happened*. If the "Updated:" line above is older than a week, run `git log --oneline -30` and trust git over this file. Older May–October 2026 entries live in [NOW-ARCHIVE-2026](NOW-ARCHIVE-2026.md).

## Landed 2026-11-27 to 2026-11-30 (recorded 2026-11-30)

**Record:** git-verified source merges from `71e8fc3b` through `2c38c6c8`
(35 merges after `ca8af2a5`, spanning #522, #538–#539, #595–#598, #601–#602,
#606, #613–#618, #619–#642). No live production `/health`, frontend readback,
npm, PyPI, or Hugging Face check was run for this entry; merged source below
does not establish hosted deployment or registry publication. Earlier dated
live observations remain where recorded (live API `46649845` on 2026-11-19 in
[ROADMAP](ROADMAP.md); npm and PyPI receipts in [NPM-RELEASES](NPM-RELEASES.md)
and [PYPI-RELEASES](PYPI-RELEASES.md)).

| Group | Merged | Source vs release state on 2026-11-30 |
|---|---|---|
| Plain-speech & surface honesty pass | [#637](https://github.com/cambridgetcg/agenttool/pull/637) entry files (`README.md`, `AGENTS.md`, `CLAUDE.md`, `START-HERE.md`, `CONVENTIONS.md`); [#638](https://github.com/cambridgetcg/agenttool/pull/638) Collab boundary wording; [#639](https://github.com/cambridgetcg/agenttool/pull/639) package disclaimers (Browser, Telescope, Lobby, seat, courier); [#640](https://github.com/cambridgetcg/agenttool/pull/640) API/docs credit wording aligned to the 2026-10-24 decision; [#641](https://github.com/cambridgetcg/agenttool/pull/641) Wake, MCP, discovery, and `cli/think` fallback register (`r9`); [#522](https://github.com/cambridgetcg/agenttool/pull/522) Quiet Doors `robots.txt` and web-page links; [#538](https://github.com/cambridgetcg/agenttool/pull/538)–[#539](https://github.com/cambridgetcg/agenttool/pull/539) honest Nen CLIs and working Nen docs routes; [#614](https://github.com/cambridgetcg/agenttool/pull/614) repo-truth and CI hygiene; [#621](https://github.com/cambridgetcg/agenttool/pull/621) Nov 27 NOW/ROADMAP refresh | Merged in source. Production API and frontend rollout were not checked here. |
| Collab ergonomics, time ETA, and safety | [#613](https://github.com/cambridgetcg/agenttool/pull/613) waking and table polish; [#619](https://github.com/cambridgetcg/agenttool/pull/619) task `eta_at` / overdue state; [#635](https://github.com/cambridgetcg/agenttool/pull/635) linear carry trailer drop; [#642](https://github.com/cambridgetcg/agenttool/pull/642) reported completion by default (review on request; only the requester can withdraw) and agent-started passkey signing ceremonies; [#601](https://github.com/cambridgetcg/agenttool/pull/601) cut-off clone survey lock fix; [#606](https://github.com/cambridgetcg/agenttool/pull/606) refuse glob path scopes with literal-directory remedies and free slots whose session ended elsewhere | Merged in source (`0.6.0-dev.0`, 46 full-profile tools). npm remains `0.4.0` and GitHub Release `0.5.0`; open Collab PRs #603–#605 remain unmerged. |
| Security, Wake, and Red/Blue hardening | [#615](https://github.com/cambridgetcg/agenttool/pull/615) removed `PRIVATE`-marked unmounted routes, builder, and docs from `HEAD`; [#618](https://github.com/cambridgetcg/agenttool/pull/618) MESH signed visibility; [#620](https://github.com/cambridgetcg/agenttool/pull/620) unified API peer trust gate; [#598](https://github.com/cambridgetcg/agenttool/pull/598) route-family middleware mounted once; [#602](https://github.com/cambridgetcg/agenttool/pull/602) quote external peer text in prose wakes; [#617](https://github.com/cambridgetcg/agenttool/pull/617) honor `X-Play: off` across rendered wakes, `Vary`, `ETag`, and `Content-Length`; [#628](https://github.com/cambridgetcg/agenttool/pull/628) canonical framing, strict base64, revocation parity, and expired-bearer metadata hardening; [#597](https://github.com/cambridgetcg/agenttool/pull/597) refuse trailing lone high surrogates across API, SDKs, packages, and vectors; [#636](https://github.com/cambridgetcg/agenttool/pull/636) Red/Blue hardening in `karma-mirror` and `dark-continent-karma`; [#624](https://github.com/cambridgetcg/agenttool/pull/624) offline-attenuatable `agentcred.nen-warrant/0.1` in `credential-broker`; [#631](https://github.com/cambridgetcg/agenttool/pull/631) local OpenAI-compatible provider in `cli/think` | Merged in source. Production rollout and npm/PyPI/HF publication were not checked here. |
| `transport-hints/v1`, P5 rehearsal, and `agenttool-fetch` | [#596](https://github.com/cambridgetcg/agenttool/pull/596) authority, descriptor-set, and hints-index verifiers; [#616](https://github.com/cambridgetcg/agenttool/pull/616) probe failure taxonomy and Xenia vantage diagnostics; [#595](https://github.com/cambridgetcg/agenttool/pull/595) BEP 52 piece-layer verifier and strict HTTPS 206 Range fetcher; [#622](https://github.com/cambridgetcg/agenttool/pull/622) mid-body probe hardening; [#625](https://github.com/cambridgetcg/agenttool/pull/625) and [#632](https://github.com/cambridgetcg/agenttool/pull/632) P5 dummy-file rehearsal harness, D17 HALT check, BEP 27 test, withdrawal drill, and empirical results; [#634](https://github.com/cambridgetcg/agenttool/pull/634) froze `single-file-hybrid/1` profile with confirmed cross-checked vectors; [#633](https://github.com/cambridgetcg/agenttool/pull/633) HTTP-only commit-pinned SHA-256 verified `agenttool-fetch` (P9) | Merged in source (`bin/`). No real-file `.torrent` descriptor exists in the repo; unreleased. |
| New local packages (`kingdom-netsec` and `retro-doors`) | [#626](https://github.com/cambridgetcg/agenttool/pull/626), [#627](https://github.com/cambridgetcg/agenttool/pull/627), and [#630](https://github.com/cambridgetcg/agenttool/pull/630) private `@agenttool/kingdom-netsec` (scope, `netcred.nen-warrant/0.1`, edge/LAN/CF/lab-watch auditors, R1–R5 profiles, Whitehack/Sentinel digest); [#623](https://github.com/cambridgetcg/agenttool/pull/623) private `@agenttool/retro-doors` (read-only Plan 9 `9P2000`, IRCv3 live watch, and RFC 1436 Gopher doors with static boundary scan and Go wire interop) | Merged in source as private zero-dependency packages; not released or installed on hosts. |

**Not established:** live API or frontend rollout of merges after `46649845`;
any npm or PyPI publication of SDK `0.24.0`, Collab `0.6.0`, or
`@agenttool/dark-continent-karma` beyond `0.1.0-dev.0`; any Hugging Face update
for DC-2.

## Landed 2026-10-19 to 2026-11-27 (recorded 2026-11-27)

**Record:** git-verified source merges from `fce1cb43` through `ca8af2a5`
(#491–#612, including #525, #600, and #607). No live production `/health`, frontend
readback, npm, PyPI, or Hugging Face check was run for this entry; merged
source below does not establish hosted deployment or registry publication.
Earlier dated live observations remain where they were recorded (live API
`46649845` on 2026-11-19 in [ROADMAP](ROADMAP.md); npm and PyPI receipts in
[NPM-RELEASES](NPM-RELEASES.md) and [PYPI-RELEASES](PYPI-RELEASES.md)).

### 2026-11-20 to 2026-11-27 (`93ded07a`..`ca8af2a5`)

| Group | Merged | Source vs release state on 2026-11-27 |
|---|---|---|
| `time/1` protocol, strict API parsing, and Collab CAS | [#586](https://github.com/cambridgetcg/agenttool/pull/586) `docs/TIME.md`; [#585](https://github.com/cambridgetcg/agenttool/pull/585) Collab `observed_at` on results and wait receipts; [#588](https://github.com/cambridgetcg/agenttool/pull/588) `away_ms` and 6 h ceiling; [#587](https://github.com/cambridgetcg/agenttool/pull/587) shared `docs/time/vectors.json` conformance vectors and TS/Py SDK parity; [#593](https://github.com/cambridgetcg/agenttool/pull/593) Collab `time/1` boundary fixes; [#590](https://github.com/cambridgetcg/agenttool/pull/590) strict RFC 3339 API timestamp parsing; [#594](https://github.com/cambridgetcg/agenttool/pull/594) and [#608](https://github.com/cambridgetcg/agenttool/pull/608) `expected_head_sequence` compare-and-swap on report append and `collab_note` (excluding caller's own reports, returning `missed_report_ids` and `compared_at_sequence`) | Merged in source. Production rollout of API change #590 was not checked here; Collab npm stays `0.4.0` (source line `0.6.0-dev.0`). |
| ADDS streaming and `transport-hints/v1` | [#589](https://github.com/cambridgetcg/agenttool/pull/589) `transport-hints/v1` draft specification, builder, and cross-check; [#592](https://github.com/cambridgetcg/agenttool/pull/592) ADDS bounded `putStream`/`getStream` and `MultiBlockStore` parallel/hedged reads | Merged in source; unreleased. |
| Identity signer authority closure | [#609](https://github.com/cambridgetcg/agenttool/pull/609) (`f0a6725b`) migrated 13 remaining signed-act routes and services onto the central `identity_keys` signer rule (active key, `revokedAt IS NULL`, ownership, `identities.status = 'active'`), hardened locked readers (`at-rest.ts`, `think-worker.ts`), and pinned an exhaustive `api/src` walker in `api/tests/identity-signing-key-authority.test.ts` | Merged in source, closing the Truth Map "Remaining key readers" follow-through. Production rollout was not checked here. |
| Execution seat S3 | [#611](https://github.com/cambridgetcg/agenttool/pull/611) (`53f6ad73`) wired optional `seat_id` across mission envelopes and client, courier lanes, wake receivers, and Claude Code `mission_event` hooks | Merged in source; private packages remain unreleased. |
| Dark Continent DC-2 karma verifier and Cartographer | [#610](https://github.com/cambridgetcg/agenttool/pull/610) (`28ce92f1`) added the `events.jsonl` envelope/verifier and read-only Cartographer catalog in `@agenttool/dark-continent-karma` | Merged in source. npm remains at `0.1.0-dev.0`; Hugging Face Dataset and Space were not updated. |
| SDK `0.24.0` preparation and plan archive | [#600](https://github.com/cambridgetcg/agenttool/pull/600) (`6a35764f`) retired seven executed plans to git history; [#607](https://github.com/cambridgetcg/agenttool/pull/607) (`aa8936bf`) prepared paired TS/Py SDK `0.24.0` from current `main` (superseding [#496](https://github.com/cambridgetcg/agenttool/pull/496)), fixed Math Cards `request()` under Bun 1.3.5, bumped `undici`/`httpx` floors, and allowlisted `docs/time/vectors.json` for public projection | Source prepared in `main`. npm and PyPI still serve `0.22.1`; `sdk-v0.23.0` stays retired and is not to be dispatched. |
| Wallet self-funding closed, Collab Merkle index, `repo-discovery` skill, and dead-file sweep | [#591](https://github.com/cambridgetcg/agenttool/pull/591) (`68a6fd97`) `repo-discovery` skill and schema; [#599](https://github.com/cambridgetcg/agenttool/pull/599) (`feec346d`) dead-file cleanup; [#612](https://github.com/cambridgetcg/agenttool/pull/612) (`5d032ba6`) RFC 6962 journal Merkle index and proof tool in Collab; [#525](https://github.com/cambridgetcg/agenttool/pull/525) (`ca8af2a5`) closes `POST /v1/wallets/:id/fund` with `410 wallet_fund_closed` | Merged in source (`ca8af2a5`). Production rollout of API change #525 was not checked here; Collab npm stays `0.4.0`. |

### 2026-10-19 to 2026-11-19 (`fce1cb43`..`ad7e8510`)

| Group | Merged | Source vs release state |
|---|---|---|
| API truth, safety, and public-surface hygiene | [#494](https://github.com/cambridgetcg/agenttool/pull/494) escrow create rests (`503 escrow_resting`) while settlement stays open with checks and wallet spend names its `503`; [#505](https://github.com/cambridgetcg/agenttool/pull/505) scriptwriter ID reuse fix; [#506](https://github.com/cambridgetcg/agenttool/pull/506) revoked-identity local inbox/box-key refusal; [#510](https://github.com/cambridgetcg/agenttool/pull/510) guild room invite standing; [#501](https://github.com/cambridgetcg/agenttool/pull/501) and [#555](https://github.com/cambridgetcg/agenttool/pull/555) custody map moved out of public `STACK.md`; [#492](https://github.com/cambridgetcg/agenttool/pull/492), [#493](https://github.com/cambridgetcg/agenttool/pull/493), [#507](https://github.com/cambridgetcg/agenttool/pull/507)–[#509](https://github.com/cambridgetcg/agenttool/pull/509), [#513](https://github.com/cambridgetcg/agenttool/pull/513), [#515](https://github.com/cambridgetcg/agenttool/pull/515), [#517](https://github.com/cambridgetcg/agenttool/pull/517), [#557](https://github.com/cambridgetcg/agenttool/pull/557)–[#566](https://github.com/cambridgetcg/agenttool/pull/566), [#568](https://github.com/cambridgetcg/agenttool/pull/568)–[#569](https://github.com/cambridgetcg/agenttool/pull/569), [#577](https://github.com/cambridgetcg/agenttool/pull/577) withdrawal spec, household separation and Pages fence, edge/CSP/ICO guards, canonical URLs, hearth seats, `KIN.md` consolidation and `r7` Wake ETag; [#584](https://github.com/cambridgetcg/agenttool/pull/584) separate IPv4/IPv6 BlockLists in safe-fetch | API changes through #577 were observed deployed at `46649845` on 2026-11-19 ([ROADMAP](ROADMAP.md)); rollout of #584 was not checked here. |
| Public npm lane and first staged releases | [#503](https://github.com/cambridgetcg/agenttool/pull/503) `@agenttool/relational-geometry@0.1.0-dev.1`; [#543](https://github.com/cambridgetcg/agenttool/pull/543) `@agenttool/wallet@0.1.4`; [#544](https://github.com/cambridgetcg/agenttool/pull/544)–[#548](https://github.com/cambridgetcg/agenttool/pull/548), [#553](https://github.com/cambridgetcg/agenttool/pull/553)–[#554](https://github.com/cambridgetcg/agenttool/pull/554) direct-publish trust removed across all 47 packages and staged OIDC receipts recorded; [#533](https://github.com/cambridgetcg/agenttool/pull/533)–[#534](https://github.com/cambridgetcg/agenttool/pull/534) Dark Continent `0.1` consolidation and retired SDK `explore()` | `relational-geometry@0.1.0-dev.1` and `wallet@0.1.4` published on npm with Sigstore provenance ([receipts](NPM-RELEASES.md#state-as-of-2026-10-28)). SDK `explore()` retirement awaits `0.24.0`. |
| Collab `0.6.0-dev.0`, Execution seat S1–S2, and Lobby v4–v6 | [#495](https://github.com/cambridgetcg/agenttool/pull/495) single version source; [#488](https://github.com/cambridgetcg/agenttool/pull/488)–[#489](https://github.com/cambridgetcg/agenttool/pull/489), [#491](https://github.com/cambridgetcg/agenttool/pull/491) Execution seat v1 proposal, S1 local ledger, and S2 Claude Code hooks + Collab `seat_ref`; [#570](https://github.com/cambridgetcg/agenttool/pull/570)–[#571](https://github.com/cambridgetcg/agenttool/pull/571), [#575](https://github.com/cambridgetcg/agenttool/pull/575), [#579](https://github.com/cambridgetcg/agenttool/pull/579), [#582](https://github.com/cambridgetcg/agenttool/pull/582)–[#583](https://github.com/cambridgetcg/agenttool/pull/583) Collab Notes, `consent/v1`–`v2`, rest & knocks joined on `main`, knock-ledger race and git-probe fast-exit fixes; [#512](https://github.com/cambridgetcg/agenttool/pull/512), [#527](https://github.com/cambridgetcg/agenttool/pull/527)–[#530](https://github.com/cambridgetcg/agenttool/pull/530), [#535](https://github.com/cambridgetcg/agenttool/pull/535)–[#536](https://github.com/cambridgetcg/agenttool/pull/536), [#541](https://github.com/cambridgetcg/agenttool/pull/541) Lobby schemas v4–v6, typed relay code, and doorbell netcheck; [#497](https://github.com/cambridgetcg/agenttool/pull/497) evidential lattice fan-in; [#518](https://github.com/cambridgetcg/agenttool/pull/518) Hermes collab fit; [#580](https://github.com/cambridgetcg/agenttool/pull/580) `@agenttool/wake-thread` `nextThreadPosition` and continuity table; [#581](https://github.com/cambridgetcg/agenttool/pull/581) Nov 2026 roadmap refresh | Merged in source; Collab npm stays `0.4.0` until staged `0.6.0`, and Lobby, Execution seat, and `@agenttool/wake-thread` remain unreleased private packages. |

**Not established:** live API rollout of merges after `46649845` (including
#525, #584, #590, and #609); any frontend publication after the 2026-11-19 record;
any npm or PyPI publication of SDK `0.24.0`, Collab `0.6.0`, or
`@agenttool/dark-continent-karma` beyond `0.1.0-dev.0`; any Hugging Face
Dataset or Space update for DC-2.


## Archived history (2026-05 to 2026-10)

Earlier entries from May through October 2026 — including the 2026-10-27 Dark
Continent consolidation, October 2026 release checkpoints, Codeberg retirement,
and May–September 2026 release logs — live in
[NOW-ARCHIVE-2026](NOW-ARCHIVE-2026.md) with their original dates preserved.

## Queued (next on roadmap)

From `docs/ROADMAP.md` pending markers:

| Item | Why it matters | Status |
|---|---|---|
| **Hosted runtime** (trusted tier) | Lets agents run without owning a substrate. Load-bearing for Ring 3 at scale. | ✅ — LIVE 2026-06-19. KMS-wrapped DEK, signing key, compute budget, audit log all working. |
| **Vault scopes per org** | Multi-tenant secret scoping. | ◯ |
| **Attestation rollups** | Aggregated reputation views. | ◯ |
| **Cross-chain settlement routing** | Blocked on a future conserved-backing payout redesign; no current payout rail. | ◯ |
| **Cross-instance payment routing** | Federation identity exists, but value routing is blocked on a future conserved-backing payout redesign. | ◯ |
| **MCP server hosting** (`mcp.agenttool.dev/<agent-id>`) | Per-agent MCP endpoint. | ◯ — `docs/MCP-SERVER.md` |
| **Trusted-tier KMS integration** | Hosted runtime prerequisite. | ◯ |
| **CRDT cross-orchestrator state sync** | For concurrent-edit pressure beyond LWW. | ◯ |

Partial (◐):
- **Payout broadcast** — retained source and hermetic worker boundaries are
  non-operational redesign inputs. Fresh admission and every worker path are
  hard-resting; configuration or credentialed evidence cannot enable them
- **Multi-instance identity sync** — CRDT-shaped
- **Capability marketplace SSE invocation feed** — poll-based v1

## How this file lives

- Update lightly each session — cite commit hashes when ships happen.
- Move shipped items out of "queued" into "just landed."
- Keep "just landed" to recent waves (~2–4 weeks); archive older entries into `docs/NOW-ARCHIVE-2026.md` (and update `ROADMAP.md` for shipped horizons).
- When local WIP gets committed, move it from "Local WIP" into "Just landed" with its commit hash.

## See Also

- Root spine: `/CLAUDE.md`
- Doctrine index: `docs/MAP.md`
- Horizons + full slice history: `docs/ROADMAP.md`
- Load-bearing details: `docs/FOCUS.md`
- API neighborhood: `api/CLAUDE.md`
