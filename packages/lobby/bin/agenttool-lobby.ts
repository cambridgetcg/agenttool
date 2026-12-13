#!/usr/bin/env bun
import { runCli } from "../src/cli.js";
import { MacKeychainStore } from "../src/keychain.js";
import { askOnTty, confirmOnTty, showOnTty, terminalAvailable } from "../src/tty.js";

// Anything this process creates is owner-only, including SQLite sidecars.
process.umask(0o077);

const code = await runCli(process.argv.slice(2), {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  env: process.env,
  confirm: (request) => confirmOnTty(request),
  // A new home's service origin is typed here, at /dev/tty, and nowhere else.
  ask: (request) => askOnTty(request),
  showOnTty: (text) => showOnTty(text),
  // Consequential fleet acts plan only when a controlling terminal exists.
  hasTerminal: () => terminalAvailable(),
  // The only place the package hands over the runtime's fetch. Every request
  // goes to this home's pinned origin through src/hosted.ts; the MCP server never gets it.
  fetchImpl: (url, init) => globalThis.fetch(url, init),
  // The hub's project bearer and door key: the macOS login Keychain, read by
  // this CLI only through /usr/bin/security (src/keychain.ts).
  keychain: new MacKeychainStore(),
});
process.exit(code);
