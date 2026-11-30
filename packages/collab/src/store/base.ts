/** Core mutation/receipt-plan engine, event append, session auth, worktree capture, and shared row/report/lease helpers. */

import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

import { join } from "node:path";
import { canonicalJson } from "../canonical.js";
import { CollabError } from "../errors.js";

import { computeEtaOverdue } from "../time.js";
import {
  COLLAB_COORDINATION_PROTOCOL,
  EVIDENCE_REF_PREFIXES,
  EVIDENCE_REFS_DESCRIPTION,
  SESSION_STALE_AFTER_MS,
  type ArtifactRef,
  type CollabEvent,
  type CollabEventType,
  type CollabReport,
  type CoordinationSession,
  type Decision,
  type EventCursor,
  type HandoffOffer,
  type RepoCheckpoint,
  type ReportKind,
  type ReportRelation,
  type SessionHandle,
  type SessionLiveness,
  type SessionRest,
  type TaskConflict,
  type TaskReview,
  type Task,
  type Worktree,
  type Workspace,
} from "../protocol.js";

import { inspectRepository, inspectSuccessorCommit, type RepositoryIdentity } from "../repository.js";

import {
  GENESIS_HASH,
  type ArtifactRow,
  type CoordinationSessionRow,
  type DecisionRow,
  type EventRow,
  type ExpiredSessionLease,
  type HandoffRow,
  type HostCommitBasis,
  type MutationRow,
  type PreparedReviewCheckpoint,
  type PreparedWorktreeCheckpoint,
  type PresenceSessionRow,
  type ReportRow,
  type ReviewRow,
  type TaskRow,
  type WorktreeRow,
} from "./types.js";
import {
  MAX_MISSED_REPORT_IDS,
  artifactFromRow,
  artifactRepositoryPath,
  booleanToSql,
  checkpointDigest,
  checkpointFromWorktreeRow,
  coordinationSessionFromRow,
  decisionFromRow,
  eventFromRow,
  eventHash,
  extractReportTimingMeta,
  handoffFromRow,
  hashSessionToken,
  hydrateLegacyMutationResponse,
  invalidEvidenceRef,
  isAddressedTo,
  knockReadThrough,
  leaseHolderPresent,
  parseCheckpoint,
  parseStringArray,
  pathConflicts,
  pathWithinScopes,
  reportFromRow,
  restFromDeclaration,
  reviewFromRow,
  safeDigestEqual,
  sessionLivenessWithRest,
  sha256,
  validateId,
  validateIdempotencyKey,
  worktreeFromRow,
  type AddressedEventRow,
  type HandoffExpiryReason,
  type ReceiptPlanGuard,
  type ReportAuthor,
  type ReportInternalInput,
  type ReportTimingMeta,
  type RestDeclarationRow,
} from "./helpers.js";
import { CollabStoreSchema } from "./schema.js";

export class CollabStoreBase extends CollabStoreSchema {
  protected requireEventByteBound(
    db: Database, workspaceId: string, sequence: number, maxBytes: number, purpose: "page" | "anchor" = "page",
  ): void {
    // SQLite measures stored bytes before JS materializes/parses a potentially large row.
    const row = db.query(`
      SELECT length(CAST(payload_json AS BLOB)) + length(CAST(actor AS BLOB))
        + length(CAST(entity_id AS BLOB)) + length(CAST(id AS BLOB))
        + length(CAST(epoch_id AS BLOB)) + length(CAST(workspace_id AS BLOB))
        + length(CAST(type AS BLOB)) + length(CAST(protocol AS BLOB))
        + length(CAST(occurred_at AS BLOB)) + length(CAST(prev_hash AS BLOB))
        + length(CAST(hash AS BLOB)) + coalesce(length(CAST(session_id AS BLOB)), 0) AS bytes
      FROM events WHERE workspace_id = ? AND sequence = ?
    `).get(workspaceId, sequence) as { bytes: number } | null;
    if (row && row.bytes > maxBytes) {
      if (purpose === "anchor") {
        throw new CollabError("event_anchor_too_large", "An anchor exceeds the bounded validation ceiling; operator reconciliation is required", {
          sequence, max_anchor_bytes: maxBytes,
        });
      }
      throw new CollabError("event_too_large", "An event exceeds the bounded observation page; use an explicit larger-read workflow", {
        sequence, max_page_bytes: maxBytes,
      });
    }
  }


  protected mutate<T>(
    workspaceId: string,
    actor: string,
    idempotencyKey: string,
    operation: string,
    request: unknown,
    apply: () => T,
  ): T {
    this.requireWorkspace(workspaceId);
    const requestHash = sha256(canonicalJson({ operation, request }));
    const transaction = this.db.transaction(() => {
      const existing = this.db.query(`
        SELECT operation, request_hash, response_json FROM mutations
        WHERE workspace_id = ? AND actor = ? AND idempotency_key = ?
      `).get(workspaceId, actor, idempotencyKey) as MutationRow | null;
      if (existing) {
        if (existing.operation !== operation || existing.request_hash !== requestHash) {
          throw new CollabError("idempotency_conflict", "Idempotency key was already used for a different mutation", {
            operation: existing.operation,
          });
        }
        return hydrateLegacyMutationResponse(JSON.parse(existing.response_json), this.timestamp()) as T;
      }
      const response = apply();
      this.db.query(`
        INSERT INTO mutations
          (workspace_id, actor, idempotency_key, operation, request_hash, response_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(workspaceId, actor, idempotencyKey, operation, requestHash, JSON.stringify(response), this.timestamp());
      return response;
    });
    const response = transaction.immediate();
    this.tightenFileModes();
    return response;
  }


  protected readSessionMutationReceipt<T>(
    credential: {
      session_id: string;
      session_token: string;
      generation: number;
    },
    idempotencyKeyInput: string,
    operation: string,
    request: unknown,
  ): { found: true; value: T } | { found: false } {
    const session = this.authenticateSession(credential);
    const idempotencyKey = validateIdempotencyKey(idempotencyKeyInput);
    const requestHash = sha256(canonicalJson({ operation, request }));
    const existing = this.db.query(`
      SELECT operation, request_hash, response_json FROM mutations
      WHERE workspace_id = ? AND actor = ? AND idempotency_key = ?
    `).get(
      session.workspace_id,
      `session:${session.id}`,
      idempotencyKey,
    ) as MutationRow | null;
    if (!existing) return { found: false };
    if (existing.operation !== operation || existing.request_hash !== requestHash) {
      throw new CollabError(
        "idempotency_conflict",
        "Idempotency key was already used for a different session mutation",
        { operation: existing.operation },
      );
    }
    return {
      found: true,
      value: JSON.parse(existing.response_json) as T,
    };
  }


  protected mutateAsSession<T>(
    credential: {
      session_id: string;
      session_token: string;
      generation: number;
    },
    idempotencyKeyInput: string,
    operation: string,
    request: unknown,
    apply: (session: CoordinationSessionRow) => T,
    options: { allow_cursor_recovery?: boolean; receipt_plan?: ReceiptPlanGuard } = {},
  ): T {
    const idempotencyKey = validateIdempotencyKey(idempotencyKeyInput);
    const transaction = this.db.transaction(() => {
      const session = this.authenticateSession(credential, options);
      this.recordSessionLeaseLapses(session, this.timestamp());
      const mutationActor = `session:${session.id}`;
      const requestHash = sha256(canonicalJson({ operation, request }));
      const existing = this.db.query(`
        SELECT operation, request_hash, response_json FROM mutations
        WHERE workspace_id = ? AND actor = ? AND idempotency_key = ?
      `).get(session.workspace_id, mutationActor, idempotencyKey) as MutationRow | null;
      if (existing) {
        if (existing.operation !== operation || existing.request_hash !== requestHash) {
          throw new CollabError(
            "idempotency_conflict",
            "Idempotency key was already used for a different session mutation",
            { operation: existing.operation },
          );
        }
        this.db.query(`UPDATE coordination_sessions SET last_seen_at = ? WHERE id = ?`)
          .run(this.timestamp(), session.id);
        return JSON.parse(existing.response_json) as T;
      }
      const receiptPlan = options.receipt_plan ?? this.ambientPlanFor(idempotencyKey);
      if (receiptPlan) this.requireReceiptPlan(session, receiptPlan);

      // Refresh first so projections built inside apply (assignee_liveness)
      // see the acting session as seen now; a throw rolls this back too.
      this.db.query(`UPDATE coordination_sessions SET last_seen_at = ? WHERE id = ?`)
        .run(this.timestamp(), session.id);
      const guardNonce = `guard_${randomUUID()}`;
      this.db.query(`INSERT INTO v2_write_guard (nonce, enabled) VALUES (?, 1)`)
        .run(guardNonce);
      try {
        const response = apply(session);
        this.db.query(`
          INSERT INTO mutations (
            workspace_id, actor, idempotency_key, operation,
            request_hash, response_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(
          session.workspace_id,
          mutationActor,
          idempotencyKey,
          operation,
          requestHash,
          JSON.stringify(response),
          this.timestamp(),
        );
        return response;
      } finally {
        this.db.query(`DELETE FROM v2_write_guard WHERE nonce = ?`).run(guardNonce);
      }
    });
    const response = transaction.immediate();
    this.tightenFileModes();
    return response;
  }


  protected authenticateSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
  }, options: { allow_cursor_recovery?: boolean } = {}, db = this.db): CoordinationSessionRow {
    let id: string;
    try {
      id = validateId(input.session_id, "session_id");
    } catch {
      throw new CollabError("session_auth_failed", "Session credentials are invalid");
    }
    const row = db.query(`SELECT * FROM coordination_sessions WHERE id = ?`).get(id) as CoordinationSessionRow | null;
    const suppliedHash = hashSessionToken(
      typeof input.session_token === "string" ? input.session_token : "",
    );
    const expectedHash = row?.token_hash ?? "0".repeat(64);
    const tokenMatches = safeDigestEqual(suppliedHash, expectedHash);
    const generationMatches =
      Number.isInteger(input.generation)
      && row !== null
      && input.generation === row.generation;
    if (!row || !tokenMatches || !generationMatches || row.status !== "active") {
      throw new CollabError("session_auth_failed", "Session credentials are invalid");
    }
    if (row.cursor_recovery_required !== 0 && !options.allow_cursor_recovery) {
      throw new CollabError(
        "cursor_recovery_required",
        "Reset this session to an exact journal anchor before further mutations",
        {
          persisted_cursor: {
            epoch_id: row.cursor_epoch_id,
            sequence: row.cursor_sequence,
            hash: row.cursor_hash,
          },
          expected_cursor_version: row.cursor_version,
        },
      );
    }
    return row;
  }


  protected authenticateResumeToken(sessionId: string, token: string): CoordinationSessionRow {
    const row = this.db.query(`SELECT * FROM coordination_sessions WHERE id = ?`)
      .get(sessionId) as CoordinationSessionRow | null;
    const suppliedHash = hashSessionToken(typeof token === "string" ? token : "");
    const expectedHash = row?.token_hash ?? "0".repeat(64);
    if (!row || !safeDigestEqual(suppliedHash, expectedHash) || row.status !== "active") {
      throw new CollabError("session_auth_failed", "Session credentials are invalid");
    }
    return row;
  }


  protected captureSessionWorktree(input: {
    session_id: string;
    session_token: string;
    generation: number;
  }): PreparedWorktreeCheckpoint {
    const session = this.authenticateSession(input);
    const worktree = this.requireWorktreeRow(session.worktree_id);
    return this.captureRegisteredWorktree(session, worktree);
  }


  protected captureReviewCheckpoint(
    input: {
      session_id: string;
      session_token: string;
      generation: number;
    },
    taskId: string,
  ): PreparedReviewCheckpoint | null {
    const session = this.authenticateSession(input);
    const task = this.requireTaskRow(session.workspace_id, taskId);
    // Nothing is pending: the write transaction refuses with task_not_pending_review.
    if (task.completion_policy !== "accepted" || task.review_status !== "pending") return null;
    const resultCheckpoint = parseCheckpoint(task.result_checkpoint_json);
    if (resultCheckpoint?.source !== "server_observed") return null;
    const worktree = this.requireWorktreeRow(resultCheckpoint.worktree_id);
    if (worktree.workspace_id !== session.workspace_id) {
      throw new CollabError(
        "checkpoint_workspace_mismatch",
        "The completion checkpoint belongs to another workspace",
      );
    }
    const observedWorktree = this.captureRegisteredWorktree(session, worktree);
    const resultHead = resultCheckpoint.head_sha;
    const observedHead = observedWorktree.checkpoint.head_sha;
    return {
      workspace_id: session.workspace_id,
      task_id: taskId,
      result_checkpoint: resultCheckpoint,
      observed_worktree: observedWorktree,
      // A moved HEAD may be a host's integration commit. Git is read here,
      // outside the write transaction; the accept path judges these facts.
      host_commit: resultHead && observedHead && observedHead !== resultHead
        ? inspectSuccessorCommit(worktree.root_path, observedHead, resultHead)
        : null,
    };
  }


  /**
   * Spec Part 1 item 10: drift is accepted only when the server itself sees one
   * commit on the result checkpoint's HEAD and branch, a clean worktree, and
   * nothing changed but the task's scoped files, each byte-equal to the newest
   * file artifact this task attached for it.
   */
  protected hostCommitSuccessorBasis(
    row: TaskRow,
    prepared: PreparedReviewCheckpoint,
  ): HostCommitBasis | { refusal: string } {
    const result = prepared.result_checkpoint;
    const observed = prepared.observed_worktree.checkpoint;
    const inspected = prepared.host_commit;
    if (observed.head_sha === result.head_sha) {
      return {
        refusal:
          "HEAD has not moved since the result checkpoint, so only an exact checkpoint match is accepted",
      };
    }
    if (observed.worktree_id !== result.worktree_id) {
      return { refusal: "The observed worktree is not the result checkpoint's worktree" };
    }
    if (!result.branch) {
      return {
        refusal:
          "The result checkpoint was captured on a detached HEAD, so no branch can carry a host commit",
      };
    }
    if (observed.branch !== result.branch) {
      const where = observed.branch ? `branch "${observed.branch}"` : "a detached HEAD";
      return {
        refusal: `HEAD is on ${where}, not the result checkpoint's branch "${result.branch}"`,
      };
    }
    if (observed.dirty !== false) {
      return { refusal: "The observed worktree is not clean" };
    }
    if (!inspected || inspected.commit_sha !== observed.head_sha) {
      return { refusal: "The server did not inspect the observed HEAD commit" };
    }
    if (!inspected.ok) return { refusal: inspected.reason };
    const commit = inspected.commit_sha;
    if (inspected.parent_sha !== result.head_sha) {
      return { refusal: `Commit ${commit} does not follow the result checkpoint HEAD` };
    }
    if (inspected.changes.length === 0) {
      return { refusal: `Commit ${commit} changes no path` };
    }
    const scopes = parseStringArray(row.path_scopes_json);
    // A completion that was sent back with request_changes no longer speaks for
    // later bytes: only artifacts attached after the latest one may vouch.
    const rejectedThrough = (this.db.query(`
      SELECT COALESCE(MAX(sequence), 0) AS sequence FROM events
      WHERE workspace_id = ? AND entity_id = ? AND type = 'task.changes_requested'
    `).get(row.workspace_id, row.id) as { sequence: number }).sequence;
    const artifacts = this.db.query(`
      SELECT a.id, a.uri, a.sha256 FROM artifacts a
      JOIN events e
        ON e.workspace_id = a.workspace_id AND e.entity_id = a.task_id
        AND e.type = 'artifact.attached' AND json_extract(e.payload_json, '$.artifact.id') = a.id
      WHERE a.workspace_id = ? AND a.task_id = ? AND a.kind = 'file' AND e.sequence > ?
      ORDER BY e.sequence
    `).all(row.workspace_id, row.id, rejectedThrough) as Array<{
      id: string;
      uri: string;
      sha256: string | null;
    }>;
    // Later rows replace earlier ones: the newest attachment of a path wins.
    const newest = new Map<string, { id: string; sha256: string | null }>();
    for (const artifact of artifacts) {
      const path = artifactRepositoryPath(artifact.uri, prepared.observed_worktree.root_path);
      if (path !== null) newest.set(path, artifact);
    }
    const artifactIds: string[] = [];
    for (const change of inspected.changes) {
      if (!pathWithinScopes(change.path, scopes)) {
        return { refusal: `Commit ${commit} changes ${change.path}, outside the task's path_scopes` };
      }
      if (change.blob_sha256 === null) {
        return {
          refusal:
            `Commit ${commit} deletes ${change.path} or commits it as something other than a regular file`,
        };
      }
      const artifact = newest.get(change.path);
      if (!artifact) {
        const since = rejectedThrough > 0 ? " since its latest request_changes" : "";
        return { refusal: `No file artifact attached to this task${since} names ${change.path}` };
      }
      if (!artifact.sha256) {
        return {
          refusal: `The newest file artifact for ${change.path} (${artifact.id}) has no sha256`,
        };
      }
      if (artifact.sha256 !== change.blob_sha256) {
        return {
          refusal:
            `The committed bytes of ${change.path} differ from its newest file artifact ${artifact.id}`,
        };
      }
      artifactIds.push(artifact.id);
    }
    return { commit_sha: commit, artifact_ids: artifactIds };
  }


  private captureRegisteredWorktree(
    session: Pick<CoordinationSessionRow, "id" | "workspace_id">,
    worktree: WorktreeRow,
  ): PreparedWorktreeCheckpoint {
    let identity: RepositoryIdentity;
    try {
      identity = inspectRepository(worktree.root_path);
    } catch (error) {
      throw new CollabError(
        "worktree_unavailable",
        "The registered worktree could not be inspected",
        {
          worktree_id: worktree.id,
          cause: error instanceof CollabError ? error.code : "repository_inspection_failed",
        },
      );
    }
    if (
      identity.root_path !== worktree.root_path
      || identity.checkpoint.worktree_id !== worktree.id
      || identity.worktree_fingerprint !== worktree.fingerprint
      || identity.git_common_dir_hash !== worktree.git_common_dir_hash
    ) {
      throw new CollabError(
        "worktree_identity_changed",
        "The registered path now resolves to a different worktree identity",
        { worktree_id: worktree.id },
      );
    }
    return {
      session_id: session.id,
      workspace_id: session.workspace_id,
      worktree_id: worktree.id,
      root_path: worktree.root_path,
      fingerprint: worktree.fingerprint,
      git_common_dir_hash: worktree.git_common_dir_hash,
      checkpoint: identity.checkpoint,
    };
  }


  protected requirePreparedWorktree(
    session: CoordinationSessionRow,
    prepared: PreparedWorktreeCheckpoint,
  ): WorktreeRow {
    if (prepared.session_id !== session.id || prepared.worktree_id !== session.worktree_id) {
      throw new CollabError(
        "worktree_observation_stale",
        "The prepared worktree observation belongs to another session",
      );
    }
    return this.requirePreparedRegisteredWorktree(
      session.workspace_id,
      session.worktree_id,
      prepared,
    );
  }


  protected requirePreparedRegisteredWorktree(
    workspaceId: string,
    worktreeId: string,
    prepared: PreparedWorktreeCheckpoint,
  ): WorktreeRow {
    const row = this.requireWorktreeRow(worktreeId);
    if (
      prepared.workspace_id !== workspaceId
      || prepared.worktree_id !== row.id
      || prepared.root_path !== row.root_path
      || prepared.fingerprint !== row.fingerprint
      || prepared.git_common_dir_hash !== row.git_common_dir_hash
      || row.workspace_id !== workspaceId
    ) {
      throw new CollabError(
        "worktree_observation_stale",
        "The registered worktree changed after it was inspected",
        { worktree_id: worktreeId },
      );
    }
    this.touchWorktree(row, prepared.checkpoint, this.timestamp());
    return row;
  }


  protected requireExpectedBase(row: TaskRow, checkpoint: RepoCheckpoint): void {
    if (row.expected_base_sha && checkpoint.head_sha !== row.expected_base_sha) {
      throw new CollabError(
        "expected_base_mismatch",
        "The worktree HEAD does not match the task's required base",
        {
          expected_base_sha: row.expected_base_sha,
          observed_head_sha: checkpoint.head_sha,
          worktree_id: checkpoint.worktree_id,
        },
      );
    }
  }


  protected sessionHandle(
    row: CoordinationSessionRow,
    token: string,
    workspace: Workspace,
    worktreeRow: WorktreeRow,
  ): SessionHandle {
    return {
      workspace,
      worktree: worktreeFromRow(worktreeRow),
      session: this.sessionProjection(row),
      credential: {
        session_id: row.id,
        session_token: token,
        generation: row.generation,
        last_cursor: {
          epoch_id: row.cursor_epoch_id,
          sequence: row.cursor_sequence,
          hash: row.cursor_hash,
        },
      },
      identity_boundary:
        "session_credentials_fence_cooperating_local_clients_but_do_not_authenticate_a_person_or_model",
    };
  }


  protected registerWorktree(
    workspaceId: string,
    identity: RepositoryIdentity,
    now: string,
    actor: string,
    emitEvent: boolean,
  ): WorktreeRow {
    this.db.query(`INSERT OR IGNORE INTO repositories (key, created_at) VALUES (?, ?)`)
      .run(identity.repository_key, now);
    this.db.query(`
      INSERT INTO worktrees (
        id, workspace_id, repository_key, root_path, git_common_dir_hash, fingerprint,
        branch, head_sha, dirty, registered_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      identity.checkpoint.worktree_id,
      workspaceId,
      identity.repository_key,
      identity.root_path,
      identity.git_common_dir_hash,
      identity.worktree_fingerprint,
      identity.checkpoint.branch,
      identity.checkpoint.head_sha,
      booleanToSql(identity.checkpoint.dirty),
      now,
      now,
    );
    const row = this.requireWorktreeRow(identity.checkpoint.worktree_id);
    if (emitEvent) {
      this.appendEvent(workspaceId, "worktree.registered", row.id, actor, {
        root_path: row.root_path,
        repository_key: row.repository_key,
        checkpoint: checkpointFromWorktreeRow(row, now),
      });
    }
    return row;
  }


  protected touchWorktree(row: WorktreeRow, checkpoint: RepoCheckpoint, now: string): void {
    this.db.query(`
      UPDATE worktrees
      SET branch = ?, head_sha = ?, dirty = ?, last_seen_at = ?
      WHERE id = ?
    `).run(
      checkpoint.branch,
      checkpoint.head_sha,
      booleanToSql(checkpoint.dirty),
      now,
      row.id,
    );
  }


  protected requireWorktreeRow(id: string): WorktreeRow {
    const row = this.db.query(`SELECT * FROM worktrees WHERE id = ?`).get(id) as WorktreeRow | null;
    if (!row) throw new CollabError("worktree_not_found", `Worktree '${id}' was not found`);
    return row;
  }


  protected validateEventAnchor(
    workspaceId: string,
    input: EventCursor,
    db = this.db,
    maxBytes?: number,
  ): EventCursor {
    const workspace = this.requireWorkspace(workspaceId, db);
    if (
      !input
      || input.epoch_id !== workspace.epoch_id
      || !Number.isInteger(input.sequence)
      || input.sequence < 0
      || typeof input.hash !== "string"
    ) {
      throw new CollabError("cursor_mismatch", "The cursor does not belong to this journal");
    }
    if (input.sequence === 0) {
      if (input.hash !== GENESIS_HASH) {
        throw new CollabError("cursor_fork_detected", "The genesis cursor hash is invalid");
      }
      return { ...input };
    }
    if (input.sequence > workspace.event_head_sequence) {
      throw new CollabError("cursor_ahead", "The cursor is ahead of the journal", {
        head_sequence: workspace.event_head_sequence,
      });
    }
    // Anchor validation is separate from returning event bodies. An explicitly
    // processed larger-read event can be acknowledged and used as an anchor,
    // but still passes a finite SQLite byte preflight before canonical hashing.
    if (maxBytes !== undefined) this.requireEventByteBound(db, workspaceId, input.sequence, maxBytes, "anchor");
    const row = db.query(`
      SELECT protocol, workspace_id, epoch_id, sequence, id, type, entity_id, actor,
        session_id, occurred_at, payload_json, prev_hash, hash
      FROM events
      WHERE workspace_id = ? AND sequence = ?
    `).get(workspaceId, input.sequence) as EventRow | null;
    const event = row ? eventFromRow(row) : null;
    if (
      !event
      || event.epoch_id !== input.epoch_id
      || event.hash !== input.hash
      || event.hash !== eventHash(event)
    ) {
      throw new CollabError(
        "cursor_fork_detected",
        "The cursor sequence resolves to a different journal hash",
      );
    }
    return {
      epoch_id: event.epoch_id,
      sequence: event.sequence,
      hash: event.hash,
    };
  }


  protected projectAvailableTasks(
    workspaceId: string,
    tasks: Task[],
    allowExpired: (task: Task) => boolean,
  ): { claimable: Task[]; conflicted: TaskConflict[] } {
    const claimable: Task[] = [];
    const conflicted: TaskConflict[] = [];
    for (const task of tasks) {
      const available =
        task.effective_status === "open"
        || (task.effective_status === "lease_expired" && allowExpired(task));
      if (!available || !this.dependenciesSatisfied(workspaceId, task.dependencies)) continue;
      const conflicts = this.taskPathConflicts(task);
      if (conflicts.length > 0) {
        conflicted.push({ task, conflicts });
      } else {
        claimable.push(task);
      }
    }
    return { claimable, conflicted };
  }


  private dependenciesSatisfied(workspaceId: string, dependencies: string[]): boolean {
    return dependencies.every((id) => {
      const dependency = this.requireTask(workspaceId, id);
      if (dependency.status !== "completed") return false;
      return dependency.completion_policy !== "accepted"
        || dependency.review_status === "accepted";
    });
  }


  protected taskPathConflicts(task: Task): TaskConflict["conflicts"] {
    if (task.path_scopes.length === 0 || task.work_mode === "read_only") return [];
    const workspace = this.requireWorkspace(task.workspace_id);
    const rows = this.db.query(`
      SELECT t.*
      FROM tasks t
      JOIN workspaces w ON w.id = t.workspace_id
      WHERE (w.repository_key = ? OR w.id IN (
        SELECT other.workspace_id FROM worktrees own
        JOIN repository_aliases a ON a.worktree_id = own.id
        JOIN repository_aliases b ON b.portable_key = a.portable_key
        JOIN worktrees other ON other.id = b.worktree_id
        WHERE own.workspace_id = ?
      ))
        AND NOT (t.workspace_id = ? AND t.id = ?)
        AND (
          (t.status = 'claimed' AND (t.lease_expires_at > ? OR t.assignee_session_id IS NOT NULL))
          OR (t.status = 'completed' AND t.completion_policy = 'accepted'
              AND t.review_status = 'pending')
        )
    `).all(
      workspace.repository_key,
      task.workspace_id,
      task.workspace_id,
      task.id,
      this.timestamp(),
    ) as TaskRow[];
    const result: TaskConflict["conflicts"] = [];
    for (const row of rows) {
      if (row.work_mode === "read_only") continue;
      const pairs = pathConflicts(task.path_scopes, parseStringArray(row.path_scopes_json));
      if (pairs.length > 0) {
        result.push({
          active_task_id: row.id,
          active_workspace_id: row.workspace_id,
          assignee: row.assignee,
          assignee_session_id: row.assignee_session_id,
          lease_expires_at: row.lease_expires_at,
          path_pairs: pairs,
        });
      }
    }
    return result;
  }


  protected requireActiveSessionLease(
    row: TaskRow,
    session: CoordinationSessionRow,
    leaseId: string,
  ): void {
    if (row.status !== "claimed" || !row.lease_id || !row.lease_expires_at) {
      throw new CollabError("lease_not_active", "Task does not have an active lease");
    }
    if (this.isExpired(row, row.assignee_session_id === session.id ? session : undefined)) {
      throw new CollabError("lease_expired", "Task lease has expired", {
        lease_expires_at: row.lease_expires_at,
      });
    }
    if (row.assignee_session_id !== session.id || row.lease_id !== leaseId) {
      throw new CollabError("lease_not_holder", "Mutation requires the current session lease", {
        assignee: row.assignee,
        assignee_session_id: row.assignee_session_id,
      });
    }
  }


  protected clearSessionClaim(
    row: TaskRow,
    session: CoordinationSessionRow,
    type: "task.released",
    payload: Record<string, unknown>,
  ): Task {
    const now = this.timestamp();
    const version = row.version + 1;
    this.db.query(`
      UPDATE tasks
      SET status = 'open', assignee = NULL, assignee_session_id = NULL,
        claim_worktree_id = NULL, lease_id = NULL, lease_expires_at = NULL,
        version = ?, updated_at = ?
      WHERE workspace_id = ? AND id = ?
    `).run(version, now, row.workspace_id, row.id);
    this.expirePendingHandoffs(
      row.workspace_id,
      row.id,
      now,
      session.actor,
      "task_released",
    );
    this.appendEvent(row.workspace_id, type, row.id, session.actor, {
      ...payload,
      version,
    }, session.id);
    return this.requireTask(row.workspace_id, row.id);
  }


  protected liveLeaseRefusal(
    workspaceId: string,
    sessionId: string,
    now: string,
    holderWillResume = false,
  ): CollabError | null {
    const live = this.db.query(`
      SELECT * FROM tasks
      WHERE workspace_id = ? AND assignee_session_id = ?
        AND status = 'claimed'
      ORDER BY id
    `).all(workspaceId, sessionId) as TaskRow[];
    const active = live.filter((task) => holderWillResume || !this.isExpired(task, undefined, now));
    if (active.length === 0) return null;
    return new CollabError(
      "session_has_active_leases",
      "Release, complete, or hand off active task leases before ending the session, or end with release_leases: true. "
        + "A handoff counts once it is accepted; release_leases also expires this session's pending outgoing offers",
      {
        task_ids: active.map((task) => task.id),
        leases: active.map((task) => ({
          task_id: task.id,
          lease_id: task.lease_id,
          expires_at: task.lease_expires_at,
        })),
        required_action: "resolve_active_task_leases",
        remedy:
          "Call collab_session_end again with release_leases: true (optionally release_summary) to release every lease this session holds and end in one step, or release, complete, or hand off each lease first. A handoff counts once it is accepted: ending with release_leases expires any offer still pending.",
      },
    );
  }


  protected expireSessionLeaseForRecovery(
    row: TaskRow,
    session: CoordinationSessionRow,
    now: string,
  ): { prior: ExpiredSessionLease; expiryVersion: number } {
    const holder = row.assignee_session_id === session.id
      ? session
      : this.requireCoordinationSessionRow(row.assignee_session_id!);
    const staleAt = holder.status === "ended"
      ? Date.parse(holder.ended_at ?? now)
      : Date.parse(holder.last_seen_at) + SESSION_STALE_AFTER_MS + 1;
    const lapse = this.db.query(`SELECT effective_at FROM session_lease_lapses WHERE lease_id = ?`)
      .get(row.lease_id!) as { effective_at: string } | null;
    const effectiveAt = lapse?.effective_at ?? (Number.isFinite(staleAt)
      ? new Date(Math.max(Date.parse(row.lease_expires_at!), staleAt)).toISOString()
      : now);
    const prior: ExpiredSessionLease = {
      assignee: row.assignee,
      session_id: row.assignee_session_id,
      lease_id: row.lease_id,
      lease_expires_at: row.lease_expires_at,
      checkpoint: parseCheckpoint(row.base_checkpoint_json),
    };
    const expiryVersion = row.version + 1;
    this.db.query(`
      UPDATE tasks
      SET status = 'open', assignee = NULL, assignee_session_id = NULL,
        claim_worktree_id = NULL, lease_id = NULL, lease_expires_at = NULL,
        version = ?, updated_at = ?
      WHERE workspace_id = ? AND id = ?
    `).run(expiryVersion, now, row.workspace_id, row.id);
    this.expirePendingHandoffs(
      row.workspace_id,
      row.id,
      now,
      "system:clock",
      "source_lease_expired",
    );
    this.appendEvent(row.workspace_id, "task.claim_expired", row.id, "system:clock", {
      ...prior,
      effective_at: effectiveAt,
      lease_lifetime_basis: "session_liveness",
      observed_by_session_id: session.id,
      version: expiryVersion,
    });
    return { prior, expiryVersion };
  }


  protected recordRecoveryWithoutTakeover(
    row: TaskRow,
    session: CoordinationSessionRow,
    input: {
      prior: ExpiredSessionLease;
      expiry_version: number;
      action: "release" | "block";
      recovery_note: string;
      blocker: string | null;
      now: string;
    },
  ): Task {
    const version = input.expiry_version + 1;
    this.db.query(`
      UPDATE tasks
      SET status = ?, blocker = ?, version = ?, updated_at = ?
      WHERE workspace_id = ? AND id = ?
    `).run(
      input.action === "block" ? "blocked" : "open",
      input.action === "block" ? input.blocker : null,
      version,
      input.now,
      row.workspace_id,
      row.id,
    );
    const event = this.appendEvent(
      row.workspace_id,
      "task.recovered",
      row.id,
      session.actor,
      {
        prior_lease: input.prior,
        action: input.action,
        recovery_note: input.recovery_note,
        recovery_checkpoint: null,
        version,
        note:
          "Recovery acknowledges an expired coordination lease; it does not accept or attribute prior work.",
      },
      session.id,
    );
    this.db.query(`
      INSERT INTO task_recoveries (
        id, workspace_id, task_id, prior_lease_id, prior_session_id,
        recovered_by_session_id, action, note, prior_checkpoint_json,
        new_lease_id, recovered_at, event_sequence
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
    `).run(
      `recovery_${randomUUID()}`,
      row.workspace_id,
      row.id,
      input.prior.lease_id,
      input.prior.session_id,
      session.id,
      input.action,
      input.recovery_note,
      input.prior.checkpoint ? canonicalJson(input.prior.checkpoint) : null,
      input.now,
      event.sequence,
    );
    return this.requireTask(row.workspace_id, row.id);
  }


  protected recoveryBundle(row: TaskRow): Record<string, unknown> {
    return {
      task_id: row.id,
      prior_assignee: row.assignee,
      prior_session_id: row.assignee_session_id,
      prior_lease_id: row.lease_id,
      lease_expires_at: row.lease_expires_at,
      base_checkpoint: parseCheckpoint(row.base_checkpoint_json),
      latest_progress: row.latest_progress,
      required_action: "collab_task_recover",
    };
  }


  protected validateReportInput(
    session: CoordinationSessionRow,
    input: {
      task_id: string | null;
      to_session_id: string | null;
      also_to_session_ids?: string[];
      kind: ReportKind;
      relation: ReportRelation;
      target_report_id: string | null;
      authority_scope: string | null;
      authority_basis: string | null;
      evidence_refs: string[];
    },
  ): void {
    if (input.task_id) this.requireTaskRow(session.workspace_id, input.task_id);
    if (input.to_session_id) {
      const targetSession = this.requireCoordinationSessionRow(input.to_session_id);
      if (targetSession.workspace_id !== session.workspace_id) {
        throw new CollabError("report_target_mismatch", "Report target is in another workspace");
      }
    }
    for (const extraSessionId of input.also_to_session_ids ?? []) {
      const targetSession = this.requireCoordinationSessionRow(extraSessionId);
      if (targetSession.workspace_id !== session.workspace_id) {
        throw new CollabError("report_target_mismatch", "Report target is in another workspace");
      }
    }
    if (input.relation === "informs" && input.target_report_id) {
      throw new CollabError(
        "invalid_report_relation",
        "An informing report does not target another report. To agree with or answer a report, use "
          + 'relation "supports" (or "challenges" to disagree) with target_report_id; '
          + "to address a session, use to_session_id",
      );
    }
    if (input.relation !== "informs" && !input.target_report_id) {
      throw new CollabError(
        "report_target_required",
        "This report relation requires an earlier target report",
      );
    }
    if (input.target_report_id) {
      const target = this.requireReport(input.target_report_id);
      if (target.workspace_id !== session.workspace_id) {
        throw new CollabError("report_target_mismatch", "Target report is in another workspace");
      }
      if (target.task_id !== input.task_id) {
        throw new CollabError(
          "report_task_mismatch",
          "Related reports must use the same task scope as their target",
          { target_task_id: target.task_id, report_task_id: input.task_id },
        );
      }
      if (
        ["corrects", "withdraws", "supersedes"].includes(input.relation)
        && target.from_session_id !== session.id
      ) {
        throw new CollabError(
          "report_author_mismatch",
          "Only the original author session may correct, withdraw, or supersede its report; other sessions should challenge it",
        );
      }
      if (input.relation === "resolves" && target.relation !== "challenges") {
        throw new CollabError(
          "invalid_report_relation",
          "A resolving report must target a challenge. To agree with or confirm a proposal, use "
            + 'relation "supports" with target_report_id',
        );
      }
    }
    if (input.kind === "decision" && !input.authority_scope) {
      throw new CollabError(
        "decision_authority_required",
        "Decision reports require an explicit authority scope",
      );
    }
    for (const reference of input.evidence_refs) {
      this.requireEvidenceRef(session.workspace_id, reference);
    }
  }


  protected appendReportInternal(
    session: ReportAuthor,
    input: ReportInternalInput,
  ): CollabReport {
    const id = `report_${randomUUID()}`;
    const now = this.timestamp();
    const alsoTo = input.also_to_session_ids && input.also_to_session_ids.length > 0
      ? input.also_to_session_ids
      : undefined;
    const event = this.appendEvent(session.workspace_id, "report.posted", id, session.actor, {
      // Present only when set, so every other report keeps its earlier event bytes.
      ...(input.to_person ? { to_person: true } : {}),
      ...(input.about_proposal_id ? { about_proposal_id: input.about_proposal_id } : {}),
      ...(alsoTo ? { also_to_session_ids: alsoTo } : {}),
      // The collab-note/1 marker (spec 4): reads parse a body only when it is present.
      ...(input.note ? { note: input.note } : {}),
      ...(input.eta_at ? { eta_at: input.eta_at } : {}),
      ...(input.check_back_at ? { check_back_at: input.check_back_at } : {}),
      task_id: input.task_id,
      to_session_id: input.to_session_id,
      kind: input.kind,
      body: input.body,
      evidence_refs: input.evidence_refs,
      confidence: input.confidence,
      confidence_basis: input.confidence_basis,
      limits: input.limits,
      relation: input.relation,
      target_report_id: input.target_report_id,
      authority_scope: input.authority_scope,
      authority_basis: input.authority_basis,
    }, session.id);
    this.db.query(`
      INSERT INTO reports (
        id, workspace_id, task_id, from_session_id, from_actor, to_session_id,
        kind, body, evidence_refs_json, confidence, confidence_basis, limits,
        relation, target_report_id, authority_scope, authority_basis,
        created_at, event_sequence
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      session.workspace_id,
      input.task_id,
      session.id,
      session.actor,
      input.to_session_id,
      input.kind,
      input.body,
      canonicalJson(input.evidence_refs),
      input.confidence,
      input.confidence_basis,
      input.limits,
      input.relation,
      input.target_report_id,
      input.authority_scope,
      input.authority_basis,
      now,
      event.sequence,
    );
    if (input.to_person) {
      this.db.query(`INSERT INTO person_addressed_reports (report_id, workspace_id) VALUES (?, ?)`)
        .run(id, session.workspace_id);
    }
    const stored = this.requireReport(id);
    return alsoTo ? { ...stored, also_to_session_ids: alsoTo } : stored;
  }


  protected requireReport(id: string): CollabReport {
    const row = this.db.query(`SELECT * FROM reports WHERE id = ?`).get(id) as ReportRow | null;
    if (!row) throw new CollabError("report_not_found", `Report '${id}' was not found`);
    return this.hydrateReport(row);
  }


  protected hydrateReport(row: ReportRow, observedAt = this.timestamp()): CollabReport {
    const eventRow = this.db.query(`
      SELECT payload_json FROM events WHERE workspace_id = ? AND sequence = ?
    `).get(row.workspace_id, row.event_sequence) as { payload_json: string } | null;
    return reportFromRow(row, extractReportTimingMeta(eventRow?.payload_json), observedAt);
  }


  protected hydrateReports(
    workspaceId: string,
    rows: ReportRow[],
    observedAt = this.timestamp(),
  ): CollabReport[] {
    if (rows.length === 0) return [];
    const sequences = rows.map((row) => row.event_sequence);
    const placeholders = sequences.map(() => "?").join(", ");
    const eventRows = this.db.query(`
      SELECT sequence, payload_json FROM events
      WHERE workspace_id = ? AND sequence IN (${placeholders})
    `).all(workspaceId, ...sequences) as Array<{ sequence: number; payload_json: string }>;
    const bySequence = new Map<number, ReportTimingMeta>();
    for (const eventRow of eventRows) {
      bySequence.set(eventRow.sequence, extractReportTimingMeta(eventRow.payload_json));
    }
    return rows.map((row) => reportFromRow(row, bySequence.get(row.event_sequence), observedAt));
  }


  protected requireReview(id: string): TaskReview {
    const row = this.db.query(`SELECT * FROM task_reviews WHERE id = ?`).get(id) as ReviewRow | null;
    if (!row) throw new CollabError("review_not_found", `Review '${id}' was not found`);
    return reviewFromRow(row);
  }


  /** Late distinct reviewers are pointed at the accepting review report; nobody else gets a remedy. */
  protected taskNotPendingReviewError(row: TaskRow, callerSessionId: string): CollabError {
    const plain = new CollabError(
      "task_not_pending_review",
      "Task does not have a pending acceptance review",
      { review_status: row.review_status },
    );
    if (
      row.completion_policy !== "accepted"
      || row.review_status !== "accepted"
      || !row.accepted_by_session_id
      || row.reported_by_session_id === callerSessionId
      || row.accepted_by_session_id === callerSessionId
    ) {
      return plain;
    }
    const acceptance = this.db.query(`
      SELECT e.type AS type, e.payload_json AS payload_json
      FROM task_reviews r
      JOIN events e ON e.workspace_id = r.workspace_id AND e.sequence = r.event_sequence
      WHERE r.workspace_id = ? AND r.task_id = ? AND r.review_generation = ?
        AND r.outcome = 'accepted'
    `).get(row.workspace_id, row.id, row.review_generation) as
      { type: string; payload_json: string } | null;
    if (!acceptance || acceptance.type !== "task.accepted") return plain;
    const payload = JSON.parse(acceptance.payload_json) as Record<string, unknown>;
    if (typeof payload.review_report_id !== "string") return plain;
    const reviewReportId = payload.review_report_id;
    const remedy =
      `Record a late concurring or dissenting review with collab_report_append: task_id "${row.id}", `
      + `relation "supports" or "challenges", target_report_id "${reviewReportId}". `
      + "A challenge records disagreement; it does not reopen the accepted task.";
    return new CollabError(
      "task_not_pending_review",
      `Task was already accepted by session '${row.accepted_by_session_id}'. ${remedy}`,
      {
        review_status: row.review_status,
        review_report_id: reviewReportId,
        accepted_by_session_id: row.accepted_by_session_id,
        remedy,
      },
    );
  }


  protected requireRequestedReviewer(
    row: TaskRow,
    session: CoordinationSessionRow,
    requestedSessionId: string,
  ): void {
    if (row.completion_policy !== "accepted") {
      throw new CollabError(
        "review_request_not_applicable",
        "Only tasks with completion_policy \"accepted\" wait for review; omit review_requested_session_id",
        { completion_policy: row.completion_policy },
      );
    }
    if (requestedSessionId === session.id) {
      throw new CollabError(
        "review_request_self",
        "A requested reviewer must be a session distinct from the reporter",
      );
    }
    const requested = this.db.query(`
      SELECT workspace_id, status FROM coordination_sessions WHERE id = ?
    `).get(requestedSessionId) as { workspace_id: string; status: string } | null;
    if (
      !requested
      || requested.workspace_id !== session.workspace_id
      || requested.status !== "active"
    ) {
      throw new CollabError(
        "review_requested_session_unavailable",
        "The requested reviewer must be an active session in this workspace; collab_workspace_status lists active_sessions",
        { review_requested_session_id: requestedSessionId },
      );
    }
  }


  /** Derived from the current completion's task.reported_complete payload; there is no column. */
  private reviewRequestedSessionId(row: TaskRow): string | null {
    if (
      row.status !== "completed"
      || row.completion_policy !== "accepted"
      || !row.completion_report_id
    ) {
      return null;
    }
    const completion = this.db.query(`SELECT event_sequence FROM reports WHERE id = ?`)
      .get(row.completion_report_id) as { event_sequence: number } | null;
    if (!completion) return null;
    // The completion report and its task.reported_complete event share one transaction,
    // so the first such event after the report's own event is this completion's.
    const event = this.db.query(`
      SELECT payload_json FROM events
      WHERE workspace_id = ? AND sequence > ? AND entity_id = ? AND type = 'task.reported_complete'
      ORDER BY sequence
      LIMIT 1
    `).get(row.workspace_id, completion.event_sequence, row.id) as { payload_json: string } | null;
    if (!event) return null;
    const payload = JSON.parse(event.payload_json) as Record<string, unknown>;
    return payload.completion_report_id === row.completion_report_id
      && typeof payload.review_requested_session_id === "string"
      ? payload.review_requested_session_id
      : null;
  }


  protected hasUnresolvedChallenges(workspaceId: string, reportId: string): boolean {
    return this.unresolvedChallengeIds(workspaceId, reportId).length > 0;
  }


  private unresolvedChallengeIds(workspaceId: string, reportId: string): string[] {
    const challenges = this.db.query(`
      SELECT id FROM reports
      WHERE workspace_id = ? AND target_report_id = ? AND relation = 'challenges'
      ORDER BY event_sequence
    `).all(workspaceId, reportId) as Array<{ id: string }>;
    return challenges.filter((challenge) =>
      !this.hasActiveReportRelation(workspaceId, challenge.id, new Set(["withdraws"]))
      && !this.hasActiveReportRelation(workspaceId, challenge.id, new Set(["resolves"]))
    ).map((challenge) => challenge.id);
  }


  protected hasObsoletedCompletionReport(workspaceId: string, reportId: string): boolean {
    return this.hasActiveReportRelation(
      workspaceId,
      reportId,
      new Set(["withdraws", "corrects", "supersedes"]),
    );
  }


  protected hasActiveReportRelation(
    workspaceId: string,
    reportId: string,
    relations: Set<ReportRelation>,
  ): boolean {
    const rows = this.db.query(`
      SELECT id, relation FROM reports
      WHERE workspace_id = ? AND target_report_id = ?
      ORDER BY event_sequence
    `).all(workspaceId, reportId) as Array<{ id: string; relation: ReportRelation }>;
    const obsoleted = this.activeObsoletionTargets(workspaceId);
    return rows.some(
      (row) => relations.has(row.relation) && !obsoleted.has(row.id),
    );
  }


  protected activeObsoletionTargets(workspaceId: string): Set<string> {
    const rows = this.db.query(`
      SELECT id, target_report_id FROM reports
      WHERE workspace_id = ? AND target_report_id IS NOT NULL
        AND relation IN ('withdraws', 'corrects', 'supersedes')
      ORDER BY event_sequence DESC, id DESC
    `).all(workspaceId) as Array<{ id: string; target_report_id: string }>;
    const obsoleted = new Set<string>();
    for (const row of rows) {
      // Targets always predate their relation, so descending event order
      // evaluates whether each relation is itself obsolete before projecting
      // it onto the older target. This handles arbitrarily long valid chains
      // without recursion or parity cutoffs.
      if (!obsoleted.has(row.id)) obsoleted.add(row.target_report_id);
    }
    return obsoleted;
  }


  protected requireEvidenceRef(workspaceId: string, reference: string): void {
    const separator = reference.indexOf(":");
    if (separator < 1) throw invalidEvidenceRef("Evidence reference needs a kind prefix");
    const kind = reference.slice(0, separator);
    const id = reference.slice(separator + 1);
    if (!id) throw invalidEvidenceRef("Evidence reference ID is empty");
    let exists = false;
    if (kind === "artifact") {
      exists = this.db.query(`
        SELECT 1 FROM artifacts WHERE workspace_id = ? AND id = ?
      `).get(workspaceId, id) !== null;
    } else if (kind === "event") {
      exists = this.db.query(`
        SELECT 1 FROM events WHERE workspace_id = ? AND id = ?
      `).get(workspaceId, id) !== null;
    } else if (kind === "report") {
      exists = this.db.query(`
        SELECT 1 FROM reports WHERE workspace_id = ? AND id = ?
      `).get(workspaceId, id) !== null;
    } else if (kind === "checkpoint") {
      const tasks = this.db.query(`
        SELECT base_checkpoint_json, result_checkpoint_json
        FROM tasks WHERE workspace_id = ?
      `).all(workspaceId) as Array<{
        base_checkpoint_json: string | null;
        result_checkpoint_json: string | null;
      }>;
      exists = tasks.some((task) => {
        const checkpoints = [
          parseCheckpoint(task.base_checkpoint_json),
          parseCheckpoint(task.result_checkpoint_json),
        ];
        return checkpoints.some((checkpoint) =>
          checkpoint !== null
          && checkpointDigest(checkpoint) === id
        );
      });
    } else {
      throw invalidEvidenceRef("Unsupported evidence reference kind");
    }
    if (!exists) {
      throw new CollabError(
        "evidence_not_found",
        `Evidence reference was not found in this workspace. ${EVIDENCE_REFS_DESCRIPTION}`,
        { reference, allowed_prefixes: [...EVIDENCE_REF_PREFIXES] },
      );
    }
  }


  protected appendEvent(
    workspaceId: string,
    type: CollabEventType,
    entityId: string,
    actor: string,
    payload: Record<string, unknown>,
    sessionId: string | null = null,
  ): CollabEvent {
    const workspace = this.requireWorkspace(workspaceId);
    const event: CollabEvent = {
      protocol: COLLAB_COORDINATION_PROTOCOL,
      workspace_id: workspaceId,
      epoch_id: workspace.epoch_id,
      sequence: workspace.event_head_sequence + 1,
      id: `event_${randomUUID()}`,
      type,
      entity_id: entityId,
      actor,
      session_id: sessionId,
      occurred_at: this.timestamp(),
      payload,
      prev_hash: workspace.event_head_hash,
      hash: "",
    };
    event.hash = eventHash(event);
    this.db.query(`
      INSERT INTO events
        (workspace_id, epoch_id, sequence, id, protocol, type, entity_id, actor,
          session_id, occurred_at, payload_json, prev_hash, hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      event.workspace_id,
      event.epoch_id,
      event.sequence,
      event.id,
      event.protocol,
      event.type,
      event.entity_id,
      event.actor,
      event.session_id ?? null,
      event.occurred_at,
      canonicalJson(event.payload),
      event.prev_hash,
      event.hash,
    );
    this.db.query(`
      UPDATE workspaces SET event_head_sequence = ?, event_head_hash = ? WHERE id = ?
    `).run(event.sequence, event.hash, workspaceId);
    return event;
  }


  protected expireClaim(row: TaskRow, actor: string): TaskRow {
    if (!this.isExpired(row)) return row;
    const now = this.timestamp();
    const version = row.version + 1;
    const prior = { assignee: row.assignee, lease_id: row.lease_id, lease_expires_at: row.lease_expires_at };
    this.db.query(`
      UPDATE tasks SET status = 'open', assignee = NULL, lease_id = NULL, lease_expires_at = NULL,
        version = ?, updated_at = ? WHERE workspace_id = ? AND id = ?
    `).run(version, now, row.workspace_id, row.id);
    this.expirePendingHandoffs(row.workspace_id, row.id, now, actor, "source_lease_expired");
    this.appendEvent(row.workspace_id, "task.claim_expired", row.id, actor, { ...prior, version });
    return this.requireTaskRow(row.workspace_id, row.id);
  }


  protected clearClaim(
    row: TaskRow,
    actor: string,
    type: "task.released",
    payload: Record<string, unknown>,
  ): Task {
    const now = this.timestamp();
    const version = row.version + 1;
    this.db.query(`
      UPDATE tasks SET status = 'open', assignee = NULL, lease_id = NULL,
        lease_expires_at = NULL, version = ?, updated_at = ?
      WHERE workspace_id = ? AND id = ?
    `).run(version, now, row.workspace_id, row.id);
    this.expirePendingHandoffs(row.workspace_id, row.id, now, actor, "task_released");
    this.appendEvent(row.workspace_id, type, row.id, actor, { ...payload, version });
    return this.requireTask(row.workspace_id, row.id);
  }


  protected expirePendingHandoffs(
    workspaceId: string,
    taskId: string,
    now: string,
    actor: string,
    reason: HandoffExpiryReason,
  ): void {
    const rows = this.db.query(`
      SELECT * FROM handoffs WHERE workspace_id = ? AND task_id = ? AND status = 'pending'
    `).all(workspaceId, taskId) as HandoffRow[];
    for (const row of rows) {
      this.db.query(`UPDATE handoffs SET status = 'expired', resolved_at = ? WHERE id = ?`)
        .run(now, row.id);
      this.appendEvent(workspaceId, "handoff.expired", row.id, actor, { task_id: taskId, reason });
    }
  }


  protected expireElapsedHandoffs(workspaceId: string, actor: string, taskId?: string): void {
    this.requireWorkspace(workspaceId);
    const reap = this.db.transaction(() => {
      const now = this.timestamp();
      const rows = taskId
        ? this.db.query(`
            SELECT * FROM handoffs
            WHERE workspace_id = ? AND task_id = ? AND status = 'pending' AND expires_at <= ?
          `).all(workspaceId, taskId, now) as HandoffRow[]
        : this.db.query(`
            SELECT * FROM handoffs
            WHERE workspace_id = ? AND status = 'pending' AND expires_at <= ?
          `).all(workspaceId, now) as HandoffRow[];
      for (const row of rows) {
        this.db.query(`UPDATE handoffs SET status = 'expired', resolved_at = ? WHERE id = ?`)
          .run(now, row.id);
        this.appendEvent(workspaceId, "handoff.expired", row.id, actor, {
          task_id: row.task_id,
          reason: "offer_deadline_elapsed" satisfies HandoffExpiryReason,
        });
      }
    });
    reap.immediate();
    this.tightenFileModes();
  }


  protected requireDependenciesComplete(row: TaskRow): void {
    const dependencies = parseStringArray(row.dependencies_json);
    const incomplete = dependencies.filter((id) =>
      !this.dependenciesSatisfied(row.workspace_id, [id])
    );
    if (incomplete.length > 0) {
      throw new CollabError("dependencies_incomplete", "Task dependencies are not complete", { dependencies: incomplete });
    }
  }


  protected requirePathsAvailable(row: TaskRow): void {
    const conflicts = this.taskPathConflicts(this.taskFromRow(row));
    if (conflicts.length > 0) {
      const first = conflicts[0]!;
      throw new CollabError("path_scope_conflict", "Task paths overlap reserved work", {
        conflicting_task_id: first.active_task_id,
        conflicting_workspace_id: first.active_workspace_id,
        assignee: first.assignee,
        assignee_session_id: first.assignee_session_id,
        lease_expires_at: first.lease_expires_at,
        conflicts: first.path_pairs,
      });
    }
  }


  protected requireActiveLease(row: TaskRow, actor: string, leaseId: string): void {
    if (row.status !== "claimed" || !row.lease_id || !row.lease_expires_at) {
      throw new CollabError("lease_not_active", "Task does not have an active lease");
    }
    if (this.isExpired(row)) {
      throw new CollabError("lease_expired", "Task lease has expired", { lease_expires_at: row.lease_expires_at });
    }
    if (row.assignee !== actor || row.lease_id !== leaseId) {
      throw new CollabError("lease_not_holder", "Mutation requires the current lease holder", {
        assignee: row.assignee,
      });
    }
  }


  protected requireVersion(row: TaskRow, expected: number): void {
    if (row.version !== expected) {
      throw new CollabError("version_conflict", "Task changed since it was read", {
        expected_version: expected,
        current_version: row.version,
      });
    }
  }


  protected recordSessionLeaseLapses(session: CoordinationSessionRow, now: string): void {
    // Remember expiry before refreshing activity, without releasing or taking
    // over anything. Poll/ack/resume/unrelated mutations must not revive leases.
    // See README "Session-fit migration"; recovery remains an explicit event.
    if (leaseHolderPresent(session, now)) return;
    const staleAt = new Date(Date.parse(session.last_seen_at) + SESSION_STALE_AFTER_MS + 1).toISOString();
    this.db.query(`INSERT OR IGNORE INTO session_lease_lapses (lease_id, effective_at)
      SELECT lease_id, MAX(lease_expires_at, ?) FROM tasks
      WHERE assignee_session_id = ? AND status = 'claimed' AND lease_expires_at <= ?`)
      .run(staleAt, session.id, now);
  }


  protected isExpired(row: TaskRow, priorHolder?: CoordinationSessionRow, observedAt = this.timestamp()): boolean {
    // See README "Session-fit migration": TTL is a floor, not a second clock
    // a live session must keep renewing. Legacy actor leases retain TTL.
    if (row.status !== "claimed" || row.lease_expires_at === null || observedAt < row.lease_expires_at) return false;
    if (!row.assignee_session_id) return true;
    if (this.db.query(`SELECT 1 FROM session_lease_lapses WHERE lease_id = ?`).get(row.lease_id!)) return true;
    const holder = priorHolder ?? this.leaseHolderRow(row.assignee_session_id);
    return !holder || !leaseHolderPresent(holder, observedAt);
  }


  private taskEtaState(
    row: TaskRow,
    observedAt: string,
  ): { eta_at: string | null; check_back_at: string | null; overdue: boolean; overdue_at: string | null } {
    const events = this.db.query(`
      SELECT occurred_at, payload_json FROM events
      WHERE workspace_id = ? AND entity_id = ? AND type IN ('task.created', 'task.progressed')
      ORDER BY sequence ASC
    `).all(row.workspace_id, row.id) as Array<{ occurred_at: string; payload_json: string }>;
    let etaAt: string | null = null;
    let etaSetAt = row.created_at;
    let checkBackAt: string | null = null;
    for (const event of events) {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(event.payload_json) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (Object.hasOwn(payload, "eta_at")) {
        if (typeof payload.eta_at === "string") {
          etaAt = payload.eta_at;
          etaSetAt = event.occurred_at;
        } else if (payload.eta_at === null) {
          etaAt = null;
        }
      }
      if (Object.hasOwn(payload, "check_back_at")) {
        if (typeof payload.check_back_at === "string") {
          checkBackAt = payload.check_back_at;
        } else if (payload.check_back_at === null) {
          checkBackAt = null;
        }
      }
    }
    const { overdue, overdue_at } = computeEtaOverdue({
      set_at: etaSetAt,
      eta_at: etaAt,
      observed_at: observedAt,
      active: row.status !== "completed",
    });
    return { eta_at: etaAt, check_back_at: checkBackAt, overdue, overdue_at };
  }


  protected taskFromRow(row: TaskRow): Task {
    const observedAt = this.timestamp();
    let effectiveStatus: Task["effective_status"] = row.status;
    if (this.isExpired(row)) {
      effectiveStatus = row.assignee_session_id ? "recovery_required" : "lease_expired";
    } else if (row.status === "completed" && row.review_status === "pending") {
      effectiveStatus = "reported_complete";
    } else if (row.status === "completed" && row.review_status === "accepted") {
      effectiveStatus = "accepted";
    }
    const baseCheckpoint = parseCheckpoint(row.base_checkpoint_json);
    const resultCheckpoint = parseCheckpoint(row.result_checkpoint_json);
    const eta = this.taskEtaState(row, observedAt);
    return {
      id: row.id,
      workspace_id: row.workspace_id,
      title: row.title,
      description: row.description,
      status: row.status,
      effective_status: effectiveStatus,
      dependencies: parseStringArray(row.dependencies_json),
      path_scopes: parseStringArray(row.path_scopes_json),
      work_mode: row.work_mode,
      completion_policy: row.completion_policy,
      review_status: row.review_status,
      expected_base_sha: row.expected_base_sha,
      base_checkpoint: baseCheckpoint,
      base_checkpoint_digest: baseCheckpoint ? checkpointDigest(baseCheckpoint) : null,
      result_checkpoint: resultCheckpoint,
      result_checkpoint_digest: resultCheckpoint ? checkpointDigest(resultCheckpoint) : null,
      completion_report_id: row.completion_report_id,
      assignee: row.assignee,
      assignee_session_id: row.assignee_session_id,
      assignee_liveness: this.assigneeLiveness(row.assignee_session_id, observedAt),
      claim_worktree_id: row.claim_worktree_id,
      lease_id: row.lease_id,
      lease_expires_at: row.lease_expires_at,
      blocker: row.blocker,
      latest_progress: row.latest_progress,
      reported_by: row.reported_by,
      reported_by_session_id: row.reported_by_session_id,
      reported_at: row.reported_at,
      accepted_by: row.accepted_by,
      accepted_by_session_id: row.accepted_by_session_id,
      accepted_at: row.accepted_at,
      review_requested_session_id: this.reviewRequestedSessionId(row),
      ...(eta.eta_at !== null
        ? { eta_at: eta.eta_at, overdue: eta.overdue, overdue_at: eta.overdue_at! }
        : {}),
      ...(eta.check_back_at !== null ? { check_back_at: eta.check_back_at } : {}),
      version: row.version,
      created_at: row.created_at,
      updated_at: row.updated_at,
      completed_at: row.completed_at,
    };
  }


  protected sessionProjection(
    row: CoordinationSessionRow,
    observedAt = this.timestamp(),
  ): CoordinationSession {
    const rest = row.status === "active" ? this.latestRest(row.id, observedAt) : null;
    return coordinationSessionFromRow(row, observedAt, rest);
  }


  private assigneeLiveness(sessionId: string | null, observedAt = this.timestamp()): SessionLiveness | null {
    if (!sessionId) return null;
    const holder = this.leaseHolderRow(sessionId);
    if (!holder) return null;
    const rest = holder.status === "active" ? this.latestRest(sessionId, observedAt) : null;
    return sessionLivenessWithRest(holder, observedAt, rest);
  }


  private leaseHolderRow(sessionId: string): Pick<CoordinationSessionRow, "status" | "last_seen_at"> | null {
    return this.db.query(`
      SELECT status, last_seen_at FROM coordination_sessions WHERE id = ?
    `).get(sessionId) as Pick<CoordinationSessionRow, "status" | "last_seen_at"> | null;
  }


  /**
   * The latest session.rested or session.returned this session appended, an
   * events scan like reviewRequestedSessionId's. An ended or unknown session
   * has none: the subquery yields NULL and matches no event.
   */
  protected latestRestDeclaration(sessionId: string): RestDeclarationRow | null {
    return this.db.query(`
      SELECT type, sequence, occurred_at, payload_json FROM events
      WHERE workspace_id = (
          SELECT workspace_id FROM coordination_sessions WHERE id = ?1 AND status = 'active'
        )
        AND entity_id = ?1
        AND type IN ('session.rested', 'session.returned')
      ORDER BY sequence DESC
      LIMIT 1
    `).get(sessionId) as RestDeclarationRow | null;
  }


  /** The declared rest in force at observedAt; null when returned, expired, ended or never declared. */
  protected latestRest(sessionId: string, observedAt: string): SessionRest | null {
    const declaration = this.latestRestDeclaration(sessionId);
    return declaration ? restFromDeclaration(declaration, observedAt) : null;
  }


  /**
   * Notes addressed to this session past what it has read (the whole backlog,
   * not one event page). See isAddressedTo for what counts and
   * knockReadThrough for what "read" means.
   */
  protected addressedWaiting(session: CoordinationSessionRow): number {
    const rows = this.db.query(`
      SELECT type, session_id, payload_json FROM events
      WHERE workspace_id = ? AND sequence > ?
        AND type IN ('report.posted', 'handoff.offered')
      ORDER BY sequence
    `).all(
      session.workspace_id,
      knockReadThrough(this.db, session.workspace_id, session.id, session.cursor_sequence),
    ) as AddressedEventRow[];
    return rows.filter((row) => isAddressedTo(row, session.id)).length;
  }


  protected readPresenceSessionByClient(
    workspaceId: string,
    clientInstanceId: string,
  ): PresenceSessionRow | null {
    return this.db.query(`
      SELECT * FROM sessions
      WHERE workspace_id = ? AND client_instance_id = ?
    `).get(workspaceId, clientInstanceId) as PresenceSessionRow | null;
  }


  protected requirePresenceSessionRow(sessionId: string): PresenceSessionRow {
    const row = this.db.query(`SELECT * FROM sessions WHERE id = ?`)
      .get(sessionId) as PresenceSessionRow | null;
    if (!row) {
      throw new CollabError(
        "session_not_found",
        `Presence session '${sessionId}' was not found`,
      );
    }
    return row;
  }


  protected requireCoordinationSessionRow(sessionId: string): CoordinationSessionRow {
    const row = this.db.query(`SELECT * FROM coordination_sessions WHERE id = ?`)
      .get(sessionId) as CoordinationSessionRow | null;
    if (!row) throw new CollabError("session_not_found", `Session '${sessionId}' was not found`);
    return row;
  }


  protected readTaskRow(workspaceId: string, taskId: string): TaskRow | null {
    return this.db.query(`SELECT * FROM tasks WHERE workspace_id = ? AND id = ?`)
      .get(workspaceId, taskId) as TaskRow | null;
  }


  protected requireTaskRow(workspaceId: string, taskId: string): TaskRow {
    const row = this.readTaskRow(workspaceId, taskId);
    if (!row) throw new CollabError("task_not_found", `Task '${taskId}' was not found`, { task_id: taskId });
    return row;
  }


  protected requireTask(workspaceId: string, taskId: string): Task {
    return this.taskFromRow(this.requireTaskRow(workspaceId, taskId));
  }


  protected listArtifacts(workspaceId: string, taskId: string): ArtifactRef[] {
    const rows = this.db.query(`
      SELECT id, task_id, kind, uri, sha256, media_type, label, attached_by, attached_at
        , attached_by_session_id
      FROM artifacts WHERE workspace_id = ? AND task_id = ? ORDER BY attached_at, id
    `).all(workspaceId, taskId) as ArtifactRow[];
    return rows.map(artifactFromRow);
  }


  protected requireArtifact(id: string): ArtifactRef {
    const row = this.db.query(`
      SELECT id, task_id, kind, uri, sha256, media_type, label, attached_by, attached_at
        , attached_by_session_id
      FROM artifacts WHERE id = ?
    `).get(id) as ArtifactRow | null;
    if (!row) throw new CollabError("artifact_not_found", `Artifact '${id}' was not found`);
    return artifactFromRow(row);
  }


  protected requireDecision(id: string): Decision {
    const row = this.db.query(`
      SELECT id, workspace_id, topic, decision, rationale, recorded_by, recorded_at
      FROM decisions WHERE id = ?
    `).get(id) as DecisionRow | null;
    if (!row) throw new CollabError("decision_not_found", `Decision '${id}' was not found`);
    return decisionFromRow(row);
  }


  protected requireHandoff(id: string): HandoffOffer {
    const row = this.db.query(`SELECT * FROM handoffs WHERE id = ?`).get(id) as HandoffRow | null;
    if (!row) throw new CollabError("handoff_not_found", `Handoff '${id}' was not found`);
    return handoffFromRow(row);
  }


  /**
   * This session's lexically greatest receipt key that starts with `prefix`,
   * or null. Key order, not insertion order, so the zero-padded sequence in a
   * derived key decides which is latest. Read-only.
   */
  latestReceiptKeyForSession(
    credential: { session_id: string; session_token: string; generation: number },
    prefix: string,
  ): string | null {
    return this.latestReceiptKey(this.authenticateSession(credential), prefix);
  }


  private latestReceiptKey(session: CoordinationSessionRow, prefix: string): string | null {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*:$/.test(prefix) || prefix.length > 100) {
      throw new CollabError("invalid_receipt_prefix", "A receipt prefix is a key prefix ending in ':'");
    }
    // Every key with the prefix sorts in [prefix, prefix with its last ':' raised to ';').
    const upper = `${prefix.slice(0, -1)};`;
    const row = this.db.query(`
      SELECT idempotency_key FROM mutations
      WHERE workspace_id = ? AND actor = ? AND idempotency_key >= ? AND idempotency_key < ?
      ORDER BY idempotency_key DESC
      LIMIT 1
    `).get(session.workspace_id, `session:${session.id}`, prefix, upper) as { idempotency_key: string } | null;
    return row?.idempotency_key ?? null;
  }


  /**
   * Run an existing session write under a derived key's plan (Collab Notes
   * spec 5). The existing `*ForSession` methods take no plan of their own and
   * stay as they are; while `run` is on the stack, the one write whose key is
   * the plan's key (or one of its steps) re-checks the plan inside its
   * transaction, exactly as a new method passing `receipt_plan` does. `run` is
   * synchronous, so no other call can see the plan.
   */
  withReceiptPlan<T>(plan: ReceiptPlanGuard | undefined, run: () => T): T {
    if (!plan) return run();
    if (this.ambientReceiptPlan) throw new CollabError("receipt_plan_nested", "A receipt plan is already in force");
    this.ambientReceiptPlan = plan;
    try {
      return run();
    } finally {
      this.ambientReceiptPlan = null;
    }
  }


  private ambientPlanFor(idempotencyKey: string): ReceiptPlanGuard | undefined {
    const plan = this.ambientReceiptPlan;
    if (!plan) return undefined;
    return idempotencyKey === plan.key || idempotencyKey.startsWith(`${plan.key}:`) ? plan : undefined;
  }


  /**
   * Inside a write's transaction: the latest key with the plan's prefix must
   * still be the one the plan was made on, or this call's own key or step.
   * Choosing a derived key happens outside the transaction, so two calls by
   * one session on one entity can plan the same seq; without this check the
   * earlier write could sort as latest and swallow a later deliberate repeat
   * as a replay. Nothing is written when it fails.
   */
  private requireReceiptPlan(session: CoordinationSessionRow, plan: ReceiptPlanGuard): void {
    const latest = this.latestReceiptKey(session, plan.prefix);
    if (latest === plan.latest || latest === plan.key || (latest !== null && latest.startsWith(`${plan.key}:`))) return;
    throw new CollabError(
      "receipt_plan_stale",
      "Another call by this session acted on the same entity after this call chose its key; nothing was written",
    );
  }


  /**
   * The compare in compare-and-swap, inside the writer's transaction: refuse if
   * another session or the person desk posted any report after the sequence the
   * caller last read. Every report row with `from_session_id IS NOT caller`
   * counts, whoever it is addressed to (notes, reports, task completion
   * summaries, review requests and verdicts, proposals, ballots, and
   * person-desk rows where `from_session_id` is NULL). The caller's own reports
   * and non-report events (sessions, claims, leases, task create/progress/block,
   * handoff offers, person proposal agree/reject acts) do not count. Like BEP
   * 44's error 301, the refusal says to re-read and try again, how many reports
   * were missed, and up to MAX_MISSED_REPORT_IDS missed report ids.
   */
  protected requireJournalHead(
    workspaceId: string,
    expected: number,
    callerSessionId: string,
  ): void {
    const head = this.requireWorkspace(workspaceId).event_head_sequence;
    if (expected > head) {
      throw new CollabError(
        "head_moved",
        "The expected sequence is ahead of the journal; read the journal, then send again",
        {
          expected_head_sequence: expected,
          head_sequence: head,
          reports_since: 0,
          missed_report_ids: [],
          remedy: "Call collab_report_list (or collab_next) to read the current sequence, then send again with the event_sequence of the last report you read.",
        },
      );
    }
    const { count } = this.db.query(
      `SELECT COUNT(*) AS count FROM reports WHERE workspace_id = ? AND event_sequence > ? AND from_session_id IS NOT ?`,
    ).get(workspaceId, expected, callerSessionId) as { count: number };
    if (count === 0) return;
    const missed = this.db.query(
      `SELECT id FROM reports WHERE workspace_id = ? AND event_sequence > ? AND from_session_id IS NOT ? ORDER BY event_sequence ASC LIMIT ?`,
    ).all(workspaceId, expected, callerSessionId, MAX_MISSED_REPORT_IDS) as Array<{ id: string }>;
    const missedReportIds = missed.map((row) => row.id);
    throw new CollabError(
      "head_moved",
      "Other sessions or the person desk posted reports after the sequence you last read; read them, then send again",
      {
        expected_head_sequence: expected,
        head_sequence: head,
        reports_since: count,
        missed_report_ids: missedReportIds,
        ...(count > missedReportIds.length ? { missed_report_ids_truncated: true } : {}),
        remedy: `Call collab_report_list with after_event_sequence: ${expected} (note: collab_report_list also returns your own reports), read what is new, then send again with the event_sequence of the last report you read.`,
      },
    );
  }

}
