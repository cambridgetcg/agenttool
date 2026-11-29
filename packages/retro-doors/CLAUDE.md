# `@agenttool/retro-doors` — Contributor Map

> **Type:** orientation
> **Purpose:** Orient contributors working on `@agenttool/retro-doors`.
> **Evidence:** Package source and tests under `packages/retro-doors/`.

## Layout

- `src/sanitize.ts` — shared `AUTHORITY_BOUNDARY`, control-char stripping, safe filename/channel/nick helpers, loopback guard.
- `src/projection.ts` — single read-only projection kernel opening `collab-v3.sqlite`, `lobby.sqlite`, `data.sqlite` (`{ readonly: true, create: false }`), bounded `O_NONBLOCK` anchor ledger, and `O_NOFOLLOW` allowlisted `@agenttool/local-starter` notes.
- `src/gopher.ts` — RFC 1436 Gopher menu & selector projection + loopback server.
- `src/ninep/` — zero-dependency Plan 9 `9P2000` / `Styx` binary codec (`wire.ts`), ADR 0001 rooted VFS (`vfs.ts`), AgentTool tree + Linda slices (`tree.ts`), server (`server.ts`), and client (`client.ts`).
- `src/irc/` — RFC 1459/2812 + IRCv3 round-trip-checked wire codec (`wire.ts`) and read-only live watch server (`server.ts`).
- `bin/` — three standalone Bun CLI entrypoints (`agenttool-9p.ts`, `agenttool-irc-watch.ts`, `agenttool-gopher.ts`).
- `tests/` — hermetic unit, fuzz, static boundary (`boundary.test.ts`), and Go cross-language wire interop (`interop.test.ts` + `interop/main.go`) tests.

## Commands

```sh
cd packages/retro-doors
bun install --frozen-lockfile --ignore-scripts
bun run ci
```

Keep zero runtime dependencies and never weaken `tests/boundary.test.ts`.
