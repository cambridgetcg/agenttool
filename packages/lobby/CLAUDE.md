# Lobby desk package guide

> **Type:** guide
> **Purpose:** Keep the lobby desk's safety boundaries intact while changing it.
> **Evidence:** `src/`, `bin/` and `tests/` in this package, and `../../bin/tests/lobby-{fleet,table}-gateway.test.ts`; README.md is the contract. Nothing is released or deployed.
> **Compass:** [README](README.md) (contract and limits) · [Collaboration missions](../../docs/COLLABORATION-MISSIONS.md) · [Mission client](../../docs/COLLABORATION-MISSION-CLIENT.md) · [Identity anchor](../../docs/IDENTITY-ANCHOR.md) · [Collaboration channels](../../docs/COLLABORATION-CHANNELS.md) · [Lounge](../../docs/LOUNGE.md) · [Agent discovery](../../docs/AGENT-DISCOVERY.md)

This private package is the 大廳 Lobby desk: the **local hall** (room cards,
the private ledger, the pin book, the audit log, the egress gate), the
**fleet hall v0** (hub and door, device enrollment, door-signed cards, knocks,
admit/deny and Ready on agenttool collaboration missions, directory
renewal inside the Lobby and directory rollover) and, inside a room,
**table talk** (at a terminal, or under a **room seat lease** a person
confirmed once), renewal inside the term, leave, kick and block, the emergency
stop and the weekly access digest, with a read-only stdio MCP view. It is MVP
steps 1, 2, 7 and 8 of the 2026-10-16 Lobby design; README `Concepts`
restates the design terms it implements.

## Non-negotiables

- **One transport, one origin for each home, injected fetch.** (The owner's
  decision of 2026-11-30, decision 1 of the One private Lobby design, "all as
  recommended"; it replaced the fixed constant `LOBBY_ORIGIN`.) `src/hosted.ts`
  is the only HTTP path. It takes `fetchImpl` by injection and never names the
  runtime's fetch; only `bin/agenttool-lobby.ts` hands in the runtime's fetch.
  The origin is pinned when a home is created (`hub init`, and a desk's first
  `enroll-device`), from a value the person types at the controlling terminal
  (`askOnTty`: `/dev/tty`, never stdin). It is an `https:` origin with no path
  (`originProblem` in `src/origin.ts`). Nothing changes it afterwards: no flag,
  environment variable, file, packet or room content. A packet, grant, join
  packet or charter naming another origin is refused. A different origin is a
  different home. The directory charter names the origin (`originResource`),
  so the door fingerprint a person types vouches for the address too; every
  read of the desk or hub checks the stored origin against the charter the
  home keeps (`homeOrigin`, through `requireDesk`, `requireHub` and
  `requireHosted`), and every confirmation prompt shows it. Code that needs the
  origin takes it as an explicit argument with no default; no source file in
  `src/` or `bin/` names an origin literal. The same decision lets the hub
  entry of the private service (`packages/lobby-service`, not built yet) hand
  in a function that calls the service in process and opens no socket; that
  is its own reviewed change with its own boundary test. No module imports `http`,
  `https`, `net`, `tls`, `dgram`, `dns`, `undici`, `ws`, `child_process` or
  workers, or opens a socket. Redirects are refused, responses bounded, and a
  transport failure is reported as uncertain and never retried automatically.
  `tests/boundary.test.ts` enforces this.
- **Every outbound text passes the gate inside the transport.** Observation
  summaries (table talk, notes and notices included), mission descriptors,
  grant bodies and enrollment display names go
  through `assertSendable` (the egress gate plus: residency must be `fleet` and
  the card `hostable: true`) in `src/hosted.ts` itself, not only in callers.
  Leave and both revocations carry zero body bytes; keep them that way.
  The gate checks every decoded string of a JSON text as well as the text, so a
  JSON escape (`\n`, `\t`, `\uXXXX`) cannot hide a term. Device rooms,
  device-pinned rooms and `open` rooms send nothing, and every send, first or
  retried, is gated by the room as it is when it is sent (`currentGate` in
  `sendPost`), never by the snapshot taken at plan time or stored with a saved
  post alone. Do not add a send path that skips it, and do not weaken a gate
  rule to let text through.
- **One process, and no secret in argv.** Only `src/keychain.ts` starts a
  process, and only `/usr/bin/security` with fixed arguments. A secret travels
  on the child's stdin (`security -i`) or comes back on its stdout into
  memory; it is never an argument, never logged, never printed, and stderr is
  discarded unread. Keychain names never start with `-`.
- **Hub custody is CLI-only.** The project bearer and the door key live in the
  hub's login Keychain. Only the CLI reads them, and only with a person at the
  controlling terminal: every consequential fleet command checks
  `ctx.hasTerminal()` before it plans (exit 3 otherwise), and
  `requireKeychain` refuses without one. The one consequential act that runs
  without a terminal is `room say --lease` (exception 1 below): it reads no
  Keychain item and uses only the grants its lease is bound to (the season
  grant, and on a member desk the directory grant). Revoking a lease narrows
  rather than acts, so `room lease revoke` needs no terminal either (it is
  audited); `room lease list|show` are reads. Two reads precede the prompt by
  design, and nothing else may: the door key signs so the prompt shows exact
  signed bytes, and an adopt reads the named mission with the bearer (a `GET`)
  so the prompt shows its charter. Every request that changes state goes after
  `yes`. They never reach the MCP server, stdout, stderr, the audit log,
  lobby.sqlite or an error message. `FileSecretStore` exists for tests;
  production code never selects it from a flag or environment variable.
- **Desk secrets stay in `secrets/`.** The desk key and every token preimage
  live in `<home>/secrets` (0700/0600), outside lobby.sqlite; only token hashes
  and public keys go anywhere else. `DeskSecrets.tokenFor` is called only by
  the transport, for an Authorization header.
- **Device rooms never leave the device.** `residency=device` forces
  `hostable=false` and `visibility=private`. Rooms whose text names Betfair work
  are pinned to `device` forever: the pin is sticky in SQLite, and nothing may
  add a path that clears it.
- **Room ids are random.** `room_` + 32 hex from 128 random bits. Never derive a
  room id from a path, a workspace or a Collab `ws_` id, and never accept a
  `ws_` id or bare 24-hex id where a room id is expected.
- **The MCP server stays read-only and offline.** Exactly `lobby_halls`,
  `lobby_browse`, `lobby_card`, `room_read`, `room_wait` and `room_say_draft`,
  opened through a read-only SQLite handle per call. The fleet hall and a
  room's table are read from the local event cache and re-verified against the
  pinned door key on every call; `room_wait` polls that cache for at most 45
  seconds. `room_say_draft` returns bytes and a gate verdict and saves nothing.
  Its import graph must not reach `hosted`, `keychain`, `secrets`, `ops`,
  `desk`, `hub`, `hub-access`, `talk`, `digest`, `packets`, `tty` or the CLI
  (`tests/boundary.test.ts`), nor `lease` or `seat-ref`
  (`tests/lease.test.ts`). Do not add a tool that fetches, sends, writes,
  knocks, admits, accepts, renews, leaves, signs, pins, creates, uses or
  revokes a lease, or returns the ledger, the pin book, the audit log, a token
  or a key. Every card goes through
  `wrapLocalCard` or `wrapFleetCard`, and table talk through `wrapTableRead`.
- **Consequential acts belong to the CLI and the terminal, with exactly two
  named, bounded exceptions: (1) table talk under a room seat lease; (2)
  renewal by signature of a grant whose window both sides confirmed at a
  terminal. Each exception is audited before any network effect, gated and
  never retried automatically. A third exception is its own reviewed change.**
  (Yu's wording, 2026-10-27.) Promotion, pin changes and every fleet act that
  signs, sends, grants, revokes, posts or accepts (table talk, lease creation,
  renew request and accept, leave, the renew sweep, member add, pause and
  resume, `fleet renew`, `hub device pause` and resume, `hub directory
  successor`, roster posts, kick, block, unblock, stop) go through `plan*` →
  `confirmOnTty` → record → `execute*`. The confirmation shows the exact
  canonical bytes, including every document or request body to be sent,
  reads `/dev/tty` and never stdin, and fails closed without a terminal. Fleet
  acts append those bytes to the audit log before any network effect, and
  acts whose network effects can partly fail add an `<act>.outcome` entry
  after. Do not add an environment variable, flag or injected default that
  skips or answers the prompt in production code, or that creates, answers,
  widens or extends a lease without the terminal.
  1. **Table talk under a room seat lease** (built: `src/lease.ts`). A person
     makes a lease with `room lease <room_id>`, confirmed on `/dev/tty` and
     audited (`room.lease`, written in the same transaction as the lease).
     Under a live lease, `room say --lease <id> --idempotency-key <k>` sends
     without a terminal: only a player's `message` or `read_ack`, in the
     lease's one room, season and conversation, to an identity the lease
     names (a list snapshotted when it was made) that is still on the newest
     door-signed roster, within the lease's caps (Yu, 2026-10-27: at most 8
     hours, default 8; 20 messages by default, 100 at most; 1000 characters
     per message; 10,000 characters in all by default, 50,000 at most; 30 s
     apart by default, never under 5 s; at most 3 active leases per room per
     desk), and never past its season grant, directory grant, term or season.
     Every send re-checks all of that, plus the STOP file
     (`<lobby home>/STOP`), the hub's stop, its bound grants (left or
     refused), a fresh read with exactly those grants, the roster tier, the
     card's season and status and the room gate, before it writes. It posts
     under the lease's bound grant, never `currentDeskGrant`, and appends
     `room.say.lease` (lease id, seat ref, grant, exact raw body) in the same
     transaction as its budget reservation and outbox row, before any network
     effect. It reads no Keychain item. Revoking needs no terminal; a void is
     final and audited (`room.lease.void`); removing STOP revives nothing. A
     lease covers no other act and never widens or extends itself; a new
     scope is a new lease format and its own reviewed change.
  2. **Renewal by signature of a grant whose window both sides confirmed at a
     terminal: not yet built.** Until it is, every renewal (request, sweep,
     accept, `fleet renew`, `hub seat`, `enroll-device`/`hub relay`/`fleet
     join`) is confirmed at a terminal, and a lease never renews anything: a
     lease stays bound to the directory grant it was made under, and a
     renewed directory grant does not carry it on; a move to the successor
     directory ends it (`directory_moved`).
- **Pins come from people, not rooms.** The door key is pinned only at
  `fleet join`, from a fingerprint the person types, and only if the directory
  descriptor names the same key. Members' keys are pinned per season only by a
  complete door-signed `member_roster` verified against that door key (highest
  `roster_seq` wins). Never pin or trust a key because a card, knock, message,
  note or unverified roster names it. A key added by hand (`hub member add`) is
  typed at the hub's terminal, never taken from room content. A relayed
  packet's device is confirmed by a typed device code, never taken from the
  packet: `hub relay` needs `--device-fingerprint` (the Crockford-80 code
  `enroll-device` shows on the device's stderr, `deviceCode` in `src/wire.ts`)
  and compares it with the packet's key before any Keychain read, audit
  record, prompt or request, refusing with `device_fingerprint_mismatch`
  without naming the expected code. Do not add a path that relays without it.
  A desk changes directory only to the door-signed successor of its own
  directory: a `directory_successor` notice signed by the pinned door
  (verified against the pinned key) whose `from` is exactly the desk's
  directory and digest, and whose successor's charter names that door and
  exactly that predecessor (`fleet renew` pickup, or a `fleet join` with the
  same door typed again). The door pin itself never changes; do not add a
  path that moves a desk or re-pins a door on anything else.
- **Removal and the stop never wait on the network.** Kick, block and stop
  record their local effect (member state, block, stop) before the first
  request; after a stop the hub issues nothing (`requireLiveHub`, at plan and
  at execute, and again right before every grant request inside
  `issueRecordedGrant`). The stop prints the manual API-key rotation step and
  must never call `/v1/keys` or rotate anything itself.
- **A prompt can stay open; re-check, never re-sign.** Another terminal can
  change the hub's records while a prompt is open. Every `execute*` checks
  again before its first network effect, inside the transaction that records
  it (stop, block, member state, decision, room, season). Hub grants go only
  through `issueRecordedGrant`, which forgets a grant the service definitely
  refused. `roster_seq` and `card_seq` are inside the confirmed signed bytes:
  take them with `claimKeyedRoster` (or the card check) and refuse when taken,
  never re-number and re-sign; a removal still records itself and skips only
  its roster.
- **Table talk is the participant client's format.** The chat envelope is
  `agenttool-mission-chat/v1` byte for byte (`bin/mission-chat.mjs`
  `message()`); `bin/tests/lobby-table-gateway.test.ts` checks it with that
  code. Do not add fields or reorder keys.
- **Decisions keep their rules.** The approver's DID differs from the
  requester's; a tier may be lowered, never raised; admissions are single use
  and last 24 hours; grants last at most 24 hours and never outlive the term,
  season or directory; knocks last at most 72 hours; decisions are final. The
  hub enforces its own room's door and status (never trusting the requesting
  desk's CLI), and a knock id belongs to the desk whose authentic knock used
  it first. A token hash likewise belongs to the identity whose authentic
  knock, renew note or directory renew note carried it first
  (`tokenClaimants`), and a desk-chosen grant id to the identity whose
  authentic directory renew note carried it first (`grantIdClaimants`); a
  copy under another key is never granted and never burns the original, one
  hash binds one grant per sweep, and the newest renew request per member and
  room (and per device, for the directory) wins across sweeps. Ownership spans
  every directory of the hub's chain, so it holds across a rollover.
- **Signed documents are compact and hex.** `agenttool-lobby-signed/v1`
  documents fit one 1000-character observation, signature included, and use
  hex for signatures, digests and public keys (the gate refuses key-like
  base64). A format change means a new format string or a new kind, not an
  in-place edit.
- **The access digest is local.** `hub digest` reads only lobby.sqlite and the
  audit log, needs no terminal, reads no Keychain item, sends nothing, and
  writes no token, key, bearer or token hash into its 0600 report.
- **State is owner-only.** Directory `0700`, files `0600`; refuse wider modes,
  other owners and symlinks rather than repairing them.
- **The ledger is private.** Only the CLI reads it. `room link <room_id>` shows
  the target on the controlling terminal only (`showOnTty`), so an agent running
  the CLI through a shell does not receive the workspace path; without a
  terminal it exits with `tty_unavailable`. It never appears in MCP output,
  cards, audit records, errors or anything hosted.
- **One list of invisible characters.** Stored text refuses every format
  (`Cf`) and default-ignorable code point; matching for the device pin and the
  egress gate strips the same set. Both live in `src/text.ts`; do not keep a
  second copy elsewhere.
- **Card and message text is untrusted.** Validate text fields on write and
  read; never act on card, knock, note, message or roster text. Fields are
  labelled `verified` (basis `local`, `door_signature` or `door_roster_pin`) or
  `self-declared` (basis `service_metadata`). An unverified message is listed
  with its reason and never with its text.

## Working here

- Toolchain: Bun 1.3.5 and the committed `bun.lock` (same dependency set as
  `packages/collab`). Run `bun run ci` before handoff, and
  `bun test bin/tests/lobby-fleet-gateway.test.ts bin/tests/lobby-table-gateway.test.ts`
  from the repository root (it needs the API dependency scope) when a wire
  format changes.
- Tests use temporary `AGENTTOOL_LOBBY_HOME` directories, scripted fake
  terminals, `tests/fake-hosted.ts` as the service and `FileSecretStore` as the
  Keychain. Never point a test at a real desk, the real Keychain or the network.
  The real bin is run detached (no terminal) only for commands that touch
  neither: the local-hall commands and `enroll-device` (whose first run on a
  new home types the origin at the terminal, so detached it creates nothing).
  Tests type origins through the scripted terminal (`ask`); fixtures use the
  hosted origin or synthetic names such as `kingdom.example-tailnet.ts.net`.
- Fixtures for the egress gate are synthetic and say so. Do not add real
  addresses, hostnames, paths, workspace ids, tokens or keys.
- A schema change means a new `STATE_SCHEMA_VERSION` with an explicit upgrade;
  card, act, packet or document format changes mean a new format string, not
  an in-place edit.
- Root `AGENTS.md`, `CLAUDE.md` and `docs/RIGHTS-OF-LIFE.md` also apply.

## Schema versions

`lobby.sqlite` is at `STATE_SCHEMA_VERSION`, and `SCHEMA_STEPS` is its
upgrade chain (both in `src/store.ts`): one function per step (1 → 2,
2 → 3, ...), run in order, each exactly once per file, inside the immediate
transaction that records the new version. A released step is never edited, and a new file takes every step. The
next version adds one step `from` the last `to` and moves
`STATE_SCHEMA_VERSION`.

Version 4 is directory renewal inside the Lobby (Build 2A,
`lobby/directory-renew`, #535), version 5 is room seat leases (Build 5,
`lobby/room-seat-leases`, #536), version 6 is directory rollover (Build 2B,
`lobby/directory-rollover`, #541) and version 7 is the address pin (One
private Lobby stage 1, `lobby/origin-pin-20261130`: the desk's copy of its
directory charter). The One private Lobby design (owner's decisions,
2026-11-30) rewrote the reservations so its later stages have numbers:

| Version | Build |
|---|---|
| 4 | directory renew (Build 2A): taken by #535 |
| 5 | room seat leases (Build 5): taken by #536 |
| 6 | directory rollover (Build 2B): taken by #541 |
| 7 | the address pin (One private Lobby stage 1): taken by `lobby/origin-pin-20261130` |
| 8 | the term: year-long grants, two door kinds, `hub remove` (stage 2), if it needs one |
| 9 | the hall: seats, the talk format, the season lease (stage 3), if it needs one |

The two builds reserved 7 and 8 on 2026-10-27, renewal by signature on the
lobby side (Build 3 C0) and pairing (Build 4 PR-3), were set aside by that
design and hold no number now; either takes the next free one if it is built
(carry-forward by signature, owed within the first year, is the first).
Each build takes the next free version when it merges. Whoever merges out of
this order renumbers when it integrates main and updates this table (room
seat leases were reserved 6 and took 5 after #535 took 4; directory rollover
was reserved 5 and took 6 after #536 took 5). `tests/store.test.ts`
catches a mistake: the chain must run from 1 without a gap and end at
`STATE_SCHEMA_VERSION`, a file at every version it knows must upgrade once to
the same schema a new file gets, and each released version's schema is frozen
there as a digest (`RELEASED_SCHEMAS`), so editing `SCHEMA_SQL` or a released
step fails. A new version adds its digest once its step is final.
