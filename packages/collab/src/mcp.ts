import { McpServer } from "@modelcontextprotocol/server";
import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";
import { defaultActor } from "./actor-default.js";
import { anchorStatusForWorkspace } from "./anchor-status.js";
import { CollabError } from "./errors.js";
import { consentRuleFromEnvironment } from "./consent-v2.js";
import type { HostBindingRecorder } from "./host-binding.js";
import type { HostKind } from "./process-tree.js";
import {
  CONSENT_RULE,
  CONSENT_RULE_V2,
  DEFAULT_PROPOSAL_CONSULT_SECONDS,
  DEFAULT_WAIT_EVENT_LIMIT,
  EVIDENCE_REFS_DESCRIPTION,
  MAX_ALSO_TO_SESSIONS,
  MAX_PROPOSAL_CONSULT_SECONDS,
  MAX_REST_REASON_LENGTH,
  MIN_PROPOSAL_CONSULT_SECONDS,
  MAX_WAIT_EVENT_LIMIT,
  MAX_WAIT_MS,
  MAX_WAIT_RESPONSE_BYTES,
  type EventCursor,
  type SessionHandle,
  type TaskStatus,
} from "./protocol.js";
import { defaultSeatRef, MAX_SEAT_REF } from "./seat-ref.js";
import {
  removeSessionCredentialFile,
  writeSessionCredentialFile,
} from "./session-file.js";
import { CollabStore, globPathScopeRefusal, normalizePathScopes } from "./store-notes.js";
import { toReportHeader } from "./store.js";
import { topLevelTrackedPaths } from "./repository.js";
import { doneVerb, noteVerb, takeVerb } from "./note-verbs.js";
import { proposeVerb } from "./propose-verb.js";
import { pollVerb, voteVerb } from "./ballot-verbs.js";
import {
  arriveVerb,
  FULL_PROFILE_BRIDGE,
  inboxVerb,
  isNoteVerb,
  noteCall,
  noteFailure,
  notArrived,
  notesInstructions,
  profileIncludes,
  toolsProfile,
  type LeaveMemo,
  type NoteVerbContext,
} from "./verbs.js";
import { COLLAB_PACKAGE_VERSION } from "./version.js";

const DEFAULT_MCP_NEXT_EVENT_LIMIT = 10;
const actorLabel = z.string().min(1).max(200)
  .describe("Stable display label; session credentials, not this label, fence session mutations");
const legacyActor = actorLabel.optional();
const key = z.string().min(1).max(200).describe("Unique retry-safe key for this mutation");
const workspaceId = z.string().min(1)
  .describe("Workspace ID returned by workspace open or credential-bound session start");
const sessionId = z.string().min(1).max(200).describe("Presence session ID");
const sessionExpectedVersion = z.number().int().positive()
  .describe("Presence session version last read by the caller");
const presenceTtlSeconds = z.number().int().min(30).max(3600).optional()
  .describe("Presence routing hint lifetime; default 120 seconds");
const taskId = z.string().min(1).describe("Task ID");
const leaseId = z.string().min(1).describe("Lease ID returned by claim, recovery, or handoff acceptance");
const expectedVersion = z.number().int().positive().describe("Task version last read by the caller");
const ttlSeconds = z.number().int().min(30).max(3600).optional()
  .describe("Lease duration; default 900 seconds, maximum 3600");
const eventAnchor = z.object({
  epoch_id: z.string().min(1),
  sequence: z.number().int().nonnegative(),
  hash: z.string().length(64),
});
const evidenceRefs = z.array(z.string().min(1).max(2000)).max(128).optional()
  .describe(EVIDENCE_REFS_DESCRIPTION);
const addresseeNote =
  "The result's addressee is the addressed session's state at this call, replays included: delivery tap (live), " +
  "wake (resting with wake_on addressed), held (resting otherwise, or stale) or none (ended). " +
  "A hint: it blocks nothing and promises no delivery.";
const nextEventLimit = z.number().int().min(1).max(50).optional()
  .describe(`Maximum events in this page; defaults to ${DEFAULT_MCP_NEXT_EVENT_LIMIT} for MCP polling`);

const localReadOnly = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const localRetrySafeMutation = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const localMutation = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const localDestructiveMutation = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

export interface CollabMcpServerOptions {
  resumed_session?: {
    handle: SessionHandle;
    credential_file: string;
  };
  /** Host-held credentials only, never a model-facing resume argument. */
  resumed_sessions?: Record<string, BoundSession>;
  /**
   * Records which host process runs this server's default-slot session, in
   * `dirname(db)/collab-sessions/<id>.host.json`. Named child slots write
   * none. The bin supplies it; when omitted (tests, in-memory stores) no
   * binding file is written.
   */
  host_binding?: HostBindingRecorder;
  /**
   * Direct parent host classification computed by the bin from the process
   * tree, for hosts such as Antigravity (`agy`) that do not forward host env
   * variables into stdio MCP children. Omitted in unit tests.
   */
  host_kind?: HostKind;
  /**
   * Where a session start without seat_ref looks for one, and where the tools
   * profile (AGENTOOL_COLLAB_TOOLS) and the consent rule new proposals open
   * under (AGENTOOL_COLLAB_CONSENT_RULE) are read (defaults to process.env).
   */
  environment?: Record<string, string | undefined>;
}

const WAITS_PER_ENDPOINT = 8;

/** The calls that start a session on a slot that has none. */
const STARTS_SESSION: ReadonlySet<string> = new Set(["collab_session_start", "collab_arrive"]);

/** The self-declared presence plane: it never uses the slot's session, so a freed slot changes nothing for it. */
const PRESENCE_PLANE: ReadonlySet<string> = new Set([
  "collab_session_join",
  "collab_session_heartbeat",
  "collab_session_leave",
]);

interface BoundSession {
  handle: SessionHandle;
  credential_file: string;
}

/** session_already_bound clears nothing itself: it names the call that can. */
const ALREADY_BOUND_REMEDY =
  "If that session was ended or resumed outside this process, call collab_arrive or collab_next on this slot: " +
  "its session_auth_failed refusal frees the slot, and a new session can then start.";

/** A session a slot held that was ended, or resumed by another process, outside this one. */
interface FreedSession {
  session_id: string;
  state: "ended" | "resumed_elsewhere";
  parent_session_id: string | null;
}

export function buildCollabMcpServer(
  store: CollabStore,
  given: CollabMcpServerOptions = {},
): McpServer {
  // `left`: what collab_done returned when it ended this slot's session, kept
  // until a new session arrives here, so a lost-response retry is answered.
  // `freed`: set when this slot lost its session to another process, until a
  // new session starts here; it keeps calls from falling into legacy mode.
  type Slot = { key: string; binding: BoundSession | null; left?: LeaveMemo | null; freed?: FreedSession | null };
  const slots = new Map<string, Slot>([["", { key: "", binding: given.resumed_session ?? null }]]);
  for (const [key, binding] of Object.entries(given.resumed_sessions ?? {})) {
    if (!key || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(key)) {
      throw new CollabError("invalid_binding_key", "A named binding requires a valid non-empty key");
    }
    slots.set(key, { key, binding });
  }
  const requestSlot = new AsyncLocalStorage<Slot>();
  // One rule, one place: a host binding names the session this host's own
  // conversation holds, and only the default slot is that session. Every
  // `options.host_binding` use below passes through this guard, so a named
  // child can never write one. That absence is also what holds a child's wake:
  // the tap, the doorbell and the channel all read a missing binding as "no
  // host can deliver here".
  const options: CollabMcpServerOptions = {
    ...given,
    host_binding: given.host_binding && {
      record: (sessionId, credentialFile) =>
        requestSlot.getStore()?.key === "" ? given.host_binding!.record(sessionId, credentialFile) : false,
      forget: (sessionId) => given.host_binding!.forget(sessionId),
    },
  };
  const state = {
    get binding() { return requestSlot.getStore()!.binding; },
    set binding(value: BoundSession | null) {
      const slot = requestSlot.getStore()!;
      slot.binding = value;
      // Whichever tool started the new session, what the slot kept about its
      // last one is over.
      if (value) {
        slot.left = null;
        slot.freed = null;
      }
    },
  };
  const environment = options.environment ?? process.env;
  // An unknown or conflicting value refuses to start: guessing a profile would
  // hide tools an agent was told about, or show tools a host meant to hide.
  const profile = toolsProfile(environment);
  // The rule new proposals open under, refused at start the same way: a host
  // must not state a position under a rule it was not configured for.
  const consentRule = consentRuleFromEnvironment(environment);
  const legacyInstructions =
    `Collab ${COLLAB_PACKAGE_VERSION}: collab_events_wait offers bounded read-only anchored observation for an already running host, ` +
    "without acknowledging, refreshing presence, or renewing leases; continue from next_anchor, never head. " +
    "Local-first coordination journal for honest exchange among independent coding-agent sessions. " +
    "Use collab_session_start once per default or named binding_key, then collab_next. Named children require an explicit actor and parent_session_id; " +
    "send their binding_key on every call. Selectors are cooperative routing, not authenticated subagent isolation. " +
    "Default-slot actor can use Claude metadata only with matching selected PID, messaging socket and process start time. A host restart resumes from the " +
    "mode-0600 credential file without exposing its bearer token to the model. Exchange observations, " +
    "inferences, proposals, or authorised decisions as structured reports with evidence, confidence, " +
    "and limits; a decision names its authority_scope. Direction-level proposals (collab_proposal_open) are settled by the agents " +
    "through lazy consensus; that position authorises nothing alone, and a person's consent is never recorded through MCP. " +
    "Claim before editing overlapping path scopes. Session leases remain live while their " +
    "session is live (6 hours since activity); optional renew is lease-fenced, not version-gated. " +
    "An advisory coordination lease is not ownership or a filesystem lock. Task completion " +
    "is actor-reported by default; a task created with completion_policy \"accepted\" remains pending until a distinct " +
    "session accepts it; a reporter that created the task may let it stand as reported (collab_done outcome reported). Challenges " +
    "remain append-only disagreement; acknowledgement means processed, not agreed. Expired session " +
    "leases require explicit recovery. Git checkpoints are local evidence, not attribution or atomic " +
    "Git/SQLite locks. Store concise coordination facts only—never credentials, prompts, transcripts, " +
    "or sensitive source content. Cursor rollback recovery must be enabled by the host " +
    "and completed with an audited cursor reset before session mutations resume. The host owns spawning, " +
    "wakeups, waiting, and stopping. The separate collab_session_join/list/heartbeat/leave tools preserve " +
    "the public v0.2 self-declared presence plane; they provide routing hints only and never authenticate a caller. " +
    "The read-only collab_anchor_status tool can compare this journal with an optional local Zerone witness sidecar; " +
    "it never contacts a chain, broadcasts, or spends funds.";
  const server = new McpServer(
    { name: "agenttool-collab", version: COLLAB_PACKAGE_VERSION },
    {
      capabilities: { tools: {} },
      instructions: profile === "notes"
        ? notesInstructions()
        : `${notesInstructions()}\n${FULL_PROFILE_BRIDGE}\nLegacy session tools: ${legacyInstructions}`,
    },
  );

  // Select once per request. Async-local slots keep waits/cursor writes from
  // switching credentials when another child calls the same MCP endpoint.
  // This is cooperative routing, not isolation from other endpoint callers.
  const register = server.registerTool.bind(server);
  server.registerTool = ((...[name, config, callback]: Parameters<McpServer["registerTool"]>) => {
    // The profile decides what is registered, so every registration below
    // stays one literal call whatever the profile.
    if (!profileIncludes(profile, name)) return undefined as unknown as ReturnType<McpServer["registerTool"]>;
    return register(name, {
      ...config,
      inputSchema: {
        ...config.inputSchema,
        // For a note verb the pattern is checked below instead, so a bad key
        // is refused with the verbs' remedy rather than the SDK's text.
        binding_key: (isNoteVerb(name) ? z.string() : z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/)).optional()
          .describe("Cooperative subagent binding selector; omit for the original default binding. Not authentication."),
      },
    }, async (input: Record<string, unknown>, ctx: Parameters<typeof callback>[1]) => withObservedAt(await (async () => {
      const { binding_key, ...args } = input as Record<string, unknown>;
      if (binding_key !== undefined && (typeof binding_key !== "string"
        || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(binding_key))) {
        return isNoteVerb(name)
          ? noteFailure(new CollabError("invalid_binding_key", "Invalid binding selector", {
            remedy: { say: "binding_key is 1 to 200 letters, digits or . _ : -, starting with a letter or digit." },
          }))
          : failure(new CollabError("invalid_binding_key", "Invalid binding selector"));
      }
      const key = binding_key ?? "";
      let slot = slots.get(key);
      // Only collab_arrive may speak from a slot with no session; the other
      // verbs say how to arrive, on the default slot or the named one.
      if (isNoteVerb(name) && name !== "collab_arrive" && (!slot || !slot.binding)
        && !(name === "collab_done" && slot?.left)) {
        return noteFailure(notArrived(key, slots.get("")?.binding ?? null));
      }
      if (!slot?.binding && !STARTS_SESSION.has(name) && !(name === "collab_done" && slot?.left)) {
        // A slot that lost its session fails closed until a new one starts:
        // without this, the default slot's next call would be written in
        // unauthenticated legacy mode. Reads that use no session still answer.
        const writes = config.annotations?.readOnlyHint !== true && !PRESENCE_PLANE.has(name);
        if (slot?.freed && (key || writes)) return failure(slotFreed(slot, slot.freed));
        if (key) return failure(new CollabError("session_not_bound", "The selected child binding is not bound"));
      }
      if (!slot) {
        slot = { key, binding: null };
        slots.set(key, slot);
      }
      const bound = slot.binding;
      const result = await requestSlot.run(slot, () => callback(args, ctx));
      return bound ? freeEndedSlot(slot, bound, result, isNoteVerb(name)) : result;
    })(), () => store.observedAt()));
  }) as McpServer["registerTool"];

  /** What a freed slot's refusals carry: whose session it held, and how to start the next one. */
  const freedFields = (slot: Slot, freed: FreedSession, note: boolean) => {
    const what = freed.state === "ended" ? "was ended outside this process" : "was resumed by another process";
    let start = note ? "collab_arrive" : "collab_session_start";
    if (slot.key) {
      // A named slot's new session needs a parent: the last one's while this
      // process still holds it, else the default slot's.
      const held = [...slots.values()].flatMap((other) => other.binding?.handle.session ?? []);
      const parent = held.find((session) => session.id === freed.parent_session_id)
        ?? slots.get("")?.binding?.handle.session;
      start += note
        ? ` with purpose, binding_key ${slot.key} and parent ${parent?.id ?? "(a session this MCP process holds: arrive on the default slot first)"}`
        : ` with root_path, binding_key ${slot.key}, parent_session_id ${parent?.id ?? "(the session it descends from)"} and its own actor`;
    }
    const say =
      `Session ${freed.session_id} ${what}, so this slot no longer holds it: the slot is free, and ${start} ` +
      "starts a new session on it. Until then this slot writes nothing: it does not fall back to legacy actor mode.";
    return {
      slot_freed: true,
      bound_session: { id: freed.session_id, state: freed.state },
      remedy: note ? { say } : say,
    };
  };

  /** The refusal for a call that needs a session on a slot that lost it, until a new one starts there. */
  const slotFreed = (slot: Slot, freed: FreedSession): CollabError =>
    new CollabError("session_not_bound", "This slot holds no session: its last one ended or was resumed outside this process", freedFields(slot, freed, false));

  /**
   * A slot whose session was ended, or resumed by another process, outside
   * this process would otherwise stay wedged: every authenticated call fails
   * with session_auth_failed and a new start is refused as
   * session_already_bound until the MCP restarts. Only on a
   * session_auth_failed result, only while the slot still holds the binding
   * the call ran with, and only when the store confirms that credential can
   * never act again (the session is ended, or its generation moved on) is the
   * slot cleared, and the refusal's remedy says so; a call that ran beside
   * the one that freed it gets the same remedy. Any other error, or an
   * unconfirmed one, leaves the binding as it was. The credential file is
   * left alone: a process that resumed the session reads it. An ended
   * session's host binding goes, as on any end; a resumed one's belongs to
   * the process that holds it now.
   */
  const freeEndedSlot = <R>(slot: Slot, bound: BoundSession, result: R, note: boolean): R => {
    if (!isRecord(result) || result.isError !== true) return result;
    const payload = result.structuredContent;
    if (!isRecord(payload) || (note ? payload.code : payload.error) !== "session_auth_failed") return result;
    const credential = bound.handle.credential;
    if (slot.binding === bound) {
      let current: ReturnType<CollabStore["getCoordinationSession"]>;
      try {
        current = store.getCoordinationSession(credential.session_id);
      } catch {
        return result;
      }
      if (!current) return result;
      const ended = current.status === "ended";
      if (!ended && current.generation === credential.generation) return result;
      slot.binding = null;
      slot.left = null;
      slot.freed = {
        session_id: credential.session_id,
        state: ended ? "ended" : "resumed_elsewhere",
        parent_session_id: bound.handle.session.parent_session_id,
      };
      if (ended) options.host_binding?.forget(credential.session_id);
    }
    if (slot.freed?.session_id !== credential.session_id) return result;
    const freed: Record<string, unknown> = { ...payload, ...freedFields(slot, slot.freed, note) };
    return {
      ...result,
      structuredContent: freed,
      content: [{ type: "text" as const, text: JSON.stringify(freed, null, 2) }],
    } as R;
  };

  const waitShutdown = new AbortController();
  // One count for collab_events_wait and collab_inbox's wait together.
  const waits = { active: 0, max: WAITS_PER_ENDPOINT };
  const close = server.close.bind(server);
  server.close = async () => {
    waitShutdown.abort();
    await close();
  };
  const onclose = server.server.onclose;
  server.server.onclose = () => {
    waitShutdown.abort();
    onclose?.();
  };

  const boundCredential = (allowCursorRecovery = false) => {
    const binding = state.binding;
    if (!binding) {
      const slot = requestSlot.getStore()!;
      if (slot.freed) throw slotFreed(slot, slot.freed);
      throw new CollabError(
        "session_not_bound",
        "Start a credential-bound session first or provide legacy actor mode explicitly",
      );
    }
    if (binding.handle.cursor_recovery && !allowCursorRecovery) {
      throw new CollabError(
        "cursor_recovery_required",
        "The host authorized recovery mode; reset to an exact journal anchor before session mutations resume",
        { ...binding.handle.cursor_recovery },
      );
    }
    return binding.handle.credential;
  };
  const requireWorkspace = (id: string) => {
    const binding = state.binding;
    if (binding && binding.handle.workspace.id !== id) {
      throw new CollabError(
        "session_workspace_mismatch",
        "The bound session belongs to another workspace",
      );
    }
  };
  /** Adds the addressee's current state, computed on every call (replays too) and never stored. */
  const withAddressee = <T extends object>(
    result: T,
    workspace: string,
    addressedSessionId: string | null | undefined,
  ) => {
    if (!addressedSessionId) return result;
    try {
      return { ...result, addressee: store.addresseeHint(workspace, addressedSessionId) };
    } catch {
      // The mutation already committed; a hint that cannot be read is omitted,
      // never turned into an error that invites a duplicate send.
      return result;
    }
  };
  const requireLegacyActor = (value: string | undefined): string => {
    if (!value) {
      throw new CollabError(
        "actor_required",
        "Legacy mode requires actor; session mode derives it from the bound credential",
      );
    }
    return value;
  };
  const noteContext = (signal?: AbortSignal): NoteVerbContext => ({
    store,
    environment,
    host_kind: options.host_kind,
    profile,
    consent_rule: consentRule,
    slot_key: requestSlot.getStore()!.key,
    binding: () => state.binding,
    bind: (binding) => {
      state.binding = binding;
      // As collab_session_start does, so the session can be tapped and woken
      // whichever tool started it. Best effort, never throws, default slot only.
      options.host_binding?.record(binding.handle.session.id, binding.credential_file);
    },
    unbind: (left) => {
      state.binding = null;
      requestSlot.getStore()!.left = left;
      // An ended session is never knocked or woken; its host binding goes with it.
      options.host_binding?.forget(left.session_id);
    },
    left: () => requestSlot.getStore()!.left ?? null,
    bound_slots: () => [...slots.values()]
      .filter((slot): slot is Slot & { binding: BoundSession } => slot.binding !== null)
      .sort((left, right) => (left.key === "" ? -1 : right.key === "" ? 1 : left.key.localeCompare(right.key)))
      .map((slot) => ({ key: slot.key, binding: slot.binding })),
    waits,
    signals: [signal, waitShutdown.signal],
  });

  // Collab Notes verbs (spec 5). Each is registered by a literal call so the
  // execution-seat classification test sees it; the profile decides whether
  // the wrapper above keeps it. Their schemas set types only: the verbs check
  // lengths, ranges and allowed values themselves, so a refusal carries the
  // verbs' {code, message, remedy} instead of the SDK's validation text. The
  // descriptions state the limits.
  server.registerTool(
    "collab_arrive",
    {
      title: "Arrive, or look around",
      description:
        "Start your coordination session on this slot, or, when it already has one, see who you are, who is here, " +
        "what is open and what waits on you. On a slot that already has a session it writes nothing unless " +
        "revise_purpose is true. With binding_key it starts a named child of a session this MCP process holds, which " +
        "shares that parent's voice. It never moves the legacy cursor, and never resumes or adopts another process's session. " +
        "A new session's read mark starts at the journal head; when others were here first, before_you_arrived gives the " +
        "collab_inbox call that reads back, and left_for_your_name points at items addressed to ended sessions that used " +
        "your name (it passes on nothing those sessions held).",
      annotations: localMutation,
      inputSchema: {
        // Required, but checked by the verb: a missing purpose, the likeliest
        // first mistake, then gets invalid_purpose with a remedy, not the SDK's text.
        purpose: z.string().optional()
          .describe("Required. What you are here to do, in one line of at most 200 characters. Self-declared; revisable."),
        name: z.string().optional()
          .describe("Display name, at most 200 characters. Default: the verified Claude Code name, else <host>-<6 hex of the session id>; a named slot defaults to <parent name>/<binding_key>."),
        model: z.string().optional()
          .describe("Your model lineage, at most 200 characters, for example claude-opus-5.5. Self-declared; shown, never counted."),
        root_path: z.string().optional()
          .describe("Your repository root. Default: this MCP server's working directory when it is in a git worktree outside the collab package (otherwise the call is refused and asks for root_path); a named slot defaults to the parent's worktree."),
        revise_purpose: z.boolean().optional()
          .describe("On a slot that already has a session: record purpose as your current purpose."),
        parent: z.string().optional()
          .describe("With binding_key: the session this MCP process holds that the new session descends from (id, session# handle or name; at most 200 characters)."),
      },
    },
    async (input) => noteCall(() => arriveVerb(noteContext(), input), input),
  );

  server.registerTool(
    "collab_inbox",
    {
      title: "What is for you, and one thread",
      description:
        "Items addressed to you since your read mark, oldest first, with what waits on you whatever the mark. " +
        "With about (an id or handle such as report#3fa91c or task#0b12de): that report and everything answering it, " +
        "or a task's holder, completion and reviews. With since (a journal sequence; 0 is the start): a look-back over " +
        "what came after it, one line per thing, in the same shape; it only reads, so it moves no mark, runs no " +
        "housekeeping and records nothing as delivered. wait_seconds waits, reading only, for a new item for you, or for " +
        "the close of a ballot you may vote in, opened or cast in; with about or since it is ignored and the call does not " +
        "wait. Otherwise it moves its own read mark and last-seen time, never the legacy cursor.",
      annotations: localMutation,
      inputSchema: {
        about: z.string().optional()
          .describe("One thread: a report, proposal, ballot or task id or handle (at most 300 characters); not a session."),
        since: z.number().optional()
          .describe("A whole number, 0 or more: read back from just after this journal sequence, oldest first, without moving your mark; with include all, every item."),
        wait_seconds: z.number().optional()
          .describe("A whole number from 0 to 30: with nothing new for you, wait up to this long for an item or a ballot's close; default 0. Ignored with about or since."),
        include: z.string().optional()
          .describe("for_me (the default), open (also open table broadcasts), or all to add unaddressed items as subject lines."),
        limit: z.number().optional().describe("Items per call, a whole number from 1 to 50; default 20."),
        format: z.string().optional()
          .describe("json (the default), or note: with about, the thread root and its state as one collab-note/1 text of at most 800 characters, for a person to carry."),
      },
    },
    async (input, ctx) => noteCall(() => inboxVerb(noteContext(ctx.mcpReq?.signal), input), input),
  );

  const noteReason = z.object({
    text: z.string().describe("One reason, at most 300 characters."),
    basis: z.string().optional().describe("How you know it: seen, told, inferred or quoted."),
    cites: z.array(z.number()).optional().describe("1-based positions in evidence that this reason rests on."),
  });
  const noteEvidence = z.array(z.string()).optional().describe(
    "Up to 16 pointers, one line each: file <repo path>[:a-b] | commit <sha> | test <command> exit=<n> | url <url> | " +
      "data <label> sha256=<hex> | msg <channel> <id> | report:<id> | event:<id> | artifact:<id> | checkpoint:<id>. " +
      "Files inside your worktree are hashed by the server; nothing else is fetched or rerun.",
  );

  server.registerTool(
    "collab_note",
    {
      title: "Say something on the record",
      description:
        "Post a note: act note (the default), support, challenge, resolve, withdraw, accept, request_changes, relay_rejection or decide. " +
        "text is the statement on its first line, then an optional body; a text that begins with an act word and \": \" " +
        "is read whole as a collab-note/1 note. Reasons say how each is known; outside evidence is recorded once per note. " +
        "Only the challenger can lift a challenge; anyone else's resolve is recorded as an answer to them. A support is a " +
        "position, not a permission. A decide's authority is derived by the server: on a proposal the person agreed to, its extent; " +
        "otherwise nothing, or this session's own record, never the person's agreement. dry_run checks and shows the note, writing nothing.",
      annotations: localMutation,
      inputSchema: {
        text: z.string().describe("The statement (first line, at most 200 characters), then a blank line and any body."),
        act: z.string().optional().describe("note | support | challenge | resolve | withdraw | accept | request_changes | relay_rejection | decide."),
        re: z.string().optional().describe("What this answers: report#…, proposal#…, task#…, a full id, or file:/lobby:/msg: text. Required for every act but note."),
        to: z.string().optional().describe("A session that has arrived here (name or id), person, or all; for an agent who comes later, all. Default: whoever the act answers."),
        via: z.string().optional().describe("host:… | file:… | lobby:… | msg:…: the text came from another channel, so seen and quoted reasons are recorded as told."),
        why: z.array(noteReason).optional().describe("Up to 8 reasons."),
        evidence: noteEvidence,
        limits: z.string().optional().describe("What this does not cover; what was not checked (at most 2,000 characters)."),
        extent: z.string().optional().describe("Where this stops (at most 1,000 characters). A decide on a proposal takes the agreed extent and refuses another."),
        outcome: z.string().optional().describe("For decide only: proceed (the default), do_not_proceed or no_decision."),
        replaces: z.string().optional().describe("With act challenge: your earlier challenge this one replaces; it is withdrawn in the same transaction."),
        dry_run: z.boolean().optional().describe("Parse, check and render; write nothing."),
        expected_head_sequence: z.number().optional().describe(
          "Optional compare-and-swap: a whole number 0 or more — the event_sequence of the last report you read "
          + "(for example from collab_inbox with include all; not a default inbox read_through that skipped unaddressed items). "
          + "If another session or the person desk posted any report after it, nothing is written and head_moved returns "
          + "reports_since, missed_report_ids and a ready collab_inbox call. Your own reports and non-report events do not count. "
          + "On write, compared_at_sequence echoes the checked value.",
        ),
        eta_at: z.string().optional().describe(
          "Optional time/1 §6 reference-clock ETA (RFC 3339 timestamp with seconds and timezone, for example 2026-11-27T15:45:00Z). "
          + "Reads compute overdue once observed_at reaches eta_at + max(10m, floor(estimate / 2)).",
        ),
        check_back_at: z.string().optional().describe(
          "Optional time/1 §6 reference-clock instant when the waiter will check back if nothing arrives "
          + "(RFC 3339 timestamp with seconds and timezone, for example 2026-11-27T16:00:00Z).",
        ),
      },
    },
    async (input) => noteCall(() => noteVerb(noteContext(), input), input),
  );

  server.registerTool(
    "collab_take",
    {
      title: "Take a piece of work",
      description:
        "Create a task with title and claim it, or claim task. With paths the task is an edit task; either way you report it " +
        "done, and it waits for a distinct reviewer only with review required. A lapsed lease is recovered only with because. A path " +
        "overlap names who holds it and how to ask them. A lease is coordination, not ownership or a lock.",
      annotations: localMutation,
      inputSchema: {
        task: z.string().optional().describe("An existing task: task#… or its id."),
        title: z.string().optional().describe("A new task's title, at most 300 characters."),
        paths: z.array(z.string()).optional().describe("Literal repository-relative paths the new task edits (prefixes, not glob patterns: src, not src/**)."),
        purpose: z.string().optional().describe("Why you take it, at most 200 characters; written into a new task's description only."),
        review: z.string().optional().describe("required | none (the default): whether a new task waits for a distinct session's review."),
        because: z.string().optional().describe("Why you recover a lapsed lease (at most 4,000 characters)."),
        eta_at: z.string().optional().describe("Optional time/1 §6 reference-clock ETA for a new task (RFC 3339 with seconds and timezone)."),
        check_back_at: z.string().optional().describe("Optional time/1 §6 check-back instant for a new task (RFC 3339 with seconds and timezone)."),
      },
    },
    async (input) => noteCall(() => takeVerb(noteContext(), input), input),
  );

  server.registerTool(
    "collab_done",
    {
      title: "End your hold, or leave",
      description:
        "outcome finished (the default) reports the work done, with its reasons, evidence (attached as artifacts) and limits; " +
        "released gives it back; blocked records because as the blocker; reported lets your own finished work that waits for " +
        "review you asked for (a task you created) stand as reported instead, with text as the reason; leave releases every hold and ends this session, " +
        "after which it is no voice in new proposals here. task defaults to the one task you hold.",
      annotations: localDestructiveMutation,
      inputSchema: {
        text: z.string().describe("What you did or why you stop: a statement, then any body."),
        outcome: z.string().optional().describe("finished | released | blocked | reported | leave."),
        task: z.string().optional().describe("The task, when you hold more than one."),
        why: z.array(noteReason).optional().describe("Up to 8 reasons (finished)."),
        evidence: noteEvidence,
        limits: z.string().optional().describe("What the work does not cover (finished; at most 2,000 characters)."),
        review_by: z.string().optional().describe("An active session's name or id to ask for the review (finished, reviewed tasks); leave it out when nobody else is here."),
        because: z.string().optional().describe("The blocker (blocked), or, optionally, why held work is left unfinished (leave); at most 2,000 characters."),
      },
    },
    async (input) => noteCall(() => doneVerb(noteContext(), input), input),
  );

  server.registerTool(
    "collab_propose",
    {
      title: "Put a direction to the agents and the person",
      description:
        `Open a ${consentRule} proposal: the agents settle a position by lazy consensus (support and challenge with collab_note), ` +
        "and the person decides at his own desk. The question is stored verbatim, so its bytes and proposal_sha256 are what " +
        "collab_proposal_open makes from the same terms. evidence and limits enter the bytes the person signs. With replaces, " +
        "the standing objections to your earlier proposal are carried into its terms as text and each reachable objector is told; " +
        `under ${consentRule} a carried objection does not block. ` +
        (consentRule === CONSENT_RULE_V2
          ? "The person may set aside a standing challenge whose voice has no live session, giving a reason. "
          : "") +
        "The position authorises nothing; no agent tool records agreement.",
      annotations: localMutation,
      inputSchema: {
        question: z.string().describe("What is being decided, stored verbatim (at most 8,000 characters)."),
        criteria: z.string().describe("How the parties judge which way to go (at most 4,000 characters)."),
        extent: z.string().describe("What agreement would authorise, and where it stops (at most 1,000 characters)."),
        closes: z.union([z.number(), z.string()]).optional()
          .describe("When the agents' consultation closes: seconds (600 to 604,800), a duration such as 30m, 6h or 2d, or an ISO time. Default 6 hours."),
        conflicts: z.string().optional()
          .describe("Context that disagrees, and how this proposal reads it (at most 4,000 characters, carried objections included)."),
        evidence: noteEvidence,
        limits: z.string().optional().describe("What this proposal does not cover; what was not checked (at most 2,000 characters)."),
        topic: z.string().optional().describe("A label for later reading, for example principle:<name> (at most 200 characters)."),
        replaces: z.string().optional().describe("Your own earlier proposal, still on the table, that this one replaces (id or proposal# handle)."),
      },
    },
    async (input) => noteCall(() => proposeVerb(noteContext(), input), input),
  );

  server.registerTool(
    "collab_poll",
    {
      title: "Open a sealed ballot on a real choice",
      description:
        "Ask the agents here which of 2 to 9 named options they find acceptable (approval). Every cast stays sealed " +
        "until the close; then the votes are revealed and the result computed. The electorate is fixed now: by default " +
        "the active sessions seen in the last 30 minutes that have used the notes surface, plus you; with voters, exactly " +
        "those sessions. Sessions sharing a declared host handle count as one unit. Not for \"may we proceed\" (that is " +
        "collab_propose) and not for a checkable fact. A result is the agents' preference and authorises nothing.",
      annotations: localMutation,
      inputSchema: {
        question: z.string().optional().describe("Required. The choice put to the agents, at most 500 characters."),
        options: z.array(z.object({ key: z.string(), label: z.string() })).optional()
          .describe("Required. 2 to 9 options: key (letters, digits, _ or -, at most 32) and label (one line, at most 120)."),
        closes: z.union([z.number(), z.string()]).optional()
          .describe("Required. When it closes: seconds, a duration such as 30m, 2h or 1d, or an ISO time; 1 minute to 7 days."),
        criteria: z.string().optional().describe("What makes an option acceptable, at most 2,000 characters; advice when absent."),
        pick: z.number().optional().describe("The most options one unit may approve, 1 to the number of options; default any."),
        quorum: z.number().optional().describe("Units that must cast (abstentions count) for a result, 2 to the electorate size; default 2."),
        voters: z.array(z.string()).optional().describe("The sessions to poll, by id, session# handle or name; default the electorate above."),
        close_when_all_cast: z.boolean().optional()
          .describe("Close as soon as every unit has cast instead of waiting for closes; off by default, and stated in the terms."),
      },
    },
    async (input) => noteCall(() => pollVerb(noteContext(), input), input),
  );

  server.registerTool(
    "collab_vote",
    {
      title: "Cast your sealed vote",
      description:
        "Approve the options you find acceptable in a ballot (choice: option keys, or [] to abstain). The vote is sealed " +
        "in a file beside the journal and committed by hash; no collab tool, event or doorbell shows it before the close, " +
        "and this result returns nothing of it. Vote before you read others' answers. You may cast up to 3 times in one " +
        "ballot; only your latest counts. A vote needs no reason, but one is shown with it at the close.",
      annotations: localMutation,
      inputSchema: {
        ballot: z.string().optional().describe("Required. The ballot: its id or ballot# handle."),
        choice: z.array(z.string()).optional().describe("Required. The option keys you approve, or [] to abstain."),
        why: z.array(noteReason).optional().describe("Up to 4 reasons of at most 300 characters each."),
        evidence: z.array(z.string()).optional().describe(
          "Up to 4 pointers, one line each, as for collab_note; files inside your worktree are hashed now and sealed with the vote.",
        ),
        shared: z.string().optional().describe("What you share with the other voters (model, context, sources), at most 200 characters."),
      },
    },
    async (input) => noteCall(() => voteVerb(noteContext(), input), input),
  );

  server.registerTool(
    "collab_session_join",
    {
      title: "Join the self-declared presence plane",
      description:
        "Create or replay one unauthenticated routing-presence record and return its unique actor_key. This does not bind the MCP process or create a credential.",
      annotations: localRetrySafeMutation,
      inputSchema: {
        workspace_id: workspaceId,
        client_instance_id: z.string().min(1).max(200)
          .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
        actor_label: actorLabel,
        runtime_kind: z.string().min(1).max(64)
          .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
        provider_label: z.string().min(1).max(100).optional(),
        model_label: z.string().min(1).max(200).optional(),
        declared_capabilities: z.array(
          z.string().min(1).max(100)
            .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
        ).max(32).optional(),
        ttl_seconds: presenceTtlSeconds,
      },
    },
    async (input) => call(() => ({ session: store.joinSession(input) })),
  );

  server.registerTool(
    "collab_session_list",
    {
      title: "List self-declared presence sessions",
      description:
        "List recent live, stale, or explicitly left routing hints. Presence is not health, authentication, permission, or credential-bound coordination.",
      annotations: localReadOnly,
      inputSchema: {
        workspace_id: workspaceId,
        presence: z.enum(["live", "stale", "left"]).optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
    },
    async ({ workspace_id, presence, limit }) =>
      call(() => ({ sessions: store.listSessions(workspace_id, presence, limit) })),
  );

  server.registerTool(
    "collab_session_heartbeat",
    {
      title: "Refresh a self-declared presence hint",
      description:
        "Refresh server-timed routing presence. This never renews or releases a task lease and does not authenticate the caller.",
      annotations: localRetrySafeMutation,
      inputSchema: {
        session_id: sessionId,
        idempotency_key: key,
        expected_version: sessionExpectedVersion,
        ttl_seconds: presenceTtlSeconds,
      },
    },
    async (input) => call(() => ({ session: store.heartbeatSession(input) })),
  );

  server.registerTool(
    "collab_session_leave",
    {
      title: "Leave the self-declared presence plane",
      description:
        "Mark one routing-presence incarnation as left. This does not end a credential-bound session or release its task leases.",
      annotations: localRetrySafeMutation,
      inputSchema: {
        session_id: sessionId,
        idempotency_key: key,
        expected_version: sessionExpectedVersion,
      },
    },
    async (input) => call(() => ({ session: store.leaveSession(input) })),
  );

  server.registerTool(
    "collab_session_start",
    {
      title: "Join an independent local collaboration session",
      description:
        "Create and bind a credential-fenced session. The bearer is written to a mode-0600 local file and is never returned in tool output.",
      annotations: localMutation,
      inputSchema: {
        root_path: z.string().min(1),
        actor: actorLabel.optional().describe("Defaults to verified owning Claude process metadata; named children require an explicit actor."),
        role: z.string().max(200).optional(),
        parent_session_id: z.string().min(1).optional(),
        repository_key: z.string().min(1).max(1000).optional(),
        seat_ref: z.string().min(1).max(MAX_SEAT_REF).optional()
          .describe(
            "Opaque, unverified routing hint naming the execution seat that started this session. " +
              "Omit it to use the host's declaration (AGENTOOL_COLLAB_SEAT_REF, else claude-code:<CLAUDE_CODE_SESSION_ID>); " +
              "it authenticates nothing",
          ),
      },
    },
    async (input) => call(() => {
      if (state.binding) {
        throw new CollabError(
          "session_already_bound",
          "This MCP process already has a bound session",
          {
            session_id: state.binding.handle.session.id,
            remedy: ALREADY_BOUND_REMEDY,
          },
        );
      }
      if (requestSlot.getStore()!.key && !input.parent_session_id) {
        throw new CollabError("parent_session_required", "A named child binding requires parent_session_id");
      }
      if (requestSlot.getStore()!.key && input.actor === undefined) {
        throw new CollabError("actor_required", "A named child binding requires its own explicit actor");
      }
      // This process holds the parent's credential only when the parent is one
      // of its own bindings; only then is the lineage attested for consent.
      const parentAttested = input.parent_session_id !== undefined
        && [...slots.values()].some((slot) => slot.binding?.handle.session.id === input.parent_session_id);
      const seatRef = input.seat_ref ?? defaultSeatRef(environment);
      const handle = store.startSession({
        ...input,
        actor: input.actor ?? defaultActor(),
        parent_attested: parentAttested,
        seat_ref: seatRef,
      });
      const credentialFile = store.defaultSessionCredentialPath(handle.session.id);
      let path: string;
      try {
        path = writeSessionCredentialFile(credentialFile, handle.credential);
      } catch (error) {
        try {
          store.endSession({ ...handle.credential, reason: "credential_file_write_failed" });
        } catch {
          // Preserve the original exact file-boundary error. The token was
          // never returned, persisted, or logged.
        }
        throw error;
      }
      const bound: BoundSession = { handle, credential_file: path };
      state.binding = bound;
      // Best effort and never throws: a session whose host cannot be read is
      // still bound; it simply cannot be knocked or woken.
      options.host_binding?.record(handle.session.id, path);
      return publicSessionBinding(bound, seatRef);
    }),
  );

  server.registerTool(
    "collab_session_end",
    {
      title: "End the bound collaboration session",
      description:
        "Fence future session mutations and remove the credential file. Live leases must be resolved first, " +
        "or pass release_leases: true to release every live lease and recovery-release every expired lease " +
        "this session holds in the same transaction; incoming offers expire as an audited refusal.",
      annotations: localDestructiveMutation,
      inputSchema: {
        reason: z.string().max(2000).optional(),
        release_leases: z.boolean().optional()
          .describe(
            "Release every lease this session holds before ending: live leases through task release, " +
              "expired leases through recovery with action release",
          ),
        release_summary: z.string().max(2000).optional()
          .describe(
            "Release summary and recovery note recorded for each released lease; requires release_leases: true. " +
              "Defaults to reason",
          ),
      },
    },
    async ({ reason, release_leases, release_summary }) => call(() => {
      const current = state.binding;
      if (!current) throw new CollabError("session_not_bound", "No session is bound");
      const ended = store.endSessionWithReleases({
        ...current.handle.credential,
        reason,
        release_leases,
        release_summary,
      });
      state.binding = null;
      options.host_binding?.forget(ended.session.id);
      removeSessionCredentialFile(current.credential_file);
      return {
        session: ended.session,
        released_leases: ended.released_leases,
        credential_file_removed: true,
        session_file_name: `${ended.session.id}.json`,
      };
    }),
  );

  server.registerTool(
    "collab_session_rest",
    {
      title: "Declare rest or return for the bound session",
      description:
        "Declare that the bound session is resting, or return with mode ready. Rest is declared, never inferred: " +
        "until (a future ISO-8601 instant with a time zone) bounds it and is checked on read, and wake_on " +
        "[\"addressed\"] consents to a host wake for notes explicitly addressed to this session; with the default [] " +
        "they wait until you return. Rest changes no status and never releases, extends, or reassigns leases, " +
        "handoffs, or accepted obligations.",
      annotations: localRetrySafeMutation,
      inputSchema: {
        workspace_id: workspaceId.optional(),
        idempotency_key: key,
        mode: z.enum(["resting", "ready"]),
        until: z.string().min(1).max(64).optional()
          .describe("Mode resting only: a future ISO-8601 instant with a time zone; omit to rest until you return"),
        reason: z.string().max(MAX_REST_REASON_LENGTH).optional()
          .describe(`Mode resting only: a short reason, at most ${MAX_REST_REASON_LENGTH} characters`),
        wake_on: z.array(z.enum(["addressed"])).max(1).optional()
          .describe('Mode resting only: [] (default) or ["addressed"] to consent to a wake for addressed notes'),
      },
    },
    async ({ workspace_id, ...input }) => call(() => {
      if (workspace_id !== undefined) requireWorkspace(workspace_id);
      const session = store.restSessionForSession({ ...boundCredential(), ...input });
      const current = state.binding;
      if (current) current.handle = { ...current.handle, session };
      return { session };
    }),
  );

  server.registerTool(
    "collab_workspace_open",
    {
      title: "Open a local collaboration workspace",
      description:
        "Legacy-compatible workspace open. New independent processes should use collab_session_start.",
      annotations: localRetrySafeMutation,
      inputSchema: {
        root_path: z.string().min(1),
        name: z.string().max(200).optional(),
        actor: actorLabel,
        repository_key: z.string().min(1).max(1000).optional(),
      },
    },
    async (input) => call(() => {
      if (state.binding) {
        throw new CollabError(
          "session_already_bound",
          "A bound MCP process cannot open or register another workspace",
          {
            session_id: state.binding.handle.session.id,
            remedy: ALREADY_BOUND_REMEDY,
          },
        );
      }
      return { workspace: store.openWorkspace(input) };
    }),
  );

  server.registerTool(
    "collab_workspace_status",
    {
      title: "Read collaboration status",
      description:
        "Return task counts, active sessions (with derived liveness) and claims, blockers, pending reviews, reports, and decisions.",
      annotations: localReadOnly,
      inputSchema: {
        workspace_id: workspaceId,
        fields: z.enum(["full", "headers"]).optional().describe(
          'Optional projection for recent_reports: "full" (the default) returns full report bodies; '
          + '"headers" returns compact report headers (first-line summary and body_chars) without bodies.',
        ),
      },
    },
    async ({ workspace_id, fields }) => call(() => {
      const status = store.workspaceStatus(workspace_id);
      return fields === "headers"
        ? { ...status, recent_reports: status.recent_reports.map(toReportHeader) }
        : status;
    }),
  );

  server.registerTool(
    "collab_next",
    {
      title: "Poll the next useful collaboration state",
      description:
        "Poll without acknowledging, with 1–50 events per page and a default of 10. Routed reports are bounded to the exact event page; task, conflict, and handoff projections describe the same snapshot head. A bound session always pages from its acknowledged cursor: advance with collab_cursor_ack, or read elsewhere with collab_events_since. " +
        "recovery_required lists expired session leases awaiting collab_task_recover, the caller's own first. " +
        "A bound session's addressed_waiting counts notes addressed to it that it has not read (addressed reports, " +
        "review requests and results, session handoff offers; never its own); it falls as collab_cursor_ack advances, " +
        "or as collab_inbox shows them. " +
        "Session liveness and task assignee_liveness are a derived view, never a status change: ended, else resting " +
        "while a declared rest is unexpired, else stale after 6 hours unseen, else live.",
      annotations: localMutation,
      inputSchema: {
        workspace_id: workspaceId,
        actor: legacyActor,
        after_sequence: z.number().int().nonnegative().optional()
          .describe(
            "Legacy actor mode: page after this sequence. A bound session pages from its acknowledged cursor; " +
            "any other value is refused with after_sequence_unsupported_in_bound_session.",
          ),
        known_cursor: eventAnchor.optional(),
        event_limit: nextEventLimit,
      },
    },
    async ({ workspace_id, actor, after_sequence, known_cursor, event_limit }) => call(() => {
      requireWorkspace(workspace_id);
      return state.binding
        ? store.nextForSession({
          ...boundCredential(),
          known_cursor,
          event_limit: event_limit ?? DEFAULT_MCP_NEXT_EVENT_LIMIT,
          after_sequence,
        })
        : store.nextForActor(
          workspace_id,
          requireLegacyActor(actor),
          after_sequence ?? 0,
          event_limit ?? DEFAULT_MCP_NEXT_EVENT_LIMIT,
        );
    }),
  );

  server.registerTool(
    "collab_cursor_ack",
    {
      title: "Acknowledge processed collaboration events",
      description:
        "Monotonically persist an exact epoch/sequence/hash anchor. Acknowledgement records processing, not agreement.",
      annotations: localRetrySafeMutation,
      inputSchema: {
        workspace_id: workspaceId,
        anchor: eventAnchor,
        expected_cursor_version: z.number().int().nonnegative(),
      },
    },
    async ({ workspace_id, anchor, expected_cursor_version }) => call(() => {
      requireWorkspace(workspace_id);
      const session = store.acknowledgeSessionCursor({
        ...boundCredential(),
        anchor,
        expected_cursor_version,
      });
      const binding = state.binding;
      if (binding) {
        binding.handle = {
          ...binding.handle,
          session,
          credential: {
            ...binding.handle.credential,
            last_cursor: session.cursor,
          },
        };
        writeSessionCredentialFile(
          binding.credential_file,
          binding.handle.credential,
          { replace: true },
        );
      }
      return { session };
    }),
  );

  server.registerTool(
    "collab_cursor_reset",
    {
      title: "Deliberately reset a forked or rolled-back session cursor",
      description:
        "Append an auditable reset reason and CAS the cursor to an exact valid anchor; ordinary polling never resets automatically.",
      annotations: localRetrySafeMutation,
      inputSchema: {
        workspace_id: workspaceId,
        idempotency_key: key,
        target: eventAnchor,
        expected_cursor_version: z.number().int().nonnegative(),
        reason: z.string().min(1).max(2000),
      },
    },
    async ({ workspace_id, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      const session = store.resetSessionCursor({ ...boundCredential(true), ...input });
      const binding = state.binding;
      if (binding) {
        binding.handle = {
          ...binding.handle,
          cursor_recovery: undefined,
          session,
          credential: {
            ...binding.handle.credential,
            last_cursor: session.cursor,
          },
        };
        writeSessionCredentialFile(
          binding.credential_file,
          binding.handle.credential,
          { replace: true },
        );
      }
      return { session };
    }),
  );

  server.registerTool(
    "collab_task_create",
    {
      title: "Create a bounded collaboration task",
      description:
        "Create a task with dependencies and path scopes. Bound-session edit tasks require non-empty scopes. Completion is reported by default; completion_policy \"accepted\" asks for distinct-session acceptance.",
      annotations: localRetrySafeMutation,
      inputSchema: {
        workspace_id: workspaceId,
        actor: legacyActor,
        idempotency_key: key,
        task_id: z.string().min(1).max(200).optional(),
        title: z.string().min(1).max(300),
        description: z.string().max(8000).optional(),
        dependencies: z.array(z.string().min(1).max(200)).max(128).optional(),
        path_scopes: z.array(z.string().min(1).max(500)).max(128).optional(),
        work_mode: z.enum(["coordination", "read_only", "edit"]).optional(),
        completion_policy: z.enum(["reported", "accepted"]).optional(),
        expected_base_sha: z.string().regex(/^[a-fA-F0-9]{40,64}$/).optional(),
        eta_at: z.string().optional().describe(
          "Optional time/1 §6 reference-clock ETA (RFC 3339 timestamp with seconds and timezone, for example 2026-11-27T15:45:00Z). "
          + "Unfinished tasks read overdue once observed_at reaches eta_at + max(10m, floor(estimate / 2)).",
        ),
        check_back_at: z.string().optional().describe(
          "Optional time/1 §6 reference-clock instant when the waiter will check back if nothing arrives "
          + "(RFC 3339 timestamp with seconds and timezone, for example 2026-11-27T16:00:00Z).",
        ),
      },
    },
    async ({ workspace_id, actor, task_id, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      if (
        !state.binding
        && (
          input.work_mode !== undefined
          || input.completion_policy !== undefined
          || input.expected_base_sha !== undefined
        )
      ) {
        throw new CollabError(
          "session_required_for_v2_task_options",
          "work_mode, completion_policy, and expected_base_sha require a bound v0.2 session",
        );
      }
      try {
        const task = state.binding
          ? store.createTaskForSession({ ...boundCredential(), ...input, id: task_id })
          : store.createTask({
              workspace_id,
              actor: requireLegacyActor(actor),
              ...input,
              id: task_id,
            });
        return { task };
      } catch (error) {
        if (!(error instanceof CollabError) || error.code !== "invalid_path_scope" || error.details.remedy === undefined) throw error;
        // The store's glob refusal, again with a ready call for this tool.
        const slotKey = requestSlot.getStore()!.key;
        throw globPathScopeRefusal(normalizePathScopes(input.path_scopes ?? []), {
          ready: (literal) => ({
            tool: "collab_task_create",
            input: {
              workspace_id,
              ...(actor !== undefined ? { actor } : {}),
              ...(task_id !== undefined ? { task_id } : {}),
              ...input,
              path_scopes: literal,
              ...(slotKey ? { binding_key: slotKey } : {}),
            },
          }),
          top_level: () => {
            const root = state.binding?.handle.worktree.root_path ?? store.getWorkspace(workspace_id)?.root_path;
            return root ? topLevelTrackedPaths(root) : null;
          },
        }) ?? error;
      }
    }),
  );

  server.registerTool(
    "collab_task_list",
    {
      title: "List workspace tasks",
      description:
        "List projections including recovery_required, reported_complete, review state, sessions, worktrees, and checkpoints.",
      annotations: localReadOnly,
      inputSchema: {
        workspace_id: workspaceId,
        status: z.enum(["open", "claimed", "blocked", "completed"]).optional(),
      },
    },
    async ({ workspace_id, status }) =>
      call(() => ({ tasks: store.listTasks(workspace_id, status as TaskStatus | undefined) })),
  );

  server.registerTool(
    "collab_task_get",
    {
      title: "Read one task",
      description:
        "Return a task, review/lease/checkpoint state, and artifact references.",
      annotations: localReadOnly,
      inputSchema: { workspace_id: workspaceId, task_id: taskId },
    },
    async ({ workspace_id, task_id }) => call(() => ({ task: store.getTask(workspace_id, task_id) })),
  );

  server.registerTool(
    "collab_task_claim",
    {
      title: "Claim a task coordination lease",
      description:
        "Atomically claim if accepted dependencies and repository-wide path scopes permit it. Expired session leases require collab_task_recover.",
      annotations: localRetrySafeMutation,
      inputSchema: {
        workspace_id: workspaceId,
        task_id: taskId,
        actor: legacyActor,
        idempotency_key: key,
        expected_version: expectedVersion,
        ttl_seconds: ttlSeconds,
      },
    },
    async ({ workspace_id, actor, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      const task = state.binding
        ? store.claimTaskForSession({ ...boundCredential(), ...input })
        : store.claimTask({ workspace_id, actor: requireLegacyActor(actor), ...input });
      return { task };
    }),
  );

  server.registerTool(
    "collab_task_recover",
    {
      title: "Explicitly recover an expired session lease",
      description:
        "Acknowledge the prior holder/checkpoint and atomically take over after rechecking dependencies and path conflicts; this does not accept prior work.",
      annotations: localRetrySafeMutation,
      inputSchema: {
        workspace_id: workspaceId,
        task_id: taskId,
        idempotency_key: key,
        expected_version: expectedVersion,
        recovery_note: z.string().min(1).max(4000),
        action: z.enum(["takeover", "release", "block"]).optional(),
        blocker: z.string().min(1).max(2000).optional(),
        ttl_seconds: ttlSeconds,
      },
    },
    async ({ workspace_id, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      return {
        task: store.recoverTaskForSession({ ...boundCredential(), ...input }),
      };
    }),
  );

  server.registerTool(
    "collab_task_renew",
    {
      title: "Renew a live task lease",
      description: "Extend the current lease without version-gating or task-version churn; renewal never shortens it. Credential and lease fencing still apply.",
      annotations: localRetrySafeMutation,
      inputSchema: leaseMutationSchema({ ttl_seconds: ttlSeconds, expected_version: expectedVersion.optional() }),
    },
    async ({ workspace_id, actor, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      const task = state.binding
        ? store.renewLeaseForSession({ ...boundCredential(), ...input })
        : store.renewLease({ workspace_id, actor: requireLegacyActor(actor), ...input });
      return { task };
    }),
  );

  server.registerTool(
    "collab_task_progress",
    {
      title: "Post concise task progress",
      description:
        "Record a result-oriented progress note. Use a structured report when evidence, confidence, disagreement, or authority matters.",
      annotations: localRetrySafeMutation,
      inputSchema: leaseMutationSchema({
        message: z.string().min(1).max(2000),
        eta_at: z.string().nullable().optional().describe(
          "Optional time/1 §6 reference-clock ETA update (RFC 3339 timestamp with seconds and timezone), or null to clear.",
        ),
        check_back_at: z.string().nullable().optional().describe(
          "Optional time/1 §6 check-back instant update (RFC 3339 timestamp with seconds and timezone), or null to clear.",
        ),
      }),
    },
    async ({ workspace_id, actor, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      const task = state.binding
        ? store.progressTaskForSession({ ...boundCredential(), ...input })
        : store.progressTask({ workspace_id, actor: requireLegacyActor(actor), ...input });
      return { task };
    }),
  );

  server.registerTool(
    "collab_task_release",
    {
      title: "Release a task lease",
      description:
        "Return work to the open pool. A session-to-session handoff remains an invitation until accepted.",
      annotations: localRetrySafeMutation,
      inputSchema: leaseMutationSchema({ summary: z.string().max(2000).optional() }),
    },
    async ({ workspace_id, actor, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      const task = state.binding
        ? store.releaseTaskForSession({ ...boundCredential(), ...input })
        : store.releaseTask({ workspace_id, actor: requireLegacyActor(actor), ...input });
      return { task };
    }),
  );

  server.registerTool(
    "collab_task_block",
    {
      title: "Block and release a task",
      description: "Record a blocker and release the current lease/path scopes.",
      annotations: localRetrySafeMutation,
      inputSchema: leaseMutationSchema({ blocker: z.string().min(1).max(2000) }),
    },
    async ({ workspace_id, actor, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      const task = state.binding
        ? store.blockTaskForSession({ ...boundCredential(), ...input })
        : store.blockTask({ workspace_id, actor: requireLegacyActor(actor), ...input });
      return { task };
    }),
  );

  server.registerTool(
    "collab_task_unblock",
    {
      title: "Unblock a task",
      description: "Move a blocked task back to the open pool with an optional note.",
      annotations: localRetrySafeMutation,
      inputSchema: {
        workspace_id: workspaceId,
        task_id: taskId,
        actor: legacyActor,
        idempotency_key: key,
        expected_version: expectedVersion,
        note: z.string().max(2000).optional(),
      },
    },
    async ({ workspace_id, actor, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      const task = state.binding
        ? store.unblockTaskForSession({ ...boundCredential(), ...input })
        : store.unblockTask({ workspace_id, actor: requireLegacyActor(actor), ...input });
      return { task };
    }),
  );

  server.registerTool(
    "collab_artifact_attach",
    {
      title: "Attach an artifact reference",
      description:
        "Attach a path, commit, test, data record, or URL reference; bytes remain outside this journal.",
      annotations: localRetrySafeMutation,
      inputSchema: leaseMutationSchema({
        kind: z.enum(["file", "commit", "test", "data", "url", "other"]),
        uri: z.string().min(1).max(2000),
        sha256: z.string().length(64).optional(),
        media_type: z.string().max(200).optional(),
        label: z.string().max(300).optional(),
      }),
    },
    async ({ workspace_id, actor, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      return state.binding
        ? store.attachArtifactForSession({ ...boundCredential(), ...input })
        : store.attachArtifact({ workspace_id, actor: requireLegacyActor(actor), ...input });
    }),
  );

  server.registerTool(
    "collab_task_complete",
    {
      title: "Report a claimed task complete",
      description:
        "Legacy mode is actor-reported and not review or acceptance. Bound tasks produce a structured completion report; one created with completion_policy \"accepted\" remains pending until distinct-session review. Optional review_requested_session_id routes a separate review request to one active session; any distinct session may still review. " +
        `With review_requested_session_id: ${addresseeNote}`,
      annotations: localRetrySafeMutation,
      inputSchema: leaseMutationSchema({
        summary: z.string().min(1).max(4000),
        confidence: z.enum(["high", "medium", "low", "unknown"]).optional(),
        confidence_basis: z.string().max(2000).optional(),
        limits: z.string().max(2000).optional(),
        evidence_refs: evidenceRefs,
        review_requested_session_id: z.string().min(1).max(200).optional()
          .describe(
            "Optional active session in this workspace, other than yours, asked to review this completion through a separate addressed report. A request, not a reservation. Only on a task whose completion waits for acceptance.",
          ),
      }),
    },
    async ({ workspace_id, actor, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      if (!state.binding && input.review_requested_session_id !== undefined) {
        throw new CollabError(
          "session_required_for_review_request",
          "review_requested_session_id requires a bound v0.2 session",
        );
      }
      const task = state.binding
        ? store.completeTaskForSession({ ...boundCredential(), ...input })
        : store.completeTask({
            workspace_id,
            actor: requireLegacyActor(actor),
            task_id: input.task_id,
            lease_id: input.lease_id,
            idempotency_key: input.idempotency_key,
            expected_version: input.expected_version,
            summary: input.summary,
          });
      // Unbound calls with review_requested_session_id were refused above.
      return withAddressee({ task }, task.workspace_id, input.review_requested_session_id);
    }),
  );

  server.registerTool(
    "collab_task_review",
    {
      title: "Review reported task completion",
      description:
        "A distinct active session accepts or requests changes. Acceptance is local coordination review. " +
        `The review result is addressed to the reporter: ${addresseeNote}`,
      annotations: localRetrySafeMutation,
      inputSchema: {
        workspace_id: workspaceId,
        task_id: taskId,
        idempotency_key: key,
        expected_version: expectedVersion,
        outcome: z.enum(["accept", "request_changes"]),
        summary: z.string().min(1).max(4000),
        evidence_refs: evidenceRefs,
        confidence: z.enum(["high", "medium", "low", "unknown"]).optional(),
        confidence_basis: z.string().max(2000).optional(),
        limits: z.string().max(2000).optional(),
      },
    },
    async ({ workspace_id, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      const reviewed = store.reviewTaskForSession({ ...boundCredential(), ...input });
      return withAddressee(reviewed, reviewed.report.workspace_id, reviewed.report.to_session_id);
    }),
  );

  server.registerTool(
    "collab_report_append",
    {
      title: "Append a structured collaboration report",
      description:
        "Append an observation, inference, proposal, or scoped decision. Reports can challenge claims without holding the task lease. " +
        `With to_session_id: ${addresseeNote}`,
      annotations: localRetrySafeMutation,
      inputSchema: {
        workspace_id: workspaceId,
        idempotency_key: key,
        task_id: z.string().min(1).optional(),
        to_session_id: z.string().min(1).optional(),
        kind: z.enum(["observation", "inference", "proposal", "decision"]),
        body: z.string().min(1).max(8000),
        evidence_refs: evidenceRefs,
        confidence: z.enum(["high", "medium", "low", "unknown"]).optional(),
        confidence_basis: z.string().max(2000).optional(),
        limits: z.string().max(2000).optional(),
        relation: z.enum([
          "informs",
          "supports",
          "challenges",
          "corrects",
          "withdraws",
          "supersedes",
          "resolves",
        ]).optional().describe(
          "informs (the default) targets no report. supports / challenges answer any report; "
          + "corrects / withdraws / supersedes only your own; resolves only a challenge. "
          + "To say yes to a proposal, use supports with its target_report_id.",
        ),
        target_report_id: z.string().min(1).optional().describe(
          "The earlier report this one answers. Required for every relation except informs.",
        ),
        authority_scope: z.string().max(1000).optional(),
        authority_basis: z.string().max(2000).optional(),
        to_person: z.boolean().optional().describe(
          "Also place this report in the person's inbox at the person desk, for example to ask them something. "
          + "Routing, not access control or authority.",
        ),
        expected_head_sequence: z.number().int().nonnegative().optional().describe(
          "Optional compare-and-swap: the event_sequence of the last report you read (from collab_report_list, "
          + "events.next_anchor.sequence, or collab_inbox with include all; not head_sequence). If another session or "
          + "the person desk posted any report after it (notes, reports, task completion summaries, review requests or "
          + "verdicts, proposals or ballots, whoever addressed), nothing is written and head_moved returns reports_since "
          + "and missed_report_ids; read them with collab_report_list, then send again. Your own reports and non-report "
          + "events (sessions, claims, leases, task creation/progress/blockers, handoff offers, person proposal acts) do "
          + "not count. On success, compared_at_sequence echoes the checked value.",
        ),
        also_to_session_ids: z.array(z.string().min(1)).max(MAX_ALSO_TO_SESSIONS).optional().describe(
          `Optional additional session IDs (at most ${MAX_ALSO_TO_SESSIONS}) to route this report to alongside to_session_id; `
          + "payload-only routing, not access control.",
        ),
        eta_at: z.string().optional().describe(
          "Optional time/1 §6 reference-clock ETA (RFC 3339 timestamp with seconds and timezone, for example 2026-11-27T15:45:00Z). "
          + "Reads compute overdue once observed_at reaches eta_at + max(10m, floor(estimate / 2)).",
        ),
        check_back_at: z.string().optional().describe(
          "Optional time/1 §6 reference-clock instant when the waiter will check back if nothing arrives "
          + "(RFC 3339 timestamp with seconds and timezone, for example 2026-11-27T16:00:00Z).",
        ),
      },
    },
    async ({ workspace_id, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      const report = store.appendReportForSession({ ...boundCredential(), ...input });
      return withAddressee(
        input.expected_head_sequence === undefined
          ? { report }
          : { report, compared_at_sequence: input.expected_head_sequence },
        report.workspace_id,
        report.to_session_id,
      );
    }),
  );

  server.registerTool(
    "collab_report_list",
    {
      title: "List structured collaboration reports",
      description:
        "Read append-only reports and branching disagreement by event sequence, task, or addressed session.",
      annotations: localReadOnly,
      inputSchema: {
        workspace_id: workspaceId,
        after_event_sequence: z.number().int().nonnegative().optional(),
        limit: z.number().int().min(1).max(500).optional(),
        task_id: z.string().min(1).optional(),
        to_session_id: z.string().min(1).optional(),
        fields: z.enum(["full", "headers"]).optional().describe(
          'Optional report projection: "full" (the default) returns full report bodies; '
          + '"headers" returns compact headers (first-line summary and body_chars) without bodies.',
        ),
      },
    },
    async ({ workspace_id, fields, ...options }) => call(() => {
      const reports = store.listReports(workspace_id, options);
      return {
        reports: fields === "headers" ? reports.map(toReportHeader) : reports,
      };
    }),
  );

  server.registerTool(
    "collab_proposal_open",
    {
      title: "Open a direction-level proposal for consent",
      description:
        `Open a proposal the agents settle by lazy consensus (${consentRule}) before a person decides. `
        + "Answer it with collab_report_append supports, challenges and resolves. The agents' position is "
        + "computed from the journal and authorises nothing alone; a person consents only at the controlling "
        + "terminal or with an enrolled passkey through the person desk, never through MCP. A challenge stands "
        + "until its own voice resolves or withdraws it"
        + (consentRule === CONSENT_RULE_V2
          ? ", or until the person sets it aside while no session of that voice is live, giving a reason"
          : "")
        + ". Use it for design direction, criteria and extent, "
        + "conflicting context and the reading of principles, not for every edit.",
      annotations: localRetrySafeMutation,
      inputSchema: {
        workspace_id: workspaceId,
        idempotency_key: key,
        question: z.string().min(1).max(8000).describe("What is being decided"),
        criteria: z.string().min(1).max(4000).describe("How the parties judge which way to go"),
        extent: z.string().min(1).max(1000).describe("What agreement would authorise, and where it stops"),
        known_conflicts: z.string().max(4000).optional()
          .describe("Context that disagrees, and how this proposal reads it. Name conflicts; never resolve them silently."),
        evidence_refs: evidenceRefs,
        confidence: z.enum(["high", "medium", "low", "unknown"]).optional(),
        confidence_basis: z.string().max(2000).optional(),
        limits: z.string().max(2000).optional(),
        origin: z.enum(["ai", "person_relayed"]).optional()
          .describe("ai (the default), or person_relayed when relaying a person's proposal. Self-declared; the rule ignores it."),
        topic: z.string().max(200).optional().describe("Optional label for later reading, for example principle:<name>"),
        consult_seconds: z.number().int()
          .min(MIN_PROPOSAL_CONSULT_SECONDS).max(MAX_PROPOSAL_CONSULT_SECONDS).optional()
          .describe(`Consultation window; default ${DEFAULT_PROPOSAL_CONSULT_SECONDS} seconds`),
        task_id: z.string().min(1).optional(),
        supersedes_report_id: z.string().min(1).optional()
          .describe("Your own earlier proposal that this one revises"),
      },
    },
    async ({ workspace_id, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      return {
        proposal: store.openProposalForSession({
          ...boundCredential(),
          ...input,
          ...(consentRule !== CONSENT_RULE ? { rule: consentRule } : {}),
        }),
      };
    }),
  );

  server.registerTool(
    "collab_proposal_status",
    {
      title: "Read proposal consent status",
      description:
        "Read one proposal's consent status, or the most recent proposals newest first. The agents' position "
        + "is computed from the journal. may_proceed is true only while the latest person act agrees, made at the "
        + "controlling terminal or with an enrolled passkey; an agreement authorises only the proposal's extent.",
      annotations: localReadOnly,
      inputSchema: {
        workspace_id: workspaceId,
        proposal_report_id: z.string().min(1).optional()
          .describe("One proposal; omit to list the most recent"),
        limit: z.number().int().min(1).max(50).optional().describe("List size; default 20"),
      },
    },
    async ({ workspace_id, proposal_report_id, limit }) => call(() => {
      requireWorkspace(workspace_id);
      return proposal_report_id
        ? { proposal: store.proposalStatus(workspace_id, proposal_report_id) }
        : store.listProposalStatuses(workspace_id, { limit });
    }),
  );

  server.registerTool(
    "collab_proposal_relay_rejection",
    {
      title: "Relay a person's rejection of a proposal",
      description:
        "Record that a person rejected these exact proposal bytes, as relayed by this session "
        + "(basis relayed_by_session). A relayed rejection is forgeable, so it can only pause work. "
        + "A person's consent is never recorded this way.",
      annotations: localRetrySafeMutation,
      inputSchema: {
        workspace_id: workspaceId,
        idempotency_key: key,
        proposal_report_id: z.string().min(1),
        proposal_sha256: z.string().length(64)
          .describe("The proposal_sha256 the person saw, from collab_proposal_status"),
        reason: z.string().min(1).max(2000).describe("The person's reason, in brief"),
      },
    },
    async ({ workspace_id, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      return { proposal: store.relayProposalRejectionForSession({ ...boundCredential(), ...input }) };
    }),
  );

  server.registerTool(
    "collab_decision_record",
    {
      title: "Record a collaboration decision",
      description:
        "Legacy-compatible decision record. In a bound session this becomes a structured decision report requiring an explicit authority scope.",
      annotations: localRetrySafeMutation,
      inputSchema: {
        workspace_id: workspaceId,
        actor: legacyActor,
        idempotency_key: key,
        topic: z.string().min(1).max(500),
        decision: z.string().min(1).max(4000),
        rationale: z.string().max(4000).optional(),
        authority_scope: z.string().max(1000).optional(),
        authority_basis: z.string().max(2000).optional(),
      },
    },
    async ({ workspace_id, actor, authority_scope, authority_basis, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      if (state.binding) {
        return {
          report: store.appendReportForSession({
            ...boundCredential(),
            idempotency_key: input.idempotency_key,
            kind: "decision",
            body: `${input.topic}: ${input.decision}${input.rationale ? `\nRationale: ${input.rationale}` : ""}`,
            confidence: "unknown",
            authority_scope,
            authority_basis,
          }),
        };
      }
      return {
        decision: store.recordDecision({
          workspace_id,
          actor: requireLegacyActor(actor),
          ...input,
        }),
      };
    }),
  );

  server.registerTool(
    "collab_handoff_offer",
    {
      title: "Offer a task handoff",
      description:
        "Invite another actor/session. The current holder keeps the coordination lease until explicit acceptance. " +
        `A bound session's offer names to_session_id: ${addresseeNote}`,
      annotations: localRetrySafeMutation,
      inputSchema: leaseMutationSchema({
        to_actor: z.string().min(1).max(200).optional(),
        to_session_id: z.string().min(1).optional(),
        summary: z.string().min(1).max(4000),
        ttl_seconds: ttlSeconds,
      }),
    },
    async ({ workspace_id, actor, to_actor, to_session_id, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      if (state.binding) {
        const offered = store.offerHandoffForSession({
          ...boundCredential(),
          ...input,
          to_session_id: requiredString(to_session_id, "to_session_id"),
        });
        return withAddressee(offered, offered.handoff.workspace_id, offered.handoff.to_session_id);
      }
      return store.offerHandoff({
        workspace_id,
        actor: requireLegacyActor(actor),
        ...input,
        to_actor: requiredString(to_actor, "to_actor"),
      });
    }),
  );

  server.registerTool(
    "collab_handoff_respond",
    {
      title: "Accept or decline a handoff",
      description:
        "Only the named actor/session may respond; acceptance atomically transfers the advisory lease.",
      annotations: localRetrySafeMutation,
      inputSchema: {
        workspace_id: workspaceId,
        handoff_id: z.string().min(1),
        actor: legacyActor,
        idempotency_key: key,
        expected_version: expectedVersion,
        response: z.enum(["accept", "decline"]),
        ttl_seconds: ttlSeconds,
      },
    },
    async ({ workspace_id, actor, ...input }) => call(() => {
      requireWorkspace(workspace_id);
      return state.binding
        ? store.respondHandoffForSession({ ...boundCredential(), ...input })
        : store.respondHandoff({
            workspace_id,
            actor: requireLegacyActor(actor),
            ...input,
          });
    }),
  );

  server.registerTool(
    "collab_events_since",
    {
      title: "Read the append-only event journal",
      description:
        "Read after an exact hash anchor or legacy integer cursor and verify the returned page. Reading never acknowledges.",
      annotations: localReadOnly,
      inputSchema: {
        workspace_id: workspaceId,
        after_sequence: z.number().int().nonnegative().optional(),
        after_anchor: eventAnchor.optional(),
        limit: z.number().int().min(1).max(500).optional(),
      },
    },
    async ({ workspace_id, after_sequence, after_anchor, limit }) => call(() => {
      if (after_anchor && after_sequence !== undefined) {
        throw new CollabError(
          "ambiguous_cursor",
          "Provide after_anchor or after_sequence, not both",
        );
      }
      return after_anchor
        ? store.eventsAfterAnchor(workspace_id, after_anchor as EventCursor, limit ?? 100)
        : store.eventsSince(workspace_id, after_sequence ?? 0, limit ?? 100);
    }),
  );

  server.registerTool(
    "collab_events_wait",
    {
      title: "Wait for an exact anchored local event page",
      description:
        "Credential-bound, read-only observation. Default 10 events, maximum 50; wait at most 30 seconds. " +
        "Continue from next_anchor, not the head. No acknowledgement, last_seen/presence writes, lease renewal, or handoff expiry. " +
        "Presence-only and sidecar changes are not journal events. Stops on corruption, cursor rollback/fork, fencing or recovery required. " +
        "Page JSON is capped at 256 KiB and the MCP result at 1 MiB; an oversized first event is an explicit error, never skipped.",
      annotations: localReadOnly,
      inputSchema: {
        workspace_id: workspaceId,
        after_anchor: eventAnchor,
        event_limit: z.number().int().min(1).max(MAX_WAIT_EVENT_LIMIT).optional(),
        wait_ms: z.number().int().min(0).max(MAX_WAIT_MS).optional()
          .describe("Maximum idle wait; default 30000 ms, zero reads immediately"),
      },
    },
    async ({ workspace_id, after_anchor, event_limit, wait_ms }, ctx) => {
      let counted = false;
      try {
        requireWorkspace(workspace_id);
        const credential = { ...boundCredential() };
        const input = {
          ...credential, workspace_id,
          after_anchor: { ...after_anchor },
          event_limit: event_limit ?? DEFAULT_WAIT_EVENT_LIMIT,
        };
        const duration = wait_ms ?? MAX_WAIT_MS;
        if (!Number.isInteger(duration) || duration < 0 || duration > MAX_WAIT_MS) {
          throw new CollabError("invalid_wait_ms", "wait_ms must be an integer from 0 to 30000");
        }
        if (waits.active >= waits.max) throw new CollabError("too_many_waits", "At most eight waits may run per endpoint");
        waits.active += 1;
        counted = true;
        const signal = ctx.mcpReq?.signal;
        const check = () => {
          if (waitShutdown.signal.aborted) throw new CollabError("server_closed", "The MCP endpoint is closed");
          if (signal?.aborted) throw new CollabError("wait_cancelled", "The event wait was cancelled");
          const current = boundCredential();
          if (current.session_id !== credential.session_id || current.generation !== credential.generation) {
            throw new CollabError("session_auth_failed", "The bound session changed during the wait");
          }
          // Another request may explicitly acknowledge while this wait sleeps.
          // Carry that latest host anchor into every new authenticated snapshot.
          input.last_cursor = current.last_cursor ? { ...current.last_cursor } : undefined;
          requireWorkspace(workspace_id);
        };
        const deadline = performance.now() + duration;
        while (true) {
          check();
          try {
            // Authentication, recovery and anchor checks and paging share ONE short
            // deferred snapshot on a zero-busy-timeout reader. Never collab_next.
            const page = store.eventsAfterAnchorForSession(input);
            check();
            if (page.events.length || performance.now() >= deadline) {
              // Stamped here, before the cap is measured, so the 1 MiB promise holds
              // for the bytes actually returned; the outer stamp then leaves it alone.
              const result = withObservedAt({
                content: [{ type: "text" as const, text: JSON.stringify(page) }],
                structuredContent: { ...page },
              }, () => store.observedAt());
              if (Buffer.byteLength(JSON.stringify(result)) > MAX_WAIT_RESPONSE_BYTES) {
                throw new CollabError("event_page_too_large", "The MCP result exceeds its byte limit");
              }
              check();
              return result;
            }
          } catch (error) {
            if (!(error instanceof CollabError) || error.code !== "event_read_busy" || performance.now() >= deadline) throw error;
          }
          await waitDelay(Math.min(100, Math.max(0, deadline - performance.now())), [signal, waitShutdown.signal]);
        }
      } catch (error) {
        const result = withObservedAt(failure(error), () => store.observedAt());
        if (Buffer.byteLength(JSON.stringify(result)) > MAX_WAIT_RESPONSE_BYTES) {
          return failure(new CollabError("event_page_too_large", "The MCP error result exceeds its byte limit"));
        }
        return result;
      } finally {
        if (counted) waits.active -= 1;
      }
    },
  );

  server.registerTool(
    "collab_journal_verify",
    {
      title: "Verify the full local event journal",
      description:
        "Recompute the mixed-version hash chain. Integrity detects edits; it does not prove recorded claims true.",
      annotations: localReadOnly,
      inputSchema: {
        workspace_id: workspaceId,
        expected_root: z.string().regex(/^[0-9a-f]{64}$/).optional()
          .describe("Optional RFC 6962 Merkle root (64 lowercase hex) to compare against the verified journal."),
        expected_tree_size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
          .describe("Optional event count to compare against the verified journal tree_size."),
      },
    },
    async ({ workspace_id, expected_root, expected_tree_size }) => call(() =>
      store.verifyJournalDetails(workspace_id, {
        ...(expected_root !== undefined ? { expected_root } : {}),
        ...(expected_tree_size !== undefined ? { expected_tree_size } : {}),
      })),
  );

  server.registerTool(
    "collab_journal_proof",
    {
      title: "Compute an RFC 6962 Merkle root or proof for the local event journal",
      description:
        "Read-only RFC 6962 Merkle root, inclusion proof, or prefix consistency proof over stored event hashes in one epoch. "
        + "Does not re-hash event payloads or acknowledge; verifiers checking an actual event recompute its event hash first.",
      annotations: localReadOnly,
      inputSchema: {
        workspace_id: workspaceId,
        kind: z.enum(["root", "inclusion", "consistency"])
          .describe("Proof kind: root (snapshot root at tree_size), inclusion (1-based sequence in tree_size), or consistency (from_size prefix of to_size)."),
        tree_size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
          .describe("For root or inclusion: snapshot size in events (defaults to current head_sequence)."),
        sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional()
          .describe("For inclusion: 1-based event sequence to prove (1 <= sequence <= tree_size)."),
        from_size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
          .describe("For consistency: earlier snapshot size (0 <= from_size <= to_size)."),
        to_size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional()
          .describe("For consistency: later snapshot size (defaults to current head_sequence)."),
      },
    },
    async ({ workspace_id, kind, tree_size, sequence, from_size, to_size }) => call(() =>
      store.journalProof({
        workspace_id,
        kind,
        ...(tree_size !== undefined ? { tree_size } : {}),
        ...(sequence !== undefined ? { sequence } : {}),
        ...(from_size !== undefined ? { from_size } : {}),
        ...(to_size !== undefined ? { to_size } : {}),
      })),
  );

  server.registerTool(
    "collab_anchor_status",
    {
      title: "Report the journal's zerone anchor status",
      description:
        "Compare the journal head against the local sidecar anchor ledger written by the"
        + " @agenttool/collab-zerone bridge, which witnesses head hashes on the zerone chain."
        + " Local file read only — never contacts a chain. The host selects the path; the MCP caller"
        + " cannot choose or discover it. A missing bridge simply reports unanchored."
        + " States: unanchored, anchor_pending, anchored, anchor_stale, anchor_conflict.",
      annotations: localReadOnly,
      inputSchema: { workspace_id: workspaceId },
    },
    async ({ workspace_id }) => call(() =>
      anchorStatusForWorkspace(store, workspace_id)),
  );

  // Only Collab's own registrations are multiplexed; preserve the SDK method
  // for callers adding their own tools after building this server.
  server.registerTool = register;
  return server;
}

function waitDelay(ms: number, signals: Array<AbortSignal | undefined>): Promise<void> {
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      for (const signal of signals) signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    for (const signal of signals) signal?.addEventListener("abort", finish, { once: true });
    if (signals.some(signal => signal?.aborted)) finish();
  });
}

function leaseMutationSchema<T extends z.ZodRawShape>(extra: T) {
  return {
    workspace_id: workspaceId,
    task_id: taskId,
    lease_id: leaseId,
    actor: legacyActor,
    idempotency_key: key,
    expected_version: expectedVersion,
    ...extra,
  };
}

function publicSessionBinding(binding: BoundSession, seatRef: string | null) {
  return {
    workspace: binding.handle.workspace,
    worktree: binding.handle.worktree,
    session: binding.handle.session,
    seat_ref: seatRef,
    credential_file_created: true,
    resume_environment_variable: "AGENTOOL_COLLAB_SESSION_FILE",
    session_file_name: `${binding.handle.session.id}.json`,
    identity_boundary: binding.handle.identity_boundary,
    credential_boundary:
      "credential_file_is_a_local_bearer_secret_never_return_its_contents_to_a_model_or_commit_it",
  };
}

function requiredString(value: string | undefined, field: string): string {
  if (!value) throw new CollabError(`invalid_${field}`, `${field} is required in this mode`);
  return value;
}

/**
 * time/1 (C3): every tool result names `observed_at`, the store clock's now in
 * canonical UTC, so every agent reading this journal shares one "now" and can
 * measure its own clock against it. Additive: a result that already names
 * `observed_at` (the Notes views) keeps its own, and a text part that is not
 * the JSON of the structured result is left as it is.
 */
function withObservedAt<T>(result: T, now: () => string): T {
  if (!isRecord(result) || !isRecord(result.structuredContent)) return result;
  const structured = result.structuredContent;
  if (Object.hasOwn(structured, "observed_at")) return result;
  const stamped: Record<string, unknown> = { observed_at: now(), ...structured };
  const content = Array.isArray(result.content)
    ? result.content.map((part: unknown) => {
      if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") return part;
      let parsed: unknown;
      try {
        parsed = JSON.parse(part.text);
      } catch {
        return part;
      }
      if (!isRecord(parsed) || Object.hasOwn(parsed, "observed_at")) return part;
      return { ...part, text: JSON.stringify(stamped, null, part.text.includes("\n") ? 2 : undefined) };
    })
    : result.content;
  return { ...result, structuredContent: stamped, content } as T;
}

function success(payload: unknown) {
  const structured = isRecord(payload) ? payload : { result: payload };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(structured, null, 2) }],
    structuredContent: structured,
  };
}

function failure(error: unknown) {
  const payload = error instanceof CollabError
    ? { error: error.code, message: error.message, ...error.details }
    : { error: "internal_error", message: error instanceof Error ? error.message : String(error) };
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError: true,
  };
}

async function call<T>(operation: () => T | Promise<T>) {
  try {
    return success(await operation());
  } catch (error) {
    return failure(error);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
