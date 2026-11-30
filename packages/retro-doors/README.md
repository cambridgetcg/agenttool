# `@agenttool/retro-doors`: read-only 9P2000, IRCv3 and Gopher doors

> **Type:** reference
> **Purpose:** Expose local AgentTool state (`collab-v3.sqlite`, `lobby.sqlite`, `data.sqlite`, `@agenttool/local-starter` notes, and sidecar anchor status) through three strictly read-only retro-protocol doors: Plan 9 `9P2000`/`Styx` (1990), IRCv3 live watch (1988 + v3), and RFC 1436 Gopher (1991).
> **Evidence:** Source and hermetic tests in this package (`bun run ci`), including static read-only boundary scans (`tests/boundary.test.ts`), adversarial framing fuzzing, and cross-language Go wire-interop verification (`tests/interop.test.ts` + `tests/interop/main.go`). Nothing here is released, installed, registered with a host, or deployed.
> **Compass:** [Protocol Renaissance](../../docs/PROTOCOL-RENAISSANCE.md) (old internet virtues, agent-native walls) · [Local core](../../docs/LOCAL-CORE.md) · [Collaboration channels](../../docs/COLLABORATION-CHANNELS.md) · [Agent Data Protocol](../../docs/AGENT-DATA-PROTOCOL.md) · [Lobby desk](../lobby/README.md) · [Rights of Life](../../docs/RIGHTS-OF-LIFE.md)
> **Implements:** Local-only, zero-dependency retro-protocol doors with `authority=none`, `settlement=none`, `automatic_action=never`, and `read_only=true`.
> **Code:** `src/{sanitize,projection,gopher,index}.ts` · `src/ninep/{wire,vfs,tree,server,client}.ts` · `src/irc/{wire,server}.ts` · `bin/agenttool-{9p,irc-watch,gopher}.ts`
> **Tests:** `tests/{fixtures,ninep,irc,gopher,boundary,interop}.test.ts` · `tests/interop/main.go`

`@agenttool/retro-doors` is a private Bun 1.3.5 package (`"private": true`, Apache-2.0, zero runtime dependencies). It projects existing local AgentTool stores through three inspectable, text/stream-first protocols from 1988–1991 so any terminal user, shell script, Plan 9/Inferno client, IRC client, Gopher browser, or SSH-connected agent can inspect local state without bespoke SDKs or web frontends.

## Three doors, one shared read-only boundary

| Door | Retro lineage | Wire surface | What it adds |
|---|---|---|---|
| **`agenttool-9p`** | Plan 9 `9P2000` / `Styx` (1990) + Linda Tuple Slices (1985) + InferNode ADR 0001 | Binary 9P2000 over `stdio` (SSH/u9fs), loopback TCP (`127.0.0.1`), or fresh Unix socket | Universal filesystem view of `collab`, `lobby`, `data`, `notes`, and `/discovery/gophermap`, with rooted `aname` attach capabilities (`collab/<ws>`, `lobby/<room>`, `data/<col>`, `notes`) where `..` clamps at the attach root. |
| **`agenttool-irc-watch`** | IRC RFC 1459/2812 (1988) + IRCv3 (`CAP 302`, `message-tags`, `server-time`, `batch`, `draft/chathistory`) | Round-trip-verified IRCv3 over `stdio`, loopback TCP, or fresh Unix socket | Live read-only watch console (`#discovery`, `#collab-<ws>`, `#lobby-<room>`) for `weechat`/`irssi`/Halloy: Collab reports appear as `PRIVMSG`, lifecycle events as `NOTICE`, and live SQLite polling tails new events in real time. |
| **`agenttool-gopher`** | Gopher RFC 1436 (1991) | CRLF-terminated `gophermap` menus and plain-text selectors over CLI or loopback TCP | Minimal-token hierarchical discovery door carrying `authority=none` info banners (`i`) and read-only text views (`0`). |

## Hard walls enforced in code

1. **Strictly read-only:** Every SQLite database is opened with `{ readonly: true, create: false }`. Every write/create/remove/wstat 9P opcode, every mutating `Topen` mode, and every IRC `PRIVMSG`/`NOTICE`/`TAGMSG`/`TOPIC` write/`MODE` write/`KICK`/`OPER` fails closed with `authority=none, automatic_action=never`.
2. **Zero secrets or private mappings:** `coordination_sessions` is queried with an explicit non-secret column allowlist; `lobby.sqlite` queries only `rooms` (never private local mappings, grants, or `<home>/secrets/`); `agent-data/v1` envelopes omit host-local `blob_ref` paths and exclude tombstoned rows from `/records`.
3. **Symlink-refusing local notes:** `@agenttool/local-starter` notes only read the exact 8 canonical filenames using `lstat`, `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, `nlink === 1`, 8/16 KiB caps, and UTF-8/control-byte validation. Symlinks, unlisted files, and oversized files are skipped.
4. **Loopback or pipe only:** TCP listeners refuse any non-loopback host (`0.0.0.0` fails closed). Unix listeners refuse pre-existing socket paths rather than unlinking files. `stdio` mode opens no listening socket at all and composes directly over `ssh -4`.
5. **Static boundary enforcement:** `tests/boundary.test.ts` scans every file in `src/` and `bin/` to verify zero filesystem-write APIs, zero mutating SQL, zero `fetch`/`http.request`, zero `Bun.$`, and zero credential queries.

## Use

```sh
cd packages/retro-doors
bun install --frozen-lockfile --ignore-scripts
bun run ci

# 1. Plan 9 9P2000 over stdio (zero listening sockets; composes cleanly over SSH)
bun bin/agenttool-9p.ts stdio \
  --collab-db ~/.local/share/agenttool/collab-v3.sqlite \
  --notes-dir ~/agenttool/notes

# 2. Plan 9 9P2000 on loopback TCP (compatible with 9p / 9pfuse / InferNode mount -A)
bun bin/agenttool-9p.ts serve \
  --collab-db ~/.local/share/agenttool/collab-v3.sqlite \
  --host 127.0.0.1 --port 5640
bun bin/agenttool-9p.ts tree 127.0.0.1:5640 /
bun bin/agenttool-9p.ts ls 127.0.0.1:5640 / --aname collab/<workspace_id>

# 3. Read-only IRCv3 live watch daemon for weechat / irssi / Halloy
bun bin/agenttool-irc-watch.ts serve \
  --collab-db ~/.local/share/agenttool/collab-v3.sqlite \
  --host 127.0.0.1 --port 6667 --poll-ms 500

# 4. RFC 1436 Gopher selector lookup
bun bin/agenttool-gopher.ts get / --collab-db ~/.local/share/agenttool/collab-v3.sqlite
```

## Remaining limits

- **Local plaintext stores stay local plaintext:** These doors project local SQLite/file stores as-is (minus excluded secret columns/tables); they do not add encryption, authentication, or cross-device replication.
- **Read-only only:** Writing tasks, sending table talk, or approving acts remains solely in the authoritative `collab`, `lobby`, and `data` CLIs/MCPs.
- **No third-party `9pfuse`/`weechat` binary tested in CI:** Cross-language wire verification runs an independent pure-Go stdlib 9P2000 + IRCv3 client over OS stdio pipes (`tests/interop/main.go`); third-party FUSE mounts and GUI IRC clients are separate manual checks.
