#!/usr/bin/env bun
/**
 * CLI for @agenttool/retro-doors IRCv3 read-only live watch door.
 *
 * Examples:
 *   bun bin/agenttool-irc-watch.ts stdio --collab-db ./collab-v3.sqlite
 *   bun bin/agenttool-irc-watch.ts serve --collab-db ./collab-v3.sqlite --host 127.0.0.1 --port 6667
 */

import { AgentToolProjection } from "../src/projection.js";
import {
  serveStdioIrcWatch,
  startTcpIrcWatchServer,
  startUnixIrcWatchServer,
} from "../src/irc/server.js";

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
        "agenttool-irc-watch — Strictly read-only IRCv3 live watch door over local AgentTool state",
        "",
        "Commands:",
        "  stdio --collab-db <path> [--lobby-db <path>] [--anchor-ledger <path>] [--poll-ms 0]",
        "        Speak IRCv3 directly over stdin/stdout (zero sockets; SSH-composable)",
        "  serve --collab-db <path> [--lobby-db <path>] [--anchor-ledger <path>]",
        "        [--host 127.0.0.1] [--port 6667] [--unix <socket>] [--poll-ms 500]",
      ].join("\n"),
    );
    return;
  }

  if (cmd !== "stdio" && cmd !== "serve") {
    throw new Error(`Unknown command: ${cmd}`);
  }

  const projection = new AgentToolProjection({
    collabDbPath: getFlag(rest, "--collab-db"),
    lobbyDbPath: getFlag(rest, "--lobby-db"),
    anchorLedgerPath: getFlag(rest, "--anchor-ledger"),
  });

  if (cmd === "stdio") {
    const pollMs = Number(getFlag(rest, "--poll-ms") ?? "0");
    try {
      await serveStdioIrcWatch(projection, { pollMs: Number.isFinite(pollMs) ? pollMs : 0 });
    } finally {
      projection.close();
    }
    return;
  }

  const unixSocket = getFlag(rest, "--unix");
  const host = getFlag(rest, "--host") ?? "127.0.0.1";
  const port = Number(getFlag(rest, "--port") ?? "6667");
  const pollMs = Number(getFlag(rest, "--poll-ms") ?? "500");

  const server = unixSocket
    ? await startUnixIrcWatchServer(projection, unixSocket, pollMs)
    : await startTcpIrcWatchServer(projection, { host, port, pollMs });

  console.log(`agenttool-irc-watch listening on ${server.address} (read-only, authority=none)`);
  const shutdown = async () => {
    await server.close();
    projection.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(`agenttool-irc-watch error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
