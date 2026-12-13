/**
 * CollabStoreCore: public facade over the domain-split store layers under `./store/`:
 *   types.ts -> helpers.ts -> schema.ts -> base.ts -> sessions.ts -> proposals.ts -> tasks.ts -> store.ts
 *
 * Adds cross-domain workspace status and event/inbox paging projections and re-exports
 * every symbol historically exported by `./store.js`.
 */

import { resolve } from "node:path";

import { CollabError } from "./errors.js";

import {
  DEFAULT_WAIT_EVENT_LIMIT,
  MAX_WAIT_ANCHOR_BYTES,
  MAX_WAIT_PAGE_BYTES,
  type ProposalVoice,
  type SessionEventPageInput,
  type CollabEvent,
  type CollabReport,
  type CoordinationSession,
  type EventCursor,
  type HandoffOffer,
  type JournalPage,
  type SessionAway,
  type TaskConflict,
  type Task,
  type TaskStatus,
  type WorkspaceStatus,
} from "./protocol.js";

import {
  DEFAULT_NEXT_EVENT_LIMIT,
  GENESIS_HASH,
  MAX_REPORT_BODY,
  type CollabStoreOptions,
  type CoordinationSessionRow,
  type DecisionRow,
  type EventRow,
  type HandoffRow,
  type ReportRow,
  type ReviewRow,
} from "./store/types.js";
import {
  cleanText,
  decisionFromRow,
  eventFromRow,
  globPathScopeRefusal,
  handoffExpiryIsNewsToOfferer,
  handoffFromRow,
  isAddressedTo,
  isOpenTableReport,
  knockReadThrough,
  normalizeEvidenceRefs,
  normalizePathScopes,
  optionalText,
  pathConflicts,
  recoveryRequiredFirst,
  reportFromRow,
  requireBoundAfterSequence,
  restFromDeclaration,
  reviewFromRow,
  sessionLiveness,
  toReportHeader,
  validateActor,
  validateEtaInstant,
  validateExpectedHeadSequence,
  validateId,
  validateIdempotencyKey,
  validateNextEventLimit,
  validateNullableEtaInstant,
  verifyEventPage,
  type AddressedEventRow,
  type GlobPathScopeRemedy,
  type ProposalReadContext,
  type ReceiptPlanGuard,
  type RestDeclarationRow,
} from "./store/helpers.js";
import { CollabStoreTasks } from "./store/tasks.js";

export { GENESIS_HASH, MAX_REPORT_BODY, type EventRow, type CoordinationSessionRow, type ReportRow, type ReviewRow, type CollabStoreOptions } from "./store/types.js";
export { validateIdempotencyKey, validateId, cleanText, optionalText, validateExpectedHeadSequence, validateEtaInstant, validateNullableEtaInstant, normalizeEvidenceRefs, normalizePathScopes, globPathScopeRefusal, pathConflicts, eventFromRow, restFromDeclaration, sessionLiveness, isAddressedTo, isOpenTableReport, toReportHeader, knockReadThrough, reportFromRow, reviewFromRow, type GlobPathScopeRemedy, type RestDeclarationRow, type AddressedEventRow, type ProposalReadContext, type ReceiptPlanGuard } from "./store/helpers.js";

export class CollabStoreCore extends CollabStoreTasks {
  workspaceStatus(workspaceId: string): WorkspaceStatus {
    const workspace = this.requireWorkspace(workspaceId);
    const tasks = this.listTasks(workspaceId);
    const counts: Record<TaskStatus, number> = { open: 0, claimed: 0, blocked: 0, completed: 0 };
    let expiredClaims = 0;
    for (const task of tasks) {
      if (task.effective_status === "lease_expired") {
        counts.open += 1;
        expiredClaims += 1;
      } else if (task.effective_status === "recovery_required") {
        counts.claimed += 1;
        expiredClaims += 1;
      } else {
        counts[task.status] += 1;
      }
    }
    const decisions = this.db.query(`
      SELECT id, workspace_id, topic, decision, rationale, recorded_by, recorded_at
      FROM decisions WHERE workspace_id = ? ORDER BY recorded_at DESC, id DESC LIMIT 10
    `).all(workspaceId) as DecisionRow[];
    return {
      workspace,
      counts,
      expired_claims: expiredClaims,
      active_claims: tasks.filter((task) => task.effective_status === "claimed"),
      blocked_tasks: tasks.filter((task) => task.status === "blocked"),
      pending_reviews: tasks.filter((task) => task.review_status === "pending"),
      active_sessions: this.listCoordinationSessions(workspaceId, "active"),
      recent_decisions: decisions.map(decisionFromRow),
      recent_reports: this.listReports(workspaceId, { limit: 20 }),
    };
  }


  nextForActor(
    workspaceId: string,
    actorInput: string,
    afterSequence = 0,
    eventLimit = DEFAULT_NEXT_EVENT_LIMIT,
  ): {
    actor: string;
    session: null;
    own_claims: Task[];
    ready_tasks: Task[];
    claimable_tasks: Task[];
    conflicted_tasks: TaskConflict[];
    handoff_offers: Array<{ handoff: HandoffOffer; task: Task }>;
    recovery_required: Task[];
    reports: CollabReport[];
    events: JournalPage;
    projection_scope: "snapshot_head";
    reports_scope: "event_page";
  } {
    const actor = validateActor(actorInput);
    const boundedEventLimit = validateNextEventLimit(eventLimit);
    this.expireElapsedHandoffs(workspaceId, "system:clock");
    const read = this.db.transaction(() => {
      const events = this.readEventPage(workspaceId, afterSequence, boundedEventLimit);
      const tasks = this.listTasks(workspaceId);
      const offers = this.db.query(`
        SELECT * FROM handoffs
        WHERE workspace_id = ? AND to_actor = ? AND status = 'pending' AND expires_at > ?
        ORDER BY offered_at, id
      `).all(workspaceId, actor, this.timestamp()) as HandoffRow[];
      const { claimable, conflicted } = this.projectAvailableTasks(
        workspaceId,
        tasks,
        (task) =>
          task.effective_status === "lease_expired"
          && task.assignee_session_id === null,
      );
      const reportRows = this.db.query(`
        SELECT * FROM reports
        WHERE workspace_id = ? AND event_sequence > ? AND event_sequence <= ?
        ORDER BY event_sequence
      `).all(
        workspaceId,
        afterSequence,
        events.next_anchor.sequence,
      ) as ReportRow[];
      return {
        actor,
        session: null,
        own_claims: tasks.filter(
          (task) => task.effective_status === "claimed" && task.assignee === actor,
        ),
        ready_tasks: claimable,
        claimable_tasks: claimable,
        conflicted_tasks: conflicted,
        handoff_offers: offers.map((row) => ({
          handoff: handoffFromRow(row),
          task: this.requireTask(workspaceId, row.task_id),
        })),
        recovery_required: recoveryRequiredFirst(tasks, () => false),
        reports: this.hydrateReports(workspaceId, reportRows),
        events,
        projection_scope: "snapshot_head" as const,
        reports_scope: "event_page" as const,
      };
    });
    return read.deferred();
  }


  nextForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    known_cursor?: EventCursor;
    event_limit?: number;
    after_sequence?: number;
  }): {
    actor: string;
    session: CoordinationSession & { addressed_waiting: number };
    own_claims: Task[];
    ready_tasks: Task[];
    claimable_tasks: Task[];
    conflicted_tasks: TaskConflict[];
    handoff_offers: Array<{ handoff: HandoffOffer; task: Task }>;
    recovery_required: Task[];
    reports: CollabReport[];
    events: JournalPage;
    projection_scope: "snapshot_head";
    reports_scope: "event_page";
  } & SessionAway {
    const authenticatedPoll = this.db.transaction(() => {
      const authenticated = this.authenticateSession(input);
      const stored: EventCursor = {
        epoch_id: authenticated.cursor_epoch_id,
        sequence: authenticated.cursor_sequence,
        hash: authenticated.cursor_hash,
      };
      try {
        this.validateEventAnchor(authenticated.workspace_id, stored);
      } catch (error) {
        if (error instanceof CollabError) {
          throw new CollabError(
            "cursor_reset_required",
            "The persisted session cursor no longer matches this journal",
            { cursor: stored, cause: error.code },
          );
        }
        throw error;
      }
      if (input.known_cursor) {
        const known = input.known_cursor;
        try {
          this.validateEventAnchor(authenticated.workspace_id, known);
        } catch (error) {
          if (error instanceof CollabError) {
            throw new CollabError(
              "cursor_reset_required",
              "The caller's last-known cursor no longer matches this journal",
              { cursor: known, cause: error.code },
            );
          }
          throw error;
        }
      }
      if (input.after_sequence !== undefined) {
        requireBoundAfterSequence(input.after_sequence, authenticated);
      }
      const eventLimit = validateNextEventLimit(input.event_limit);
      this.recordSessionLeaseLapses(authenticated, this.timestamp());
      const touchedAt = this.timestamp();
      const away = this.awayBeforeTouch(authenticated.id, authenticated.last_seen_at, touchedAt);
      this.db.query(`UPDATE coordination_sessions SET last_seen_at = ? WHERE id = ?`)
        .run(touchedAt, authenticated.id);
      return {
        row: this.requireCoordinationSessionRow(authenticated.id),
        event_limit: eventLimit,
        away,
      };
    }).immediate();
    const { row, event_limit: eventLimit } = authenticatedPoll;
    const away = this.settleAway(row.id, authenticatedPoll.away);
    this.expireElapsedHandoffs(row.workspace_id, "system:clock");
    const read = this.db.transaction(() => {
      const current = this.authenticateSession(input);
      const events = this.readEventPage(
        current.workspace_id,
        current.cursor_sequence,
        eventLimit,
      );
      const tasks = this.listTasks(current.workspace_id);
      const { claimable, conflicted } = this.projectAvailableTasks(
        current.workspace_id,
        tasks,
        () => false,
      );
      const handoffs = this.db.query(`
        SELECT * FROM handoffs
        WHERE workspace_id = ? AND to_session_id = ? AND status = 'pending' AND expires_at > ?
        ORDER BY offered_at, id
      `).all(
        current.workspace_id,
        current.id,
        this.timestamp(),
      ) as HandoffRow[];
      const alsoToBySequence = new Map<number, string[]>();
      for (const event of events.events) {
        if (event.type !== "report.posted") continue;
        const rawAlso = (event.payload as Record<string, unknown>).also_to_session_ids;
        if (Array.isArray(rawAlso)) {
          const ids = rawAlso.filter((item): item is string => typeof item === "string");
          if (ids.length > 0) alsoToBySequence.set(event.sequence, ids);
        }
      }
      const reportRows = (this.db.query(`
        SELECT * FROM reports
        WHERE workspace_id = ? AND event_sequence > ? AND event_sequence <= ?
        ORDER BY event_sequence
      `).all(
        current.workspace_id,
        current.cursor_sequence,
        events.next_anchor.sequence,
      ) as ReportRow[]).filter((row) =>
        row.to_session_id === null
        || row.to_session_id === current.id
        || (alsoToBySequence.get(row.event_sequence)?.includes(current.id) ?? false));
      return {
        actor: current.actor,
        session: {
          ...this.sessionProjection(current),
          addressed_waiting: this.addressedWaiting(current),
        },
        own_claims: tasks.filter(
          (task) =>
            task.effective_status === "claimed"
            && task.assignee_session_id === current.id,
        ),
        ready_tasks: claimable,
        claimable_tasks: claimable,
        conflicted_tasks: conflicted,
        handoff_offers: handoffs.map((handoff) => ({
          handoff: handoffFromRow(handoff),
          task: this.requireTask(current.workspace_id, handoff.task_id),
        })),
        recovery_required: recoveryRequiredFirst(
          tasks,
          (task) => task.assignee_session_id === current.id,
        ),
        reports: this.hydrateReports(current.workspace_id, reportRows),
        events,
        projection_scope: "snapshot_head" as const,
        reports_scope: "event_page" as const,
        // time/1 (C8): measured before this poll touched last_seen_at.
        away_ms: away.away_ms,
        away_since: away.away_since,
      };
    });
    return read.deferred();
  }


  eventsSince(workspaceId: string, afterSequence = 0, limit = 100): JournalPage {
    if (!Number.isInteger(afterSequence) || afterSequence < 0) {
      throw new CollabError("invalid_cursor", "Event cursor must be a non-negative integer");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new CollabError("invalid_limit", "Event limit must be between 1 and 500");
    }
    const readPage = this.db.transaction(
      () => this.readEventPage(workspaceId, afterSequence, limit),
    );
    return readPage.deferred();
  }


  /** One authenticated, nonblocking read snapshot; never touches liveness or cursors. */
  eventsAfterAnchorForSession(input: SessionEventPageInput): JournalPage {
    const limit = validateNextEventLimit(input.event_limit ?? DEFAULT_WAIT_EVENT_LIMIT);
    try {
      const db = this.nonblockingEventReader();
      const authenticateRead = () => {
        const session = this.authenticateSession(input, {}, db);
        if (session.workspace_id !== input.workspace_id) {
          throw new CollabError("session_workspace_mismatch", "The bound session belongs to another workspace");
        }
        const stored = {
          epoch_id: session.cursor_epoch_id,
          sequence: session.cursor_sequence,
          hash: session.cursor_hash,
        };
        try {
          this.validateEventAnchor(session.workspace_id, stored, db, MAX_WAIT_ANCHOR_BYTES);
          if (input.last_cursor) {
            const known = this.validateEventAnchor(session.workspace_id, input.last_cursor, db, MAX_WAIT_ANCHOR_BYTES);
            if (known.sequence > stored.sequence) {
              throw new CollabError("cursor_regression", "The persisted cursor is behind the host cursor");
            }
          }
        } catch (error) {
          if (!(error instanceof CollabError)) throw error;
          if (error.code === "event_anchor_too_large") throw error;
          throw new CollabError("cursor_reset_required", "The session cursor requires explicit reconciliation", { cause: error.code });
        }
        return session;
      };
      const page = db.transaction(() => {
        const session = authenticateRead();
        const anchor = this.validateEventAnchor(session.workspace_id, input.after_anchor, db, MAX_WAIT_ANCHOR_BYTES);
        const page = this.readEventPage(session.workspace_id, anchor.sequence, limit, db, MAX_WAIT_PAGE_BYTES);
        if (!page.chain_valid || page.events.some(event =>
          event.epoch_id !== anchor.epoch_id || event.workspace_id !== session.workspace_id
          || event.sequence > page.head_sequence
        )) {
          throw new CollabError("database_journal_invalid", "The returned event page failed hash-chain verification");
        }
        return page;
      }).deferred();
      // A new short snapshot observes fencing committed while the page was being
      // checked. Re-reading inside the original snapshot would miss that change.
      db.transaction(() => {
        const current = authenticateRead();
        this.validateEventAnchor(current.workspace_id, page.next_anchor, db, MAX_WAIT_ANCHOR_BYTES);
        const workspace = this.requireWorkspace(current.workspace_id, db);
        if (workspace.event_head_sequence < page.head_sequence) {
          throw new CollabError("cursor_ahead", "The journal rolled back during observation");
        }
        // Check the observed head without materializing an unreturned, possibly
        // oversized event. This is a continuity check, not a full-journal audit.
        const observedHead = page.head_sequence === 0 ? { hash: GENESIS_HASH }
          : db.query("SELECT hash FROM events WHERE workspace_id = ? AND sequence = ?")
            .get(current.workspace_id, page.head_sequence) as { hash: string } | null;
        if (observedHead?.hash !== page.head_hash
          || (workspace.event_head_sequence === page.head_sequence && workspace.event_head_hash !== page.head_hash)) {
          throw new CollabError("cursor_fork_detected", "The observed journal head changed during observation");
        }
      }).deferred();
      return page;
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code?.startsWith("SQLITE_BUSY") || code?.startsWith("SQLITE_LOCKED")) {
        throw new CollabError("event_read_busy", "The journal is busy; no page was returned");
      }
      if (error instanceof SyntaxError || code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB") {
        throw new CollabError("database_journal_invalid", "The journal contains malformed event data");
      }
      throw error;
    }
  }


  private readEventPage(
    workspaceId: string,
    afterSequence: number,
    limit: number,
    db = this.db,
    maxBytes?: number,
  ): JournalPage {
    if (!Number.isInteger(afterSequence) || afterSequence < 0) {
      throw new CollabError("invalid_cursor", "Event cursor must be a non-negative integer");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new CollabError("invalid_limit", "Event limit must be between 1 and 500");
    }
    const workspace = this.requireWorkspace(workspaceId, db);
    if (afterSequence > workspace.event_head_sequence) {
      throw new CollabError(
        "invalid_cursor",
        "Event cursor is ahead of the workspace journal",
        {
          after_sequence: afterSequence,
          head_sequence: workspace.event_head_sequence,
        },
      );
    }
    const predecessor = afterSequence === 0
      ? { hash: GENESIS_HASH }
      : db.query(`SELECT hash FROM events WHERE workspace_id = ? AND sequence = ?`)
        .get(workspaceId, afterSequence) as { hash: string } | null;
    if (!predecessor) {
      throw new CollabError(
        "cursor_mismatch",
        "The cursor does not resolve to an event in this journal",
        { after_sequence: afterSequence },
      );
    }
    const select = `SELECT protocol, workspace_id, epoch_id, sequence, id, type, entity_id, actor,
      session_id, occurred_at, payload_json, prev_hash, hash FROM events`;
    let events: CollabEvent[];
    if (maxBytes === undefined) {
      const rows = db.query(`${select} WHERE workspace_id = ? AND sequence > ? ORDER BY sequence LIMIT ?`)
        .all(workspaceId, afterSequence, limit) as EventRow[];
      events = rows.map(eventFromRow);
    } else {
      events = [];
      let bytes = 2048; // Page metadata reserve; exact serialized size checked below.
      const sequences = db.query(`SELECT sequence FROM events WHERE workspace_id = ? AND sequence > ? ORDER BY sequence LIMIT ?`)
        .all(workspaceId, afterSequence, limit) as Array<{ sequence: number }>;
      for (const { sequence } of sequences) {
        try {
          this.requireEventByteBound(db, workspaceId, sequence, maxBytes);
        } catch (error) {
          if (events.length && error instanceof CollabError && error.code === "event_too_large") break;
          throw error;
        }
        const event = eventFromRow(db.query(`${select} WHERE workspace_id = ? AND sequence = ?`)
          .get(workspaceId, sequence) as EventRow);
        const size = Buffer.byteLength(JSON.stringify(event)) + 1;
        if (bytes + size > maxBytes) {
          if (events.length) break;
          throw new CollabError("event_too_large", "An event exceeds the bounded observation page", {
            sequence, max_page_bytes: maxBytes,
          });
        }
        events.push(event);
        bytes += size;
      }
    }
    const chainValid = verifyEventPage(
      events,
      afterSequence,
      predecessor.hash,
      workspace.event_head_sequence,
      workspace.event_head_hash,
    );
    const cursor: EventCursor = {
      epoch_id: workspace.epoch_id,
      sequence: afterSequence,
      hash: predecessor.hash,
    };
    const last = events.at(-1);
    const nextAnchor: EventCursor = last
      ? { epoch_id: last.epoch_id, sequence: last.sequence, hash: last.hash }
      : cursor;
    const page: JournalPage = {
      events,
      next_cursor: nextAnchor.sequence,
      cursor,
      next_anchor: nextAnchor,
      head_sequence: workspace.event_head_sequence,
      head_hash: workspace.event_head_hash,
      has_more: nextAnchor.sequence < workspace.event_head_sequence,
      chain_valid: chainValid,
      verification_scope: "returned_page",
    };
    if (maxBytes !== undefined && Buffer.byteLength(JSON.stringify(page)) > maxBytes) {
      throw new CollabError("event_page_too_large", "The observation page exceeds its byte limit");
    }
    return page;
  }


  eventsAfterAnchor(workspaceId: string, anchor: EventCursor, limit = 100): JournalPage {
    const validated = this.validateEventAnchor(workspaceId, anchor);
    return this.eventsSince(workspaceId, validated.sequence, limit);
  }


  /** Whether a proposal's routing names this session: its author, or a consulted voice of a desk proposal. */
  private proposalAddressesSession(proposalReportId: string, sessionId: string): boolean {
    const row = this.db.query(`
      SELECT r.from_session_id, t.voices_json, t.author_voice_id FROM reports r
      JOIN proposal_terms t ON t.report_id = r.id WHERE r.id = ?
    `).get(proposalReportId) as { from_session_id: string | null; voices_json: string; author_voice_id: string } | null;
    if (!row) return false;
    if (row.from_session_id !== null) return row.from_session_id === sessionId;
    return (JSON.parse(row.voices_json) as ProposalVoice[]).some((voice) =>
      voice.voice_id !== row.author_voice_id && voice.live_session_ids.includes(sessionId)
    );
  }


  /** consent/v2: whether a set-aside's journaled challenger is this session's voice (routing only). */
  protected setAsideAddressesChallenger(challenger: unknown, sessionId: string): boolean {
    if (challenger === null || typeof challenger !== "object") return false;
    const { voice_id: voice, session_ids: sessions } = challenger as Record<string, unknown>;
    if (Array.isArray(sessions) && sessions.includes(sessionId)) return true;
    return typeof voice === "string" && this.consentVoice(sessionId) === voice;
  }


  /**
   * Whether an event's routing fields name this session: a report addressed to
   * it, or answering one of its reports with no other session named; a
   * handoff offered to it, or an answer to its own offer (accepted, declined,
   * or lost through no act of its own); a review requested of it, or a verdict
   * on its own completion; the recovery of its expired lease; and a proposal
   * or ballot event that names it (its author, a consulted voice, an elector,
   * an objector whose challenge was set aside). This is the set
   * `wait --addressed` rings for and collab_inbox reads to say why an item is
   * for you. It contains isAddressedTo's explicit set, which alone feeds
   * addressed_waiting, the tap and the wake. A review request and a verdict
   * are each a task event and an addressed report beside it; both name the
   * same session, and a wait from before the pair rings once. Never an event
   * this session wrote. Report bodies and other free text are never
   * inspected. Addressing is routing, not access control: every session can
   * still read the event.
   */
  eventAddressesSession(event: CollabEvent, sessionId: string): boolean {
    if (event.session_id === sessionId) return false;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const field = (value: unknown, key: string) =>
      value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
    switch (event.type) {
      case "report.posted": {
        if (payload.to_session_id === sessionId) return true;
        if (Array.isArray(payload.also_to_session_ids) && payload.also_to_session_ids.includes(sessionId)) {
          return true;
        }
        if (typeof payload.about_proposal_id === "string") {
          return this.proposalAddressesSession(payload.about_proposal_id, sessionId);
        }
        if (typeof payload.target_report_id !== "string") return false;
        const target = this.db.query(`SELECT from_session_id FROM reports WHERE id = ?`)
          .get(payload.target_report_id) as { from_session_id: string | null } | null;
        // An answer to this session's report is its mail unless the sender
        // chose another addressee: then it is that session's.
        const hasAlsoTo = Array.isArray(payload.also_to_session_ids) && payload.also_to_session_ids.length > 0;
        return target?.from_session_id === sessionId && typeof payload.to_session_id !== "string" && !hasAlsoTo;
      }
      case "handoff.offered":
        return field(payload.handoff, "to_session_id") === sessionId;
      case "handoff.accepted":
      case "handoff.declined":
      case "handoff.expired": {
        if (event.type === "handoff.expired" && !handoffExpiryIsNewsToOfferer(payload.reason)) return false;
        const offer = this.db.query(`SELECT from_session_id FROM handoffs WHERE id = ?`)
          .get(event.entity_id) as { from_session_id: string | null } | null;
        return offer?.from_session_id === sessionId;
      }
      case "task.reported_complete":
        return payload.review_requested_session_id === sessionId;
      case "task.accepted":
      case "task.changes_requested": {
        // A verdict is for whoever reported the completion it judges. That is
        // read from the event: the task's reporter changes when it is reported again.
        if (typeof payload.completion_report_id === "string") {
          const completion = this.db.query(`SELECT from_session_id FROM reports WHERE id = ?`)
            .get(payload.completion_report_id) as { from_session_id: string | null } | null;
          return completion?.from_session_id === sessionId;
        }
        const task = this.db.query(`SELECT reported_by_session_id FROM tasks WHERE workspace_id = ? AND id = ?`)
          .get(event.workspace_id, event.entity_id) as { reported_by_session_id: string | null } | null;
        return task?.reported_by_session_id === sessionId;
      }
      case "task.recovered":
        return field(payload.prior_lease, "session_id") === sessionId;
      case "proposal.opened": {
        // Every voice snapshotted at open is consulted, except the author's own.
        const voices = Array.isArray(payload.voices) ? payload.voices : [];
        return voices.some((voice) =>
          field(voice, "voice_id") !== payload.author_voice_id
          && Array.isArray(field(voice, "live_session_ids"))
          && (field(voice, "live_session_ids") as unknown[]).includes(sessionId)
        );
      }
      case "proposal.agreed":
      case "proposal.rejected":
        // A person's act wakes whoever waits on it: the author, or for a desk
        // proposal every voice it consulted.
        return this.proposalAddressesSession(event.entity_id, sessionId);
      case "proposal.challenge_set_aside":
        // As an agreement does, and the challenger too: every session of its
        // voice, so the voice learns its objection was set aside when it
        // returns (a resumed session, or a child it attests later) and may
        // challenge again, which the clause leaves it free to do.
        return this.proposalAddressesSession(event.entity_id, sessionId)
          || this.setAsideAddressesChallenger(field(payload.set_aside, "challenger"), sessionId);
      case "ballot.opened": {
        // Every session whose unit the electorate lists, by session or by voice.
        const electorate = Array.isArray(payload.electorate) ? payload.electorate : [];
        const listed = (key: string, value: string) => electorate.some((unit) =>
          Array.isArray(field(unit, key)) && (field(unit, key) as unknown[]).includes(value));
        return listed("session_ids", sessionId) || listed("voice_ids", this.consentVoice(sessionId));
      }
      case "ballot.closed": {
        // The opener and every session that cast; a cast or a reveal rings no one.
        const opener = this.db.query(`
          SELECT json_extract(payload_json, '$.opener_session_id') AS opener FROM events
          WHERE workspace_id = ? AND type = 'ballot.opened' AND entity_id = ?
        `).get(event.workspace_id, event.entity_id) as { opener: unknown } | null;
        if (opener?.opener === sessionId) return true;
        return this.db.query(`
          SELECT 1 FROM events WHERE workspace_id = ? AND type = 'ballot.cast' AND entity_id = ? AND session_id = ? LIMIT 1
        `).get(event.workspace_id, event.entity_id, sessionId) !== null;
      }
      default:
        return false;
    }
  }

}
