/** Internal constants, SQLite row shapes, and store option types for CollabStoreCore. */

import {
  type ArtifactRef,
  type CollabEventType,
  type CollabProtocol,
  type CompletionPolicy,
  type HandoffOffer,
  type RepoCheckpoint,
  type ReportConfidence,
  type ReportKind,
  type ReportRelation,
  type ReviewStatus,
  type TaskWorkMode,
  type TaskStatus,
} from "../protocol.js";

import {
  type RepositoryIdentity,
  type RepositoryProbeOptions,
  type SuccessorCommitInspection,
} from "../repository.js";

export const GENESIS_HASH = "0".repeat(64);
export const APPLICATION_ID = 0x4154434c; // "ATCL"
export const HARDENED_PREVIEW_SCHEMA_VERSION = 2;
export const SCHEMA_VERSION = 3;
export const DEFAULT_LEASE_SECONDS = 15 * 60;
export const MAX_LEASE_SECONDS = 60 * 60;
export const REPOSITORY_DISCOVERY_MS = 250;
export const MAX_TEXT = 8_000;
export const MAX_REPORT_BODY = 9_000;
export const MAX_DEPENDENCIES = 128;
export const MAX_PATH_SCOPES = 128;
export const MAX_PATH_SCOPE_LENGTH = 500;
export const MAX_PATH_SCOPES_TOTAL = 16_000;
export const MAX_REPORT_REFS = 128;
export const MAX_REPORT_REF_LENGTH = 2_000;
export const DEFAULT_PRESENCE_SECONDS = 2 * 60;
export const MAX_PRESENCE_SECONDS = 60 * 60;
export const MAX_SESSION_CAPABILITIES = 32;
export const MAX_SESSION_CAPABILITY_LENGTH = 100;
export const DEFAULT_SESSION_LIST_LIMIT = 100;
export const MAX_SESSION_LIST_LIMIT = 500;
export const DEFAULT_NEXT_EVENT_LIMIT = 50;
export const MAX_NEXT_EVENT_LIMIT = 50;
export const SESSION_TOKEN_BYTES = 32;
export const SESSION_END_RECOVERY_NOTE =
  "collab_session_end with release_leases released this expired lease from its own session";
export const PRESENCE_SESSION_COLUMNS = [
  "id",
  "workspace_id",
  "epoch_id",
  "client_instance_id",
  "actor_label",
  "actor_key",
  "runtime_kind",
  "provider_label",
  "model_label",
  "declared_capabilities_json",
  "version",
  "joined_at",
  "last_seen_at",
  "presence_expires_at",
  "left_at",
] as const;
export const COORDINATION_SESSION_COLUMNS = [
  "id",
  "workspace_id",
  "worktree_id",
  "actor",
  "role",
  "parent_session_id",
  "status",
  "generation",
  "token_hash",
  "joined_at",
  "last_seen_at",
  "ended_at",
  "cursor_epoch_id",
  "cursor_sequence",
  "cursor_hash",
  "cursor_version",
  "reset_generation",
  "cursor_recovery_required",
] as const;
// One SQLite attempt may already consume the 5s busy_timeout. Keep a bounded
// second window so a concurrent schema migrator can finish and be rechecked.
export const SQLITE_BUSY_RETRY_MS = 15_000;
export const V2_GUARD_TRIGGERS = [
  "tasks_v2_insert_guard",
  "tasks_v2_update_guard",
  "tasks_v2_delete_guard",
  "artifacts_v2_insert_guard",
  "handoffs_v2_insert_guard",
] as const;

export type Clock = () => Date;

export interface WorkspaceRow {
  id: string;
  epoch_id: string;
  root_path: string;
  repository_key: string;
  name: string;
  created_at: string;
  event_head_sequence: number;
  event_head_hash: string;
}

export interface TaskRow {
  id: string;
  workspace_id: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  dependencies_json: string;
  path_scopes_json: string;
  coordination_mode: "legacy_v1" | "session_v2";
  work_mode: TaskWorkMode;
  completion_policy: CompletionPolicy;
  review_status: ReviewStatus;
  review_generation: number;
  expected_base_sha: string | null;
  base_checkpoint_json: string | null;
  result_checkpoint_json: string | null;
  completion_report_id: string | null;
  assignee: string | null;
  assignee_session_id: string | null;
  claim_worktree_id: string | null;
  lease_id: string | null;
  lease_expires_at: string | null;
  blocker: string | null;
  latest_progress: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  reported_by: string | null;
  reported_by_session_id: string | null;
  reported_at: string | null;
  accepted_by: string | null;
  accepted_by_session_id: string | null;
  accepted_at: string | null;
}

export interface ArtifactRow {
  id: string;
  task_id: string;
  kind: ArtifactRef["kind"];
  uri: string;
  sha256: string | null;
  media_type: string | null;
  label: string | null;
  attached_by: string;
  attached_by_session_id: string | null;
  attached_at: string;
}

export interface DecisionRow {
  id: string;
  workspace_id: string;
  topic: string;
  decision: string;
  rationale: string | null;
  recorded_by: string;
  recorded_at: string;
}

export interface HandoffRow {
  id: string;
  workspace_id: string;
  task_id: string;
  from_actor: string;
  from_session_id: string | null;
  to_actor: string;
  to_session_id: string | null;
  summary: string;
  status: HandoffOffer["status"];
  offered_at: string;
  expires_at: string;
  resolved_at: string | null;
}

export interface EventRow {
  protocol: CollabProtocol;
  workspace_id: string;
  epoch_id: string;
  sequence: number;
  id: string;
  type: CollabEventType;
  entity_id: string;
  actor: string;
  session_id: string | null;
  occurred_at: string;
  payload_json: string;
  prev_hash: string;
  hash: string;
}

export interface MutationRow {
  operation: string;
  request_hash: string;
  response_json: string;
}

export interface WorktreeRow {
  id: string;
  workspace_id: string;
  root_path: string;
  repository_key: string;
  git_common_dir_hash: string | null;
  fingerprint: string;
  branch: string | null;
  head_sha: string | null;
  dirty: number | null;
  registered_at: string;
  last_seen_at: string;
}

export interface PreparedWorktreeCheckpoint {
  session_id: string;
  workspace_id: string;
  worktree_id: string;
  root_path: string;
  fingerprint: string;
  git_common_dir_hash: string | null;
  checkpoint: RepoCheckpoint;
}

export interface PreparedReviewCheckpoint {
  workspace_id: string;
  task_id: string;
  result_checkpoint: RepoCheckpoint;
  observed_worktree: PreparedWorktreeCheckpoint;
  /** Inspected only when HEAD moved since the result checkpoint. */
  host_commit: SuccessorCommitInspection | null;
}

/** A server-verified host commit that may stand in for the result checkpoint. */
export interface HostCommitBasis {
  commit_sha: string;
  artifact_ids: string[];
}

export interface PreparedLegacyWorkspace {
  id: string;
  root_path: string;
  identity: RepositoryIdentity;
}

export interface PresenceSessionRow {
  id: string;
  workspace_id: string;
  epoch_id: string;
  client_instance_id: string;
  actor_label: string;
  actor_key: string;
  runtime_kind: string;
  provider_label: string | null;
  model_label: string | null;
  declared_capabilities_json: string;
  version: number;
  joined_at: string;
  last_seen_at: string;
  presence_expires_at: string;
  left_at: string | null;
}

export interface CoordinationSessionRow {
  id: string;
  workspace_id: string;
  worktree_id: string;
  actor: string;
  role: string | null;
  parent_session_id: string | null;
  status: "active" | "ended";
  generation: number;
  token_hash: string;
  joined_at: string;
  last_seen_at: string;
  ended_at: string | null;
  cursor_epoch_id: string;
  cursor_sequence: number;
  cursor_hash: string;
  cursor_version: number;
  reset_generation: number;
  cursor_recovery_required: number;
}

export interface ExpiredSessionLease {
  assignee: string | null;
  session_id: string | null;
  lease_id: string | null;
  lease_expires_at: string | null;
  checkpoint: RepoCheckpoint | null;
}

export interface ReportRow {
  id: string;
  workspace_id: string;
  task_id: string | null;
  from_session_id: string | null;
  from_actor: string;
  to_session_id: string | null;
  kind: ReportKind;
  body: string;
  evidence_refs_json: string;
  confidence: ReportConfidence;
  confidence_basis: string | null;
  limits: string | null;
  relation: ReportRelation;
  target_report_id: string | null;
  authority_scope: string | null;
  authority_basis: string | null;
  created_at: string;
  event_sequence: number;
}

export interface ReviewRow {
  id: string;
  workspace_id: string;
  task_id: string;
  review_generation: number;
  outcome: "accepted" | "changes_requested";
  summary: string;
  reviewer_actor: string;
  reviewer_session_id: string;
  created_at: string;
  event_sequence: number;
}

export interface CollabStoreOptions {
  now?: Clock;
  migration_failpoint?: (step: string) => void;
  /**
   * For tests: called while a ballot's reveal runs inside its transaction,
   * after the seals are read ("revealing") and after its events are
   * appended ("appended"); a throw there fails that reveal.
   */
  reveal_failpoint?: (step: "revealing" | "appended", ballotId: string) => void;
  repository_discovery?: Omit<RepositoryProbeOptions, "deadline"> & { budget_ms?: number };
}

/**
 * The legacy store: the journal, its migrations and every `*ForSession`
 * write the 36 legacy tools make. CollabStore in store-notes.ts extends it
 * with the Collab Notes surface; import CollabStore from there. Members that
 * surface reads are protected rather than private; nothing else differs.
 */
