import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildCollabMcpServer } from "../src/mcp.js";
import { CollabStore } from "../src/store-notes.js";
import {
  BUILT_NOTE_VERBS,
  FULL_PROFILE_BRIDGE,
  NOTE_PRINCIPLES,
  NOTE_VERBS,
  notesInstructions,
  toolsProfile,
} from "../src/verbs.js";
import { COLLAB_PACKAGE_VERSION } from "../src/version.js";
import { resolveRevision, skipMissingReason, skipNotice } from "./compat/revisions.js";

// The tools profile switch and the two instruction texts (Collab Notes spec 9).

const packageRoot = resolve(import.meta.dir, "..");
const repositoryRoot = spawnSync("git", ["-C", packageRoot, "rev-parse", "--show-toplevel"], { encoding: "utf8" })
  .stdout.trim();
/** The revision whose 36 tools the full profile must keep, by name and input schema (spec 1, 9). */
const BASE_REVISION = "a8799aad";
const LEGACY_TOOLS = 36;

/**
 * What declared rest and knocks change in those 36, and nothing else: one
 * tool more, one closing sentence on the four tools whose result names an
 * addressee, and collab_next's last sentence (the addressed-waiting count and
 * four-state liveness). Every field of every legacy tool but its description
 * stays byte for byte; descriptions are prose, so they may be edited.
 */
const REST_TOOLS = ["collab_session_rest"];
/**
 * Read-only RFC 6962 Merkle proof tool added in the full profile alongside the
 * optional expected_root / expected_tree_size checks on collab_journal_verify.
 */
const MERKLE_TOOLS = ["collab_journal_proof"];
/**
 * Optional input fields added to a legacy tool since, each pinned here to its exact
 * JSON Schema so that neither it nor any other field can drift: time/1 step 4's
 * compare-and-swap on report append, and optional Merkle expectation checks on
 * collab_journal_verify. A listed field sits just before binding_key and is never required.
 */
const ADDED_INPUT_FIELDS: Record<string, Record<string, unknown>> = {
  collab_workspace_status: {
    fields: {
      description: 'Optional projection for recent_reports: "full" (the default) returns full report bodies; '
        + '"headers" returns compact report headers (first-line summary and body_chars) without bodies.',
      type: "string",
      enum: ["full", "headers"],
    },
  },
  collab_task_create: {
    eta_at: {
      description: "Optional time/1 §6 reference-clock ETA (RFC 3339 timestamp with seconds and timezone, for example 2026-11-27T15:45:00Z). "
        + "Unfinished tasks read overdue once observed_at reaches eta_at + max(10m, floor(estimate / 2)).",
      type: "string",
    },
    check_back_at: {
      description: "Optional time/1 §6 reference-clock instant when the waiter will check back if nothing arrives "
        + "(RFC 3339 timestamp with seconds and timezone, for example 2026-11-27T16:00:00Z).",
      type: "string",
    },
  },
  collab_task_progress: {
    eta_at: {
      description: "Optional time/1 §6 reference-clock ETA update (RFC 3339 timestamp with seconds and timezone), or null to clear.",
      anyOf: [{ type: "string" }, { type: "null" }],
    },
    check_back_at: {
      description: "Optional time/1 §6 check-back instant update (RFC 3339 timestamp with seconds and timezone), or null to clear.",
      anyOf: [{ type: "string" }, { type: "null" }],
    },
  },
  collab_report_append: {
    expected_head_sequence: {
      description: "Optional compare-and-swap: the event_sequence of the last report you read (from collab_report_list, "
        + "events.next_anchor.sequence, or collab_inbox with include all; not head_sequence). If another session or "
        + "the person desk posted any report after it (notes, reports, task completion summaries, review requests or "
        + "verdicts, proposals or ballots, whoever addressed), nothing is written and head_moved returns reports_since "
        + "and missed_report_ids; read them with collab_report_list, then send again. Your own reports and non-report "
        + "events (sessions, claims, leases, task creation/progress/blockers, handoff offers, person proposal acts) do "
        + "not count. On success, compared_at_sequence echoes the checked value.",
      type: "integer",
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    },
    also_to_session_ids: {
      description: "Optional additional session IDs (at most 8) to route this report to alongside to_session_id; "
        + "payload-only routing, not access control.",
      maxItems: 8,
      type: "array",
      items: {
        type: "string",
        minLength: 1,
      },
    },
    eta_at: {
      description: "Optional time/1 §6 reference-clock ETA (RFC 3339 timestamp with seconds and timezone, for example 2026-11-27T15:45:00Z). "
        + "Reads compute overdue once observed_at reaches eta_at + max(10m, floor(estimate / 2)).",
      type: "string",
    },
    check_back_at: {
      description: "Optional time/1 §6 reference-clock instant when the waiter will check back if nothing arrives "
        + "(RFC 3339 timestamp with seconds and timezone, for example 2026-11-27T16:00:00Z).",
      type: "string",
    },
  },
  collab_journal_verify: {
    expected_root: {
      description: "Optional RFC 6962 Merkle root (64 lowercase hex) to compare against the verified journal.",
      type: "string",
      pattern: "^[0-9a-f]{64}$",
    },
    expected_tree_size: {
      description: "Optional event count to compare against the verified journal tree_size.",
      type: "integer",
      minimum: 0,
      maximum: Number.MAX_SAFE_INTEGER,
    },
  },
  collab_report_list: {
    fields: {
      description: 'Optional report projection: "full" (the default) returns full report bodies; '
        + '"headers" returns compact headers (first-line summary and body_chars) without bodies.',
      type: "string",
      enum: ["full", "headers"],
    },
  },
};
const ADDRESSEE_HINT =
  "The result's addressee is the addressed session's state at this call, replays included: delivery tap (live), "
  + "wake (resting with wake_on addressed), held (resting otherwise, or stale) or none (ended). "
  + "A hint: it blocks nothing and promises no delivery.";
const BASE_LIVENESS_SENTENCE =
  "Session liveness and task assignee_liveness are a derived view (stale after 6 hours unseen), never a status change.";
const REST_DESCRIPTIONS: Record<string, (base: string) => string> = {
  collab_handoff_offer: (base) => `${base} A bound session's offer names to_session_id: ${ADDRESSEE_HINT}`,
  collab_report_append: (base) => `${base} With to_session_id: ${ADDRESSEE_HINT}`,
  collab_task_complete: (base) => `${base} With review_requested_session_id: ${ADDRESSEE_HINT}`,
  collab_task_review: (base) => `${base} The review result is addressed to the reporter: ${ADDRESSEE_HINT}`,
  collab_next: (base) => base.replace(
    BASE_LIVENESS_SENTENCE,
    "A bound session's addressed_waiting counts notes addressed to it that it has not read "
      + "(addressed reports, review requests and results, session handoff offers; never its own); "
      + "it falls as collab_cursor_ack advances, or as collab_inbox shows them. Session liveness and task assignee_liveness are a derived view, "
      + "never a status change: ended, else resting while a declared rest is unexpired, else stale after 6 hours unseen, else live.",
  ),
};

const work = mkdtempSync(join(tmpdir(), "agenttool-collab-surface-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

function inProcess(environment: Record<string, string>) {
  const directory = mkdtempSync(join(work, "store-"));
  const store = new CollabStore(join(directory, "collab.sqlite"));
  try {
    const server = buildCollabMcpServer(store, { environment }) as any;
    return { tools: Object.keys(server._registeredTools).sort(), server };
  } finally {
    store.close();
  }
}

type ToolCall = { name: string; arguments: Record<string, unknown> };

/**
 * A short stdio session with an MCP entry point: the initialize result,
 * tools/list, and the results of any tool calls, made in order from a
 * working directory of their own.
 */
async function stdio(
  entry: string,
  environment: Record<string, string> = {},
  calls: (directory: string) => ToolCall[] = () => [],
) {
  const directory = mkdtempSync(join(work, "stdio-"));
  mkdirSync(join(directory, "home"));
  const child = Bun.spawn([process.execPath, entry], {
    cwd: directory,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: join(directory, "home"),
      TMPDIR: tmpdir(),
      AGENTOOL_COLLAB_DB: join(directory, "collab.sqlite"),
      ...environment,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let nextId = 1;
  const stdin = child.stdin as { write(text: string): void; flush(): void };
  const request = async (method: string, params: Record<string, unknown>) => {
    const id = nextId++;
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    stdin.flush();
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const newline = buffered.indexOf("\n");
      if (newline >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (!line) continue;
        const message = JSON.parse(line) as { id?: number; result?: any; error?: unknown };
        if (message.id === id) {
          if (message.error) throw new Error(JSON.stringify(message.error));
          return message.result;
        }
        continue;
      }
      const next = await reader.read();
      if (next.done) throw new Error(`MCP closed during ${method}: ${await new Response(child.stderr).text()}`);
      buffered += decoder.decode(next.value, { stream: true });
    }
    throw new Error(`MCP ${method} timed out`);
  };
  try {
    const initialized = await request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "agenttool-collab-surface-test", version: "0.0.0" },
    });
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`);
    stdin.flush();
    const listed = await request("tools/list", {}) as { tools: Array<Record<string, unknown> & { name: string }> };
    const results: Array<{ isError?: boolean; content: Array<{ text: string }>; structuredContent?: Record<string, any> }> = [];
    for (const toolCall of calls(directory)) results.push(await request("tools/call", toolCall));
    return { initialized, tools: listed.tools, results };
  } finally {
    child.kill();
    await child.exited;
  }
}

/**
 * Whether a8799aad is here to compare with. Where the package is projected
 * without that history, the comparison fails, unless COLLAB_COMPAT_SKIP_MISSING
 * gives a reason to skip it, which is printed (tests/compat/revisions.ts).
 */
const baseMissing = resolveRevision(repositoryRoot || packageRoot, BASE_REVISION, "golden").missing !== null;
const skipBase = baseMissing && skipMissingReason() !== null;
if (skipBase) console.warn(skipNotice(BASE_REVISION, skipMissingReason()!));

/** a8799aad's committed MCP bundle, which runs with no install. */
function baseBundle(): string {
  const shown = spawnSync("git", ["-C", repositoryRoot, "show", `${BASE_REVISION}:packages/collab/dist/agenttool-collab-mcp.js`], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (shown.status !== 0) {
    throw new Error(`${BASE_REVISION} is not in this clone (fetch-depth: 0 is needed): ${shown.stderr}`);
  }
  const path = join(work, "base-mcp.js");
  writeFileSync(path, shown.stdout);
  return path;
}

const source = join(packageRoot, "bin", "agenttool-collab-mcp.ts");

/** A tools/list entry without its prose description. */
function withoutDescription(tool: Record<string, any>): Record<string, any> {
  const { description: _description, ...rest } = tool;
  return rest;
}

describe("the tools profile", () => {
  test.skipIf(skipBase)("full keeps every existing tool's name, schema and annotations, and adds the verbs built so far", async () => {
    const [base, mine] = await Promise.all([stdio(baseBundle()), stdio(source)]);
    expect(base.tools.length).toBe(LEGACY_TOOLS);
    const mineByName = new Map(mine.tools.map((tool) => [tool.name, tool]));
    for (const tool of base.tools) {
      const rest = REST_DESCRIPTIONS[tool.name];
      let expected: Record<string, any> = rest ? { ...tool, description: rest(tool.description as string) } : tool;
      // Each listed change is really one: a rule that changed nothing would hide a drift.
      if (rest) expect(expected.description).not.toBe(tool.description);
      const added = ADDED_INPUT_FIELDS[tool.name];
      if (added) {
        const mineTool = mineByName.get(tool.name) as Record<string, any>;
        const properties: Record<string, unknown> = {};
        for (const [name, value] of Object.entries(expected.inputSchema.properties as Record<string, unknown>)) {
          if (name === "binding_key") Object.assign(properties, added);
          properties[name] = value;
        }
        expected = { ...expected, inputSchema: { ...expected.inputSchema, properties } };
        for (const field of Object.keys(added)) {
          expect(Object.hasOwn((tool as Record<string, any>).inputSchema.properties, field)).toBe(false);
          expect((mineTool.inputSchema.required ?? []).includes(field)).toBe(false);
        }
      }
      const mineEntry = mineByName.get(tool.name) as Record<string, any>;
      // Declared rest's addressee hint is still said where a result names an addressee.
      if (rest && tool.name !== "collab_next") expect(mineEntry.description).toContain(ADDRESSEE_HINT);
      expect(JSON.stringify(withoutDescription(mineEntry))).toBe(JSON.stringify(withoutDescription(expected)));
    }
    expect(mine.tools.map((tool) => tool.name).sort())
      .toEqual([...base.tools.map((tool) => tool.name), ...REST_TOOLS, ...MERKLE_TOOLS, ...BUILT_NOTE_VERBS].sort());
  }, 60_000);

  test("notes lists exactly the verbs built so far and collab_journal_verify", async () => {
    const expected = [...BUILT_NOTE_VERBS, "collab_journal_verify"].sort();
    expect(inProcess({ AGENTOOL_COLLAB_TOOLS: "notes" }).tools).toEqual(expected);
    expect(inProcess({ AGENTTOOL_COLLAB_TOOLS: "notes" }).tools).toEqual(expected);
    expect(inProcess({ AGENTOOL_COLLAB_TOOLS: "notes", AGENTTOOL_COLLAB_TOOLS: "notes" }).tools).toEqual(expected);
    expect(inProcess({}).tools.length).toBe(LEGACY_TOOLS + REST_TOOLS.length + MERKLE_TOOLS.length + BUILT_NOTE_VERBS.length);
    expect(inProcess({ AGENTOOL_COLLAB_TOOLS: "full" }).tools.length).toBe(LEGACY_TOOLS + REST_TOOLS.length + MERKLE_TOOLS.length + BUILT_NOTE_VERBS.length);
    const listed = await stdio(source, { AGENTOOL_COLLAB_TOOLS: "notes" });
    expect(listed.tools.map((tool) => tool.name).sort()).toEqual(expected);
    // The verbs write (a session, a purpose, view state), so they are not read-only;
    // collab_done can end the session, so it says it may destroy.
    for (const tool of listed.tools.filter((item) => item.name !== "collab_journal_verify")) {
      expect(tool.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: tool.name === "collab_done",
        idempotentHint: false,
        openWorldHint: false,
      });
    }
  }, 60_000);

  test("the verbs take no workspace id, key, version, lease, anchor or cursor (spec 5)", () => {
    const { server } = inProcess({ AGENTOOL_COLLAB_TOOLS: "notes" });
    const bookkeeping = ["workspace_id", "idempotency_key", "expected_version", "lease_id", "anchor", "after_anchor", "known_cursor", "expected_cursor_version"];
    for (const verb of BUILT_NOTE_VERBS) {
      const keys = Object.keys(server._registeredTools[verb].inputSchema.shape);
      expect(keys).toContain("binding_key");
      for (const field of bookkeeping) expect(keys).not.toContain(field);
    }
  });

  test("an unknown or conflicting value refuses to start, naming full | notes", () => {
    expect(toolsProfile({})).toBe("full");
    expect(toolsProfile({ AGENTOOL_COLLAB_TOOLS: "" })).toBe("full");
    expect(() => inProcess({ AGENTOOL_COLLAB_TOOLS: "minimal" })).toThrow("full | notes");
    expect(() => inProcess({ AGENTOOL_COLLAB_TOOLS: "notes", AGENTTOOL_COLLAB_TOOLS: "full" })).toThrow("full | notes");
    for (const environment of [{ AGENTOOL_COLLAB_TOOLS: "Notes" }, { AGENTOOL_COLLAB_TOOLS: "full", AGENTTOOL_COLLAB_TOOLS: "notes" }]) {
      const directory = mkdtempSync(join(work, "refuse-"));
      const run = spawnSync(process.execPath, [source], {
        cwd: directory,
        env: { PATH: process.env.PATH ?? "", HOME: directory, AGENTOOL_COLLAB_DB: join(directory, "collab.sqlite"), ...environment },
        encoding: "utf8",
        input: "",
        timeout: 20_000,
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("full | notes");
    }
  }, 60_000);
});

describe("refusals through the real entry point", () => {
  test("every out-of-range input gets the verbs' {code, message, remedy}, not the SDK's validation text", async () => {
    const { results } = await stdio(source, {}, (directory) => [
      // The working directory is not a git worktree, so no root is guessed.
      { name: "collab_arrive", arguments: { purpose: "probe the bounds", name: "probe" } },
      { name: "collab_arrive", arguments: { purpose: "probe the bounds", name: "probe", root_path: directory } },
      { name: "collab_inbox", arguments: { wait_seconds: 45 } },
      { name: "collab_inbox", arguments: { wait_seconds: 1.5 } },
      { name: "collab_inbox", arguments: { limit: 0 } },
      { name: "collab_inbox", arguments: { limit: 51 } },
      { name: "collab_inbox", arguments: { about: "" } },
      { name: "collab_inbox", arguments: { about: "x".repeat(301) } },
      { name: "collab_inbox", arguments: { include: "everything" } },
      { name: "collab_inbox", arguments: { format: "xml" } },
      { name: "collab_arrive", arguments: { purpose: "x".repeat(5000) } },
      { name: "collab_arrive", arguments: { purpose: "" } },
      { name: "collab_inbox", arguments: { binding_key: "not a key" } },
      // A missing purpose, the likeliest first mistake, is the verb's refusal too.
      { name: "collab_arrive", arguments: { root_path: directory } },
      { name: "collab_note", arguments: { text: "bad cas", expected_head_sequence: -1 } },
    ]);
    const refusals = results.filter((_, index) => index !== 1);
    expect(results[1]!.isError).toBeUndefined();
    const codes = refusals.map((result) => {
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).not.toContain("Input validation error");
      const content = result.structuredContent!;
      expect(typeof content.message).toBe("string");
      expect(content.remedy).toBeObject();
      expect("tool" in content.remedy || typeof content.remedy.say === "string").toBe(true);
      return content.code;
    });
    expect(codes).toEqual([
      "root_path_required",
      "invalid_wait_seconds",
      "invalid_wait_seconds",
      "invalid_limit",
      "invalid_limit",
      "invalid_about",
      "too_long",
      "invalid_include",
      "invalid_format",
      "too_long",
      "invalid_purpose",
      "invalid_binding_key",
      "invalid_purpose",
      "invalid_expected_head_sequence",
    ]);
    // A number out of range comes back as a ready call with the nearest value that works.
    expect(refusals[1]!.structuredContent!.remedy).toEqual({ tool: "collab_inbox", input: { wait_seconds: 30 } });
    expect(refusals[3]!.structuredContent!.remedy).toEqual({ tool: "collab_inbox", input: { limit: 1 } });
    expect(refusals[4]!.structuredContent!.remedy).toEqual({ tool: "collab_inbox", input: { limit: 50 } });
    expect(refusals[0]!.structuredContent!.remedy).toEqual({
      tool: "collab_arrive",
      input: { purpose: "probe the bounds", name: "probe", root_path: "<your repository root>" },
    });
  }, 60_000);
});

describe("the server instructions", () => {
  test("notes: under 200 words, from the version constant, arrive first, one line per verb and principle", async () => {
    const text = notesInstructions();
    expect(text).toStartWith(`Collab ${COLLAB_PACKAGE_VERSION}: `);
    const words = (value: string) => value.split(/\s+/).filter(Boolean).length;
    expect(words(text)).toBeLessThan(200);
    // Later stages add their verbs' lines; the text must still fit once all eight are built.
    expect(words(notesInstructions(NOTE_VERBS))).toBeLessThan(200);
    expect(text.indexOf("collab_arrive")).toBeLessThan(text.indexOf("collab_inbox"));
    const lines = text.split("\n");
    for (const verb of BUILT_NOTE_VERBS) expect(lines.filter((line) => line.startsWith(`- ${verb}: `))).toHaveLength(1);
    // Only verbs this build registers are described.
    expect(lines.filter((line) => line.startsWith("- collab_"))).toHaveLength(BUILT_NOTE_VERBS.length);
    NOTE_PRINCIPLES.forEach((principle, index) => expect(lines).toContain(`${index + 1}. ${principle}`));
    const { initialized } = await stdio(source, { AGENTOOL_COLLAB_TOOLS: "notes" });
    expect(initialized.instructions).toBe(text);
    expect(initialized.serverInfo.version).toBe(COLLAB_PACKAGE_VERSION);
  }, 60_000);

  test("full: the notes text, the cursor sentence, then the legacy text under Legacy session tools:", async () => {
    // The legacy text is prose and may be edited; tests/mcp.test.ts holds the boundaries it must keep.
    const mine = await stdio(source);
    expect(mine.initialized.instructions as string).toStartWith(
      `${notesInstructions()}\n${FULL_PROFILE_BRIDGE}\nLegacy session tools: Collab ${COLLAB_PACKAGE_VERSION}: collab_events_wait`,
    );
    expect(FULL_PROFILE_BRIDGE).toBe(
      "collab_arrive does not move the legacy cursor; call collab_next only if you mean to page the journal from its start.",
    );
  }, 60_000);
});
