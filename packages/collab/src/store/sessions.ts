/** Workspaces, repository key discovery, legacy presence, credential-bound sessions, cursors, and rest. */

import { randomBytes, randomUUID } from "node:crypto";

import { join } from "node:path";
import { canonicalJson } from "../canonical.js";
import { CollabError } from "../errors.js";

import { validateSeatRef } from "../seat-ref.js";

import {
  MAX_REST_REASON_LENGTH,
  type AddresseeHint,
  type CollabSession,
  type CoordinationSession,
  type EventCursor,
  type HeartbeatSessionInput,
  type JoinSessionInput,
  type RestWakeOn,
  type SessionEndRelease,
  type SessionEndResult,
  type SessionHandle,
  type SessionMutationInput,
  type SessionPresence,
  type Worktree,
  type Workspace,
} from "../protocol.js";

import {
  inspectRepository,
  portableRepositoryKey,
  RepositoryProbeTimeout,
  type RepositoryIdentity,
  type RepositoryProbeOptions,
} from "../repository.js";

import {
  GENESIS_HASH,
  SESSION_END_RECOVERY_NOTE,
  SESSION_TOKEN_BYTES,
  type CoordinationSessionRow,
  type HandoffRow,
  type PresenceSessionRow,
  type TaskRow,
  type WorktreeRow,
} from "./types.js";
import {
  addSeconds,
  cleanText,
  derivedActor,
  hashSessionToken,
  knockDelivery,
  normalizeSessionCapabilities,
  optionalText,
  presenceSessionFromRow,
  requireMatchingPresenceSessionJoin,
  requirePresenceSessionVersion,
  sha256,
  validateActor,
  validateExpectedVersion,
  validateId,
  validateIdempotencyKey,
  validateModelLabel,
  validatePresenceTtl,
  validateRestMode,
  validateRestUntil,
  validateRestWakeOn,
  validateRuntimeKind,
  validateSessionListLimit,
  worktreeFromRow,
  type HandoffExpiryReason,
} from "./helpers.js";
import { CollabStoreBase } from "./base.js";

export class CollabStoreSessions extends CollabStoreBase {
  // See README "Session-fit migration": a shared-budget cutoff is not a
  // negative discovery result. Only the first probe receives a full slice.
  private discoverRepositoryKey(
    budget: { deadline?: number },
    probe: (options: RepositoryProbeOptions) => string | null,
  ): string | null | undefined {
    const now = this.repositoryDiscovery.now();
    const fullSlice = budget.deadline === undefined;
    budget.deadline ??= now + this.repositoryDiscovery.budget_ms;
    if (now >= budget.deadline) return undefined;
    try {
      return probe({ ...this.repositoryDiscovery, deadline: budget.deadline });
    } catch (error) {
      if (error instanceof RepositoryProbeTimeout && !fullSlice) return undefined;
      // Missing/unreadable roots and full-slice timeouts remain bounded and
      // cached, but a partial slice must get another chance on a later open.
      return null;
    }
  }


  private prepareRepositoryAliases(budget: { deadline?: number }): Array<{ row: WorktreeRow; key: string | null }> {
    // Read every row first: a statement left open by the break below would hold
    // this connection's read snapshot, and the BEGIN IMMEDIATE that follows then
    // fails at once with SQLITE_BUSY_SNAPSHOT once another process has written.
    const rows = this.db.query(`
      SELECT w.* FROM worktrees w
      LEFT JOIN repository_discovery d ON d.worktree_id = w.id AND d.fingerprint = w.fingerprint
      WHERE d.worktree_id IS NULL AND w.repository_key LIKE 'local-git:%'
      ORDER BY w.id
    `).all() as WorktreeRow[];
    const prepared: Array<{ row: WorktreeRow; key: string | null }> = [];
    for (const row of rows) {
      const key = this.discoverRepositoryKey(budget, options => {
        const identity = inspectRepository(row.root_path, undefined, true, options);
        if (identity.repository_key === row.repository_key
          && identity.worktree_fingerprint === row.fingerprint) {
          return identity.portable_repository_key ?? null;
        }
        return null;
      });
      if (key === undefined) break;
      prepared.push({ row, key });
    }
    return prepared;
  }


  private recordRepositoryAlias(worktreeId: string, key: string | null | undefined): void {
    // Retain the first alias, including when remotes disappear or change.
    // Aliases are advisory routing hints, never a condition for reopening.
    if (key) this.db.query(`INSERT OR IGNORE INTO repository_aliases (worktree_id, portable_key) VALUES (?, ?)`)
      .run(worktreeId, key);
  }


  private recordRepositoryDiscovery(worktreeId: string, fingerprint: string, key: string | null | undefined): void {
    if (key === undefined) return; // Shared deadline: leave this fingerprint pending.
    this.recordRepositoryAlias(worktreeId, key);
    this.db.query(`INSERT INTO repository_discovery (worktree_id, fingerprint, outcome) VALUES (?, ?, ?)
      ON CONFLICT(worktree_id) DO UPDATE SET fingerprint = excluded.fingerprint, outcome = excluded.outcome`)
      .run(worktreeId, fingerprint, key ? "checked" : "unresolvable");
  }


  private repositoryPartitions(identity: RepositoryIdentity): Array<{ id: string }> {
    return this.db.query(`
      SELECT DISTINCT w.id FROM workspaces w
      LEFT JOIN worktrees t ON t.workspace_id = w.id
      WHERE w.repository_key = ? OR t.repository_key = ?
      ORDER BY w.created_at, w.id
    `).all(identity.repository_key, identity.repository_key) as Array<{ id: string }>;
  }


  private portableRepositoryWorkspace(key: string | null | undefined): { id: string } | undefined {
    if (!key) return undefined;
    // An incomplete survey cannot establish uniqueness. Use local routing
    // rather than joining a potentially partitioned journal or refusing open.
    const pending = this.db.query(`SELECT 1 FROM worktrees w LEFT JOIN repository_discovery d
      ON d.worktree_id = w.id AND d.fingerprint = w.fingerprint
      WHERE d.worktree_id IS NULL AND w.repository_key LIKE 'local-git:%' LIMIT 1`).get();
    if (pending) return undefined;
    const matches = this.db.query(`SELECT DISTINCT w.workspace_id AS id FROM worktrees w
      JOIN repository_aliases a ON a.worktree_id = w.id WHERE a.portable_key = ? LIMIT 2`)
      .all(key) as Array<{ id: string }>;
    return matches.length === 1 ? matches[0] : undefined;
  }


  openWorkspace(input: {
    root_path: string;
    name?: string;
    actor: string;
    repository_key?: string;
  }): Workspace {
    const actor = validateActor(input.actor);
    const identity = inspectRepository(input.root_path, input.repository_key, false, { portable: false });
    const budget: { deadline?: number } = {};
    const cached = this.db.query(`SELECT a.portable_key FROM repository_discovery d
      LEFT JOIN repository_aliases a ON a.worktree_id = d.worktree_id
      WHERE d.worktree_id = ? AND d.fingerprint = ?`)
      .get(identity.checkpoint.worktree_id, identity.worktree_fingerprint) as { portable_key: string | null } | null;

    // Git inspection remains outside the write transaction. Recheck prepared
    // registration rows under the lock before recording their aliases.
    const registered = this.db.query(`SELECT 1 FROM worktrees WHERE root_path = ?`).get(identity.root_path);
    // Give the first pending row a full slice before inspecting the new clone.
    // Otherwise every new clone can starve the backlog with a partial budget.
    const aliases = !registered && this.repositoryPartitions(identity).length === 0
      && identity.repository_key.startsWith("local-git:")
      ? this.prepareRepositoryAliases(budget) : [];
    identity.portable_repository_key = cached ? cached.portable_key
      : identity.repository_key.startsWith("local-git:")
        ? this.discoverRepositoryKey(budget, options => portableRepositoryKey(identity.root_path, options)) : null;
    const created = this.db.transaction(() => {
      const now = this.timestamp();
      for (const { row, key } of aliases) {
        const current = this.requireWorktreeRow(row.id);
        if (current.root_path !== row.root_path || current.fingerprint !== row.fingerprint
          || current.repository_key !== row.repository_key || current.workspace_id !== row.workspace_id) {
          continue; // Advisory discovery never invalidates a concurrent open.
        }
        this.recordRepositoryDiscovery(row.id, row.fingerprint, key);
      }
      const existingWorktree = this.db.query(`
        SELECT * FROM worktrees WHERE root_path = ?
      `).get(identity.root_path) as WorktreeRow | null;
      if (existingWorktree) {
        if (
          existingWorktree.repository_key !== identity.repository_key
          || existingWorktree.fingerprint !== identity.worktree_fingerprint
        ) {
          throw new CollabError(
            "worktree_identity_changed",
            "This path now resolves to a different repository/worktree identity",
            {
              root_path: identity.root_path,
              registered_worktree_id: existingWorktree.id,
            },
          );
        }
        this.recordRepositoryDiscovery(existingWorktree.id, identity.worktree_fingerprint, identity.portable_repository_key);
        this.touchWorktree(existingWorktree, identity.checkpoint, now);
        return this.requireWorkspace(existingWorktree.workspace_id);
      }

      const partitions = this.repositoryPartitions(identity);
      if (partitions.length > 1) {
        throw new CollabError("repository_partitioned", "Multiple preserved journals require explicit reconciliation", {
          workspace_ids: partitions.map(partition => partition.id),
        });
      }
      const repositoryWorkspace = partitions[0] ?? this.portableRepositoryWorkspace(identity.portable_repository_key);
      const id = repositoryWorkspace?.id
        ?? `ws_${sha256(identity.repository_key).slice(0, 24)}`;
      const existing = this.getWorkspace(id);
      if (existing && !repositoryWorkspace) {
        throw new CollabError("workspace_identity_collision", "Workspace identity collision");
      }
      if (existing) {
        this.registerWorktree(existing.id, identity, now, actor, true);
        this.recordRepositoryDiscovery(identity.checkpoint.worktree_id, identity.worktree_fingerprint, identity.portable_repository_key);
        return this.requireWorkspace(existing.id);
      }

      const epochId = `epoch_${randomUUID()}`;
      const name = cleanText(
        input.name ?? identity.root_path.split("/").at(-1) ?? id,
        "name",
        200,
      );
      this.db.query(`INSERT OR IGNORE INTO repositories (key, created_at) VALUES (?, ?)`)
        .run(identity.repository_key, now);
      this.db.query(`
        INSERT INTO workspaces
          (id, epoch_id, root_path, repository_key, name, created_at,
            event_head_sequence, event_head_hash)
        VALUES (?, ?, ?, ?, ?, ?, 0, ?)
      `).run(
        id,
        epochId,
        identity.root_path,
        identity.repository_key,
        name,
        now,
        GENESIS_HASH,
      );
      this.registerWorktree(id, identity, now, actor, false);
      this.recordRepositoryDiscovery(identity.checkpoint.worktree_id, identity.worktree_fingerprint, identity.portable_repository_key);
      this.appendEvent(id, "workspace.opened", id, actor, {
        root_path: identity.root_path,
        repository_key: identity.repository_key,
        worktree_id: identity.checkpoint.worktree_id,
        name,
        rights_profile: "xenia.rights/0.1",
      });
      return this.requireWorkspace(id);
    }).immediate();
    this.tightenFileModes();
    return created;
  }


  getWorktree(workspaceId: string, rootPath: string): Worktree | null {
    const identity = inspectRepository(rootPath);
    const row = this.db.query(`
      SELECT * FROM worktrees WHERE workspace_id = ? AND root_path = ?
    `).get(workspaceId, identity.root_path) as WorktreeRow | null;
    return row ? worktreeFromRow(row) : null;
  }


  joinSession(input: JoinSessionInput): CollabSession {
    const normalized = {
      workspace_id: validateId(input.workspace_id, "workspace_id"),
      client_instance_id: validateId(
        input.client_instance_id,
        "client_instance_id",
      ),
      actor_label: validateActor(input.actor_label),
      runtime_kind: validateRuntimeKind(input.runtime_kind),
      provider_label: optionalText(input.provider_label, "provider_label", 100),
      model_label: optionalText(input.model_label, "model_label", 200),
      declared_capabilities: normalizeSessionCapabilities(
        input.declared_capabilities ?? [],
      ),
      ttl_seconds: validatePresenceTtl(input.ttl_seconds),
    };
    const workspace = this.requireWorkspace(normalized.workspace_id);
    const transaction = this.db.transaction(() => {
      const existing = this.readPresenceSessionByClient(
        normalized.workspace_id,
        normalized.client_instance_id,
      );
      if (existing) {
        requireMatchingPresenceSessionJoin(existing, normalized);
        if (existing.left_at) {
          throw new CollabError(
            "session_instance_ended",
            "This presence session already left; use a new client_instance_id",
            { session_id: existing.id },
          );
        }
        return presenceSessionFromRow(existing, this.timestamp());
      }

      const now = this.timestamp();
      const id = `session_${randomUUID()}`;
      const actorKey = `session:${id}`;
      this.db.query(`
        INSERT INTO sessions (
          id, workspace_id, epoch_id, client_instance_id, actor_label, actor_key,
          runtime_kind, provider_label, model_label, declared_capabilities_json,
          version, joined_at, last_seen_at, presence_expires_at, left_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL)
      `).run(
        id,
        workspace.id,
        workspace.epoch_id,
        normalized.client_instance_id,
        normalized.actor_label,
        actorKey,
        normalized.runtime_kind,
        normalized.provider_label,
        normalized.model_label,
        canonicalJson(normalized.declared_capabilities),
        now,
        now,
        addSeconds(now, normalized.ttl_seconds),
      );
      return presenceSessionFromRow(
        this.requirePresenceSessionRow(id),
        now,
      );
    });
    const session = transaction.immediate();
    this.tightenFileModes();
    return session;
  }


  getSession(sessionId: string): CollabSession {
    return presenceSessionFromRow(
      this.requirePresenceSessionRow(validateId(sessionId, "session_id")),
      this.timestamp(),
    );
  }


  listSessions(
    workspaceId: string,
    presence?: SessionPresence,
    limit?: number,
  ): CollabSession[] {
    const id = validateId(workspaceId, "workspace_id");
    this.requireWorkspace(id);
    if (
      presence !== undefined
      && presence !== "live"
      && presence !== "stale"
      && presence !== "left"
    ) {
      throw new CollabError(
        "invalid_presence",
        "presence must be live, stale, or left",
      );
    }
    const observedAt = this.timestamp();
    const boundedLimit = validateSessionListLimit(limit);
    let rows: PresenceSessionRow[];
    if (presence === "live") {
      rows = this.db.query(`
        SELECT * FROM sessions
        WHERE workspace_id = ? AND left_at IS NULL AND presence_expires_at > ?
        ORDER BY joined_at DESC, id DESC LIMIT ?
      `).all(id, observedAt, boundedLimit) as PresenceSessionRow[];
    } else if (presence === "stale") {
      rows = this.db.query(`
        SELECT * FROM sessions
        WHERE workspace_id = ? AND left_at IS NULL AND presence_expires_at <= ?
        ORDER BY joined_at DESC, id DESC LIMIT ?
      `).all(id, observedAt, boundedLimit) as PresenceSessionRow[];
    } else if (presence === "left") {
      rows = this.db.query(`
        SELECT * FROM sessions
        WHERE workspace_id = ? AND left_at IS NOT NULL
        ORDER BY joined_at DESC, id DESC LIMIT ?
      `).all(id, boundedLimit) as PresenceSessionRow[];
    } else {
      rows = this.db.query(`
        SELECT * FROM sessions
        WHERE workspace_id = ?
        ORDER BY joined_at DESC, id DESC LIMIT ?
      `).all(id, boundedLimit) as PresenceSessionRow[];
    }
    return rows.map((row) => presenceSessionFromRow(row, observedAt));
  }


  heartbeatSession(input: HeartbeatSessionInput): CollabSession {
    const normalized = {
      session_id: validateId(input.session_id, "session_id"),
      idempotency_key: validateIdempotencyKey(input.idempotency_key),
      expected_version: validateExpectedVersion(input.expected_version),
      ttl_seconds: validatePresenceTtl(input.ttl_seconds),
    };
    const initial = this.requirePresenceSessionRow(normalized.session_id);
    return this.mutate(
      initial.workspace_id,
      initial.actor_key,
      normalized.idempotency_key,
      "session.heartbeat",
      normalized,
      () => {
        const row = this.requirePresenceSessionRow(normalized.session_id);
        requirePresenceSessionVersion(row, normalized.expected_version);
        if (row.left_at) {
          throw new CollabError(
            "session_left",
            "An explicitly left presence session cannot heartbeat",
            { session_id: row.id },
          );
        }
        const now = this.timestamp();
        this.db.query(`
          UPDATE sessions
          SET version = ?, last_seen_at = ?, presence_expires_at = ?
          WHERE id = ?
        `).run(
          row.version + 1,
          now,
          addSeconds(now, normalized.ttl_seconds),
          row.id,
        );
        return presenceSessionFromRow(
          this.requirePresenceSessionRow(row.id),
          now,
        );
      },
    );
  }


  leaveSession(input: SessionMutationInput): CollabSession {
    const normalized = {
      session_id: validateId(input.session_id, "session_id"),
      idempotency_key: validateIdempotencyKey(input.idempotency_key),
      expected_version: validateExpectedVersion(input.expected_version),
    };
    const initial = this.requirePresenceSessionRow(normalized.session_id);
    return this.mutate(
      initial.workspace_id,
      initial.actor_key,
      normalized.idempotency_key,
      "session.leave",
      normalized,
      () => {
        const row = this.requirePresenceSessionRow(normalized.session_id);
        requirePresenceSessionVersion(row, normalized.expected_version);
        const now = this.timestamp();
        if (!row.left_at) {
          this.db.query(`
            UPDATE sessions SET version = ?, left_at = ? WHERE id = ?
          `).run(row.version + 1, now, row.id);
        }
        return presenceSessionFromRow(
          this.requirePresenceSessionRow(row.id),
          now,
        );
      },
    );
  }


  startSession(input: {
    root_path: string;
    /** Required unless actor_prefix is given. */
    actor?: string;
    role?: string;
    parent_session_id?: string;
    repository_key?: string;
    /**
     * True only when the caller holds the parent's own bound credential, as an
     * MCP process does for a named child of its default binding. Consent
     * voices follow attested links only; a claimed parent alone joins nothing.
     */
    parent_attested?: boolean;
    seat_ref?: string | null;
    /** Self-declared model lineage, kept in session.joined only when given. */
    model?: string;
    /**
     * With no actor: the actor becomes `<actor_prefix>-<first 6 hex of the new
     * session id>`, a label that names no one and so cannot misattribute work.
     */
    actor_prefix?: string;
  }): SessionHandle {
    // Minted before the workspace is opened so a derived actor can name it;
    // the id is random, so where it is minted changes nothing else.
    const id = `session_${randomUUID()}`;
    const actor = input.actor !== undefined
      ? validateActor(input.actor)
      : derivedActor(input.actor_prefix, id);
    const role = optionalText(input.role, "role", 200);
    const seatRef = input.seat_ref == null ? null : validateSeatRef(input.seat_ref);
    const model = input.model === undefined ? null : validateModelLabel(input.model);
    const identity = inspectRepository(input.root_path, input.repository_key, true, { portable: false });

    const workspace = this.openWorkspace({
      root_path: input.root_path,
      actor,
      repository_key: input.repository_key,
    });
    const worktreeRow = this.db.query(`
      SELECT * FROM worktrees WHERE workspace_id = ? AND root_path = ?
    `).get(workspace.id, identity.root_path) as WorktreeRow | null;
    if (!worktreeRow) {
      throw new CollabError("worktree_not_found", "The session worktree was not registered");
    }
    const parentSessionId = input.parent_session_id
      ? validateId(input.parent_session_id, "parent_session_id")
      : null;

    const joined = this.db.transaction(() => {
      const partitions = this.repositoryPartitions(identity);
      if (partitions.length > 1) {
        throw new CollabError("repository_partitioned", "Multiple preserved journals require explicit reconciliation before session start", {
          workspace_ids: partitions.map(partition => partition.id),
        });
      }
      if (parentSessionId) {
        const parent = this.requireCoordinationSessionRow(parentSessionId);
        if (parent.workspace_id !== workspace.id) {
          throw new CollabError(
            "parent_session_mismatch",
            "A parent session must belong to the same workspace",
          );
        }
      }
      const now = this.timestamp();
      const token = randomBytes(SESSION_TOKEN_BYTES).toString("base64url");
      const generation = 1;
      this.db.query(`
        INSERT INTO coordination_sessions (
          id, workspace_id, worktree_id, actor, role, parent_session_id, status,
          generation, token_hash, joined_at, last_seen_at, ended_at,
          cursor_epoch_id, cursor_sequence, cursor_hash, cursor_version, reset_generation
        ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, NULL, ?, 0, ?, 0, 0)
      `).run(
        id,
        workspace.id,
        worktreeRow.id,
        actor,
        role,
        parentSessionId,
        generation,
        hashSessionToken(token),
        now,
        now,
        workspace.epoch_id,
        GENESIS_HASH,
      );
      if (parentSessionId && input.parent_attested === true) {
        this.db.query(`
          INSERT INTO session_parent_attestations (session_id, parent_session_id, basis, attested_at)
          VALUES (?, ?, 'same_mcp_process', ?)
        `).run(id, parentSessionId, now);
      }
      this.appendEvent(workspace.id, "session.joined", id, actor, {
        worktree_id: worktreeRow.id,
        role,
        parent_session_id: parentSessionId,
        // Only when declared, so a session without one keeps the old payload shape.
        ...(seatRef ? { seat_ref: seatRef } : {}),
        ...(model ? { model } : {}),
        identity_boundary:
          "session_credentials_fence_cooperating_local_clients_but_do_not_authenticate_a_person_or_model",
      }, id);
      return this.sessionHandle(
        this.requireCoordinationSessionRow(id),
        token,
        this.requireWorkspace(workspace.id),
        worktreeRow,
      );
    }).immediate();
    this.tightenFileModes();
    return joined;
  }


  resumeSession(credential: {
    session_id: string;
    session_token: string;
    generation?: number;
    last_cursor?: EventCursor;
  }, options: { allow_cursor_recovery?: boolean } = {}): SessionHandle {
    const sessionId = validateId(credential.session_id, "session_id");
    let lastSeenBeforeResume = "";
    const resumed = this.db.transaction(() => {
      const row = this.authenticateResumeToken(sessionId, credential.session_token);
      lastSeenBeforeResume = row.last_seen_at;
      const now = this.timestamp();
      this.recordSessionLeaseLapses(row, now);
      const nextGeneration = row.generation + 1;
      const persistedCursor: EventCursor = {
        epoch_id: row.cursor_epoch_id,
        sequence: row.cursor_sequence,
        hash: row.cursor_hash,
      };
      let recovery: SessionHandle["cursor_recovery"] =
        row.cursor_recovery_required !== 0
          ? {
              required: true,
              cause: "host_cursor_mismatch",
              persisted_cursor: persistedCursor,
              host_cursor: credential.last_cursor ?? null,
              expected_cursor_version: row.cursor_version,
            }
          : undefined;
      try {
        this.validateEventAnchor(row.workspace_id, persistedCursor);
      } catch (error) {
        if (error instanceof CollabError) {
          recovery = {
            required: true,
            cause: "persisted_cursor_invalid",
            persisted_cursor: persistedCursor,
            host_cursor: credential.last_cursor ?? null,
            expected_cursor_version: row.cursor_version,
          };
        } else {
          throw error;
        }
      }
      if (!recovery && credential.last_cursor) {
        try {
          const known = this.validateEventAnchor(row.workspace_id, credential.last_cursor);
          if (
            known.epoch_id !== persistedCursor.epoch_id
            || known.sequence !== persistedCursor.sequence
            || known.hash !== persistedCursor.hash
          ) {
            recovery = {
              required: true,
              cause: "host_cursor_mismatch",
              persisted_cursor: persistedCursor,
              host_cursor: known,
              expected_cursor_version: row.cursor_version,
            };
          }
        } catch (error) {
          if (error instanceof CollabError) {
            recovery = {
              required: true,
              cause: "host_cursor_invalid",
              persisted_cursor: persistedCursor,
              host_cursor: credential.last_cursor,
              expected_cursor_version: row.cursor_version,
            };
          } else {
            throw error;
          }
        }
      }
      if (recovery && !options.allow_cursor_recovery) {
        throw new CollabError(
          "cursor_reset_required",
          "The host and persisted session cursors require an explicit audited reset",
          { ...recovery },
        );
      }
      const changed = this.db.query(`
        UPDATE coordination_sessions
        SET generation = ?, last_seen_at = ?, cursor_recovery_required = ?
        WHERE id = ? AND generation = ? AND status = 'active'
      `).run(
        nextGeneration,
        now,
        recovery ? 1 : 0,
        sessionId,
        row.generation,
      );
      if (changed.changes !== 1) {
        throw new CollabError("session_auth_failed", "Session credentials are invalid");
      }
      this.appendEvent(row.workspace_id, "session.resumed", row.id, row.actor, {
        worktree_id: row.worktree_id,
        generation: nextGeneration,
        cursor_recovery_required: recovery?.required ?? false,
        cursor_recovery_cause: recovery?.cause ?? null,
      }, row.id);
      const next = this.requireCoordinationSessionRow(row.id);
      const workspace = this.requireWorkspace(row.workspace_id);
      const worktree = this.requireWorktreeRow(row.worktree_id);
      const handle = this.sessionHandle(next, credential.session_token, workspace, worktree);
      if (recovery) {
        handle.cursor_recovery = recovery;
        handle.credential.last_cursor = credential.last_cursor;
      }
      return handle;
    }).immediate();
    // time/1 (C8): the resume moved last_seen_at; carry the earlier mark to
    // this session's first read in this process, keeping the earliest.
    const carried = this.resumeAwaySince.get(sessionId);
    if (carried === undefined || lastSeenBeforeResume < carried) {
      this.resumeAwaySince.set(sessionId, lastSeenBeforeResume);
    }
    this.tightenFileModes();
    return resumed;
  }


  endSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    reason?: string;
    release_leases?: boolean;
    release_summary?: string;
  }): CoordinationSession {
    return this.endSessionWithReleases(input).session;
  }


  endSessionWithReleases(input: {
    session_id: string;
    session_token: string;
    generation: number;
    reason?: string;
    release_leases?: boolean;
    release_summary?: string;
  }): SessionEndResult {
    const reason = optionalText(input.reason, "reason", 2_000);
    if (input.release_leases !== undefined && typeof input.release_leases !== "boolean") {
      throw new CollabError("invalid_release_leases", "release_leases must be a boolean");
    }
    const releaseLeases = input.release_leases === true;
    // Judge the raw input: a summary sent without the flag is refused even when
    // it is blank, so it is never silently ignored.
    if (input.release_summary !== undefined && !releaseLeases) {
      throw new CollabError(
        "invalid_release_summary",
        "release_summary applies only together with release_leases: true",
      );
    }
    // A blank summary next to the flag counts as absent and falls back to reason.
    const releaseSummary = optionalText(input.release_summary, "release_summary", 2_000);
    const ended = this.db.transaction(() => {
      const row = this.authenticateSession(input, { allow_cursor_recovery: true });
      const now = this.timestamp();
      const releasedLeases: SessionEndRelease[] = [];
      if (releaseLeases) {
        const held = this.db.query(`
          SELECT * FROM tasks
          WHERE workspace_id = ? AND assignee_session_id = ?
            AND status = 'claimed' AND lease_id IS NOT NULL
          ORDER BY id
        `).all(row.workspace_id, row.id) as TaskRow[];
        if (held.length > 0) {
          const releaseNote = releaseSummary ?? reason;
          // The same v2 write guard mutateAsSession sets, for this transaction only.
          const guardNonce = `guard_${randomUUID()}`;
          this.db.query(`INSERT INTO v2_write_guard (nonce, enabled) VALUES (?, 1)`)
            .run(guardNonce);
          try {
            for (const task of held) {
              const leaseId = task.lease_id!;
              // One clock reading decides live versus expired for every lease.
              const expired = this.isExpired(task, row, now);
              if (expired) {
                const lapsed = this.expireSessionLeaseForRecovery(task, row, now);
                this.recordRecoveryWithoutTakeover(task, row, {
                  prior: lapsed.prior,
                  expiry_version: lapsed.expiryVersion,
                  action: "release",
                  recovery_note: releaseNote ?? SESSION_END_RECOVERY_NOTE,
                  blocker: null,
                  now,
                });
                releasedLeases.push({ task_id: task.id, lease_id: leaseId, via: "recovery" });
              } else {
                this.clearSessionClaim(task, row, "task.released", {
                  summary: releaseNote,
                  released_by_session_end: true,
                });
                releasedLeases.push({ task_id: task.id, lease_id: leaseId, via: "release" });
              }
            }
          } finally {
            this.db.query(`DELETE FROM v2_write_guard WHERE nonce = ?`).run(guardNonce);
          }
        }
      }
      const refusal = this.liveLeaseRefusal(row.workspace_id, row.id, now);
      if (refusal) throw refusal;
      const incomingHandoffs = this.db.query(`
        SELECT * FROM handoffs
        WHERE workspace_id = ? AND to_session_id = ? AND status = 'pending'
        ORDER BY offered_at, id
      `).all(row.workspace_id, row.id) as HandoffRow[];
      for (const handoff of incomingHandoffs) {
        this.db.query(`
          UPDATE handoffs SET status = 'expired', resolved_at = ? WHERE id = ?
        `).run(now, handoff.id);
        this.appendEvent(
          row.workspace_id,
          "handoff.expired",
          handoff.id,
          row.actor,
          {
            task_id: handoff.task_id,
            reason: "target_session_ended" satisfies HandoffExpiryReason,
          },
          row.id,
        );
      }
      const changed = this.db.query(`
        UPDATE coordination_sessions
        SET status = 'ended', ended_at = ?, last_seen_at = ?, generation = generation + 1,
          token_hash = ?
        WHERE id = ? AND generation = ? AND status = 'active'
      `).run(now, now, hashSessionToken(randomBytes(SESSION_TOKEN_BYTES).toString("base64url")), row.id, row.generation);
      if (changed.changes !== 1) {
        throw new CollabError("session_auth_failed", "Session credentials are invalid");
      }
      this.appendEvent(row.workspace_id, "session.ended", row.id, row.actor, { reason }, row.id);
      return {
        session: this.sessionProjection(this.requireCoordinationSessionRow(row.id)),
        released_leases: releasedLeases,
      };
    }).immediate();
    this.resumeAwaySince.delete(input.session_id);
    this.tightenFileModes();
    return ended;
  }


  listCoordinationSessions(workspaceId: string, status?: "active" | "ended"): CoordinationSession[] {
    const workspace = this.requireWorkspace(workspaceId);
    const rows = status
      ? this.db.query(`
          SELECT * FROM coordination_sessions
          WHERE workspace_id = ? AND status = ?
          ORDER BY joined_at, id
        `).all(workspace.id, status) as CoordinationSessionRow[]
      : this.db.query(`
          SELECT * FROM coordination_sessions
          WHERE workspace_id = ?
          ORDER BY joined_at, id
        `).all(workspace.id) as CoordinationSessionRow[];
    const observedAt = this.timestamp();
    return rows.map((row) => this.sessionProjection(row, observedAt));
  }


  getCoordinationSession(sessionId: string): CoordinationSession | null {
    const id = validateId(sessionId, "session_id");
    const row = this.db.query(`SELECT * FROM coordination_sessions WHERE id = ?`)
      .get(id) as CoordinationSessionRow | null;
    return row ? this.sessionProjection(row) : null;
  }


  /** The seat ref a session declared when it joined, or null. An unverified routing hint. */
  sessionSeatRef(sessionId: string): string | null {
    const id = validateId(sessionId, "session_id");
    const row = this.db.query(`
      SELECT json_extract(payload_json, '$.seat_ref') AS seat_ref FROM events
      WHERE type = 'session.joined' AND entity_id = ?
    `).get(id) as { seat_ref: unknown } | null;
    return typeof row?.seat_ref === "string" ? row.seat_ref : null;
  }


  /** Active coordination sessions that declared one of these seat refs when they joined, oldest first. */
  activeSessionIdsForSeatRefs(seatRefs: string[]): string[] {
    const refs = [...new Set(seatRefs.map(validateSeatRef))];
    if (refs.length === 0) return [];
    const rows = this.db.query(`
      SELECT s.id FROM coordination_sessions s
      JOIN events e ON e.type = 'session.joined' AND e.entity_id = s.id
      WHERE s.status = 'active'
        AND json_extract(e.payload_json, '$.seat_ref') IN (${refs.map(() => "?").join(", ")})
      ORDER BY s.joined_at, s.id
    `).all(...refs) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }


  /**
   * The sender hint for one addressed session, read now. It appends nothing
   * and does not mark the addressee seen.
   */
  addresseeHint(workspaceId: string, sessionId: string): AddresseeHint {
    const id = validateId(sessionId, "session_id");
    const read = this.db.transaction(() => {
      const row = this.requireCoordinationSessionRow(id);
      if (row.workspace_id !== workspaceId) {
        throw new CollabError(
          "session_workspace_mismatch",
          "The addressed session belongs to another workspace",
          { session_id: id },
        );
      }
      const session = this.sessionProjection(row);
      return {
        session_id: session.id,
        liveness: session.liveness,
        rest: session.rest,
        delivery: knockDelivery(session.liveness, session.rest),
      };
    });
    return read.deferred();
  }


  /**
   * Declare (mode "resting") or end (mode "ready") the caller's own rest.
   * Appends session.rested or session.returned through mutateAsSession; it
   * changes no status or generation and never touches leases, handoffs or
   * accepted obligations. An expired rest reads as not resting on its own.
   */
  restSessionForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    mode: "resting" | "ready";
    until?: string;
    reason?: string;
    wake_on?: RestWakeOn[];
  }): CoordinationSession {
    const mode = validateRestMode(input.mode);
    if (mode === "ready") {
      // Judge the raw input, as release_summary does: a rest field sent with
      // mode "ready" is refused, never silently dropped.
      for (const field of ["until", "reason", "wake_on"] as const) {
        if (input[field] !== undefined) {
          throw new CollabError(`invalid_${field}`, `${field} applies only to mode "resting"`);
        }
      }
    }
    const until = input.until === undefined ? null : validateRestUntil(input.until);
    const reason = optionalText(input.reason, "reason", MAX_REST_REASON_LENGTH);
    const wakeOn = validateRestWakeOn(input.wake_on);
    const request = mode === "resting"
      ? { mode, until, reason, wake_on: wakeOn }
      : { mode };
    return this.mutateAsSession(input, input.idempotency_key, "session.rest.v2", request, (session) => {
      if (mode === "resting") {
        // Checked here, not before the receipt lookup, so an identical replay
        // still returns its stored receipt after until has passed.
        if (until !== null && Date.parse(until) <= Date.parse(this.timestamp())) {
          throw new CollabError("invalid_until", "until must be a future instant");
        }
        this.appendEvent(session.workspace_id, "session.rested", session.id, session.actor, {
          mode: "resting",
          until,
          reason,
          wake_on: wakeOn,
        }, session.id);
      } else {
        const open = this.latestRestDeclaration(session.id);
        this.appendEvent(session.workspace_id, "session.returned", session.id, session.actor, {
          mode: "ready",
          prior_rest_sequence: open?.type === "session.rested" ? open.sequence : null,
        }, session.id);
      }
      return this.sessionProjection(this.requireCoordinationSessionRow(session.id));
    });
  }


  /**
   * Read-only check before a host-side end without lease release. It checks
   * the resume token (as resumeSession does, never the generation) and throws
   * the same session_has_active_leases refusal endSession would, while the
   * session still holds a live lease. It writes nothing: no generation bump,
   * no session.resumed event, no cursor-recovery flag.
   */
  preflightSessionEnd(credential: { session_id: string; session_token: string }): void {
    const sessionId = validateId(credential.session_id, "session_id");
    const row = this.authenticateResumeToken(sessionId, credential.session_token);
    // Host end resumes first. Require resolution of every held lease before
    // generation/last_seen changes unless the caller requested release.
    const refusal = this.liveLeaseRefusal(row.workspace_id, row.id, this.timestamp(), true);
    if (refusal) throw refusal;
  }


  acknowledgeSessionCursor(input: {
    session_id: string;
    session_token: string;
    generation: number;
    anchor: EventCursor;
    expected_cursor_version: number;
  }): CoordinationSession {
    const acknowledged = this.db.transaction(() => {
      const row = this.authenticateSession(input);
      const anchor = this.validateEventAnchor(row.workspace_id, input.anchor);
      this.recordSessionLeaseLapses(row, this.timestamp());
      if (anchor.epoch_id !== row.cursor_epoch_id) {
        throw new CollabError("cursor_epoch_mismatch", "The cursor belongs to another journal epoch");
      }
      if (anchor.sequence < row.cursor_sequence) {
        throw new CollabError("cursor_regression", "A session cursor cannot move backwards", {
          current_sequence: row.cursor_sequence,
        });
      }
      if (anchor.sequence === row.cursor_sequence) {
        if (anchor.hash !== row.cursor_hash) {
          throw new CollabError(
            "cursor_fork_detected",
            "The cursor sequence now resolves to a different journal hash",
          );
        }
        // A no-op ack (already at this sequence) still refreshes last_seen_at:
        // ack and reset both count as the session being seen.
        this.db.query(`UPDATE coordination_sessions SET last_seen_at = ? WHERE id = ?`)
          .run(this.timestamp(), row.id);
        return this.sessionProjection(this.requireCoordinationSessionRow(row.id));
      }
      if (row.cursor_version !== input.expected_cursor_version) {
        throw new CollabError("cursor_version_conflict", "The session cursor changed", {
          expected_cursor_version: input.expected_cursor_version,
          current_cursor_version: row.cursor_version,
        });
      }
      const now = this.timestamp();
      const changed = this.db.query(`
        UPDATE coordination_sessions
        SET cursor_epoch_id = ?, cursor_sequence = ?, cursor_hash = ?,
          cursor_version = cursor_version + 1, last_seen_at = ?
        WHERE id = ? AND generation = ? AND cursor_version = ? AND status = 'active'
      `).run(
        anchor.epoch_id,
        anchor.sequence,
        anchor.hash,
        now,
        row.id,
        row.generation,
        row.cursor_version,
      );
      if (changed.changes !== 1) {
        throw new CollabError("cursor_version_conflict", "The session cursor changed");
      }
      return this.sessionProjection(this.requireCoordinationSessionRow(row.id));
    }).immediate();
    this.tightenFileModes();
    return acknowledged;
  }


  resetSessionCursor(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    expected_cursor_version: number;
    target: EventCursor;
    reason: string;
  }): CoordinationSession {
    const reason = cleanText(input.reason, "reason", 2_000);
    this.mutateAsSession(
      input,
      input.idempotency_key,
      "cursor.reset.v2",
      {
        expected_cursor_version: input.expected_cursor_version,
        target: input.target,
        reason,
      },
      (row) => {
      if (row.cursor_version !== input.expected_cursor_version) {
        throw new CollabError("cursor_version_conflict", "The session cursor changed");
      }
      const target = this.validateEventAnchor(row.workspace_id, input.target);
      const now = this.timestamp();
      const resetGeneration = row.reset_generation + 1;
      const id = `cursor_reset_${randomUUID()}`;
      this.db.query(`
        INSERT INTO session_cursor_resets (
          id, session_id, from_epoch_id, from_sequence, from_hash,
          to_epoch_id, to_sequence, to_hash, reason, reset_generation, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        row.id,
        row.cursor_epoch_id,
        row.cursor_sequence,
        row.cursor_hash,
        target.epoch_id,
        target.sequence,
        target.hash,
        reason,
        resetGeneration,
        now,
      );
      const changed = this.db.query(`
        UPDATE coordination_sessions
        SET cursor_epoch_id = ?, cursor_sequence = ?, cursor_hash = ?,
          cursor_version = cursor_version + 1, reset_generation = ?, last_seen_at = ?,
          cursor_recovery_required = 0
        WHERE id = ? AND generation = ? AND cursor_version = ? AND status = 'active'
      `).run(
        target.epoch_id,
        target.sequence,
        target.hash,
        resetGeneration,
        now,
        row.id,
        row.generation,
        row.cursor_version,
      );
      if (changed.changes !== 1) {
        throw new CollabError("cursor_version_conflict", "The session cursor changed");
      }
      this.appendEvent(row.workspace_id, "session.cursor_reset", id, row.actor, {
        from: {
          epoch_id: row.cursor_epoch_id,
          sequence: row.cursor_sequence,
          hash: row.cursor_hash,
        },
        to: target,
        reason,
        reset_generation: resetGeneration,
      }, row.id);
      return this.sessionProjection(this.requireCoordinationSessionRow(row.id));
      },
      { allow_cursor_recovery: true },
    );
    const current = this.authenticateSession(input, {
      allow_cursor_recovery: true,
    });
    if (current.cursor_recovery_required !== 0) {
      throw new CollabError(
        "cursor_reset_receipt_stale",
        "This reset receipt predates the current recovery fence; use a new idempotency key",
        {
          persisted_cursor: {
            epoch_id: current.cursor_epoch_id,
            sequence: current.cursor_sequence,
            hash: current.cursor_hash,
          },
          expected_cursor_version: current.cursor_version,
        },
      );
    }
    return this.sessionProjection(current);
  }


  listWorkspaces(): Array<Pick<Workspace, "id" | "name" | "root_path" | "created_at">> {
    return this.db.query(`SELECT id, name, root_path, created_at FROM workspaces ORDER BY created_at, id`)
      .all() as Array<Pick<Workspace, "id" | "name" | "root_path" | "created_at">>;
  }

}
