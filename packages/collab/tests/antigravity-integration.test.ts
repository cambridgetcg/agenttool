import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  formatKnockTapMessage,
  hookResultFor,
  sanitizeActorLabel,
} from "../integrations/antigravity/collab-knock-tap.js";
import { knockForHost } from "../src/host.js";
import { HOST_BINDING_FORMAT, writeHostBinding } from "../src/host-binding.js";
import { buildCollabMcpServer } from "../src/mcp.js";
import type { ProcessRecord, ProcessTable } from "../src/process-tree.js";
import { writeSessionCredentialFile } from "../src/session-file.js";
import { CollabStore } from "../src/store-notes.js";
import { COLLAB_PACKAGE_VERSION } from "../src/version.js";

const packageRoot = resolve(import.meta.dir, "..");
const hookScript = join(packageRoot, "integrations", "antigravity", "collab-knock-tap.ts");

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function record(pid: number, ppid: number, comm: string, args = comm): ProcessRecord {
  return { pid, ppid, started_at: `Thu Dec 10 14:00:${String(pid % 60).padStart(2, "0")} 2026`, comm, args };
}

function table(...records: ProcessRecord[]): ProcessTable {
  return new Map(records.map((entry) => [entry.pid, entry]));
}

describe("Antigravity native plugin layout", () => {
  test("ships valid manifest, mcp_config, hooks, and fits every MCP tool under Antigravity's 64-char name limit", async () => {
    const manifest = await Bun.file(join(packageRoot, ".antigravity-plugin", "plugin.json")).json();
    expect(manifest.name).toBe("agenttool-collab");
    expect(manifest.version).toBe(COLLAB_PACKAGE_VERSION);

    const mcpConfig = await Bun.file(join(packageRoot, "mcp_config.json")).json();
    const servers = Object.entries(mcpConfig.mcpServers as Record<string, { command: string; args: string[] }>);
    expect(servers).toHaveLength(1);
    const [serverName, serverSpec] = servers[0]!;
    expect(serverSpec.command).toBe("bun");
    expect(serverSpec.args).toEqual(["${PLUGIN_ROOT}/dist/agenttool-collab-mcp.js"]);

    // Antigravity prefixes plugin MCP tools as `mcp_<plugin>_<server>_<tool>` (max 64 chars).
    const work = tempDir("agenttool-agy-tools-");
    const store = new CollabStore(join(work, "collab.sqlite"));
    cleanup.push(() => store.close());
    const registered = (buildCollabMcpServer(store, { environment: {} }) as any)._registeredTools as Record<string, unknown>;
    const prefix = `mcp_${manifest.name}_${serverName}_`;
    for (const toolName of Object.keys(registered)) {
      expect(`${prefix}${toolName}`.length).toBeLessThanOrEqual(64);
    }

    const hooks = await Bun.file(join(packageRoot, "hooks.json")).json();
    const preInvocation = hooks["agenttool-collab-knock-tap"]?.PreInvocation;
    expect(Array.isArray(preInvocation)).toBe(true);
    expect(preInvocation).toHaveLength(1);
    expect(preInvocation[0].type).toBe("command");
    expect(preInvocation[0].command).toBe("bun ./integrations/antigravity/collab-knock-tap.ts");
    expect(existsSync(hookScript)).toBe(true);

    const pkg = await Bun.file(join(packageRoot, "package.json")).json();
    expect(pkg.files).toContain(".antigravity-plugin");
    expect(pkg.files).toContain("mcp_config.json");
    expect(pkg.files).toContain("hooks.json");
    expect(pkg.keywords).toContain("antigravity");
  });
});

describe("Antigravity host knocks and isolation", () => {
  test("knocks --host-ancestor matches an agy host binding and isolates a nested unbound agy", () => {
    const dir = tempDir("agenttool-agy-knocks-");
    const root = join(dir, "repo");
    mkdirSync(root);
    const dbPath = join(dir, "state", "collab.sqlite");
    const store = new CollabStore(dbPath);
    cleanup.push(() => store.close());

    const own = store.startSession({ root_path: root, actor: "agy-main" });
    const peer = store.startSession({ root_path: root, actor: "claude-peer" });
    const credPath = writeSessionCredentialFile(store.defaultSessionCredentialPath(own.session.id), own.credential);

    const agyHost = record(5000, 1, "/Users/person/.local/bin/agy", "agy");
    const mcpChild = record(5001, 5000, "bun", "bun dist/agenttool-collab-mcp.js");
    const hookProc = record(5010, 5000, "bun", "bun integrations/antigravity/collab-knock-tap.ts");
    const nestedAgy = record(5020, 5000, "agy", "agy -p --sandbox");
    const nestedHook = record(5021, 5020, "bun", "bun integrations/antigravity/collab-knock-tap.ts");
    const procTable = table(record(1, 0, "/sbin/launchd"), agyHost, mcpChild, hookProc, nestedAgy, nestedHook);

    writeHostBinding(dbPath, {
      format: HOST_BINDING_FORMAT,
      session_id: own.session.id,
      host_kind: "antigravity",
      host_pid: agyHost.pid,
      host_started_at: agyHost.started_at,
      mcp_pid: mcpChild.pid,
      credential_file_path: credPath,
      written_at: new Date().toISOString(),
    });

    store.appendReportForSession({
      ...peer.credential,
      idempotency_key: "agy-knock-1",
      kind: "observation",
      body: "secret body that must never enter a knock",
      to_session_id: own.session.id,
    });

    const first = knockForHost(dbPath, hookProc.pid, { process_table: () => procTable, mark_tapped: true });
    expect(first).not.toBeNull();
    expect(first!.session_id).toBe(own.session.id);
    expect(first!.new).toHaveLength(1);
    expect(first!.new[0]!.from_actor).toBe("claude-peer");
    const message = formatKnockTapMessage(first!);
    expect(message).toBe("Collab: 1 note addressed to you is waiting (from claude-peer). Read with collab_inbox.");
    expect(message).not.toContain("secret body");

    // Second tap on the same note sees no new items.
    const second = knockForHost(dbPath, hookProc.pid, { process_table: () => procTable, mark_tapped: true });
    expect(second).not.toBeNull();
    expect(second!.new).toHaveLength(0);
    expect(formatKnockTapMessage(second!)).toBeNull();

    // A nested agy with no binding stops at isHostProcess(nestedAgy) and never borrows the parent's knocks.
    const nested = knockForHost(dbPath, nestedHook.pid, { process_table: () => procTable, mark_tapped: false });
    expect(nested).toBeNull();
  });
});

describe("Antigravity PreInvocation knock-tap hook", () => {
  test("sanitizes actor labels, deduplicates senders, truncates past 4, and respects held rest", () => {
    expect(sanitizeActorLabel("  peer\n\x1b[31m-one\t ")).toBe("peer [31m-one");
    expect(sanitizeActorLabel("x".repeat(50))!.length).toBe(40);
    expect(sanitizeActorLabel("   ")).toBeNull();

    expect(formatKnockTapMessage({
      protocol: "agenttool.collab-knock/1",
      rest: { wake_on: [] },
      new: [{ seq: 1, kind: "report", from_actor: "peer", ref_id: "report_1" }],
    })).toBeNull();

    expect(formatKnockTapMessage({
      protocol: "agenttool.collab-knock/1",
      rest: { wake_on: ["addressed"] },
      new: [
        { seq: 1, from_actor: "alice" },
        { seq: 2, from_actor: "alice" },
        { seq: 3, from_actor: "bob" },
        { seq: 4, from_actor: "carol" },
        { seq: 5, from_actor: "dave" },
        { seq: 6, from_actor: "eve" },
      ],
    })).toBe("Collab: 6 notes addressed to you are waiting (from alice, bob, carol, dave and 1 more). Read with collab_inbox.");

    expect(JSON.parse(hookResultFor("Collab: 1 note addressed to you is waiting. Read with collab_inbox."))).toEqual({
      injectSteps: [
        { systemMessage: { systemMessage: "Collab: 1 note addressed to you is waiting. Read with collab_inbox." } },
      ],
    });
    expect(JSON.parse(hookResultFor(null))).toEqual({});
  });

  test("gates on invocationNum === 0, emits strict PreInvocationHookResult JSON, and fails open", () => {
    const dir = tempDir("agenttool-agy-hook-cli-");
    const fakeHost = join(dir, "fake-host.js");
    const invokedMarker = join(dir, "invoked.txt");
    writeFileSync(
      fakeHost,
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(invokedMarker)}, process.argv.slice(2).join(" "));
process.stdout.write(JSON.stringify({
  protocol: "agenttool.collab-knock/1",
  session_id: "session_00000000-0000-0000-0000-000000000001",
  liveness: "live",
  rest: null,
  waiting: 1,
  new: [{ seq: 9, kind: "report", from_actor: "gemini-backend", ref_id: "report_1" }],
}) + "\\n");
`,
    );
    chmodSync(fakeHost, 0o700);

    // Follow-up invocation inside a tool loop (invocationNum > 0) exits immediately without spawning host.
    const skipped = spawnSync(process.execPath, [hookScript, "--host-bin", fakeHost], {
      input: JSON.stringify({ invocationNum: 1, conversationId: "019b0000-0000-7000-8000-000000000002" }),
      encoding: "utf8",
    });
    expect(skipped.status).toBe(0);
    expect(JSON.parse(skipped.stdout)).toEqual({});
    expect(existsSync(invokedMarker)).toBe(false);

    // Start of turn (invocationNum === 0) queries host and injects strict PreInvocationHookResult.
    const tapped = spawnSync(process.execPath, [hookScript, "--host-bin", fakeHost], {
      input: JSON.stringify({ invocationNum: 0, conversationId: "019b0000-0000-7000-8000-000000000002" }),
      encoding: "utf8",
    });
    expect(tapped.status).toBe(0);
    expect(JSON.parse(tapped.stdout)).toEqual({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: "Collab: 1 note addressed to you is waiting (from gemini-backend). Read with collab_inbox.",
          },
        },
      ],
    });
    expect(readFileSync(invokedMarker, "utf8")).toContain("knocks --host-ancestor auto --mark-tapped");

    // Malformed stdin or missing host bin fails open with {} and exit 0.
    const badJson = spawnSync(process.execPath, [hookScript, "--host-bin", fakeHost], {
      input: "{not json",
      encoding: "utf8",
    });
    expect(badJson.status).toBe(0);
    expect(JSON.parse(badJson.stdout)).toEqual({});

    const missingHost = spawnSync(process.execPath, [hookScript, "--host-bin", join(dir, "missing.js")], {
      input: JSON.stringify({ invocationNum: 0 }),
      encoding: "utf8",
    });
    expect(missingHost.status).toBe(0);
    expect(JSON.parse(missingHost.stdout)).toEqual({});
  });
});
