#!/usr/bin/env bun
/**
 * CLI for @agenttool/retro-doors RFC 1436 Gopher read-only door.
 *
 * Examples:
 *   bun bin/agenttool-gopher.ts get / --collab-db ./collab-v3.sqlite --data-db ./data.sqlite
 *   bun bin/agenttool-gopher.ts serve --collab-db ./collab-v3.sqlite --host 127.0.0.1 --port 7070
 */

import { resolveGopherSelector, startLoopbackGopherServer } from "../src/gopher.js";
import { AgentToolProjection } from "../src/projection.js";

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(
      [
        "agenttool-gopher — Read-only RFC 1436 Gopher door over local AgentTool state",
        "",
        "Commands:",
        "  get   <selector> --collab-db <path> [--lobby-db <path>] [--data-db <path>] [--notes-dir <path>]",
        "  serve --collab-db <path> [--lobby-db <path>] [--data-db <path>] [--notes-dir <path>]",
        "        [--host 127.0.0.1] [--port 7070]",
      ].join("\n"),
    );
    return;
  }

  const projection = new AgentToolProjection({
    collabDbPath: getFlag(rest, "--collab-db"),
    lobbyDbPath: getFlag(rest, "--lobby-db"),
    dataDbPath: getFlag(rest, "--data-db"),
    notesDir: getFlag(rest, "--notes-dir"),
    anchorLedgerPath: getFlag(rest, "--anchor-ledger"),
  });

  if (cmd === "get") {
    const selector = rest[0] && !rest[0].startsWith("--") ? rest[0] : "/";
    try {
      process.stdout.write(resolveGopherSelector(projection, selector));
    } finally {
      projection.close();
    }
    return;
  }

  if (cmd === "serve") {
    const host = getFlag(rest, "--host") ?? "127.0.0.1";
    const port = Number(getFlag(rest, "--port") ?? "7070");
    const server = await startLoopbackGopherServer(projection, { host, port });
    console.log(`agenttool-gopher listening on ${server.address} (read-only, authority=none)`);
    const shutdown = async () => {
      await server.close();
      projection.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  projection.close();
  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(`agenttool-gopher error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
