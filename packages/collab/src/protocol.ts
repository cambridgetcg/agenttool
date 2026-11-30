export const COLLAB_PROTOCOL = "agenttool.collab/0.1" as const;
export const LEGACY_COLLAB_PROTOCOL = COLLAB_PROTOCOL;
export const COLLAB_COORDINATION_PROTOCOL = "agenttool.collab/0.2" as const;
export const COLLAB_SESSION_PROTOCOL = "agenttool.collab.session/0.1" as const;
export const SUPPORTED_COLLAB_PROTOCOLS = [
  LEGACY_COLLAB_PROTOCOL,
  COLLAB_COORDINATION_PROTOCOL,
] as const;

export type CollabProtocol = (typeof SUPPORTED_COLLAB_PROTOCOLS)[number];
export type TaskStatus = "open" | "claimed" | "blocked" | "completed";
export type SessionPresence = "live" | "stale" | "left";
export type TaskWorkMode = "coordination" | "read_only" | "edit";
export type CompletionPolicy = "reported" | "accepted";
export type ReviewStatus =
  | "legacy_unreviewed"
  | "not_required"
  | "pending"
  | "accepted"
  | "changes_requested";
export type EffectiveTaskStatus =
  | TaskStatus
  | "lease_expired"
  | "recovery_required"
  | "reported_complete"
  | "accepted"
  | "changes_requested";

export interface EventCursor {
  epoch_id: string;
  sequence: number;
  hash: string;
}

/**
 * Public v0.2 presence/routing record. These caller-supplied labels are not
 * credentials and never authenticate a person, provider, model, or account.
 */
export interface CollabSession {
  protocol: typeof COLLAB_SESSION_PROTOCOL;
  id: string;
  workspace_id: string;
  epoch_id: string;
  client_instance_id: string;
  actor_label: string;
  actor_key: string;
  runtime_kind: string;
  provider_label: string | null;
  model_label: string | null;
  declared_capabilities: string[];
  capability_basis: "self_declared";
  version: number;
  joined_at: string;
  last_seen_at: string;
  presence_expires_at: string;
  presence: SessionPresence;
  left_at: string | null;
}

export interface JoinSessionInput {
  workspace_id: string;
  client_instance_id: string;
  actor_label: string;
  runtime_kind: string;
  provider_label?: string;
  model_label?: string;
  declared_capabilities?: string[];
  ttl_seconds?: number;
}

export interface SessionMutationInput {
  session_id: string;
  idempotency_key: string;
  expected_version: number;
}

export interface HeartbeatSessionInput extends SessionMutationInput {
  ttl_seconds?: number;
}

export interface RepoCheckpoint {
  worktree_id: string;
  head_sha: string | null;
  branch: string | null;
  dirty: boolean | null;
  algorithm?: "git-state/v1";
  index_sha256?: string | null;
  state_sha256?: string | null;
  source?: "server_observed" | "caller_asserted";
  captured_at: string;
}

export interface Workspace {
  id: string;
  epoch_id: string;
  root_path: string;
  repository_key: string;
  name: string;
  created_at: string;
  event_head_sequence: number;
  event_head_hash: string;
}

export interface Worktree {
  id: string;
  workspace_id: string;
  root_path: string;
  repository_key: string;
  git_common_dir_hash: string | null;
  branch: string | null;
  head_sha: string | null;
  dirty: boolean | null;
  registered_at: string;
  last_seen_at: string;
}

export type SessionStatus = "active" | "ended";

/**
 * Derived view, never stored, in this precedence: an ended session reads
 * "ended"; an active session with a declared, unexpired rest reads "resting";
 * an active session whose last_seen_at is older than SESSION_STALE_AFTER_MS
 * reads "stale"; any other reads "live". Rest is declared, never inferred, so
 * a quiet session without a declaration reads stale, never resting. Liveness
 * changes no session status and grants nothing. Lease expiry does not read a
 * declared rest: a session lease whose TTL has passed becomes recoverable once
 * its holder has ended or gone unseen for SESSION_STALE_AFTER_MS, resting or
 * not (README "Session-fit migration").
 */
export type SessionLiveness = "live" | "resting" | "stale" | "ended";
/**
 * Presence alone, as consent and Collab Notes read it: live while the session
 * is active and was seen within SESSION_STALE_AFTER_MS, else stale. It does
 * not tell a declared rest or an ended session apart.
 */
export type CoordinationPresence = "live" | "stale";
export const SESSION_STALE_AFTER_MS = 6 * 60 * 60 * 1000;

/** v1 accepts only "addressed": consent to a wake for notes explicitly addressed to this session. */
export type RestWakeOn = "addressed";
export const MAX_REST_REASON_LENGTH = 200;

/**
 * A session's own declared rest: its latest session.rested event that no
 * session.returned has followed. Expiry is computed on read, so once `until`
 * has passed the rest reads as null and starts nothing. Rest is declared,
 * never inferred, changes no status, and never releases, extends or
 * reassigns leases, handoffs or accepted obligations.
 */
export interface SessionRest {
  mode: "resting";
  /** occurred_at of the session.rested event that declared this rest. */
  since: string;
  until: string | null;
  reason: string | null;
  wake_on: RestWakeOn[];
}

export interface CoordinationSession {
  id: string;
  workspace_id: string;
  worktree_id: string;
  actor: string;
  role: string | null;
  parent_session_id: string | null;
  status: SessionStatus;
  generation: number;
  joined_at: string;
  last_seen_at: string;
  ended_at: string | null;
  cursor: EventCursor;
  cursor_version: number;
  reset_generation: number;
  cursor_recovery_required: boolean;
  liveness: SessionLiveness;
  /** The declared, unexpired rest; always null once the session has ended. */
  rest: SessionRest | null;
}

/** How a note would reach its addressee now; computed per call, never stored. */
export type KnockDelivery = "tap" | "wake" | "held" | "none";

/**
 * Sender hint beside an addressed mutation: the addressee's state when this
 * call ran, so an idempotent replay shows the current state, never a stored
 * one. It reports what the addressee declared, never its host: tap: live,
 * it reads the note at its next turn. wake: it declared rest with wake_on
 * addressed, so the household doorbell may wake it; whether its host can be
 * woken is recorded by the doorbell's ledger (host_cannot_wake), not here.
 * held: resting without that, or stale; the note waits for its return.
 * none: ended, departure is complete and nothing knocks. A hint only: it
 * blocks nothing and promises no delivery.
 */
export interface AddresseeHint {
  session_id: string;
  liveness: SessionLiveness;
  rest: SessionRest | null;
  delivery: KnockDelivery;
}

export interface SessionJoinResult {
  workspace: Workspace;
  worktree: Worktree;
  session: CoordinationSession;
  identity_boundary:
    "session_credentials_fence_cooperating_local_clients_but_do_not_authenticate_a_person_or_model";
}

/**
 * A host-side bearer used to resume one local session. Keep this value out of
 * prompts, tool results, events, logs, and source control.
 */
export interface SessionCredential {
  session_id: string;
  session_token: string;
  generation: number;
  last_cursor?: EventCursor;
}

export interface SessionCursorRecovery {
  required: true;
  cause:
    | "persisted_cursor_invalid"
    | "host_cursor_invalid"
    | "host_cursor_mismatch";
  persisted_cursor: EventCursor;
  host_cursor: EventCursor | null;
  expected_cursor_version: number;
}

/**
 * time/1 (C8): how long a session was away before this read, by the journal
 * store's clock, so every agent reads the same gap.
 */
export interface SessionAway {
  away_ms: number;
  /** The session's last_seen_at before this read (or before a resume this process carried), canonical UTC. */
  away_since: string;
}

export interface SessionHandle extends SessionJoinResult {
  credential: SessionCredential;
  cursor_recovery?: SessionCursorRecovery;
}

/** One lease a session gave up while ending with `release_leases: true`. */
export interface SessionEndRelease {
  task_id: string;
  lease_id: string;
  /** "release" = live lease via task release; "recovery" = expired lease via recovery action "release". */
  via: "release" | "recovery";
}

export interface SessionEndResult {
  session: CoordinationSession;
  released_leases: SessionEndRelease[];
}

export interface ArtifactRef {
  id: string;
  task_id: string;
  kind: "file" | "commit" | "test" | "data" | "url" | "other";
  uri: string;
  sha256: string | null;
  media_type: string | null;
  label: string | null;
  attached_by: string;
  attached_by_session_id: string | null;
  attached_at: string;
}

export interface Task {
  id: string;
  workspace_id: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  effective_status: EffectiveTaskStatus;
  dependencies: string[];
  path_scopes: string[];
  work_mode: TaskWorkMode;
  completion_policy: CompletionPolicy;
  review_status: ReviewStatus;
  expected_base_sha: string | null;
  base_checkpoint: RepoCheckpoint | null;
  /** SHA-256 of the canonical base checkpoint; cite it as `checkpoint:<digest>`. */
  base_checkpoint_digest: string | null;
  result_checkpoint: RepoCheckpoint | null;
  /** SHA-256 of the canonical result checkpoint; cite it as `checkpoint:<digest>`. */
  result_checkpoint_digest: string | null;
  completion_report_id: string | null;
  assignee: string | null;
  assignee_session_id: string | null;
  /** Liveness of assignee_session_id; null when no coordination session holds the task. */
  assignee_liveness: SessionLiveness | null;
  claim_worktree_id: string | null;
  lease_id: string | null;
  /** Stored TTL floor. A live credential-bound holder keeps the lease beyond it. */
  lease_expires_at: string | null;
  blocker: string | null;
  latest_progress: string | null;
  reported_by: string | null;
  reported_by_session_id: string | null;
  reported_at: string | null;
  accepted_by: string | null;
  accepted_by_session_id: string | null;
  accepted_at: string | null;
  /** Derived from the current completion's task.reported_complete event; a request, not a reservation. */
  review_requested_session_id: string | null;
  /** Optional time/1 §6 ETA instant (canonical UTC RFC 3339), derived from task events. Present only when set. */
  eta_at?: string;
  /** Optional time/1 §6 check-back instant (canonical UTC RFC 3339), derived from task events. Present only when set. */
  check_back_at?: string;
  /** Derived at read time per time/1 §6: present whenever eta_at is set; true once observed_at >= overdue_at on an unfinished task. */
  overdue?: boolean;
  /** Derived per time/1 §6: eta_at + max(10m, floor(estimate / 2)). Present whenever eta_at is set. */
  overdue_at?: string;
  version: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  artifacts?: ArtifactRef[];
}

export interface Decision {
  id: string;
  workspace_id: string;
  topic: string;
  decision: string;
  rationale: string | null;
  recorded_by: string;
  recorded_at: string;
}

export type ReportKind =
  | "observation"
  | "inference"
  | "proposal"
  | "decision";

export type ReportRelation =
  | "informs"
  | "supports"
  | "challenges"
  | "corrects"
  | "withdraws"
  | "supersedes"
  | "resolves";

export type ReportConfidence = "high" | "medium" | "low" | "unknown";

/** Evidence references always point inside one workspace's journal. */
export const EVIDENCE_REF_PREFIXES = ["artifact:", "event:", "report:", "checkpoint:"] as const;
export const EVIDENCE_REFS_DESCRIPTION =
  "Evidence references point inside this workspace's journal and start with artifact:, event:, " +
  "report:, or checkpoint: (a task's base_checkpoint_digest or result_checkpoint_digest), " +
  "for example \"artifact:artifact_<id>\".";

export const MAX_ALSO_TO_SESSIONS = 8;

export type ReportFieldsMode = "full" | "headers";

export interface CollabReport {
  id: string;
  workspace_id: string;
  task_id: string | null;
  from_session_id: string | null;
  from_actor: string;
  to_session_id: string | null;
  /** Optional additional addressed session IDs (payload-only, at most 8). */
  also_to_session_ids?: string[];
  kind: ReportKind;
  body: string;
  evidence_refs: string[];
  confidence: ReportConfidence;
  confidence_basis: string | null;
  limits: string | null;
  relation: ReportRelation;
  target_report_id: string | null;
  authority_scope: string | null;
  authority_basis: string | null;
  /** Optional time/1 §6 ETA instant (canonical UTC RFC 3339), derived from the report.posted event. Present only when set. */
  eta_at?: string;
  /** Optional time/1 §6 check-back instant (canonical UTC RFC 3339), derived from the report.posted event. Present only when set. */
  check_back_at?: string;
  /** Derived at read time per time/1 §6: present whenever eta_at is set; true once observed_at >= overdue_at. */
  overdue?: boolean;
  /** Derived per time/1 §6: eta_at + max(10m, floor(estimate / 2)). Present whenever eta_at is set. */
  overdue_at?: string;
  created_at: string;
  event_sequence: number;
}

/** Compact report header returned when legacy reads opt into `fields: "headers"`. */
export interface CollabReportHeader {
  id: string;
  workspace_id: string;
  task_id: string | null;
  from_session_id: string | null;
  from_actor: string;
  to_session_id: string | null;
  also_to_session_ids?: string[];
  kind: ReportKind;
  relation: ReportRelation;
  target_report_id: string | null;
  confidence: ReportConfidence;
  evidence_refs: string[];
  authority_scope: string | null;
  created_at: string;
  event_sequence: number;
  summary: string;
  body_chars: number;
}

/**
 * Person–agent consent for direction-level proposals. The agents settle one
 * position by lazy consensus; a person consents separately, never through MCP.
 * Contract: docs/superpowers/specs/2026-10-29-collab-yu-ai-consent-design.md
 * in the AgentTool source repository.
 */
export const CONSENT_RULE = "consent/v1" as const;
/**
 * consent/v1 with one added clause: the person may set aside a standing
 * challenge whose voice has no live session, giving a reason (PROTOCOL.md
 * "consent/v2"). A proposal keeps the rule it opened under.
 */
export const CONSENT_RULE_V2 = "consent/v2" as const;
/** Every rule this build reads, oldest first. New proposals open under the host's configured one. */
export const CONSENT_RULES = [CONSENT_RULE, CONSENT_RULE_V2] as const;
export type ConsentRule = (typeof CONSENT_RULES)[number];
export const PROPOSAL_BYTES_PROTOCOL = "agenttool.collab-proposal/1" as const;
export const DEFAULT_PROPOSAL_CONSULT_SECONDS = 6 * 60 * 60;
export const MIN_PROPOSAL_CONSULT_SECONDS = 10 * 60;
export const MAX_PROPOSAL_CONSULT_SECONDS = 7 * 24 * 60 * 60;

export type ProposalOrigin = "ai" | "person_relayed";

export type AiPosition =
  | "open"
  | "challenged"
  | "consented"
  | "split"
  | "lapsed"
  | "withdrawn"
  | "superseded";

/** A lineage group: a root session and every session descending from it. */
export interface ProposalVoice {
  voice_id: string;
  live_session_ids: string[];
}

export interface ProposalTerms {
  report_id: string;
  workspace_id: string;
  /** Fixed when the proposal opened, and part of the bytes both parties agree to. */
  rule: ConsentRule;
  criteria: string;
  extent: string;
  known_conflicts: string | null;
  origin: ProposalOrigin;
  topic: string | null;
  closes_at: string;
  voices: ProposalVoice[];
  author_voice_id: string;
  proposal_sha256: string;
  opened_event_id: string;
  created_at: string;
}

export const PERSON_ACT_PROTOCOL = "agenttool.collab-person-act/1" as const;
/** The bytes a person signs to set aside one challenge (consent/v2). */
export const PERSON_SET_ASIDE_PROTOCOL = "agenttool.collab-person-set-aside/1" as const;

/** How a person's act reached the journal. Only a rejection may be relayed. */
export type PersonActBasis = "relayed_by_session" | "controlling_terminal" | "user_verified_passkey";

/** A platform passkey a person enrolled at the controlling terminal. */
export interface PersonPasskey {
  credential_id: string;
  /** Base64url DER SubjectPublicKeyInfo; ES256 (P-256) only. */
  public_key_spki: string;
  algorithm: -7;
  rp_id: string;
  origin: string;
  label: string | null;
  /** SHA-256 of the public key DER, hex. */
  fingerprint: string;
  sign_count: number;
  enrolled_at: string;
  revoked_at: string | null;
}

/** A WebAuthn assertion as the browser returns it, base64url-encoded. */
export interface PasskeyAssertion {
  credential_id: string;
  authenticator_data: string;
  client_data_json: string;
  signature: string;
  user_handle?: string | null;
}

/** Everything needed to re-verify a passkey act without this database. */
export interface PasskeyProof extends PasskeyAssertion {
  public_key_spki: string;
  rp_id: string;
  origin: string;
  /** The canonical act bytes whose SHA-256 is the WebAuthn challenge. */
  challenge_bytes: string;
  challenge: string;
  sign_count: number;
}

export interface ProposalPersonAct {
  id: string;
  workspace_id: string;
  proposal_report_id: string;
  proposal_sha256: string;
  act: "agree" | "reject";
  party: "person";
  basis: PersonActBasis;
  reason: string | null;
  relayed_by_session_id: string | null;
  /** The agents' position the person saw when acting. */
  ai_snapshot: AiSnapshot;
  proof: PasskeyProof | null;
  created_at: string;
  event_sequence: number;
}

/**
 * The agents' position as a person is shown it: what the "position changed"
 * check compares and what a passkey signs. On a consent/v2 proposal it also
 * names the set-aside challenges it rests on, sorted; on a consent/v1
 * proposal it keeps exactly the four keys older builds write.
 */
export interface AiSnapshot {
  position: AiPosition;
  closed: boolean;
  qualifying_support_report_ids: string[];
  unresolved_challenge_report_ids: string[];
  set_aside_challenge_report_ids?: string[];
}

/** How a set-aside reached the journal: only the person, and only authenticated. */
export type SetAsideBasis = "controlling_terminal" | "user_verified_passkey";

/**
 * The person set aside one standing challenge on a consent/v2 proposal
 * while no session of its voice was live. It no longer blocks the position;
 * it stays in the journal and in every view. Final: there is no undo.
 */
export interface ProposalSetAside {
  id: string;
  workspace_id: string;
  proposal_report_id: string;
  proposal_sha256: string;
  challenge_report_id: string;
  /** SHA-256 of the challenge report's canonical content, so its text is the text shown. */
  challenge_sha256: string;
  party: "person";
  basis: SetAsideBasis;
  reason: string;
  /** Person acts and set-asides on the proposal before this one (replay protection). */
  prior_person_acts: number;
  prior_set_asides: number;
  /** The agents' position the person was shown, before this set-aside. */
  ai_snapshot: AiSnapshot;
  /** Why it could be set aside: no session of the challenger's voice was live at the act. */
  challenger: {
    voice_id: string | null;
    session_ids: string[];
    /** The latest activity of any session of the voice; null when none is recorded. */
    last_seen_at: string | null;
  };
  proof: PasskeyProof | null;
  created_at: string;
  event_sequence: number;
}

export interface ProposalStatus {
  /** The proposal's own rule, fixed when it opened. */
  rule: ConsentRule;
  proposal: CollabReport;
  terms: ProposalTerms;
  /** The exact canonical bytes both parties agree to; proposal_sha256 hashes them. */
  proposal_bytes: string;
  proposal_sha256: string;
  ai: {
    position: AiPosition;
    closed: boolean;
    unresolved_challenge_report_ids: string[];
    qualifying_support_report_ids: string[];
    awaiting_voice_ids: string[];
    obsoleted_by_report_id: string | null;
    basis: "computed_from_journal";
  };
  person: {
    /** The latest person act decides; a later act may change an earlier one. */
    state: "awaiting" | "agreed" | "rejected";
    acts: ProposalPersonAct[];
  };
  /** consent/v2 only: the challenges the person set aside, in journal order. Absent on a consent/v1 proposal. */
  set_asides?: ProposalSetAside[];
  agreement: ProposalPersonAct | null;
  /** True only while the latest person act agrees and the author has not withdrawn or superseded it. */
  may_proceed: boolean;
  authority_boundary: "an_agreement_authorises_only_the_proposal_extent";
}

/** A proposal row whose stored terms could not be read; listed instead of failing the read. */
export interface UnreadableProposal {
  proposal_report_id: string;
  error: string;
}

/** A person's view across one workspace: what waits on them, and what was addressed to them. */
export interface PersonInbox {
  workspace_id: string;
  awaiting_person: ProposalStatus[];
  addressed_reports: CollabReport[];
  unreadable: UnreadableProposal[];
}

export interface TaskReview {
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

export type CollabEventType =
  | "workspace.opened"
  | "worktree.registered"
  | "session.joined"
  | "session.resumed"
  | "session.ended"
  | "session.cursor_reset"
  | "session.rested"
  | "session.returned"
  | "task.created"
  | "task.claimed"
  | "task.recovered"
  | "task.claim_expired"
  | "task.lease_renewed"
  | "task.progressed"
  | "task.released"
  | "task.blocked"
  | "task.unblocked"
  | "task.completed"
  | "task.reported_complete"
  | "task.accepted"
  | "task.changes_requested"
  // The reporter withdrew its own completion's wait for review. Older builds route it to no one.
  | "task.review_withdrawn"
  | "artifact.attached"
  | "report.posted"
  | "decision.recorded"
  | "proposal.opened"
  | "proposal.agreed"
  | "proposal.rejected"
  // consent/v2: the person set aside a standing challenge. Older builds route it to no one.
  | "proposal.challenge_set_aside"
  | "handoff.offered"
  | "handoff.accepted"
  | "handoff.declined"
  | "handoff.expired"
  // Collab Notes (spec 8.2). Older builds route none of these to anyone.
  | "purpose.declared"
  | "evidence.cited"
  | "ballot.opened"
  | "ballot.cast"
  | "ballot.revealed"
  | "ballot.closed";

export interface CollabEvent {
  protocol: CollabProtocol;
  workspace_id: string;
  epoch_id: string;
  sequence: number;
  id: string;
  type: CollabEventType;
  entity_id: string;
  actor: string;
  session_id?: string | null;
  occurred_at: string;
  payload: Record<string, unknown>;
  prev_hash: string;
  hash: string;
}

export interface WorkspaceStatus {
  workspace: Workspace;
  counts: Record<TaskStatus, number>;
  expired_claims: number;
  active_claims: Task[];
  blocked_tasks: Task[];
  pending_reviews: Task[];
  active_sessions: CoordinationSession[];
  recent_decisions: Decision[];
  recent_reports: CollabReport[];
}

export interface MutationContext {
  actor: string;
  session_id?: string;
  idempotency_key: string;
}

export interface SessionMutationContext {
  session_id: string;
  session_token: string;
  idempotency_key: string;
}

export interface VersionedMutationContext extends MutationContext {
  expected_version: number;
}

export interface CreateTaskInput extends MutationContext {
  workspace_id: string;
  id?: string;
  title: string;
  description?: string;
  dependencies?: string[];
  path_scopes?: string[];
  eta_at?: string;
  check_back_at?: string;
}

export interface ClaimTaskInput extends VersionedMutationContext {
  workspace_id: string;
  task_id: string;
  ttl_seconds?: number;
  checkpoint?: RepoCheckpoint;
  recovery_note?: string;
}

export interface LeaseTaskInput extends VersionedMutationContext {
  workspace_id: string;
  task_id: string;
  lease_id: string;
}

export interface TaskConflict {
  task: Task;
  conflicts: Array<{
    active_task_id: string;
    active_workspace_id: string;
    assignee: string | null;
    assignee_session_id: string | null;
    lease_expires_at: string | null;
    path_pairs: Array<[string, string]>;
  }>;
}

/** Bounded local observation since Collab 0.5.0; limits are UTF-8 JSON bytes. */
export const DEFAULT_WAIT_EVENT_LIMIT = 10;
export const MAX_WAIT_EVENT_LIMIT = 50;
export const MAX_WAIT_MS = 30_000;
export const MAX_WAIT_PAGE_BYTES = 256 * 1024;
export const MAX_WAIT_RESPONSE_BYTES = 1024 * 1024;
/** Per-anchor stored UTF-8 payload + metadata preflight, not a returned-page cap. */
export const MAX_WAIT_ANCHOR_BYTES = 8 * 1024 * 1024;

export interface SessionEventPageInput extends SessionCredential {
  workspace_id: string;
  after_anchor: EventCursor;
  event_limit?: number;
}

export interface JournalPage {
  events: CollabEvent[];
  next_cursor: number;
  cursor: EventCursor;
  next_anchor: EventCursor;
  head_sequence: number;
  head_hash: string;
  has_more: boolean;
  chain_valid: boolean;
  verification_scope: "returned_page";
}

export interface HandoffOffer {
  id: string;
  workspace_id: string;
  task_id: string;
  from_actor: string;
  from_session_id: string | null;
  to_actor: string;
  to_session_id: string | null;
  summary: string;
  status: "pending" | "accepted" | "declined" | "expired";
  offered_at: string;
  expires_at: string;
  resolved_at: string | null;
}

export interface NextCollabState {
  actor: string;
  /**
   * The bound session (null in legacy actor mode). addressed_waiting counts
   * notes addressed to it past what it has read (its acknowledged cursor, or
   * its collab_inbox read mark when further; knockReadThrough in store.ts):
   * report.posted with its to_session_id and session-path handoff.offered
   * naming it, never its own.
   */
  session: (CoordinationSession & { addressed_waiting: number }) | null;
  own_claims: Task[];
  ready_tasks: Task[];
  claimable_tasks: Task[];
  conflicted_tasks: TaskConflict[];
  handoff_offers: Array<{ handoff: HandoffOffer; task: Task }>;
  /** Expired session leases awaiting collab_task_recover; the caller's own first. */
  recovery_required: Task[];
  reports: CollabReport[];
  events: JournalPage;
}

export interface JournalVerifyInput {
  expected_root?: string;
  expected_tree_size?: number;
}

export interface JournalVerifyResult {
  workspace_id: string;
  chain_valid: boolean;
  verification_scope: "full_journal";
  epoch_id: string;
  tree_size: number;
  merkle_root: string | null;
  expected_root?: string;
  root_matches?: boolean;
  expected_tree_size?: number;
  tree_size_matches?: boolean;
}

export type JournalProofKind = "root" | "inclusion" | "consistency";

export interface JournalProofInput {
  workspace_id: string;
  kind: JournalProofKind;
  tree_size?: number;
  sequence?: number;
  from_size?: number;
  to_size?: number;
}

export interface JournalRootProofResult {
  workspace_id: string;
  kind: "root";
  epoch_id: string;
  tree_size: number;
  root: string;
  head_hash: string;
  head_sequence: number;
}

export interface JournalInclusionProofResult {
  workspace_id: string;
  kind: "inclusion";
  epoch_id: string;
  sequence: number;
  event_hash: string;
  leaf_hash: string;
  tree_size: number;
  root: string;
  head_hash: string;
  head_sequence: number;
  path: string[];
}

export interface JournalConsistencyProofResult {
  workspace_id: string;
  kind: "consistency";
  epoch_id: string;
  from_size: number;
  to_size: number;
  tree_size: number;
  from_root: string;
  to_root: string;
  root: string;
  head_hash: string;
  head_sequence: number;
  path: string[];
}

export type JournalProofResult =
  | JournalRootProofResult
  | JournalInclusionProofResult
  | JournalConsistencyProofResult;
