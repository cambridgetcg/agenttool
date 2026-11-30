#!/usr/bin/env bun
/**
 * CLI for @agenttool/retro-doors Plan 9 (9P2000 / Styx) door.
 *
 * Examples:
 *   bun bin/agenttool-9p.ts stdio --collab-db ./collab-v3.sqlite --data-db ./data.sqlite
 *   bun bin/agenttool-9p.ts serve --collab-db ./collab-v3.sqlite --host 127.0.0.1 --port 5640
 *   bun bin/agenttool-9p.ts tree 127.0.0.1:5640 / --aname collab/ws_demo
 */

import { AgentToolProjection } from "../src/projection.js";
import { NinePClient, SocketTransport } from "../src/ninep/client.js";
import { serveStdio9P, startTcp9PServer, startUnix9PServer } from "../src/ninep/server.js";
import { createAgentTool9PResolver } from "../src/ninep/tree.js";
import { DMDIR } from "../src/ninep/wire.js";

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function positionalArgs(args: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a.startsWith("--")) {
      i += 1;
      continue;
    }
    out.push(a);
  }
  return out;
}

async function connectClient(addr: string, aname: string): Promise<NinePClient> {
  const transport = addr.startsWith("unix:")
    ? await SocketTransport.connectUnix(addr.slice("unix:".length))
    : (() => {
        const lastColon = addr.lastIndexOf(":");
        if (lastColon <= 0) throw new Error(`Expected host:port or unix:/path, got: ${addr}`);
        const host = addr.slice(0, lastColon);
        const port = Number(addr.slice(lastColon + 1));
        if (!Number.isInteger(port) || port <= 0) throw new Error(`Invalid port in ${addr}`);
        return SocketTransport.connectTcp(host, port);
      })();
  const client = new NinePClient(await transport);
  await client.version();
  await client.attach(aname);
  return client;
}

async function printTree(client: NinePClient, path: string, indent = ""): Promise<void> {
  const entries = await client.readdir(path);
  for (const e of entries) {
    const isDir = (e.mode & DMDIR) !== 0;
    const childPath = path === "/" ? `/${e.name}` : `${path}/${e.name}`;
    console.log(`${indent}${e.name}${isDir ? "/" : ` (${e.length} B)`}`);
    if (isDir) await printTree(client, childPath, `${indent}  `);
  }
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(
      [
        "agenttool-9p — Read-only Plan 9 (9P2000/Styx) door over local AgentTool state",
        "",
        "Commands:",
        "  stdio --collab-db <path> [--lobby-db <path>] [--data-db <path>] [--notes-dir <path>] [--anchor-ledger <path>]",
        "        Serve binary 9P2000 over stdin/stdout (Plan 9 u9fs/SSH mode, zero sockets)",
        "  serve --collab-db <path> [--lobby-db <path>] [--data-db <path>] [--notes-dir <path>] [--anchor-ledger <path>]",
        "        [--host 127.0.0.1] [--port 5640] [--unix <socket>]",
        "  ls    <host:port|unix:path> [path] [--aname <root>]",
        "  cat   <host:port|unix:path> <path> [--aname <root>]",
        "  tree  <host:port|unix:path> [path] [--aname <root>]",
      ].join("\n"),
    );
    return;
  }

  if (cmd === "stdio" || cmd === "serve") {
    const projection = new AgentToolProjection({
      collabDbPath: getFlag(rest, "--collab-db"),
      lobbyDbPath: getFlag(rest, "--lobby-db"),
      dataDbPath: getFlag(rest, "--data-db"),
      notesDir: getFlag(rest, "--notes-dir"),
      anchorLedgerPath: getFlag(rest, "--anchor-ledger"),
    });
    const resolveRoot = createAgentTool9PResolver(projection);

    if (cmd === "stdio") {
      try {
        await serveStdio9P(resolveRoot);
      } finally {
        projection.close();
      }
      return;
    }

    const unixSocket = getFlag(rest, "--unix");
    const host = getFlag(rest, "--host") ?? "127.0.0.1";
    const port = Number(getFlag(rest, "--port") ?? "5640");
    const server = unixSocket
      ? await startUnix9PServer(resolveRoot, unixSocket)
      : await startTcp9PServer(resolveRoot, { host, port });

    console.log(`agenttool-9p listening on ${server.address} (read-only, authority=none)`);
    const shutdown = async () => {
      await server.close();
      projection.close();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  const aname = getFlag(rest, "--aname") ?? "";
  const pos = positionalArgs(rest);
  const addr = pos[0];
  if (!addr) throw new Error(`Missing address for ${cmd}`);

  const client = await connectClient(addr, aname);
  try {
    if (cmd === "ls") {
      const entries = await client.readdir(pos[1] ?? "/");
      for (const e of entries) {
        const isDir = (e.mode & DMDIR) !== 0;
        console.log(`${isDir ? "d" : "-"} ${String(e.length).padStart(7)} ${e.name}${isDir ? "/" : ""}`);
      }
    } else if (cmd === "cat") {
      const target = pos[1];
      if (!target) throw new Error("Missing file path for cat");
      process.stdout.write(await client.readText(target));
    } else if (cmd === "tree") {
      const target = pos[1] ?? "/";
      console.log(target);
      await printTree(client, target, "  ");
    } else {
      throw new Error(`Unknown command: ${cmd}`);
    }
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(`agenttool-9p error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
