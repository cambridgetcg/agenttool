/** Schema DDL, v1→v2→v3 migrations, database validation, lifecycle, clock, and journal verification. */

import { Database } from "bun:sqlite";

import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonicalJson } from "../canonical.js";
import { CollabError } from "../errors.js";
import { journalMerkleRoot, proveJournalConsistency, proveJournalInclusion } from "../merkle.js";

import {
  COLLAB_COORDINATION_PROTOCOL,
  type JournalProofInput,
  type JournalProofResult,
  type JournalVerifyInput,
  type JournalVerifyResult,
  type SessionAway,
  type Workspace,
} from "../protocol.js";

import { type RepositoryProbeOptions } from "../repository.js";

import {
  APPLICATION_ID,
  COORDINATION_SESSION_COLUMNS,
  GENESIS_HASH,
  HARDENED_PREVIEW_SCHEMA_VERSION,
  PRESENCE_SESSION_COLUMNS,
  REPOSITORY_DISCOVERY_MS,
  SCHEMA_VERSION,
  V2_GUARD_TRIGGERS,
  type Clock,
  type CollabStoreOptions,
  type EventRow,
  type PreparedLegacyWorkspace,
  type WorkspaceRow,
} from "./types.js";
import {
  assertDistinctLegacyWorktreeIdentities,
  assertSafeDatabaseFile,
  booleanToSql,
  eventFromRow,
  eventHash,
  pragmaNumber,
  quoteIdentifier,
  retrySqliteBusy,
  safeRepositoryIdentity,
  sha256,
  validateId,
  type ReceiptPlanGuard,
} from "./helpers.js";

export class CollabStoreSchema {
  readonly db: Database;
  protected readonly now: Clock;
  protected readonly filesystemPath?: string;
  protected readonly migrationFailpoint?: (step: string) => void;
  protected readonly revealFailpoint?: (step: "revealing" | "appended", ballotId: string) => void;
  protected readonly repositoryDiscovery: Omit<RepositoryProbeOptions, "deadline" | "now"> & {
    budget_ms: number;
    now: () => number;
  };
  protected eventReader?: Database;
  protected closed = false;
  /** Set only inside withReceiptPlan. */
  protected ambientReceiptPlan: ReceiptPlanGuard | null = null;
  /**
   * time/1 (C8): for each session this process resumed, the last_seen_at it
   * had before the resume touched it, so the session's first read after a
   * host restart still reports the whole gap. In memory only, never journaled;
   * reported once, and forgotten when the session ends.
   */
  protected readonly resumeAwaySince = new Map<string, string>();


  constructor(path: string, options: CollabStoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.migrationFailpoint = options.migration_failpoint;
    this.revealFailpoint = options.reveal_failpoint;
    this.repositoryDiscovery = {
      ...options.repository_discovery,
      budget_ms: options.repository_discovery?.budget_ms ?? REPOSITORY_DISCOVERY_MS,
      now: options.repository_discovery?.now ?? (() => performance.now()),
    };
    const databasePath = path === ":memory:" ? path : resolve(path);
    if (databasePath !== ":memory:") {
      const parent = dirname(databasePath);
      const parentAlreadyExisted = existsSync(parent);
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      // Never change a caller-owned existing directory such as /tmp or a repo.
      // We can tighten the dedicated directory only when this store created it.
      if (!parentAlreadyExisted) chmodSync(parent, 0o700);
      if (existsSync(databasePath)) {
        assertSafeDatabaseFile(databasePath);
      } else {
        try {
          const descriptor = openSync(databasePath, "wx", 0o600);
          closeSync(descriptor);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          assertSafeDatabaseFile(databasePath);
        }
      }
      this.filesystemPath = databasePath;
    }
    this.db = new Database(databasePath, { create: true, strict: true });
    try {
      // Wait for a concurrent opener (WAL recovery, another process's migration)
      // instead of failing the preflight read with "database is locked".
      this.db.exec("PRAGMA busy_timeout = 5000");
      this.preflightDatabase();
      this.initialize();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }


  close(): void {
    this.closed = true;
    this.eventReader?.close();
    this.eventReader = undefined;
    this.db.close();
  }


  protected nonblockingEventReader(): Database {
    if (this.closed) throw new CollabError("store_closed", "The collaboration store is closed");
    // A private in-memory database has no other connection that could lock it.
    // Refuse nested transactions: an observation must never include uncommitted writes.
    if (!this.filesystemPath) {
      if (this.db.inTransaction) {
        throw new CollabError("event_read_busy", "Finish the active transaction before observing events");
      }
      return this.db;
    }
    if (!this.eventReader) {
      const reader = new Database(this.filesystemPath, { readonly: true, strict: true });
      try {
        // Never change the shared mutation connection's busy handler or pragmas.
        // No initialize(), migrations, write retries, or transaction across sleep.
        reader.exec("PRAGMA busy_timeout = 0; PRAGMA query_only = ON");
        this.eventReader = reader;
      } catch (error) {
        reader.close();
        throw error;
      }
    }
    return this.eventReader;
  }


  defaultSessionCredentialPath(sessionId: string): string {
    if (!this.filesystemPath) {
      throw new CollabError(
        "session_file_path_required",
        "An explicit credential file path is required for an in-memory database",
      );
    }
    const id = validateId(sessionId, "session_id");
    return join(dirname(this.filesystemPath), "collab-sessions", `${id}.json`);
  }


  private initialize(): void {
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    const legacyPreparation = this.prepareLegacyMigration();
    const migrate = this.db.transaction(() => {
      const applicationId = pragmaNumber(this.db, "application_id");
      const userVersion = pragmaNumber(this.db, "user_version");
      if (applicationId !== 0 && applicationId !== APPLICATION_ID) {
        throw new CollabError(
          "database_application_mismatch",
          "The SQLite file belongs to another application",
          { expected_application_id: APPLICATION_ID, actual_application_id: applicationId },
        );
      }
      if (userVersion > SCHEMA_VERSION) {
        throw new CollabError(
          "database_version_too_new",
          "The collaboration database was created by a newer package version",
          { supported_schema_version: SCHEMA_VERSION, actual_schema_version: userVersion },
        );
      }

      const tables = this.tableNames();
      if (tables.length === 0) {
        this.createLegacySchema();
        this.migrationFailpoint?.("legacy_schema_created");
      } else {
        this.validateLegacyOrV2Shape(userVersion);
      }

      const versionAfterLock = pragmaNumber(this.db, "user_version");
      if (versionAfterLock < HARDENED_PREVIEW_SCHEMA_VERSION) {
        this.migrateToV2(legacyPreparation);
      } else if (versionAfterLock === HARDENED_PREVIEW_SCHEMA_VERSION) {
        this.migrateHardenedPreviewToV3();
      }
      this.validateV2Shape("coordination_sessions", [
        HARDENED_PREVIEW_SCHEMA_VERSION,
        SCHEMA_VERSION,
      ]);
      this.validateAllJournals();
      // Additive routing metadata: schema-3 clients ignore this table. No old
      // workspace IDs, event bytes, heads or migration receipts are rewritten.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS repository_aliases (
          worktree_id TEXT PRIMARY KEY REFERENCES worktrees(id),
          portable_key TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS repository_aliases_key_idx ON repository_aliases(portable_key);
        CREATE TABLE IF NOT EXISTS repository_discovery (
          worktree_id TEXT PRIMARY KEY REFERENCES worktrees(id),
          fingerprint TEXT NOT NULL,
          outcome TEXT NOT NULL CHECK (outcome IN ('checked', 'unresolvable'))
        );
        CREATE TABLE IF NOT EXISTS session_lease_lapses (
          lease_id TEXT PRIMARY KEY,
          effective_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS proposal_terms (
          report_id TEXT PRIMARY KEY REFERENCES reports(id),
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          rule TEXT NOT NULL,
          criteria TEXT NOT NULL,
          extent TEXT NOT NULL,
          known_conflicts TEXT,
          origin TEXT NOT NULL CHECK (origin IN ('ai', 'person_relayed')),
          topic TEXT,
          closes_at TEXT NOT NULL,
          voices_json TEXT NOT NULL,
          author_voice_id TEXT NOT NULL,
          proposal_sha256 TEXT NOT NULL,
          opened_event_id TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS proposal_terms_workspace_idx
          ON proposal_terms(workspace_id, created_at);
        CREATE TABLE IF NOT EXISTS proposal_person_acts (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL REFERENCES workspaces(id),
          proposal_report_id TEXT NOT NULL REFERENCES proposal_terms(report_id),
          proposal_sha256 TEXT NOT NULL,
          act TEXT NOT NULL CHECK (act IN ('agree', 'reject')),
          party TEXT NOT NULL CHECK (party IN ('person')),
          basis TEXT NOT NULL CHECK (basis IN ('relayed_by_session', 'controlling_terminal', 'user_verified_passkey')),
          reason TEXT,
          -- No foreign key: additive tables never reference the session table,
          -- which the schema-2 preview upgrade renames.
          relayed_by_session_id TEXT,
          ai_snapshot_json TEXT NOT NULL,
          proof_json TEXT,
          created_at TEXT NOT NULL,
          event_sequence INTEGER NOT NULL,
          CHECK (act = 'reject' OR basis <> 'relayed_by_session')
        );
        CREATE INDEX IF NOT EXISTS proposal_person_acts_proposal_idx
          ON proposal_person_acts(proposal_report_id, event_sequence);
        CREATE TABLE IF NOT EXISTS person_passkeys (
          credential_id TEXT PRIMARY KEY,
          public_key_spki TEXT NOT NULL,
          algorithm INTEGER NOT NULL CHECK (algorithm = -7),
          rp_id TEXT NOT NULL,
          origin TEXT NOT NULL,
          label TEXT,
          fingerprint TEXT NOT NULL,
          sign_count INTEGER NOT NULL DEFAULT 0,
          enrolled_at TEXT NOT NULL,
          revoked_at TEXT
        );
        CREATE TABLE IF NOT EXISTS person_addressed_reports (
          report_id TEXT PRIMARY KEY REFERENCES reports(id),
          workspace_id TEXT NOT NULL REFERENCES workspaces(id)
        );
        CREATE TABLE IF NOT EXISTS session_parent_attestations (
          session_id TEXT PRIMARY KEY,
          parent_session_id TEXT NOT NULL,
          basis TEXT NOT NULL CHECK (basis IN ('same_mcp_process')),
          attested_at TEXT NOT NULL
        );
        -- Collab Notes view state (spec 8.1): what the notes surface last showed
        -- each session. Never journaled and never cited, so it can be lost or
        -- rebuilt without harm; no foreign keys, so older builds never see it.
        CREATE TABLE IF NOT EXISTS note_marks (
          workspace_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          shown_through_sequence INTEGER NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (workspace_id, session_id)
        );
        CREATE TABLE IF NOT EXISTS note_shown (
          workspace_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          item_id TEXT NOT NULL,
          shown_at TEXT NOT NULL,
          PRIMARY KEY (workspace_id, session_id, item_id)
        );
        -- Which ballots may still need a reveal, so housekeeping finds due
        -- ones without scanning events. state is open or closed.
        CREATE TABLE IF NOT EXISTS note_ballots (
          workspace_id TEXT NOT NULL,
          ballot_id TEXT NOT NULL,
          closes_at TEXT NOT NULL,
          state TEXT NOT NULL,
          PRIMARY KEY (workspace_id, ballot_id)
        );
        CREATE INDEX IF NOT EXISTS note_ballots_state_idx ON note_ballots(workspace_id, state, closes_at);
        -- consent/v2 set-asides: one row per proposal.challenge_set_aside
        -- event, rebuilt from those events on every open, so losing it loses
        -- nothing the journal records. No foreign keys; older builds ignore it.
        CREATE TABLE IF NOT EXISTS proposal_set_asides (
          id TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          proposal_report_id TEXT NOT NULL,
          challenge_report_id TEXT NOT NULL,
          set_aside_json TEXT NOT NULL,
          created_at TEXT NOT NULL,
          event_sequence INTEGER NOT NULL,
          UNIQUE (workspace_id, challenge_report_id)
        );
        CREATE INDEX IF NOT EXISTS proposal_set_asides_proposal_idx
          ON proposal_set_asides(workspace_id, proposal_report_id, event_sequence);
      `);
      // note_ballots is view state rebuilt from the journal: a lost or
      // dropped row comes back from its ballot.opened event, and a ballot
      // whose ballot.closed is in the journal reads closed.
      this.db.exec(`
        INSERT OR IGNORE INTO note_ballots (workspace_id, ballot_id, closes_at, state)
        SELECT workspace_id, entity_id, json_extract(payload_json, '$.closes_at'), 'open' FROM events
        WHERE type = 'ballot.opened' AND json_type(payload_json, '$.closes_at') = 'text';
        UPDATE note_ballots SET state = 'closed' WHERE state <> 'closed' AND EXISTS (
          SELECT 1 FROM events e WHERE e.workspace_id = note_ballots.workspace_id
            AND e.type = 'ballot.closed' AND e.entity_id = note_ballots.ballot_id
        );
        INSERT OR IGNORE INTO proposal_set_asides (
          id, workspace_id, proposal_report_id, challenge_report_id, set_aside_json, created_at, event_sequence
        )
        SELECT json_extract(payload_json, '$.set_aside.id'), workspace_id, entity_id,
          json_extract(payload_json, '$.set_aside.challenge_report_id'), json_extract(payload_json, '$.set_aside'),
          occurred_at, sequence
        FROM events
        WHERE type = 'proposal.challenge_set_aside'
          AND json_type(payload_json, '$.set_aside.id') = 'text'
          AND json_type(payload_json, '$.set_aside.challenge_report_id') = 'text'
        ORDER BY workspace_id, sequence;
      `);
      // The unreleased S1 preview kept relayed rejections in its own table.
      // Their acts would otherwise read as absent, so such a journal is refused.
      if (
        this.tableNames().includes("proposal_rejections")
        && this.db.query(`SELECT 1 FROM proposal_rejections LIMIT 1`).get()
      ) {
        throw new CollabError(
          "preview_journal_unsupported",
          "This journal holds rejections from the unreleased consent preview; use a fresh journal",
        );
      }
      this.db.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
    retrySqliteBusy(() => migrate.immediate());
    if (this.db.filename !== ":memory:") {
      retrySqliteBusy(() => this.db.exec("PRAGMA journal_mode = WAL"));
    }
    this.tightenFileModes();
  }


  private preflightDatabase(): void {
    const applicationId = pragmaNumber(this.db, "application_id");
    const userVersion = pragmaNumber(this.db, "user_version");
    if (applicationId !== 0 && applicationId !== APPLICATION_ID) {
      throw new CollabError(
        "database_application_mismatch",
        "The SQLite file belongs to another application",
        { expected_application_id: APPLICATION_ID, actual_application_id: applicationId },
      );
    }
    if (userVersion > SCHEMA_VERSION) {
      throw new CollabError(
        "database_version_too_new",
        "The collaboration database was created by a newer package version",
        { supported_schema_version: SCHEMA_VERSION, actual_schema_version: userVersion },
      );
    }
    if (this.tableNames().length > 0) {
      this.validateLegacyOrV2Shape(userVersion);
      if (userVersion >= HARDENED_PREVIEW_SCHEMA_VERSION) {
        // One read snapshot: a head and its events read in separate statements
        // could straddle another process's commit and look like a broken chain.
        this.db.transaction(() => this.validateAllJournals()).deferred();
      }
    }
  }


  private prepareLegacyMigration(): PreparedLegacyWorkspace[] {
    if (
      this.tableNames().length === 0
      || pragmaNumber(this.db, "user_version") >= HARDENED_PREVIEW_SCHEMA_VERSION
    ) return [];
    const workspaces = this.db.query(`
      SELECT id, root_path FROM workspaces ORDER BY id
    `).all() as Array<{ id: string; root_path: string }>;
    const prepared = workspaces.map((workspace) => ({
      ...workspace,
      identity: safeRepositoryIdentity(workspace.root_path),
    }));
    assertDistinctLegacyWorktreeIdentities(prepared);
    return prepared;
  }


  private createLegacySchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        epoch_id TEXT NOT NULL,
        root_path TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        event_head_sequence INTEGER NOT NULL DEFAULT 0,
        event_head_hash TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT NOT NULL,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        title TEXT NOT NULL,
        description TEXT,
        status TEXT NOT NULL CHECK(status IN ('open', 'claimed', 'blocked', 'completed')),
        dependencies_json TEXT NOT NULL,
        path_scopes_json TEXT NOT NULL,
        assignee TEXT,
        lease_id TEXT,
        lease_expires_at TEXT,
        blocker TEXT,
        latest_progress TEXT,
        version INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        PRIMARY KEY (workspace_id, id)
      );
      CREATE INDEX IF NOT EXISTS tasks_workspace_status_idx
        ON tasks(workspace_id, status, lease_expires_at);
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('file', 'commit', 'test', 'data', 'url', 'other')),
        uri TEXT NOT NULL,
        sha256 TEXT,
        media_type TEXT,
        label TEXT,
        attached_by TEXT NOT NULL,
        attached_at TEXT NOT NULL,
        FOREIGN KEY (workspace_id, task_id) REFERENCES tasks(workspace_id, id)
      );
      CREATE INDEX IF NOT EXISTS artifacts_task_idx ON artifacts(workspace_id, task_id, attached_at);
      CREATE TABLE IF NOT EXISTS decisions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        topic TEXT NOT NULL,
        decision TEXT NOT NULL,
        rationale TEXT,
        recorded_by TEXT NOT NULL,
        recorded_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS decisions_workspace_idx ON decisions(workspace_id, recorded_at);
      CREATE TABLE IF NOT EXISTS handoffs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        from_actor TEXT NOT NULL,
        to_actor TEXT NOT NULL,
        summary TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'accepted', 'declined', 'expired')),
        offered_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        resolved_at TEXT,
        FOREIGN KEY (workspace_id, task_id) REFERENCES tasks(workspace_id, id)
      );
      CREATE INDEX IF NOT EXISTS handoffs_target_idx
        ON handoffs(workspace_id, to_actor, status, expires_at);
      CREATE TABLE IF NOT EXISTS events (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        epoch_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        id TEXT NOT NULL UNIQUE,
        protocol TEXT NOT NULL,
        type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        actor TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        prev_hash TEXT NOT NULL,
        hash TEXT NOT NULL,
        PRIMARY KEY (workspace_id, sequence)
      );
      CREATE TABLE IF NOT EXISTS mutations (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        actor TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        operation TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, actor, idempotency_key)
      );
    `);
  }


  private migrateToV2(preparedWorkspaces: PreparedLegacyWorkspace[]): void {
    if (this.hasColumn("workspaces", "repository_key")) {
      throw new CollabError(
        "database_partial_migration",
        "The collaboration database has v0.2 columns without a committed schema version",
      );
    }

    const journalHeads = this.db.query(`
      SELECT id, epoch_id, event_head_sequence, event_head_hash
      FROM workspaces ORDER BY id
    `).all() as Array<{
      id: string;
      epoch_id: string;
      event_head_sequence: number;
      event_head_hash: string;
    }>;
    const currentWorkspaces = this.db.query(`
      SELECT id, root_path FROM workspaces ORDER BY id
    `).all() as Array<{ id: string; root_path: string }>;
    if (
      canonicalJson(currentWorkspaces)
      !== canonicalJson(
        preparedWorkspaces.map(({ id, root_path }) => ({ id, root_path })),
      )
    ) {
      throw new CollabError(
        "migration_source_changed",
        "Legacy workspace roots changed while migration identities were prepared; retry startup",
      );
    }
    const identities = new Map(
      preparedWorkspaces.map((workspace) => [workspace.id, workspace.identity]),
    );

    this.db.exec(`
      ALTER TABLE workspaces
        ADD COLUMN repository_key TEXT NOT NULL DEFAULT '';

      ALTER TABLE tasks
        ADD COLUMN coordination_mode TEXT NOT NULL DEFAULT 'legacy_v1'
        CHECK(coordination_mode IN ('legacy_v1', 'session_v2'));
      ALTER TABLE tasks
        ADD COLUMN work_mode TEXT NOT NULL DEFAULT 'coordination'
        CHECK(work_mode IN ('coordination', 'read_only', 'edit'));
      ALTER TABLE tasks
        ADD COLUMN completion_policy TEXT NOT NULL DEFAULT 'reported'
        CHECK(completion_policy IN ('reported', 'accepted'));
      ALTER TABLE tasks
        ADD COLUMN review_status TEXT NOT NULL DEFAULT 'legacy_unreviewed'
        CHECK(review_status IN ('legacy_unreviewed', 'not_required', 'pending', 'accepted', 'changes_requested'));
      ALTER TABLE tasks ADD COLUMN review_generation INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE tasks ADD COLUMN expected_base_sha TEXT;
      ALTER TABLE tasks ADD COLUMN base_checkpoint_json TEXT;
      ALTER TABLE tasks ADD COLUMN result_checkpoint_json TEXT;
      ALTER TABLE tasks ADD COLUMN completion_report_id TEXT;
      ALTER TABLE tasks ADD COLUMN assignee_session_id TEXT;
      ALTER TABLE tasks ADD COLUMN claim_worktree_id TEXT;
      ALTER TABLE tasks ADD COLUMN reported_by TEXT;
      ALTER TABLE tasks ADD COLUMN reported_by_session_id TEXT;
      ALTER TABLE tasks ADD COLUMN reported_at TEXT;
      ALTER TABLE tasks ADD COLUMN accepted_by TEXT;
      ALTER TABLE tasks ADD COLUMN accepted_by_session_id TEXT;
      ALTER TABLE tasks ADD COLUMN accepted_at TEXT;

      ALTER TABLE artifacts ADD COLUMN attached_by_session_id TEXT;
      ALTER TABLE handoffs ADD COLUMN from_session_id TEXT;
      ALTER TABLE handoffs ADD COLUMN to_session_id TEXT;
      ALTER TABLE events ADD COLUMN session_id TEXT;

      CREATE TABLE repositories (
        key TEXT PRIMARY KEY,
        created_at TEXT NOT NULL
      );
      CREATE TABLE worktrees (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        repository_key TEXT NOT NULL REFERENCES repositories(key),
        root_path TEXT NOT NULL UNIQUE,
        git_common_dir_hash TEXT,
        fingerprint TEXT NOT NULL,
        branch TEXT,
        head_sha TEXT,
        dirty INTEGER,
        registered_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
      CREATE INDEX worktrees_repository_idx
        ON worktrees(repository_key, workspace_id);

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        epoch_id TEXT NOT NULL,
        client_instance_id TEXT NOT NULL,
        actor_label TEXT NOT NULL,
        actor_key TEXT NOT NULL UNIQUE,
        runtime_kind TEXT NOT NULL,
        provider_label TEXT,
        model_label TEXT,
        declared_capabilities_json TEXT NOT NULL,
        version INTEGER NOT NULL,
        joined_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        presence_expires_at TEXT NOT NULL,
        left_at TEXT,
        UNIQUE (workspace_id, client_instance_id)
      );
      CREATE INDEX IF NOT EXISTS sessions_workspace_presence_idx
        ON sessions(workspace_id, left_at, presence_expires_at);

      CREATE TABLE coordination_sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        worktree_id TEXT NOT NULL REFERENCES worktrees(id),
        actor TEXT NOT NULL,
        role TEXT,
        parent_session_id TEXT REFERENCES coordination_sessions(id),
        status TEXT NOT NULL CHECK(status IN ('active', 'ended')),
        generation INTEGER NOT NULL,
        token_hash TEXT NOT NULL,
        joined_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        ended_at TEXT,
        cursor_epoch_id TEXT NOT NULL,
        cursor_sequence INTEGER NOT NULL,
        cursor_hash TEXT NOT NULL,
        cursor_version INTEGER NOT NULL DEFAULT 0,
        reset_generation INTEGER NOT NULL DEFAULT 0,
        cursor_recovery_required INTEGER NOT NULL DEFAULT 0
          CHECK(cursor_recovery_required IN (0, 1))
      );
      CREATE INDEX coordination_sessions_workspace_status_idx
        ON coordination_sessions(workspace_id, status, last_seen_at);

      CREATE TABLE reports (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        task_id TEXT,
        from_session_id TEXT REFERENCES coordination_sessions(id),
        from_actor TEXT NOT NULL,
        to_session_id TEXT REFERENCES coordination_sessions(id),
        kind TEXT NOT NULL CHECK(kind IN ('observation', 'inference', 'proposal', 'decision')),
        body TEXT NOT NULL,
        evidence_refs_json TEXT NOT NULL,
        confidence TEXT NOT NULL CHECK(confidence IN ('high', 'medium', 'low', 'unknown')),
        confidence_basis TEXT,
        limits TEXT,
        relation TEXT NOT NULL CHECK(relation IN ('informs', 'supports', 'challenges', 'corrects', 'withdraws', 'supersedes', 'resolves')),
        target_report_id TEXT REFERENCES reports(id),
        authority_scope TEXT,
        authority_basis TEXT,
        created_at TEXT NOT NULL,
        event_sequence INTEGER NOT NULL,
        FOREIGN KEY (workspace_id, task_id) REFERENCES tasks(workspace_id, id)
      );
      CREATE INDEX reports_workspace_event_idx
        ON reports(workspace_id, event_sequence);
      CREATE INDEX reports_target_idx ON reports(target_report_id);

      CREATE TABLE task_reviews (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        review_generation INTEGER NOT NULL,
        outcome TEXT NOT NULL CHECK(outcome IN ('accepted', 'changes_requested')),
        summary TEXT NOT NULL,
        reviewer_actor TEXT NOT NULL,
        reviewer_session_id TEXT NOT NULL REFERENCES coordination_sessions(id),
        created_at TEXT NOT NULL,
        event_sequence INTEGER NOT NULL,
        UNIQUE(workspace_id, task_id, review_generation),
        FOREIGN KEY (workspace_id, task_id) REFERENCES tasks(workspace_id, id)
      );

      CREATE TABLE task_recoveries (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        prior_lease_id TEXT NOT NULL,
        prior_session_id TEXT,
        recovered_by_session_id TEXT NOT NULL REFERENCES coordination_sessions(id),
        action TEXT NOT NULL CHECK(action IN ('takeover', 'release', 'block')),
        note TEXT NOT NULL,
        prior_checkpoint_json TEXT,
        new_lease_id TEXT,
        recovered_at TEXT NOT NULL,
        event_sequence INTEGER NOT NULL,
        UNIQUE(workspace_id, task_id, prior_lease_id),
        FOREIGN KEY (workspace_id, task_id) REFERENCES tasks(workspace_id, id)
      );

      CREATE TABLE session_cursor_resets (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES coordination_sessions(id),
        from_epoch_id TEXT NOT NULL,
        from_sequence INTEGER NOT NULL,
        from_hash TEXT NOT NULL,
        to_epoch_id TEXT NOT NULL,
        to_sequence INTEGER NOT NULL,
        to_hash TEXT NOT NULL,
        reason TEXT NOT NULL,
        reset_generation INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE v2_write_guard (
        nonce TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL CHECK(enabled = 1)
      );

      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        protocol TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );
    `);
    this.migrationFailpoint?.("v2_tables_created");

    const now = this.timestamp();
    const workspaces = this.db.query(`
      SELECT id, root_path FROM workspaces ORDER BY created_at, id
    `).all() as Array<{ id: string; root_path: string }>;
    for (const workspace of workspaces) {
      const identity = identities.get(workspace.id);
      if (!identity) {
        throw new CollabError(
          "migration_identity_missing",
          "A prepared legacy repository identity is missing",
          { workspace_id: workspace.id },
        );
      }
      this.db.query(`INSERT OR IGNORE INTO repositories (key, created_at) VALUES (?, ?)`)
        .run(identity.repository_key, now);
      this.db.query(`UPDATE workspaces SET repository_key = ? WHERE id = ?`)
        .run(identity.repository_key, workspace.id);
      this.db.query(`
        INSERT INTO worktrees (
          id, workspace_id, repository_key, root_path, git_common_dir_hash, fingerprint,
          branch, head_sha, dirty, registered_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        identity.checkpoint.worktree_id,
        workspace.id,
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
    }
    this.migrationFailpoint?.("v1_rows_backfilled");

    this.db.exec(`
      CREATE INDEX workspaces_repository_idx ON workspaces(repository_key);

      CREATE TRIGGER tasks_v2_insert_guard
      BEFORE INSERT ON tasks
      WHEN NEW.coordination_mode = 'session_v2'
        AND NOT EXISTS (SELECT 1 FROM v2_write_guard WHERE enabled = 1)
      BEGIN
        SELECT RAISE(ABORT, 'agenttool_collab_v2_write_requires_v2_client');
      END;

      CREATE TRIGGER tasks_v2_update_guard
      BEFORE UPDATE ON tasks
      WHEN (OLD.coordination_mode = 'session_v2' OR NEW.coordination_mode = 'session_v2')
        AND NOT EXISTS (SELECT 1 FROM v2_write_guard WHERE enabled = 1)
      BEGIN
        SELECT RAISE(ABORT, 'agenttool_collab_v2_write_requires_v2_client');
      END;

      CREATE TRIGGER tasks_v2_delete_guard
      BEFORE DELETE ON tasks
      WHEN OLD.coordination_mode = 'session_v2'
        AND NOT EXISTS (SELECT 1 FROM v2_write_guard WHERE enabled = 1)
      BEGIN
        SELECT RAISE(ABORT, 'agenttool_collab_v2_write_requires_v2_client');
      END;

      CREATE TRIGGER artifacts_v2_insert_guard
      BEFORE INSERT ON artifacts
      WHEN EXISTS (
        SELECT 1 FROM tasks
        WHERE workspace_id = NEW.workspace_id AND id = NEW.task_id
          AND coordination_mode = 'session_v2'
      )
        AND NOT EXISTS (SELECT 1 FROM v2_write_guard WHERE enabled = 1)
      BEGIN
        SELECT RAISE(ABORT, 'agenttool_collab_v2_write_requires_v2_client');
      END;

      CREATE TRIGGER handoffs_v2_insert_guard
      BEFORE INSERT ON handoffs
      WHEN EXISTS (
        SELECT 1 FROM tasks
        WHERE workspace_id = NEW.workspace_id AND id = NEW.task_id
          AND coordination_mode = 'session_v2'
      )
        AND NOT EXISTS (SELECT 1 FROM v2_write_guard WHERE enabled = 1)
      BEGIN
        SELECT RAISE(ABORT, 'agenttool_collab_v2_write_requires_v2_client');
      END;
    `);
    this.migrationFailpoint?.("v2_guards_created");

    const headsAfter = this.db.query(`
      SELECT id, epoch_id, event_head_sequence, event_head_hash
      FROM workspaces ORDER BY id
    `).all() as typeof journalHeads;
    if (canonicalJson(headsAfter) !== canonicalJson(journalHeads)) {
      throw new CollabError(
        "migration_journal_changed",
        "Migration attempted to change a pre-existing journal head",
      );
    }
    const foreignKeyFailures = this.db.query(`PRAGMA foreign_key_check`).all();
    if (foreignKeyFailures.length > 0) {
      throw new CollabError(
        "migration_foreign_key_failure",
        "Migration would leave invalid foreign-key references",
        { failures: foreignKeyFailures.length },
      );
    }
    const integrity = this.db.query(`PRAGMA integrity_check`).get() as { integrity_check: string };
    if (integrity.integrity_check !== "ok") {
      throw new CollabError(
        "migration_integrity_failure",
        "SQLite integrity verification failed during migration",
      );
    }
    const insertMigration = this.db.query(`
      INSERT INTO schema_migrations (version, protocol, applied_at)
      VALUES (?, ?, ?)
    `);
    insertMigration.run(
      HARDENED_PREVIEW_SCHEMA_VERSION,
      COLLAB_COORDINATION_PROTOCOL,
      now,
    );
    insertMigration.run(SCHEMA_VERSION, COLLAB_COORDINATION_PROTOCOL, now);
    this.migrationFailpoint?.("v2_verified");
  }


  private migrateHardenedPreviewToV3(): void {
    this.validateV2Shape("sessions", [HARDENED_PREVIEW_SCHEMA_VERSION]);
    const journalHeads = this.db.query(`
      SELECT id, epoch_id, event_head_sequence, event_head_hash
      FROM workspaces ORDER BY id
    `).all();
    const sessionRows = this.db.query(`
      SELECT * FROM sessions ORDER BY id
    `).all();

    this.db.exec(`
      ALTER TABLE sessions RENAME TO coordination_sessions;
      DROP INDEX sessions_workspace_status_idx;
      CREATE INDEX coordination_sessions_workspace_status_idx
        ON coordination_sessions(workspace_id, status, last_seen_at);

      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        epoch_id TEXT NOT NULL,
        client_instance_id TEXT NOT NULL,
        actor_label TEXT NOT NULL,
        actor_key TEXT NOT NULL UNIQUE,
        runtime_kind TEXT NOT NULL,
        provider_label TEXT,
        model_label TEXT,
        declared_capabilities_json TEXT NOT NULL,
        version INTEGER NOT NULL,
        joined_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        presence_expires_at TEXT NOT NULL,
        left_at TEXT,
        UNIQUE (workspace_id, client_instance_id)
      );
      CREATE INDEX sessions_workspace_presence_idx
        ON sessions(workspace_id, left_at, presence_expires_at);
    `);
    this.migrationFailpoint?.("v3_session_planes_created");

    const migratedRows = this.db.query(`
      SELECT * FROM coordination_sessions ORDER BY id
    `).all();
    if (canonicalJson(migratedRows) !== canonicalJson(sessionRows)) {
      throw new CollabError(
        "migration_session_rows_changed",
        "Credential-bound preview session rows changed during the v0.3 table rename",
      );
    }
    const headsAfter = this.db.query(`
      SELECT id, epoch_id, event_head_sequence, event_head_hash
      FROM workspaces ORDER BY id
    `).all();
    if (canonicalJson(headsAfter) !== canonicalJson(journalHeads)) {
      throw new CollabError(
        "migration_journal_changed",
        "Migration attempted to change a pre-existing journal head",
      );
    }
    this.db.query(`
      INSERT INTO schema_migrations (version, protocol, applied_at)
      VALUES (?, ?, ?)
    `).run(SCHEMA_VERSION, COLLAB_COORDINATION_PROTOCOL, this.timestamp());
    if (this.db.query("PRAGMA foreign_key_check").all().length > 0) {
      throw new CollabError(
        "migration_foreign_key_failure",
        "Migration would leave invalid foreign-key references",
      );
    }
    const integrity = this.db.query("PRAGMA integrity_check").get() as {
      integrity_check: string;
    };
    if (integrity.integrity_check !== "ok") {
      throw new CollabError(
        "migration_integrity_failure",
        "SQLite integrity verification failed during migration",
      );
    }
    this.migrationFailpoint?.("v3_verified");
  }


  private tableNames(): string[] {
    const rows = this.db.query(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
      ORDER BY name
    `).all() as Array<{ name: string }>;
    return rows.map((row) => row.name);
  }


  private hasColumn(table: string, column: string): boolean {
    return this.tableColumns(table).includes(column);
  }


  private tableColumns(table: string): string[] {
    const rows = this.db.query(`PRAGMA table_info(${quoteIdentifier(table)})`).all() as Array<{
      name: string;
    }>;
    return rows.map((row) => row.name);
  }


  private hasExactColumns(table: string, columns: readonly string[]): boolean {
    return canonicalJson(this.tableColumns(table)) === canonicalJson(columns);
  }


  private validateLegacyOrV2Shape(userVersion: number): void {
    const required: Record<string, string[]> = {
      workspaces: [
        "id", "epoch_id", "root_path", "name", "created_at",
        "event_head_sequence", "event_head_hash",
      ],
      tasks: [
        "id", "workspace_id", "title", "description", "status",
        "dependencies_json", "path_scopes_json", "assignee", "lease_id",
        "lease_expires_at", "blocker", "latest_progress", "version",
        "created_at", "updated_at", "completed_at",
      ],
      artifacts: [
        "id", "workspace_id", "task_id", "kind", "uri", "sha256",
        "media_type", "label", "attached_by", "attached_at",
      ],
      decisions: [
        "id", "workspace_id", "topic", "decision", "rationale",
        "recorded_by", "recorded_at",
      ],
      handoffs: [
        "id", "workspace_id", "task_id", "from_actor", "to_actor",
        "summary", "status", "offered_at", "expires_at", "resolved_at",
      ],
      events: [
        "workspace_id", "epoch_id", "sequence", "id", "protocol", "type",
        "entity_id", "actor", "occurred_at", "payload_json", "prev_hash", "hash",
      ],
      mutations: [
        "workspace_id", "actor", "idempotency_key", "operation",
        "request_hash", "response_json", "created_at",
      ],
    };
    this.requireColumns(required, "The SQLite file is not a complete agenttool collaboration database");

    const names = new Set(this.tableNames());
    const hasV2Marker =
      names.has("coordination_sessions")
      || names.has("schema_migrations")
      || this.hasColumn("workspaces", "repository_key")
      || this.hasColumn("tasks", "coordination_mode")
      || this.hasColumn("events", "session_id");
    if (userVersion < HARDENED_PREVIEW_SCHEMA_VERSION) {
      if (
        hasV2Marker
        || pragmaNumber(this.db, "application_id") !== 0
        || (
          names.has("sessions")
          && !this.hasExactColumns("sessions", PRESENCE_SESSION_COLUMNS)
        )
      ) {
        throw new CollabError(
          "database_partial_migration",
          "The collaboration database has unrecognized hardened objects without a committed schema version",
        );
      }
      return;
    }
    if (userVersion === HARDENED_PREVIEW_SCHEMA_VERSION) {
      if (names.has("coordination_sessions")) {
        throw new CollabError(
          "database_partial_migration",
          "The hardened preview database has an unexpected coordination-session table name",
        );
      }
      this.validateV2Shape("sessions", [HARDENED_PREVIEW_SCHEMA_VERSION]);
      return;
    }
    if (userVersion === SCHEMA_VERSION) {
      this.validateV2Shape("coordination_sessions", [
        HARDENED_PREVIEW_SCHEMA_VERSION,
        SCHEMA_VERSION,
      ]);
    }
  }


  private validateV2Shape(
    sessionTable: "sessions" | "coordination_sessions",
    expectedMigrationVersions: number[],
  ): void {
    const required: Record<string, string[]> = {
      workspaces: ["repository_key"],
      tasks: [
        "coordination_mode", "work_mode", "completion_policy", "review_status",
        "review_generation", "expected_base_sha", "base_checkpoint_json",
        "result_checkpoint_json", "completion_report_id", "assignee_session_id",
        "claim_worktree_id", "reported_by", "reported_by_session_id",
        "reported_at", "accepted_by", "accepted_by_session_id", "accepted_at",
      ],
      artifacts: ["attached_by_session_id"],
      handoffs: ["from_session_id", "to_session_id"],
      events: ["session_id"],
      repositories: ["key", "created_at"],
      worktrees: [
        "id", "workspace_id", "repository_key", "root_path",
        "git_common_dir_hash", "fingerprint", "branch", "head_sha", "dirty",
        "registered_at", "last_seen_at",
      ],
      [sessionTable]: [...COORDINATION_SESSION_COLUMNS],
      reports: [
        "id", "workspace_id", "task_id", "from_session_id", "from_actor",
        "to_session_id", "kind", "body", "evidence_refs_json", "confidence",
        "confidence_basis", "limits", "relation", "target_report_id",
        "authority_scope", "authority_basis", "created_at", "event_sequence",
      ],
      task_reviews: [
        "id", "workspace_id", "task_id", "review_generation", "outcome",
        "summary", "reviewer_actor", "reviewer_session_id", "created_at",
        "event_sequence",
      ],
      task_recoveries: [
        "id", "workspace_id", "task_id", "prior_lease_id", "prior_session_id",
        "recovered_by_session_id", "action", "note", "prior_checkpoint_json",
        "new_lease_id", "recovered_at", "event_sequence",
      ],
      session_cursor_resets: [
        "id", "session_id", "from_epoch_id", "from_sequence", "from_hash",
        "to_epoch_id", "to_sequence", "to_hash", "reason",
        "reset_generation", "created_at",
      ],
      v2_write_guard: ["nonce", "enabled"],
      schema_migrations: ["version", "protocol", "applied_at"],
    };
    this.requireColumns(required, "The hardened collaboration schema is incomplete");
    if (!this.hasExactColumns(sessionTable, COORDINATION_SESSION_COLUMNS)) {
      throw new CollabError(
        "database_schema_mismatch",
        "The credential-bound coordination session table has an unexpected shape",
      );
    }
    if (
      sessionTable === "coordination_sessions"
      && !this.hasExactColumns("sessions", PRESENCE_SESSION_COLUMNS)
    ) {
      throw new CollabError(
        "database_schema_mismatch",
        "The self-declared presence session table has an unexpected shape",
      );
    }

    const triggers = this.db.query(`
      SELECT name, sql FROM sqlite_master
      WHERE type = 'trigger' AND name IN (${V2_GUARD_TRIGGERS.map(() => "?").join(", ")})
    `).all(...V2_GUARD_TRIGGERS) as Array<{ name: string; sql: string | null }>;
    const byName = new Map(triggers.map((trigger) => [trigger.name, trigger.sql ?? ""]));
    for (const trigger of V2_GUARD_TRIGGERS) {
      const sql = byName.get(trigger);
      if (
        !sql
        || !sql.includes("v2_write_guard")
        || !sql.includes("agenttool_collab_v2_write_requires_v2_client")
      ) {
        throw new CollabError(
          "database_schema_mismatch",
          "A required v0.2 write guard is missing or malformed",
          { trigger },
        );
      }
    }
    const migrationRows = this.db.query(`
      SELECT version, protocol FROM schema_migrations ORDER BY version
    `).all() as Array<{ version: number; protocol: string }>;
    if (
      canonicalJson(migrationRows.map((row) => row.version))
        !== canonicalJson(expectedMigrationVersions)
      || migrationRows.some(
        (row) => row.protocol !== COLLAB_COORDINATION_PROTOCOL,
      )
    ) {
      throw new CollabError(
        "database_migration_receipt_invalid",
        "The collaboration schema migration ledger is missing or inconsistent",
      );
    }
    const staleGuards = this.db.query(`SELECT COUNT(*) AS count FROM v2_write_guard`)
      .get() as { count: number };
    if (staleGuards.count !== 0) {
      throw new CollabError(
        "database_write_guard_invalid",
        "The v0.2 write guard contains unexpected persistent state",
      );
    }
    if (this.db.query(`PRAGMA foreign_key_check`).all().length > 0) {
      throw new CollabError(
        "database_foreign_key_failure",
        "The collaboration database contains invalid foreign-key references",
      );
    }
  }


  private requireColumns(
    required: Record<string, string[]>,
    message: string,
  ): void {
    const names = new Set(this.tableNames());
    for (const [table, columns] of Object.entries(required)) {
      if (!names.has(table)) {
        throw new CollabError("database_schema_mismatch", message, {
          missing_table: table,
        });
      }
      for (const column of columns) {
        if (!this.hasColumn(table, column)) {
          throw new CollabError("database_schema_mismatch", message, {
            table,
            missing_column: column,
          });
        }
      }
    }
  }


  private validateAllJournals(): void {
    const workspaces = this.db.query(`SELECT id FROM workspaces ORDER BY id`)
      .all() as Array<{ id: string }>;
    for (const workspace of workspaces) {
      if (!this.verifyJournalRows(workspace.id)) {
        throw new CollabError(
          "database_journal_invalid",
          "A workspace event journal failed hash-chain verification",
          { workspace_id: workspace.id },
        );
      }
    }
  }


  protected tightenFileModes(): void {
    if (!this.filesystemPath) return;
    for (const path of [this.filesystemPath, `${this.filesystemPath}-wal`, `${this.filesystemPath}-shm`]) {
      if (!existsSync(path)) continue;
      const stat = lstatSync(path);
      if (
        !stat.isFile()
        || stat.isSymbolicLink()
        || (typeof process.getuid === "function" && stat.uid !== process.getuid())
      ) {
        throw new CollabError(
          "database_sidecar_unsafe",
          "A collaboration database or sidecar path is not a regular file owned by this user",
          { operation: "tighten_database_file_mode" },
        );
      }
      chmodSync(path, 0o600);
    }
  }


  getWorkspace(workspaceId: string, db = this.db): Workspace | null {
    const row = db.query(`
      SELECT id, epoch_id, root_path, repository_key, name, created_at,
        event_head_sequence, event_head_hash
      FROM workspaces WHERE id = ?
    `).get(workspaceId) as WorkspaceRow | null;
    return row ? { ...row } : null;
  }


  verifyJournal(workspaceId: string): boolean {
    const audit = this.db.transaction(() => {
      this.requireWorkspace(workspaceId);
      return this.verifyJournalRows(workspaceId);
    });
    return audit.deferred();
  }


  verifyJournalDetails(workspaceId: string, expected: JournalVerifyInput = {}): JournalVerifyResult {
    if (expected.expected_root !== undefined && !/^[0-9a-f]{64}$/.test(expected.expected_root)) {
      throw new CollabError("invalid_expected_root", "expected_root must be 64 lowercase hexadecimal characters");
    }
    if (
      expected.expected_tree_size !== undefined
      && (!Number.isSafeInteger(expected.expected_tree_size) || expected.expected_tree_size < 0)
    ) {
      throw new CollabError("invalid_expected_tree_size", "expected_tree_size must be a non-negative safe integer");
    }
    const audit = this.db.transaction((): JournalVerifyResult => {
      const workspace = this.requireWorkspace(workspaceId);
      const rows = this.db.query(`
        SELECT protocol, workspace_id, epoch_id, sequence, id, type, entity_id, actor,
          session_id, occurred_at, payload_json, prev_hash, hash
        FROM events WHERE workspace_id = ? ORDER BY sequence
      `).all(workspaceId) as EventRow[];
      let expectedSequence = 1;
      let previous = GENESIS_HASH;
      let chainValid = true;
      const eventHashes: string[] = [];
      try {
        for (const row of rows) {
          const event = eventFromRow(row);
          if (
            event.epoch_id !== workspace.epoch_id
            || event.sequence !== expectedSequence
            || event.prev_hash !== previous
            || event.hash !== eventHash(event)
          ) {
            chainValid = false;
            break;
          }
          eventHashes.push(event.hash);
          previous = event.hash;
          expectedSequence += 1;
        }
      } catch {
        chainValid = false;
      }
      if (chainValid && (workspace.event_head_sequence !== rows.length || workspace.event_head_hash !== previous)) {
        chainValid = false;
      }
      const merkleRoot = chainValid ? journalMerkleRoot(workspace.epoch_id, eventHashes) : null;
      const result: JournalVerifyResult = {
        workspace_id: workspace.id,
        chain_valid: chainValid,
        verification_scope: "full_journal",
        epoch_id: workspace.epoch_id,
        tree_size: rows.length,
        merkle_root: merkleRoot,
      };
      if (expected.expected_root !== undefined) {
        result.expected_root = expected.expected_root;
        result.root_matches = chainValid && merkleRoot === expected.expected_root;
      }
      if (expected.expected_tree_size !== undefined) {
        result.expected_tree_size = expected.expected_tree_size;
        result.tree_size_matches = chainValid && rows.length === expected.expected_tree_size;
      }
      return result;
    });
    return audit.deferred();
  }


  journalProof(input: JournalProofInput): JournalProofResult {
    const read = this.db.transaction((): JournalProofResult => {
      const workspace = this.requireWorkspace(input.workspace_id);
      const headSeq = workspace.event_head_sequence;

      let targetSize: number;
      let sequence: number | null = null;
      let fromSize: number | null = null;

      if (input.kind === "root") {
        if (input.sequence !== undefined || input.from_size !== undefined || input.to_size !== undefined) {
          throw new CollabError(
            "invalid_proof_request",
            "kind 'root' accepts only workspace_id and optional tree_size",
          );
        }
        targetSize = input.tree_size ?? headSeq;
        if (!Number.isSafeInteger(targetSize) || targetSize < 0 || targetSize > headSeq) {
          throw new CollabError(
            "tree_size_out_of_range",
            `tree_size must be an integer between 0 and head_sequence (${headSeq})`,
            { head_sequence: headSeq },
          );
        }
      } else if (input.kind === "inclusion") {
        if (input.from_size !== undefined || input.to_size !== undefined) {
          throw new CollabError(
            "invalid_proof_request",
            "kind 'inclusion' accepts workspace_id, sequence, and optional tree_size",
          );
        }
        targetSize = input.tree_size ?? headSeq;
        if (!Number.isSafeInteger(targetSize) || targetSize < 1 || targetSize > headSeq) {
          throw new CollabError(
            "tree_size_out_of_range",
            `tree_size for inclusion must be an integer between 1 and head_sequence (${headSeq})`,
            { head_sequence: headSeq },
          );
        }
        if (
          input.sequence === undefined
          || !Number.isSafeInteger(input.sequence)
          || input.sequence < 1
          || input.sequence > targetSize
        ) {
          throw new CollabError(
            "sequence_out_of_range",
            `sequence must be an integer between 1 and tree_size (${targetSize})`,
            { tree_size: targetSize, head_sequence: headSeq },
          );
        }
        sequence = input.sequence;
      } else if (input.kind === "consistency") {
        if (input.sequence !== undefined || input.tree_size !== undefined) {
          throw new CollabError(
            "invalid_proof_request",
            "kind 'consistency' accepts workspace_id, from_size, and optional to_size",
          );
        }
        targetSize = input.to_size ?? headSeq;
        if (!Number.isSafeInteger(targetSize) || targetSize < 0 || targetSize > headSeq) {
          throw new CollabError(
            "tree_size_out_of_range",
            `to_size must be an integer between 0 and head_sequence (${headSeq})`,
            { head_sequence: headSeq },
          );
        }
        if (
          input.from_size === undefined
          || !Number.isSafeInteger(input.from_size)
          || input.from_size < 0
          || input.from_size > targetSize
        ) {
          throw new CollabError(
            "invalid_proof_request",
            `from_size must be an integer between 0 and to_size (${targetSize})`,
            { to_size: targetSize, head_sequence: headSeq },
          );
        }
        fromSize = input.from_size;
      } else {
        throw new CollabError("invalid_proof_request", `Unsupported proof kind: ${String(input.kind)}`);
      }

      const rows = targetSize === 0
        ? []
        : this.db.query(`
            SELECT epoch_id, sequence, hash
            FROM events
            WHERE workspace_id = ? AND sequence <= ?
            ORDER BY sequence
          `).all(workspace.id, targetSize) as Array<{ epoch_id: string; sequence: number; hash: string }>;

      if (rows.length !== targetSize) {
        throw new CollabError(
          "database_journal_invalid",
          "Workspace event sequence is not contiguous up to requested tree_size",
          { workspace_id: workspace.id, expected: targetSize, found: rows.length },
        );
      }
      const eventHashes: string[] = new Array(targetSize);
      for (let i = 0; i < targetSize; i += 1) {
        const row = rows[i]!;
        if (
          row.sequence !== i + 1
          || row.epoch_id !== workspace.epoch_id
          || !/^[0-9a-f]{64}$/.test(row.hash)
        ) {
          throw new CollabError(
            "database_journal_invalid",
            "Workspace event row failed epoch, sequence, or hash invariant",
            { workspace_id: workspace.id, sequence: i + 1 },
          );
        }
        eventHashes[i] = row.hash;
      }
      const headHash = targetSize === 0 ? GENESIS_HASH : eventHashes[targetSize - 1]!;
      if (targetSize === headSeq && headHash !== workspace.event_head_hash) {
        throw new CollabError(
          "database_journal_invalid",
          "Workspace head hash does not match the last stored event hash",
          { workspace_id: workspace.id },
        );
      }

      if (input.kind === "root") {
        return {
          workspace_id: workspace.id,
          kind: "root",
          epoch_id: workspace.epoch_id,
          tree_size: targetSize,
          root: journalMerkleRoot(workspace.epoch_id, eventHashes),
          head_hash: headHash,
          head_sequence: headSeq,
        };
      }
      if (input.kind === "inclusion") {
        const proof = proveJournalInclusion(workspace.epoch_id, eventHashes, sequence!, targetSize);
        return {
          workspace_id: workspace.id,
          kind: "inclusion",
          ...proof,
          head_hash: headHash,
          head_sequence: headSeq,
        };
      }
      const proof = proveJournalConsistency(workspace.epoch_id, eventHashes, fromSize!, targetSize);
      return {
        workspace_id: workspace.id,
        kind: "consistency",
        ...proof,
        tree_size: targetSize,
        root: proof.to_root,
        head_hash: headHash,
        head_sequence: headSeq,
      };
    });
    return read.deferred();
  }


  private verifyJournalRows(workspaceId: string): boolean {
    const workspace = this.getWorkspace(workspaceId);
    if (!workspace) return false;
    const rows = this.db.query(`
      SELECT protocol, workspace_id, epoch_id, sequence, id, type, entity_id, actor,
        session_id, occurred_at, payload_json, prev_hash, hash
      FROM events WHERE workspace_id = ? ORDER BY sequence
    `).all(workspaceId) as EventRow[];
    let expectedSequence = 1;
    let previous = GENESIS_HASH;
    try {
      for (const row of rows) {
        const event = eventFromRow(row);
        if (event.sequence !== expectedSequence || event.prev_hash !== previous) return false;
        if (event.hash !== eventHash(event)) return false;
        previous = event.hash;
        expectedSequence += 1;
      }
    } catch {
      return false;
    }
    return workspace.event_head_sequence === rows.length
      && workspace.event_head_hash === previous;
  }


  protected requireWorkspace(workspaceId: string, db = this.db): Workspace {
    const workspace = this.getWorkspace(workspaceId, db);
    if (!workspace) throw new CollabError("workspace_not_found", `Workspace '${workspaceId}' was not found`);
    return workspace;
  }


  protected timestamp(): string {
    return this.now().toISOString();
  }


  /**
   * time/1 (C3): this store's clock, read now, as canonical UTC
   * (`YYYY-MM-DDTHH:MM:SS.sssZ`). Every agent reading the same journal gets
   * the same clock from it, so results and receipts can carry one shared
   * "now". It is the injectable clock the store already uses for every stamp.
   */
  observedAt(): string {
    return this.timestamp();
  }


  /**
   * time/1 (C8): how long a session was away, read inside the transaction just
   * before its last_seen_at is touched. A resume this process carried wins when
   * it is earlier. Never negative: a store clock behind its own earlier stamp
   * gives 0. Pair with settleAway once the transaction has committed.
   */
  protected awayBeforeTouch(
    sessionId: string,
    lastSeenAt: string,
    now: string,
  ): SessionAway & { carried: boolean } {
    const carried = this.resumeAwaySince.get(sessionId);
    const since = carried !== undefined && carried < lastSeenAt ? carried : lastSeenAt;
    const elapsed = Date.parse(now) - Date.parse(since);
    return {
      away_ms: Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0,
      away_since: since,
      carried: carried !== undefined,
    };
  }


  /** After a committed read: a carried resume is reported once, then forgotten. */
  protected settleAway(sessionId: string, away: SessionAway & { carried: boolean }): SessionAway {
    if (away.carried) this.resumeAwaySince.delete(sessionId);
    return { away_ms: away.away_ms, away_since: away.away_since };
  }
}
