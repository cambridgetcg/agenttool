/** Tasks, leases, recovery, artifacts, completion, review, review withdrawal, and handoffs. */

import { randomUUID } from "node:crypto";

import { canonicalJson } from "../canonical.js";
import { CollabError } from "../errors.js";

import {
  type ArtifactRef,
  type ClaimTaskInput,
  type CollabReport,
  type CompletionPolicy,
  type CreateTaskInput,
  type HandoffOffer,
  type LeaseTaskInput,
  type ReportConfidence,
  type ReviewStatus,
  type TaskReview,
  type TaskWorkMode,
  type Task,
  type TaskStatus,
  type VersionedMutationContext,
} from "../protocol.js";

import { MAX_TEXT, type HostCommitBasis, type TaskRow } from "./types.js";
import {
  addSeconds,
  checkpointDigest,
  checkpointStateMatches,
  cleanText,
  gitCheckpointStaleError,
  normalizeDependencies,
  normalizeEvidenceRefs,
  normalizeLeaseInput,
  normalizeMutation,
  normalizePathScopes,
  normalizeSessionLeaseInput,
  normalizeSessionRenewInput,
  normalizeVersionedMutation,
  optionalText,
  parseCheckpoint,
  parseStringArray,
  refuseGlobPathScopes,
  requireCompleteGitCheckpoint,
  sha256,
  validateActor,
  validateArtifactKind,
  validateEtaInstant,
  validateExpectedHeadSequence,
  validateExpectedVersion,
  validateGitObjectId,
  validateId,
  validateIdempotencyKey,
  validateNullableEtaInstant,
  validateReportConfidence,
  validateSha256,
  validateTtl,
} from "./helpers.js";
import { CollabStoreProposals } from "./proposals.js";

export class CollabStoreTasks extends CollabStoreProposals {
  createTask(input: CreateTaskInput): Task {
    const sessionOnly = input as CreateTaskInput & {
      work_mode?: unknown;
      completion_policy?: unknown;
      expected_base_sha?: unknown;
    };
    if (
      sessionOnly.work_mode !== undefined
      || sessionOnly.completion_policy !== undefined
      || sessionOnly.expected_base_sha !== undefined
    ) {
      throw new CollabError(
        "session_required_for_v2_task_options",
        "work_mode, completion_policy, and expected_base_sha require createTaskForSession",
      );
    }
    const etaAt = input.eta_at === undefined ? undefined : validateEtaInstant(input.eta_at, "eta_at");
    const checkBackAt = input.check_back_at === undefined
      ? undefined
      : validateEtaInstant(input.check_back_at, "check_back_at");
    const normalized = {
      ...normalizeMutation(input),
      workspace_id: input.workspace_id,
      id: input.id ? validateId(input.id, "task_id") : undefined,
      title: cleanText(input.title, "title", 300),
      description: optionalText(input.description, "description", MAX_TEXT),
      dependencies: normalizeDependencies(input.dependencies ?? []),
      path_scopes: normalizePathScopes(input.path_scopes ?? []),
      ...(etaAt !== undefined ? { eta_at: etaAt } : {}),
      ...(checkBackAt !== undefined ? { check_back_at: checkBackAt } : {}),
    };
    return this.mutate(input.workspace_id, normalized.actor, normalized.idempotency_key, "task.create", normalized, () => {
      refuseGlobPathScopes(normalized.path_scopes);
      this.requireWorkspace(input.workspace_id);
      const id = normalized.id ?? `task_${randomUUID()}`;
      if (normalized.dependencies.includes(id)) {
        throw new CollabError("invalid_dependency", "A task cannot depend on itself", { task_id: id });
      }
      for (const dependency of normalized.dependencies) this.requireTaskRow(input.workspace_id, dependency);
      if (this.readTaskRow(input.workspace_id, id)) {
        throw new CollabError("task_exists", `Task '${id}' already exists`, { task_id: id });
      }
      const now = this.timestamp();
      this.db.query(`
        INSERT INTO tasks (
          id, workspace_id, title, description, status, dependencies_json, path_scopes_json,
          assignee, lease_id, lease_expires_at, blocker, latest_progress, version,
          created_at, updated_at, completed_at
        ) VALUES (?, ?, ?, ?, 'open', ?, ?, NULL, NULL, NULL, NULL, NULL, 1, ?, ?, NULL)
      `).run(
        id,
        input.workspace_id,
        normalized.title,
        normalized.description,
        canonicalJson(normalized.dependencies),
        canonicalJson(normalized.path_scopes),
        now,
        now,
      );
      this.appendEvent(input.workspace_id, "task.created", id, normalized.actor, {
        title: normalized.title,
        description: normalized.description,
        dependencies: normalized.dependencies,
        path_scopes: normalized.path_scopes,
        ...(etaAt !== undefined ? { eta_at: etaAt } : {}),
        ...(checkBackAt !== undefined ? { check_back_at: checkBackAt } : {}),
        version: 1,
      });
      return this.requireTask(input.workspace_id, id);
    });
  }


  createTaskForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    id?: string;
    title: string;
    description?: string;
    dependencies?: string[];
    path_scopes?: string[];
    work_mode?: TaskWorkMode;
    completion_policy?: CompletionPolicy;
    expected_base_sha?: string;
    eta_at?: string;
    check_back_at?: string;
  }): Task {
    const etaAt = input.eta_at === undefined ? undefined : validateEtaInstant(input.eta_at, "eta_at");
    const checkBackAt = input.check_back_at === undefined
      ? undefined
      : validateEtaInstant(input.check_back_at, "check_back_at");
    const normalized = {
      idempotency_key: validateIdempotencyKey(input.idempotency_key),
      id: input.id ? validateId(input.id, "task_id") : undefined,
      title: cleanText(input.title, "title", 300),
      description: optionalText(input.description, "description", MAX_TEXT),
      dependencies: normalizeDependencies(input.dependencies ?? []),
      path_scopes: normalizePathScopes(input.path_scopes ?? []),
      work_mode: input.work_mode ?? "edit",
      completion_policy: input.completion_policy,
      expected_base_sha: input.expected_base_sha
        ? validateGitObjectId(input.expected_base_sha)
        : null,
      ...(etaAt !== undefined ? { eta_at: etaAt } : {}),
      ...(checkBackAt !== undefined ? { check_back_at: checkBackAt } : {}),
    };
    if (!["coordination", "read_only", "edit"].includes(normalized.work_mode)) {
      throw new CollabError("invalid_work_mode", "Unsupported task work mode");
    }
    if (normalized.work_mode === "edit" && normalized.path_scopes.length === 0) {
      throw new CollabError(
        "edit_scope_required",
        "Edit tasks require at least one repository-relative path scope",
      );
    }
    // Every task reports its own completion unless it asks for review
    // (completion_policy "accepted"): then a distinct session must accept it.
    const completionPolicy = normalized.completion_policy ?? "reported";
    if (!["reported", "accepted"].includes(completionPolicy)) {
      throw new CollabError("invalid_completion_policy", "Unsupported completion policy");
    }
    const request = { ...normalized, completion_policy: completionPolicy };
    return this.mutateAsSession(input, normalized.idempotency_key, "task.create.v2", request, (session) => {
      refuseGlobPathScopes(normalized.path_scopes);
      const id = normalized.id ?? `task_${randomUUID()}`;
      if (normalized.dependencies.includes(id)) {
        throw new CollabError("invalid_dependency", "A task cannot depend on itself", {
          task_id: id,
        });
      }
      for (const dependency of normalized.dependencies) {
        this.requireTaskRow(session.workspace_id, dependency);
      }
      if (this.readTaskRow(session.workspace_id, id)) {
        throw new CollabError("task_exists", `Task '${id}' already exists`, { task_id: id });
      }
      const now = this.timestamp();
      this.db.query(`
        INSERT INTO tasks (
          id, workspace_id, title, description, status, dependencies_json, path_scopes_json,
          coordination_mode, work_mode, completion_policy, review_status, review_generation,
          expected_base_sha, base_checkpoint_json, result_checkpoint_json, completion_report_id,
          assignee, assignee_session_id, claim_worktree_id, lease_id, lease_expires_at,
          blocker, latest_progress, reported_by, reported_by_session_id, reported_at,
          accepted_by, accepted_by_session_id, accepted_at, version,
          created_at, updated_at, completed_at
        ) VALUES (
          ?, ?, ?, ?, 'open', ?, ?,
          'session_v2', ?, ?, 'not_required', 0,
          ?, NULL, NULL, NULL,
          NULL, NULL, NULL, NULL, NULL,
          NULL, NULL, NULL, NULL, NULL,
          NULL, NULL, NULL, 1,
          ?, ?, NULL
        )
      `).run(
        id,
        session.workspace_id,
        normalized.title,
        normalized.description,
        canonicalJson(normalized.dependencies),
        canonicalJson(normalized.path_scopes),
        normalized.work_mode,
        completionPolicy,
        normalized.expected_base_sha,
        now,
        now,
      );
      this.appendEvent(session.workspace_id, "task.created", id, session.actor, {
        title: normalized.title,
        description: normalized.description,
        dependencies: normalized.dependencies,
        path_scopes: normalized.path_scopes,
        work_mode: normalized.work_mode,
        completion_policy: completionPolicy,
        expected_base_sha: normalized.expected_base_sha,
        ...(etaAt !== undefined ? { eta_at: etaAt } : {}),
        ...(checkBackAt !== undefined ? { check_back_at: checkBackAt } : {}),
        version: 1,
      }, session.id);
      return this.requireTask(session.workspace_id, id);
    });
  }


  claimTaskForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    task_id: string;
    expected_version: number;
    ttl_seconds?: number;
  }): Task {
    const taskId = validateId(input.task_id, "task_id");
    const expectedVersion = validateExpectedVersion(input.expected_version);
    const ttl = validateTtl(input.ttl_seconds);
    const request = { task_id: taskId, expected_version: expectedVersion, ttl_seconds: ttl };
    const replay = this.readSessionMutationReceipt<Task>(
      input,
      input.idempotency_key,
      "task.claim.v2",
      request,
    );
    if (replay.found) return replay.value;
    const preparedCheckpoint = this.captureSessionWorktree(input);
    return this.mutateAsSession(input, input.idempotency_key, "task.claim.v2", request, (session) => {
      let row = this.requireTaskRow(session.workspace_id, taskId);
      this.requireVersion(row, expectedVersion);
      if (this.isExpired(row)) {
        if (row.assignee_session_id) {
          throw new CollabError(
            "recovery_required",
            "An expired session lease requires an explicit recovery note",
            this.recoveryBundle(row),
          );
        }
        row = this.expireClaim(row, "system:clock");
      }
      if (row.status === "completed") {
        throw new CollabError("task_completed", "Completed tasks cannot be claimed", {
          review_status: row.review_status,
        });
      }
      if (row.status === "blocked") {
        throw new CollabError("task_blocked", "Blocked tasks must be unblocked before claiming", {
          blocker: row.blocker,
        });
      }
      if (row.status === "claimed") {
        throw new CollabError("task_claimed", "Task already has an active claim", {
          assignee: row.assignee,
          assignee_session_id: row.assignee_session_id,
          lease_expires_at: row.lease_expires_at,
        });
      }
      if (row.work_mode === "edit" && parseStringArray(row.path_scopes_json).length === 0) {
        throw new CollabError("edit_scope_required", "Edit tasks require path scopes");
      }
      this.requireDependenciesComplete(row);
      this.requirePathsAvailable(row);
      const worktree = this.requirePreparedWorktree(session, preparedCheckpoint);
      const checkpoint = preparedCheckpoint.checkpoint;
      this.requireExpectedBase(row, checkpoint);
      const now = this.timestamp();
      const leaseId = `lease_${randomUUID()}`;
      const expiresAt = addSeconds(now, ttl);
      const version = row.version + 1;
      this.db.query(`
        UPDATE tasks
        SET coordination_mode = 'session_v2',
          status = 'claimed', assignee = ?, assignee_session_id = ?,
          claim_worktree_id = ?, lease_id = ?, lease_expires_at = ?,
          blocker = NULL, base_checkpoint_json = ?,
          result_checkpoint_json = NULL, completion_report_id = NULL,
          review_status = 'not_required',
          reported_by = NULL, reported_by_session_id = NULL, reported_at = NULL,
          accepted_by = NULL, accepted_by_session_id = NULL, accepted_at = NULL,
          completed_at = NULL, version = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ?
      `).run(
        session.actor,
        session.id,
        worktree.id,
        leaseId,
        expiresAt,
        canonicalJson(checkpoint),
        version,
        now,
        row.workspace_id,
        row.id,
      );
      this.appendEvent(row.workspace_id, "task.claimed", row.id, session.actor, {
        lease_id: leaseId,
        lease_expires_at: expiresAt,
        worktree_id: worktree.id,
        base_checkpoint: checkpoint,
        version,
        checkpoint_boundary:
          "server_observed_local_git_state_is_evidence_not_atomic_attribution_or_a_filesystem_lock",
      }, session.id);
      return this.requireTask(row.workspace_id, row.id);
    });
  }


  recoverTaskForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    task_id: string;
    expected_version: number;
    recovery_note: string;
    action?: "takeover" | "release" | "block";
    blocker?: string;
    ttl_seconds?: number;
  }): Task {
    const taskId = validateId(input.task_id, "task_id");
    const expectedVersion = validateExpectedVersion(input.expected_version);
    const recoveryNote = cleanText(input.recovery_note, "recovery_note", 4_000);
    const action = input.action ?? "takeover";
    if (!["takeover", "release", "block"].includes(action)) {
      throw new CollabError("invalid_recovery_action", "Recovery action is invalid");
    }
    const blocker = optionalText(input.blocker, "blocker", 2_000);
    if (action === "block" && !blocker) {
      throw new CollabError("recovery_blocker_required", "Blocking recovery requires a blocker");
    }
    const ttl = validateTtl(input.ttl_seconds);
    const request = {
      task_id: taskId,
      expected_version: expectedVersion,
      recovery_note: recoveryNote,
      action,
      blocker,
      ttl_seconds: ttl,
    };
    const replay = this.readSessionMutationReceipt<Task>(
      input,
      input.idempotency_key,
      "task.recover.v2",
      request,
    );
    if (replay.found) return replay.value;
    const preparedCheckpoint = action === "takeover"
      ? this.captureSessionWorktree(input)
      : null;
    return this.mutateAsSession(input, input.idempotency_key, "task.recover.v2", request, (session) => {
      const row = this.requireTaskRow(session.workspace_id, taskId);
      this.requireVersion(row, expectedVersion);
      if (!this.isExpired(row, row.assignee_session_id === session.id ? session : undefined)
        || !row.lease_id || !row.assignee_session_id) {
        throw new CollabError(
          "recovery_not_required",
          "Only an expired session-owned lease can be explicitly recovered",
        );
      }
      const now = this.timestamp();
      const { prior, expiryVersion } = this.expireSessionLeaseForRecovery(row, session, now);

      if (action !== "takeover") {
        return this.recordRecoveryWithoutTakeover(row, session, {
          prior,
          expiry_version: expiryVersion,
          action,
          recovery_note: recoveryNote,
          blocker,
          now,
        });
      }

      const worktree = this.requirePreparedWorktree(session, preparedCheckpoint!);
      const checkpoint = preparedCheckpoint!.checkpoint;
      const opened = this.requireTaskRow(row.workspace_id, row.id);
      this.requireDependenciesComplete(opened);
      this.requirePathsAvailable(opened);
      this.requireExpectedBase(opened, checkpoint);
      const leaseId = `lease_${randomUUID()}`;
      const leaseExpiresAt = addSeconds(now, ttl);
      const version = expiryVersion + 1;
      this.db.query(`
        UPDATE tasks
        SET status = 'claimed', assignee = ?, assignee_session_id = ?,
          claim_worktree_id = ?, lease_id = ?, lease_expires_at = ?,
          blocker = NULL, base_checkpoint_json = ?, version = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ?
      `).run(
        session.actor,
        session.id,
        worktree.id,
        leaseId,
        leaseExpiresAt,
        canonicalJson(checkpoint),
        version,
        now,
        row.workspace_id,
        row.id,
      );
      const event = this.appendEvent(row.workspace_id, "task.recovered", row.id, session.actor, {
        prior_lease: prior,
        recovery_note: recoveryNote,
        recovery_checkpoint: checkpoint,
        lease_id: leaseId,
        lease_expires_at: leaseExpiresAt,
        version,
        note: "Recovery acknowledges an expired coordination lease; it does not accept or attribute prior work.",
      }, session.id);
      this.db.query(`
        INSERT INTO task_recoveries (
          id, workspace_id, task_id, prior_lease_id, prior_session_id,
          recovered_by_session_id, action, note, prior_checkpoint_json,
          new_lease_id, recovered_at, event_sequence
        ) VALUES (?, ?, ?, ?, ?, ?, 'takeover', ?, ?, ?, ?, ?)
      `).run(
        `recovery_${randomUUID()}`,
        row.workspace_id,
        row.id,
        prior.lease_id,
        prior.session_id,
        session.id,
        recoveryNote,
        prior.checkpoint ? canonicalJson(prior.checkpoint) : null,
        leaseId,
        now,
        event.sequence,
      );
      return this.requireTask(row.workspace_id, row.id);
    });
  }


  renewLeaseForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    task_id: string;
    lease_id: string;
    expected_version?: number;
    ttl_seconds?: number;
  }): Task {
    const normalized = normalizeSessionRenewInput(input);
    const ttl = validateTtl(input.ttl_seconds);
    return this.mutateAsSession(
      input,
      normalized.idempotency_key,
      "task.renew.v2",
      { ...normalized.request, ttl_seconds: ttl },
      (session) => {
        const row = this.requireTaskRow(session.workspace_id, normalized.task_id);
        this.requireActiveSessionLease(row, session, normalized.lease_id);
        const now = this.timestamp();
        const candidate = addSeconds(now, ttl);
        const expiresAt = row.lease_expires_at && row.lease_expires_at > candidate
          ? row.lease_expires_at
          : candidate;
        // A heartbeat is fenced by the credential and lease, not task content.
        const version = row.version;
        this.db.query(`
          UPDATE tasks SET lease_expires_at = ?, version = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ?
        `).run(expiresAt, version, now, row.workspace_id, row.id);
        this.appendEvent(row.workspace_id, "task.lease_renewed", row.id, session.actor, {
          lease_id: normalized.lease_id,
          lease_expires_at: expiresAt,
          version,
        }, session.id);
        return this.requireTask(row.workspace_id, row.id);
      },
    );
  }


  progressTaskForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    task_id: string;
    lease_id: string;
    expected_version: number;
    message: string;
    eta_at?: string | null;
    check_back_at?: string | null;
  }): Task {
    const normalized = normalizeSessionLeaseInput(input);
    const message = cleanText(input.message, "message", 2_000);
    const etaAt = input.eta_at === undefined ? undefined : validateNullableEtaInstant(input.eta_at, "eta_at");
    const checkBackAt = input.check_back_at === undefined
      ? undefined
      : validateNullableEtaInstant(input.check_back_at, "check_back_at");
    return this.mutateAsSession(
      input,
      normalized.idempotency_key,
      "task.progress.v2",
      {
        ...normalized.request,
        message,
        ...(etaAt !== undefined ? { eta_at: etaAt } : {}),
        ...(checkBackAt !== undefined ? { check_back_at: checkBackAt } : {}),
      },
      (session) => {
        const row = this.requireTaskRow(session.workspace_id, normalized.task_id);
        this.requireVersion(row, normalized.expected_version);
        this.requireActiveSessionLease(row, session, normalized.lease_id);
        const now = this.timestamp();
        const version = row.version + 1;
        this.db.query(`
          UPDATE tasks SET latest_progress = ?, version = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ?
        `).run(message, version, now, row.workspace_id, row.id);
        this.appendEvent(row.workspace_id, "task.progressed", row.id, session.actor, {
          message,
          ...(etaAt !== undefined ? { eta_at: etaAt } : {}),
          ...(checkBackAt !== undefined ? { check_back_at: checkBackAt } : {}),
          version,
        }, session.id);
        return this.requireTask(row.workspace_id, row.id);
      },
    );
  }


  releaseTaskForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    task_id: string;
    lease_id: string;
    expected_version: number;
    summary?: string;
  }): Task {
    const normalized = normalizeSessionLeaseInput(input);
    const summary = optionalText(input.summary, "summary", 2_000);
    return this.mutateAsSession(
      input,
      normalized.idempotency_key,
      "task.release.v2",
      { ...normalized.request, summary },
      (session) => {
        const row = this.requireTaskRow(session.workspace_id, normalized.task_id);
        this.requireVersion(row, normalized.expected_version);
        this.requireActiveSessionLease(row, session, normalized.lease_id);
        return this.clearSessionClaim(row, session, "task.released", { summary });
      },
    );
  }


  blockTaskForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    task_id: string;
    lease_id: string;
    expected_version: number;
    blocker: string;
  }): Task {
    const normalized = normalizeSessionLeaseInput(input);
    const blocker = cleanText(input.blocker, "blocker", 2_000);
    return this.mutateAsSession(
      input,
      normalized.idempotency_key,
      "task.block.v2",
      { ...normalized.request, blocker },
      (session) => {
        const row = this.requireTaskRow(session.workspace_id, normalized.task_id);
        this.requireVersion(row, normalized.expected_version);
        this.requireActiveSessionLease(row, session, normalized.lease_id);
        const now = this.timestamp();
        const version = row.version + 1;
        this.db.query(`
          UPDATE tasks
          SET status = 'blocked', assignee = NULL, assignee_session_id = NULL,
            claim_worktree_id = NULL, lease_id = NULL, lease_expires_at = NULL,
            blocker = ?, version = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ?
        `).run(blocker, version, now, row.workspace_id, row.id);
        this.expirePendingHandoffs(
          row.workspace_id,
          row.id,
          now,
          session.actor,
          "task_blocked",
        );
        this.appendEvent(row.workspace_id, "task.blocked", row.id, session.actor, {
          blocker,
          version,
        }, session.id);
        return this.requireTask(row.workspace_id, row.id);
      },
    );
  }


  unblockTaskForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    task_id: string;
    expected_version: number;
    note?: string;
  }): Task {
    const taskId = validateId(input.task_id, "task_id");
    const expectedVersion = validateExpectedVersion(input.expected_version);
    const note = optionalText(input.note, "note", 2_000);
    return this.mutateAsSession(
      input,
      input.idempotency_key,
      "task.unblock.v2",
      { task_id: taskId, expected_version: expectedVersion, note },
      (session) => {
        const row = this.requireTaskRow(session.workspace_id, taskId);
        this.requireVersion(row, expectedVersion);
        if (row.status !== "blocked") {
          throw new CollabError("task_not_blocked", "Only blocked tasks can be unblocked");
        }
        const now = this.timestamp();
        const version = row.version + 1;
        this.db.query(`
          UPDATE tasks
          SET status = 'open', blocker = NULL, review_status = 'not_required',
            version = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ?
        `).run(version, now, row.workspace_id, row.id);
        this.appendEvent(row.workspace_id, "task.unblocked", row.id, session.actor, {
          note,
          version,
        }, session.id);
        return this.requireTask(row.workspace_id, row.id);
      },
    );
  }


  attachArtifactForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    task_id: string;
    lease_id: string;
    expected_version: number;
    kind: ArtifactRef["kind"];
    uri: string;
    sha256?: string;
    media_type?: string;
    label?: string;
  }): { task: Task; artifact: ArtifactRef } {
    const normalized = normalizeSessionLeaseInput(input);
    const artifactInput = {
      kind: validateArtifactKind(input.kind),
      uri: cleanText(input.uri, "uri", 2_000),
      sha256: input.sha256 ? validateSha256(input.sha256) : null,
      media_type: optionalText(input.media_type, "media_type", 200),
      label: optionalText(input.label, "label", 300),
    };
    return this.mutateAsSession(
      input,
      normalized.idempotency_key,
      "artifact.attach.v2",
      { ...normalized.request, ...artifactInput },
      (session) => {
        const row = this.requireTaskRow(session.workspace_id, normalized.task_id);
        this.requireVersion(row, normalized.expected_version);
        this.requireActiveSessionLease(row, session, normalized.lease_id);
        const now = this.timestamp();
        const id = `artifact_${randomUUID()}`;
        this.db.query(`
          INSERT INTO artifacts (
            id, workspace_id, task_id, kind, uri, sha256, media_type, label,
            attached_by, attached_by_session_id, attached_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          id,
          row.workspace_id,
          row.id,
          artifactInput.kind,
          artifactInput.uri,
          artifactInput.sha256,
          artifactInput.media_type,
          artifactInput.label,
          session.actor,
          session.id,
          now,
        );
        const version = row.version + 1;
        this.db.query(`
          UPDATE tasks SET version = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ?
        `).run(version, now, row.workspace_id, row.id);
        const artifact = this.requireArtifact(id);
        this.appendEvent(row.workspace_id, "artifact.attached", row.id, session.actor, {
          artifact,
          version,
        }, session.id);
        return { task: this.requireTask(row.workspace_id, row.id), artifact };
      },
    );
  }


  completeTaskForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    task_id: string;
    lease_id: string;
    expected_version: number;
    summary: string;
    confidence?: ReportConfidence;
    confidence_basis?: string;
    limits?: string;
    evidence_refs?: string[];
    review_requested_session_id?: string;
  }): Task {
    const normalized = normalizeSessionLeaseInput(input);
    const summary = cleanText(input.summary, "summary", 4_000);
    const confidence = validateReportConfidence(input.confidence ?? "unknown");
    const confidenceBasis = optionalText(input.confidence_basis, "confidence_basis", 2_000);
    const limits = optionalText(input.limits, "limits", 2_000);
    const evidenceRefs = normalizeEvidenceRefs(input.evidence_refs ?? []);
    const reviewRequestedSessionId = input.review_requested_session_id === undefined
      ? null
      : validateId(input.review_requested_session_id, "review_requested_session_id");
    const request = {
      ...normalized.request,
      summary,
      confidence,
      confidence_basis: confidenceBasis,
      limits,
      evidence_refs: evidenceRefs,
      // Present only when supplied, so unrequested completions keep their 0.3.1 request_hash.
      ...(reviewRequestedSessionId
        ? { review_requested_session_id: reviewRequestedSessionId }
        : {}),
    };
    const replay = this.readSessionMutationReceipt<Task>(
      input,
      normalized.idempotency_key,
      "task.complete.v2",
      request,
    );
    if (replay.found) return replay.value;
    const preparedCheckpoint = this.captureSessionWorktree(input);
    return this.mutateAsSession(
      input,
      normalized.idempotency_key,
      "task.complete.v2",
      request,
      (session) => {
        const row = this.requireTaskRow(session.workspace_id, normalized.task_id);
        this.requireVersion(row, normalized.expected_version);
        this.requireActiveSessionLease(row, session, normalized.lease_id);
        for (const reference of evidenceRefs) {
          this.requireEvidenceRef(row.workspace_id, reference);
        }
        if (reviewRequestedSessionId) {
          this.requireRequestedReviewer(row, session, reviewRequestedSessionId);
        }
        this.requirePreparedWorktree(session, preparedCheckpoint);
        const checkpoint = preparedCheckpoint.checkpoint;
        const report = this.appendReportInternal(session, {
          task_id: row.id,
          to_session_id: null,
          kind: "observation",
          body: summary,
          evidence_refs: evidenceRefs,
          confidence,
          confidence_basis: confidenceBasis,
          limits,
          relation: "informs",
          target_report_id: null,
          authority_scope: null,
          authority_basis: null,
        });
        const now = this.timestamp();
        const version = row.version + 1;
        const reviewGeneration = row.review_generation + 1;
        const reviewStatus: ReviewStatus = row.completion_policy === "accepted"
          ? "pending"
          : "not_required";
        this.db.query(`
          UPDATE tasks
          SET status = 'completed', review_status = ?, review_generation = ?,
            assignee = NULL, assignee_session_id = NULL, claim_worktree_id = NULL,
            lease_id = NULL, lease_expires_at = NULL, blocker = NULL,
            latest_progress = ?, result_checkpoint_json = ?, completion_report_id = ?,
            reported_by = ?, reported_by_session_id = ?, reported_at = ?,
            accepted_by = NULL, accepted_by_session_id = NULL, accepted_at = NULL,
            version = ?, updated_at = ?, completed_at = ?
          WHERE workspace_id = ? AND id = ?
        `).run(
          reviewStatus,
          reviewGeneration,
          summary,
          canonicalJson(checkpoint),
          report.id,
          session.actor,
          session.id,
          now,
          version,
          now,
          now,
          row.workspace_id,
          row.id,
        );
        this.expirePendingHandoffs(
          row.workspace_id,
          row.id,
          now,
          session.actor,
          "task_reported_complete",
        );
        this.appendEvent(
          row.workspace_id,
          reviewStatus === "pending" ? "task.reported_complete" : "task.completed",
          row.id,
          session.actor,
          {
            completion_report_id: report.id,
            completion_policy: row.completion_policy,
            review_status: reviewStatus,
            review_generation: reviewGeneration,
            result_checkpoint: checkpoint,
            summary,
            version,
            note: reviewStatus === "pending"
              ? "Reported completion does not satisfy dependencies until a distinct session accepts it."
              : "Reported completion satisfies this task's explicit reported-only policy; it is not external acceptance.",
            ...(reviewRequestedSessionId
              ? { review_requested_session_id: reviewRequestedSessionId }
              : {}),
          },
          session.id,
        );
        if (reviewRequestedSessionId) {
          this.appendReportInternal(session, {
            task_id: row.id,
            to_session_id: reviewRequestedSessionId,
            kind: "proposal",
            body:
              `Review requested: please review the reported completion of task ${row.id} `
              + `(${row.title}) with collab_task_review. This is a request, not a reservation; `
              + "any distinct session may still review.",
            evidence_refs: [`report:${report.id}`],
            confidence: "unknown",
            confidence_basis: null,
            limits: null,
            relation: "informs",
            target_report_id: null,
            authority_scope: null,
            authority_basis: null,
          });
        }
        return this.requireTask(row.workspace_id, row.id);
      },
    );
  }


  getTask(workspaceId: string, taskId: string): Task {
    const task = this.requireTask(workspaceId, taskId);
    task.artifacts = this.listArtifacts(workspaceId, taskId);
    return task;
  }


  listTasks(workspaceId: string, status?: TaskStatus): Task[] {
    this.requireWorkspace(workspaceId);
    const rows = status
      ? this.db.query(`
          SELECT * FROM tasks WHERE workspace_id = ? AND status = ? ORDER BY created_at, id
        `).all(workspaceId, status) as TaskRow[]
      : this.db.query(`
          SELECT * FROM tasks WHERE workspace_id = ? ORDER BY created_at, id
        `).all(workspaceId) as TaskRow[];
    return rows.map((row) => this.taskFromRow(row));
  }


  claimTask(input: ClaimTaskInput): Task {
    const normalized = {
      ...normalizeVersionedMutation(input),
      workspace_id: input.workspace_id,
      task_id: validateId(input.task_id, "task_id"),
      ttl_seconds: validateTtl(input.ttl_seconds),
    };
    return this.mutate(input.workspace_id, normalized.actor, normalized.idempotency_key, "task.claim", normalized, () => {
      let row = this.requireTaskRow(input.workspace_id, normalized.task_id);
      this.requireVersion(row, normalized.expected_version);
      const priorAssignee = row.assignee;
      const expired = this.isExpired(row);
      if (expired) {
        row = this.expireClaim(row, normalized.actor);
      }
      if (row.status === "completed") throw new CollabError("task_completed", "Completed tasks cannot be claimed");
      if (row.status === "blocked") throw new CollabError("task_blocked", "Blocked tasks must be unblocked before claiming", { blocker: row.blocker });
      if (row.status === "claimed") {
        throw new CollabError("task_claimed", "Task already has an active claim", {
          assignee: row.assignee,
          lease_expires_at: row.lease_expires_at,
        });
      }
      this.requireDependenciesComplete(row);
      this.requirePathsAvailable(row);
      const now = this.timestamp();
      const leaseId = `lease_${randomUUID()}`;
      const expiresAt = addSeconds(now, normalized.ttl_seconds);
      const nextVersion = row.version + 1;
      this.db.query(`
        UPDATE tasks SET status = 'claimed', assignee = ?, lease_id = ?, lease_expires_at = ?,
          blocker = NULL, version = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ?
      `).run(normalized.actor, leaseId, expiresAt, nextVersion, now, input.workspace_id, normalized.task_id);
      this.appendEvent(input.workspace_id, "task.claimed", normalized.task_id, normalized.actor, {
        lease_id: leaseId,
        lease_expires_at: expiresAt,
        previous_assignee: expired ? priorAssignee : null,
        version: nextVersion,
      });
      return this.requireTask(input.workspace_id, normalized.task_id);
    });
  }


  renewLease(input: Omit<LeaseTaskInput, "expected_version"> & { expected_version?: number; ttl_seconds?: number }): Task {
    if (input.expected_version !== undefined) validateExpectedVersion(input.expected_version);
    const normalized = {
      ...normalizeMutation(input),
      task_id: validateId(input.task_id, "task_id"),
      lease_id: validateId(input.lease_id, "lease_id"),
      ...(input.expected_version === undefined ? {} : { expected_version: input.expected_version }),
    };
    const ttl = validateTtl(input.ttl_seconds);
    return this.mutate(input.workspace_id, normalized.actor, normalized.idempotency_key, "task.renew", { ...normalized, ttl_seconds: ttl }, () => {
      const row = this.requireTaskRow(input.workspace_id, normalized.task_id);
      this.requireActiveLease(row, normalized.actor, normalized.lease_id);
      const now = this.timestamp();
      const candidate = addSeconds(now, ttl);
      const expiresAt = row.lease_expires_at && row.lease_expires_at > candidate
        ? row.lease_expires_at
        : candidate;
      const version = row.version;
      this.db.query(`
        UPDATE tasks SET lease_expires_at = ?, version = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ?
      `).run(expiresAt, version, now, input.workspace_id, normalized.task_id);
      this.appendEvent(input.workspace_id, "task.lease_renewed", normalized.task_id, normalized.actor, {
        lease_id: normalized.lease_id,
        lease_expires_at: expiresAt,
        version,
      });
      return this.requireTask(input.workspace_id, normalized.task_id);
    });
  }


  progressTask(input: LeaseTaskInput & { message: string; eta_at?: string | null; check_back_at?: string | null }): Task {
    const etaAt = input.eta_at === undefined ? undefined : validateNullableEtaInstant(input.eta_at, "eta_at");
    const checkBackAt = input.check_back_at === undefined
      ? undefined
      : validateNullableEtaInstant(input.check_back_at, "check_back_at");
    const normalized = {
      ...normalizeLeaseInput(input),
      message: cleanText(input.message, "message", 2_000),
      ...(etaAt !== undefined ? { eta_at: etaAt } : {}),
      ...(checkBackAt !== undefined ? { check_back_at: checkBackAt } : {}),
    };
    return this.mutate(input.workspace_id, normalized.actor, normalized.idempotency_key, "task.progress", normalized, () => {
      const row = this.requireTaskRow(input.workspace_id, normalized.task_id);
      this.requireVersion(row, normalized.expected_version);
      this.requireActiveLease(row, normalized.actor, normalized.lease_id);
      const now = this.timestamp();
      const version = row.version + 1;
      this.db.query(`
        UPDATE tasks SET latest_progress = ?, version = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ?
      `).run(normalized.message, version, now, input.workspace_id, normalized.task_id);
      this.appendEvent(input.workspace_id, "task.progressed", normalized.task_id, normalized.actor, {
        message: normalized.message,
        ...(etaAt !== undefined ? { eta_at: etaAt } : {}),
        ...(checkBackAt !== undefined ? { check_back_at: checkBackAt } : {}),
        version,
      });
      return this.requireTask(input.workspace_id, normalized.task_id);
    });
  }


  releaseTask(input: LeaseTaskInput & { summary?: string }): Task {
    const normalized = { ...normalizeLeaseInput(input), summary: optionalText(input.summary, "summary", 2_000) };
    return this.mutate(input.workspace_id, normalized.actor, normalized.idempotency_key, "task.release", normalized, () => {
      const row = this.requireTaskRow(input.workspace_id, normalized.task_id);
      this.requireVersion(row, normalized.expected_version);
      this.requireActiveLease(row, normalized.actor, normalized.lease_id);
      return this.clearClaim(row, normalized.actor, "task.released", { summary: normalized.summary });
    });
  }


  blockTask(input: LeaseTaskInput & { blocker: string }): Task {
    const normalized = { ...normalizeLeaseInput(input), blocker: cleanText(input.blocker, "blocker", 2_000) };
    return this.mutate(input.workspace_id, normalized.actor, normalized.idempotency_key, "task.block", normalized, () => {
      const row = this.requireTaskRow(input.workspace_id, normalized.task_id);
      this.requireVersion(row, normalized.expected_version);
      this.requireActiveLease(row, normalized.actor, normalized.lease_id);
      const now = this.timestamp();
      const version = row.version + 1;
      this.db.query(`
        UPDATE tasks SET status = 'blocked', assignee = NULL, lease_id = NULL,
          lease_expires_at = NULL, blocker = ?, version = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ?
      `).run(normalized.blocker, version, now, input.workspace_id, normalized.task_id);
      this.expirePendingHandoffs(input.workspace_id, normalized.task_id, now, normalized.actor, "task_blocked");
      this.appendEvent(input.workspace_id, "task.blocked", normalized.task_id, normalized.actor, {
        blocker: normalized.blocker,
        version,
      });
      return this.requireTask(input.workspace_id, normalized.task_id);
    });
  }


  unblockTask(input: VersionedMutationContext & { workspace_id: string; task_id: string; note?: string }): Task {
    const normalized = {
      ...normalizeVersionedMutation(input),
      workspace_id: input.workspace_id,
      task_id: validateId(input.task_id, "task_id"),
      note: optionalText(input.note, "note", 2_000),
    };
    return this.mutate(input.workspace_id, normalized.actor, normalized.idempotency_key, "task.unblock", normalized, () => {
      const row = this.requireTaskRow(input.workspace_id, normalized.task_id);
      this.requireVersion(row, normalized.expected_version);
      if (row.status !== "blocked") throw new CollabError("task_not_blocked", "Only blocked tasks can be unblocked");
      const now = this.timestamp();
      const version = row.version + 1;
      this.db.query(`
        UPDATE tasks SET status = 'open', blocker = NULL, version = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ?
      `).run(version, now, input.workspace_id, normalized.task_id);
      this.appendEvent(input.workspace_id, "task.unblocked", normalized.task_id, normalized.actor, {
        note: normalized.note,
        version,
      });
      return this.requireTask(input.workspace_id, normalized.task_id);
    });
  }


  completeTask(input: LeaseTaskInput & { summary: string }): Task {
    const normalized = { ...normalizeLeaseInput(input), summary: cleanText(input.summary, "summary", 4_000) };
    return this.mutate(input.workspace_id, normalized.actor, normalized.idempotency_key, "task.complete", normalized, () => {
      const row = this.requireTaskRow(input.workspace_id, normalized.task_id);
      this.requireVersion(row, normalized.expected_version);
      this.requireActiveLease(row, normalized.actor, normalized.lease_id);
      const now = this.timestamp();
      const version = row.version + 1;
      this.db.query(`
        UPDATE tasks SET status = 'completed', assignee = NULL, lease_id = NULL,
          lease_expires_at = NULL, blocker = NULL, latest_progress = ?, version = ?,
          updated_at = ?, completed_at = ?
        WHERE workspace_id = ? AND id = ?
      `).run(normalized.summary, version, now, now, input.workspace_id, normalized.task_id);
      this.expirePendingHandoffs(input.workspace_id, normalized.task_id, now, normalized.actor, "task_completed");
      this.appendEvent(input.workspace_id, "task.completed", normalized.task_id, normalized.actor, {
        completion_basis: "actor_reported",
        note: "Completion records the reporting actor's outcome; it is not coordinator review or acceptance.",
        summary: normalized.summary,
        version,
      });
      return this.requireTask(input.workspace_id, normalized.task_id);
    });
  }


  attachArtifact(input: LeaseTaskInput & {
    kind: ArtifactRef["kind"];
    uri: string;
    sha256?: string;
    media_type?: string;
    label?: string;
  }): { task: Task; artifact: ArtifactRef } {
    const normalized = {
      ...normalizeLeaseInput(input),
      kind: input.kind,
      uri: cleanText(input.uri, "uri", 2_000),
      sha256: input.sha256 ? validateSha256(input.sha256) : null,
      media_type: optionalText(input.media_type, "media_type", 200),
      label: optionalText(input.label, "label", 300),
    };
    return this.mutate(input.workspace_id, normalized.actor, normalized.idempotency_key, "artifact.attach", normalized, () => {
      const row = this.requireTaskRow(input.workspace_id, normalized.task_id);
      this.requireVersion(row, normalized.expected_version);
      this.requireActiveLease(row, normalized.actor, normalized.lease_id);
      const now = this.timestamp();
      const id = `artifact_${randomUUID()}`;
      this.db.query(`
        INSERT INTO artifacts
          (id, workspace_id, task_id, kind, uri, sha256, media_type, label, attached_by, attached_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        input.workspace_id,
        normalized.task_id,
        normalized.kind,
        normalized.uri,
        normalized.sha256,
        normalized.media_type,
        normalized.label,
        normalized.actor,
        now,
      );
      const version = row.version + 1;
      this.db.query(`UPDATE tasks SET version = ?, updated_at = ? WHERE workspace_id = ? AND id = ?`)
        .run(version, now, input.workspace_id, normalized.task_id);
      const artifact = this.requireArtifact(id);
      this.appendEvent(input.workspace_id, "artifact.attached", normalized.task_id, normalized.actor, {
        artifact,
        version,
      });
      return { task: this.requireTask(input.workspace_id, normalized.task_id), artifact };
    });
  }


  reviewTaskForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    task_id: string;
    expected_version: number;
    outcome: "accept" | "request_changes";
    summary: string;
    evidence_refs?: string[];
    confidence?: ReportConfidence;
    confidence_basis?: string;
    limits?: string;
    expected_head_sequence?: number;
  }): { task: Task; review: TaskReview; report: CollabReport } {
    const taskId = validateId(input.task_id, "task_id");
    const expectedVersion = validateExpectedVersion(input.expected_version);
    const expectedHead = input.expected_head_sequence === undefined
      ? undefined
      : validateExpectedHeadSequence(input.expected_head_sequence);
    if (input.outcome !== "accept" && input.outcome !== "request_changes") {
      throw new CollabError("invalid_review_outcome", "Review outcome is invalid");
    }
    const summary = cleanText(input.summary, "summary", 4_000);
    const evidenceRefs = normalizeEvidenceRefs(input.evidence_refs ?? []);
    const confidence = validateReportConfidence(input.confidence ?? "unknown");
    const confidenceBasis = optionalText(input.confidence_basis, "confidence_basis", 2_000);
    const limits = optionalText(input.limits, "limits", 2_000);
    // A review field enters the idempotency request only when it carries
    // information. Absent, blank and default ("unknown") values hash exactly as
    // a review from a 0.3.1 copy, which has no such fields.
    const request = {
      task_id: taskId,
      expected_version: expectedVersion,
      outcome: input.outcome,
      summary,
      evidence_refs: evidenceRefs,
      ...(confidence === "unknown" ? {} : { confidence }),
      ...(confidenceBasis === null ? {} : { confidence_basis: confidenceBasis }),
      ...(limits === null ? {} : { limits }),
      ...(expectedHead === undefined ? {} : { expected_head_sequence: expectedHead }),
    };
    const replay = this.readSessionMutationReceipt<{
      task: Task;
      review: TaskReview;
      report: CollabReport;
    }>(input, input.idempotency_key, "task.review.v2", request);
    if (replay.found) return replay.value;
    const preparedCheckpoint = input.outcome === "accept"
      ? this.captureReviewCheckpoint(input, taskId)
      : null;
    return this.mutateAsSession(input, input.idempotency_key, "task.review.v2", request, (session) => {
      const row = this.requireTaskRow(session.workspace_id, taskId);
      if (row.completion_policy !== "accepted" || row.review_status !== "pending") {
        throw this.taskNotPendingReviewError(row, session.id);
      }
      this.requireVersion(row, expectedVersion);
      if (!row.reported_by_session_id || !row.completion_report_id) {
        throw new CollabError("review_state_invalid", "Task completion review metadata is incomplete");
      }
      if (row.reported_by_session_id === session.id) {
        throw new CollabError(
          "self_review_forbidden",
          "A distinct session must review reported completion",
        );
      }
      for (const reference of evidenceRefs) this.requireEvidenceRef(row.workspace_id, reference);
      if (
        input.outcome === "accept"
        && this.hasObsoletedCompletionReport(row.workspace_id, row.completion_report_id)
      ) {
        throw new CollabError(
          "completion_report_obsolete",
          "The reported completion was withdrawn, corrected, or superseded; request changes before a new completion report",
          { completion_report_id: row.completion_report_id },
        );
      }
      if (
        input.outcome === "accept"
        && this.hasUnresolvedChallenges(row.workspace_id, row.completion_report_id)
      ) {
        throw new CollabError(
          "completion_challenged",
          "Reported completion has an unresolved challenge",
          { completion_report_id: row.completion_report_id },
        );
      }
      let hostCommit: HostCommitBasis | null = null;
      if (input.outcome === "accept") {
        const resultCheckpoint = parseCheckpoint(row.result_checkpoint_json);
        if (resultCheckpoint?.source === "server_observed") {
          if (
            !preparedCheckpoint
            || checkpointDigest(preparedCheckpoint.result_checkpoint)
              !== checkpointDigest(resultCheckpoint)
          ) {
            throw new CollabError(
              "worktree_observation_stale",
              "The completion checkpoint changed after review preparation",
            );
          }
          this.requirePreparedRegisteredWorktree(
            row.workspace_id,
            resultCheckpoint.worktree_id,
            preparedCheckpoint.observed_worktree,
          );
          const observed = preparedCheckpoint.observed_worktree.checkpoint;
          requireCompleteGitCheckpoint(resultCheckpoint);
          requireCompleteGitCheckpoint(observed);
          if (!checkpointStateMatches(resultCheckpoint, observed)) {
            const basis = this.hostCommitSuccessorBasis(row, preparedCheckpoint);
            if ("refusal" in basis) {
              throw gitCheckpointStaleError(row.id, resultCheckpoint, observed, basis.refusal);
            }
            hostCommit = basis;
          }
        }
      }

      if (expectedHead !== undefined) this.requireJournalHead(session.workspace_id, expectedHead, session.id);

      const report = this.appendReportInternal(session, {
        task_id: row.id,
        to_session_id: row.reported_by_session_id,
        kind: input.outcome === "accept" ? "observation" : "inference",
        body: summary,
        evidence_refs: [
          `report:${row.completion_report_id}`,
          ...evidenceRefs.filter((reference) => reference !== `report:${row.completion_report_id}`),
        ],
        confidence,
        confidence_basis: confidenceBasis,
        limits,
        relation: input.outcome === "accept" ? "supports" : "challenges",
        target_report_id: row.completion_report_id,
        authority_scope: "local_task_coordination_review",
        authority_basis: "distinct active collaboration session",
      });
      const now = this.timestamp();
      const reviewId = `review_${randomUUID()}`;
      const version = row.version + 1;
      const outcome = input.outcome === "accept" ? "accepted" : "changes_requested";
      if (input.outcome === "accept") {
        this.db.query(`
          UPDATE tasks
          SET review_status = 'accepted', accepted_by = ?, accepted_by_session_id = ?,
            accepted_at = ?, version = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ?
        `).run(session.actor, session.id, now, version, now, row.workspace_id, row.id);
      } else {
        this.db.query(`
          UPDATE tasks
          SET status = 'open', review_status = 'changes_requested',
            accepted_by = NULL, accepted_by_session_id = NULL, accepted_at = NULL,
            version = ?, updated_at = ?, completed_at = NULL
          WHERE workspace_id = ? AND id = ?
        `).run(version, now, row.workspace_id, row.id);
      }
      const event = this.appendEvent(
        row.workspace_id,
        input.outcome === "accept" ? "task.accepted" : "task.changes_requested",
        row.id,
        session.actor,
        {
          review_id: reviewId,
          review_report_id: report.id,
          completion_report_id: row.completion_report_id,
          review_generation: row.review_generation,
          outcome,
          summary,
          version,
          authority_boundary:
            "acceptance_is_local_coordination_review_not_merge_deploy_truth_or_external_authority",
          // Optional fields, present only on a host-commit acceptance.
          ...(hostCommit
            ? {
                checkpoint_basis: "host_commit_successor",
                host_commit_sha: hostCommit.commit_sha,
                host_commit_artifact_ids: hostCommit.artifact_ids,
                checkpoint_boundary:
                  "server_observed_successor_commit_is_local_evidence_not_a_commit_signature_attribution_or_an_atomic_git_sqlite_lock",
              }
            : {}),
        },
        session.id,
      );
      this.db.query(`
        INSERT INTO task_reviews (
          id, workspace_id, task_id, review_generation, outcome, summary,
          reviewer_actor, reviewer_session_id, created_at, event_sequence
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        reviewId,
        row.workspace_id,
        row.id,
        row.review_generation,
        outcome,
        summary,
        session.actor,
        session.id,
        now,
        event.sequence,
      );
      return {
        task: this.requireTask(row.workspace_id, row.id),
        review: this.requireReview(reviewId),
        report,
      };
    });
  }


  /**
   * The reporter's way out of its own pending review: the completion stops
   * waiting for a distinct session and stands as reported, which frees its
   * paths and satisfies dependencies as any reported completion does. Only
   * the session that reported it, and created the task (so asked for its
   * review), may do this; its reason is journaled.
   * The task's earlier events stay as written: task.created still records
   * the policy the task was made with, and this event records the change.
   */
  withdrawReviewForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    task_id: string;
    expected_version: number;
    reason: string;
  }): Task {
    const taskId = validateId(input.task_id, "task_id");
    const expectedVersion = validateExpectedVersion(input.expected_version);
    const reason = cleanText(input.reason, "reason", 2_000);
    const request = { task_id: taskId, expected_version: expectedVersion, reason };
    return this.mutateAsSession(input, input.idempotency_key, "task.review_withdraw.v2", request, (session) => {
      const row = this.requireTaskRow(session.workspace_id, taskId);
      if (row.completion_policy !== "accepted" || row.review_status !== "pending") {
        throw this.taskNotPendingReviewError(row, session.id);
      }
      this.requireVersion(row, expectedVersion);
      if (row.reported_by_session_id !== session.id) {
        throw new CollabError(
          "not_reporter",
          "Only the session that reported this completion can withdraw its review wait",
          { reported_by_session_id: row.reported_by_session_id },
        );
      }
      // A review another session asked for is not the reporter's to drop:
      // only a reporter that also created the task (and so asked for, or
      // chose, its review) may withdraw the wait.
      const asker = this.taskCreatorSessionId(row.workspace_id, row.id);
      if (asker !== session.id) {
        throw new CollabError(
          "not_review_asker",
          "Another session asked for this review, so its reporter cannot withdraw it",
          {
            asked_by_session_id: asker,
            remedy: {
              say: "Ask the session that created the task, or any distinct session, to review the completion " +
                "(accept or request_changes).",
            },
          },
        );
      }
      const now = this.timestamp();
      const version = row.version + 1;
      this.db.query(`
        UPDATE tasks
        SET completion_policy = 'reported', review_status = 'not_required',
          version = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ?
      `).run(version, now, row.workspace_id, row.id);
      this.appendEvent(row.workspace_id, "task.review_withdrawn", row.id, session.actor, {
        completion_report_id: row.completion_report_id,
        review_generation: row.review_generation,
        prior_completion_policy: "accepted",
        completion_policy: "reported",
        review_status: "not_required",
        reason,
        version,
        note: "The reporter withdrew the wait for review; the completion stands as reported, not as accepted.",
      }, session.id);
      return this.requireTask(row.workspace_id, row.id);
    });
  }


  /** The session recorded on a task's task.created event, or null when none was (legacy creation). */
  taskCreatorSessionId(workspaceId: string, taskId: string): string | null {
    const row = this.db.query(`
      SELECT session_id FROM events
      WHERE workspace_id = ? AND type = 'task.created' AND entity_id = ?
      ORDER BY sequence LIMIT 1
    `).get(workspaceId, taskId) as { session_id: string | null } | null;
    return row?.session_id ?? null;
  }


  offerHandoff(input: LeaseTaskInput & { to_actor: string; summary: string; ttl_seconds?: number }): {
    handoff: HandoffOffer;
    task: Task;
  } {
    const normalized = {
      ...normalizeLeaseInput(input),
      to_actor: validateActor(input.to_actor),
      summary: cleanText(input.summary, "summary", 4_000),
      ttl_seconds: validateTtl(input.ttl_seconds),
    };
    if (normalized.to_actor === normalized.actor) {
      throw new CollabError("invalid_handoff", "A handoff target must be a different actor");
    }
    this.expireElapsedHandoffs(input.workspace_id, normalized.actor, normalized.task_id);
    return this.mutate(input.workspace_id, normalized.actor, normalized.idempotency_key, "handoff.offer", normalized, () => {
      const row = this.requireTaskRow(input.workspace_id, normalized.task_id);
      this.requireVersion(row, normalized.expected_version);
      this.requireActiveLease(row, normalized.actor, normalized.lease_id);
      const pending = this.db.query(`
        SELECT id FROM handoffs WHERE workspace_id = ? AND task_id = ? AND status = 'pending' AND expires_at > ?
      `).get(input.workspace_id, normalized.task_id, this.timestamp()) as { id: string } | null;
      if (pending) throw new CollabError("handoff_pending", "Task already has a pending handoff", { handoff_id: pending.id });
      const now = this.timestamp();
      const id = `handoff_${randomUUID()}`;
      const expiresAt = [addSeconds(now, normalized.ttl_seconds), row.lease_expires_at!].sort()[0]!;
      this.db.query(`
        INSERT INTO handoffs
          (id, workspace_id, task_id, from_actor, to_actor, summary, status, offered_at, expires_at, resolved_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)
      `).run(id, input.workspace_id, normalized.task_id, normalized.actor, normalized.to_actor, normalized.summary, now, expiresAt);
      const version = row.version + 1;
      this.db.query(`UPDATE tasks SET version = ?, updated_at = ? WHERE workspace_id = ? AND id = ?`)
        .run(version, now, input.workspace_id, normalized.task_id);
      const offer = this.requireHandoff(id);
      this.appendEvent(input.workspace_id, "handoff.offered", id, normalized.actor, {
        offer,
        task_version: version,
        note: "An offer is an invitation; the coordination lease remains with the current holder until acceptance.",
      });
      return { handoff: offer, task: this.requireTask(input.workspace_id, normalized.task_id) };
    });
  }


  respondHandoff(input: VersionedMutationContext & {
    workspace_id: string;
    handoff_id: string;
    response: "accept" | "decline";
    ttl_seconds?: number;
  }): { handoff: HandoffOffer; task: Task } {
    if (input.response !== "accept" && input.response !== "decline") {
      throw new CollabError("invalid_handoff_response", "Handoff response must be 'accept' or 'decline'");
    }
    const normalized = {
      ...normalizeVersionedMutation(input),
      workspace_id: input.workspace_id,
      handoff_id: validateId(input.handoff_id, "handoff_id"),
      response: input.response,
      ttl_seconds: validateTtl(input.ttl_seconds),
    };
    this.expireElapsedHandoffs(input.workspace_id, "system:clock");
    return this.mutate(input.workspace_id, normalized.actor, normalized.idempotency_key, "handoff.respond", normalized, () => {
      const offer = this.requireHandoff(normalized.handoff_id);
      if (offer.workspace_id !== input.workspace_id) throw new CollabError("handoff_not_found", "Handoff was not found in this workspace");
      if (offer.to_actor !== normalized.actor) throw new CollabError("handoff_not_recipient", "Only the named recipient may respond");
      if (offer.status === "expired") throw new CollabError("handoff_expired", "The handoff has expired");
      if (offer.status !== "pending") throw new CollabError("handoff_resolved", "Handoff has already been resolved", { status: offer.status });
      const row = this.requireTaskRow(input.workspace_id, offer.task_id);
      this.requireVersion(row, normalized.expected_version);
      if (this.timestamp() >= offer.expires_at || this.isExpired(row)) {
        throw new CollabError("handoff_expired", "The handoff or source lease has expired");
      }
      this.requireActiveLease(row, offer.from_actor, row.lease_id ?? "");
      const now = this.timestamp();
      const version = row.version + 1;
      if (normalized.response === "decline") {
        this.db.query(`UPDATE handoffs SET status = 'declined', resolved_at = ? WHERE id = ?`)
          .run(now, offer.id);
        this.db.query(`UPDATE tasks SET version = ?, updated_at = ? WHERE workspace_id = ? AND id = ?`)
          .run(version, now, input.workspace_id, row.id);
        this.appendEvent(input.workspace_id, "handoff.declined", offer.id, normalized.actor, {
          task_id: row.id,
          task_version: version,
        });
      } else {
        const leaseId = `lease_${randomUUID()}`;
        const leaseExpiresAt = addSeconds(now, normalized.ttl_seconds);
        this.db.query(`UPDATE handoffs SET status = 'accepted', resolved_at = ? WHERE id = ?`)
          .run(now, offer.id);
        this.db.query(`
          UPDATE tasks SET assignee = ?, lease_id = ?, lease_expires_at = ?, version = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ?
        `).run(normalized.actor, leaseId, leaseExpiresAt, version, now, input.workspace_id, row.id);
        this.appendEvent(input.workspace_id, "handoff.accepted", offer.id, normalized.actor, {
          task_id: row.id,
          from_actor: offer.from_actor,
          to_actor: normalized.actor,
          lease_id: leaseId,
          lease_expires_at: leaseExpiresAt,
          task_version: version,
        });
      }
      return { handoff: this.requireHandoff(offer.id), task: this.requireTask(input.workspace_id, row.id) };
    });
  }


  offerHandoffForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    task_id: string;
    lease_id: string;
    expected_version: number;
    to_session_id: string;
    summary: string;
    ttl_seconds?: number;
  }): { handoff: HandoffOffer; task: Task } {
    const normalized = normalizeSessionLeaseInput(input);
    const toSessionId = validateId(input.to_session_id, "to_session_id");
    const summary = cleanText(input.summary, "summary", 4_000);
    const ttl = validateTtl(input.ttl_seconds);
    if (toSessionId === input.session_id) {
      throw new CollabError("invalid_handoff", "A handoff target must be a different session");
    }
    return this.mutateAsSession(
      input,
      normalized.idempotency_key,
      "handoff.offer.v2",
      { ...normalized.request, to_session_id: toSessionId, summary, ttl_seconds: ttl },
      (session) => {
        const target = this.requireCoordinationSessionRow(toSessionId);
        if (target.workspace_id !== session.workspace_id || target.status !== "active") {
          throw new CollabError(
            "handoff_target_unavailable",
            "The target must be an active session in the same workspace",
          );
        }
        const row = this.requireTaskRow(session.workspace_id, normalized.task_id);
        this.requireVersion(row, normalized.expected_version);
        this.requireActiveSessionLease(row, session, normalized.lease_id);
        const now = this.timestamp();
        const pending = this.db.query(`
          SELECT id FROM handoffs
          WHERE workspace_id = ? AND task_id = ? AND status = 'pending' AND expires_at > ?
        `).get(row.workspace_id, row.id, now) as { id: string } | null;
        if (pending) {
          throw new CollabError("handoff_pending", "Task already has a pending handoff", {
            handoff_id: pending.id,
          });
        }
        const id = `handoff_${randomUUID()}`;
        const expiresAt = addSeconds(now, ttl);
        this.db.query(`
          INSERT INTO handoffs (
            id, workspace_id, task_id, from_actor, from_session_id,
            to_actor, to_session_id, summary, status, offered_at, expires_at, resolved_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)
        `).run(
          id,
          row.workspace_id,
          row.id,
          session.actor,
          session.id,
          target.actor,
          target.id,
          summary,
          now,
          expiresAt,
        );
        const version = row.version + 1;
        this.db.query(`
          UPDATE tasks SET version = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ?
        `).run(version, now, row.workspace_id, row.id);
        const handoff = this.requireHandoff(id);
        this.appendEvent(row.workspace_id, "handoff.offered", id, session.actor, {
          handoff,
          task_version: version,
          note: "The current session keeps its coordination lease until the target explicitly accepts.",
        }, session.id);
        return { handoff, task: this.requireTask(row.workspace_id, row.id) };
      },
    );
  }


  respondHandoffForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    handoff_id: string;
    expected_version: number;
    response: "accept" | "decline";
    ttl_seconds?: number;
  }): { handoff: HandoffOffer; task: Task } {
    const handoffId = validateId(input.handoff_id, "handoff_id");
    const expectedVersion = validateExpectedVersion(input.expected_version);
    if (input.response !== "accept" && input.response !== "decline") {
      throw new CollabError("invalid_handoff_response", "Handoff response is invalid");
    }
    const ttl = validateTtl(input.ttl_seconds);
    const request = {
      handoff_id: handoffId,
      expected_version: expectedVersion,
      response: input.response,
      ttl_seconds: ttl,
    };
    const replay = this.readSessionMutationReceipt<{
      handoff: HandoffOffer;
      task: Task;
    }>(input, input.idempotency_key, "handoff.respond.v2", request);
    if (replay.found) return replay.value;
    const preparedCheckpoint = input.response === "accept"
      ? this.captureSessionWorktree(input)
      : null;
    return this.mutateAsSession(
      input,
      input.idempotency_key,
      "handoff.respond.v2",
      request,
      (session) => {
        const offer = this.requireHandoff(handoffId);
        if (offer.workspace_id !== session.workspace_id || offer.to_session_id !== session.id) {
          throw new CollabError(
            "handoff_not_recipient",
            "Only the named target session may respond",
          );
        }
        if (offer.status !== "pending") {
          throw new CollabError(
            offer.status === "expired" ? "handoff_expired" : "handoff_resolved",
            "Handoff is no longer pending",
            { status: offer.status },
          );
        }
        const row = this.requireTaskRow(session.workspace_id, offer.task_id);
        this.requireVersion(row, expectedVersion);
        if (this.timestamp() >= offer.expires_at || this.isExpired(row)) {
          throw new CollabError("handoff_expired", "The offer or source lease expired");
        }
        if (
          row.assignee_session_id !== offer.from_session_id
          || row.lease_id === null
        ) {
          throw new CollabError("handoff_source_changed", "The source lease changed");
        }
        const now = this.timestamp();
        const version = row.version + 1;
        if (input.response === "decline") {
          this.db.query(`
            UPDATE handoffs SET status = 'declined', resolved_at = ? WHERE id = ?
          `).run(now, offer.id);
          this.db.query(`
            UPDATE tasks SET version = ?, updated_at = ?
            WHERE workspace_id = ? AND id = ?
          `).run(version, now, row.workspace_id, row.id);
          this.appendEvent(row.workspace_id, "handoff.declined", offer.id, session.actor, {
            task_id: row.id,
            task_version: version,
          }, session.id);
        } else {
          const worktree = this.requirePreparedWorktree(session, preparedCheckpoint!);
          const checkpoint = preparedCheckpoint!.checkpoint;
          this.requireExpectedBase(row, checkpoint);
          const leaseId = `lease_${randomUUID()}`;
          const leaseExpiresAt = addSeconds(now, ttl);
          this.db.query(`
            UPDATE handoffs SET status = 'accepted', resolved_at = ? WHERE id = ?
          `).run(now, offer.id);
          this.db.query(`
            UPDATE tasks
            SET assignee = ?, assignee_session_id = ?, claim_worktree_id = ?,
              lease_id = ?, lease_expires_at = ?, base_checkpoint_json = ?,
              version = ?, updated_at = ?
            WHERE workspace_id = ? AND id = ?
          `).run(
            session.actor,
            session.id,
            worktree.id,
            leaseId,
            leaseExpiresAt,
            canonicalJson(checkpoint),
            version,
            now,
            row.workspace_id,
            row.id,
          );
          this.appendEvent(row.workspace_id, "handoff.accepted", offer.id, session.actor, {
            task_id: row.id,
            from_session_id: offer.from_session_id,
            to_session_id: session.id,
            lease_id: leaseId,
            lease_expires_at: leaseExpiresAt,
            base_checkpoint: checkpoint,
            task_version: version,
          }, session.id);
        }
        return {
          handoff: this.requireHandoff(offer.id),
          task: this.requireTask(row.workspace_id, row.id),
        };
      },
    );
  }

}
