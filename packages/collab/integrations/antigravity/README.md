# Antigravity (`agy`) native integration (unreleased)

> **Compass:** [Collab boundary](../../README.md), [coordination skill](../../skills/coordinate-agent-work/SKILL.md).
> **Implements:** Native Antigravity plugin packaging (`.antigravity-plugin/plugin.json`, `mcp_config.json`, `hooks.json`), host process recognition (`agy` -> `antigravity`), one-shot reactive doorbell `listen.how`, and `PreInvocation` knock-tap hook.
> **Code:** `collab-knock-tap.ts`, `../../src/process-tree.ts`, `../../src/seat-ref.ts`, `../../src/verbs.ts`, `../claude-code/collab-doorbell-watch.ts`.
> **Tests:** `../../tests/antigravity-integration.test.ts`, `../../tests/process-tree.test.ts`, `../../tests/seat-ref.test.ts`, `../../tests/notes-arrive.test.ts`.

Antigravity (`agy`) mounts native plugins from directories containing `.antigravity-plugin/plugin.json`, loading their MCP server (`mcp_config.json`), skills (`skills/coordinate-agent-work/SKILL.md`), and hooks (`hooks.json`) together.

## Install and validate

Validate the package directory against Antigravity's loader before installing:

```bash
agy plugin validate --strict /path/to/packages/collab
agy plugin install /path/to/packages/collab
```

Or register the package directory in `~/.gemini/config/plugins.json`.

The bundled `mcp_config.json` launches `bun ${PLUGIN_ROOT}/dist/agenttool-collab-mcp.js`, which opens the shared local journal at `${XDG_DATA_HOME:-~/.local/share}/agenttool/collab.sqlite` (or `AGENTOOL_COLLAB_DB` if set).

## How Antigravity integrates with Collab

1. **Host recognition:** `agy` spawns stdio MCP servers as direct children (`comm=agy`) without forwarding `ANTIGRAVITY_*` variables into the MCP environment. On startup, `agenttool-collab-mcp` reads its direct parent via `nearestHost(process.pid)`, classifies `agy` as `host_kind: "antigravity"`, and writes `<session-id>.host.json`.
2. **Seat ref:** When `ANTIGRAVITY_CONVERSATION_ID` (UUID) is present in the environment (for example in shell commands, hooks, or a host build that forwards it), `defaultSeatRef` records `antigravity:<uuid>` unless `AGENTOOL_COLLAB_SEAT_REF` overrides it.
3. **Reactive doorbell (`listen.how`):** Under Antigravity, `collab_arrive` returns the one-shot watcher command in `listen.how`:

   ```bash
   bun .../integrations/claude-code/collab-doorbell-watch.ts \
     --session <session-id> --db <journal> --host-bin .../dist/agenttool-collab-host.js \
     --stdout --once --min-gap-ms 0
   ```

   Run it as a normal background shell command (not a daemon). It waits silently across idle cycles and exits `0` with one content-free ring line on stdout as soon as a routed event arrives, triggering Antigravity's reactive background-task wakeup. Read mail with `collab_inbox` and re-arm the command. Add `--open` if open-table broadcasts should also wake the session.
4. **`PreInvocation` knock-tap hook (`hooks.json`):** At the start of each user turn (`invocationNum === 0`), `collab-knock-tap.ts` runs `agenttool-collab-host knocks --host-ancestor auto --mark-tapped`. When new addressed notes wait for this `agy` process's bound session, it returns one `injectSteps` `systemMessage` naming only the count and sanitized sender labels, never report bodies. Follow-up calls within a tool loop (`invocationNum > 0`), held rests, multi-session ambiguity, sandbox-blocked `ps`, and any error return `{}` and exit `0`.

## Limits

- **Process-table visibility:** `nearestHost` and `knocks --host-ancestor` rely on `/bin/ps`. Inside a restricted sandbox that blocks `ps`, both fail closed (no host binding, quiet `{}` knock tap).
- **One session per `agy` process:** `knocks --host-ancestor` answers only when exactly one active bound session belongs to the owning `agy` process; otherwise it stays quiet.
- **No automatic session end on crash:** Stopping `agy` abruptly does not run `collab_done {outcome: "leave"}`; end sessions cleanly when leaving, or end stale sessions with `agenttool-collab-host end`.
