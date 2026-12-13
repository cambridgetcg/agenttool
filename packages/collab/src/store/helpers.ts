/** Pure row mappers, validation helpers, checkpoint utilities, and SQLite helpers for CollabStoreCore. */

import { Database } from "bun:sqlite";
import { createHash, timingSafeEqual } from "node:crypto";
import { lstatSync } from "node:fs";
import { isAbsolute, join, posix, resolve } from "node:path";
import { canonicalJson } from "../canonical.js";
import { CollabError } from "../errors.js";

import { NOTE_FORMAT } from "../note.js";

import { computeEtaOverdue, parseCanonicalInstant } from "../time.js";
import {
  COLLAB_SESSION_PROTOCOL,
  LEGACY_COLLAB_PROTOCOL,
  EVIDENCE_REF_PREFIXES,
  EVIDENCE_REFS_DESCRIPTION,
  MAX_ALSO_TO_SESSIONS,
  SESSION_STALE_AFTER_MS,
  CONSENT_RULE,
  CONSENT_RULE_V2,
  DEFAULT_PROPOSAL_CONSULT_SECONDS,
  MAX_PROPOSAL_CONSULT_SECONDS,
  MIN_PROPOSAL_CONSULT_SECONDS,
  type AiSnapshot,
  type CollabReportHeader,
  type ConsentRule,
  type PasskeyProof,
  type PersonActBasis,
  type PersonPasskey,
  type ProposalOrigin,
  type ProposalPersonAct,
  type ProposalSetAside,
  type ProposalStatus,
  type ProposalTerms,
  type ProposalVoice,
  type ArtifactRef,
  type CollabEvent,
  type CollabReport,
  type CollabSession,
  type CoordinationSession,
  type Decision,
  type HandoffOffer,
  type KnockDelivery,
  type LeaseTaskInput,
  type MutationContext,
  type RepoCheckpoint,
  type ReportConfidence,
  type ReportKind,
  type ReportRelation,
  type RestWakeOn,
  type CoordinationPresence,
  type SessionLiveness,
  type SessionPresence,
  type SessionRest,
  type TaskReview,
  type Task,
  type VersionedMutationContext,
  type Worktree,
} from "../protocol.js";

import { isConsentRule, validateConsentRule } from "../consent-v2.js";
import { inspectRepository, type RepositoryIdentity } from "../repository.js";

import {
  ArtifactRow,
  CoordinationSessionRow,
  DEFAULT_LEASE_SECONDS,
  DEFAULT_NEXT_EVENT_LIMIT,
  DEFAULT_PRESENCE_SECONDS,
  DEFAULT_SESSION_LIST_LIMIT,
  DecisionRow,
  EventRow,
  HandoffRow,
  MAX_DEPENDENCIES,
  MAX_LEASE_SECONDS,
  MAX_NEXT_EVENT_LIMIT,
  MAX_PATH_SCOPES,
  MAX_PATH_SCOPES_TOTAL,
  MAX_PATH_SCOPE_LENGTH,
  MAX_PRESENCE_SECONDS,
  MAX_REPORT_BODY,
  MAX_REPORT_REFS,
  MAX_REPORT_REF_LENGTH,
  MAX_SESSION_CAPABILITIES,
  MAX_SESSION_CAPABILITY_LENGTH,
  MAX_SESSION_LIST_LIMIT,
  PreparedLegacyWorkspace,
  PresenceSessionRow,
  ReportRow,
  ReviewRow,
  SQLITE_BUSY_RETRY_MS,
  WorktreeRow,
} from "./types.js";

export function normalizeMutation<T extends MutationContext>(input: T): Pick<T, Exclude<keyof T, never>> {
  return { ...input, actor: validateActor(input.actor), idempotency_key: validateIdempotencyKey(input.idempotency_key) };
}

export function normalizeVersionedMutation<T extends VersionedMutationContext>(input: T): T {
  validateExpectedVersion(input.expected_version);
  return normalizeMutation(input) as T;
}

export function normalizeLeaseInput<T extends LeaseTaskInput>(input: T): T {
  return {
    ...normalizeVersionedMutation(input),
    task_id: validateId(input.task_id, "task_id"),
    lease_id: validateId(input.lease_id, "lease_id"),
  } as T;
}

export function validateActor(value: string): string {
  const actor = cleanText(value, "actor", 200);
  // The person desk writes as person:desk, person:terminal and person:passkey.
  if (/^person:/i.test(actor)) {
    throw new CollabError("invalid_actor", "Actor labels beginning with person: are reserved for the person desk");
  }
  return actor;
}

export function derivedActor(prefix: string | undefined, sessionId: string): string {
  if (prefix === undefined) {
    throw new CollabError("actor_required", "Supply actor, or actor_prefix to derive one from the new session id");
  }
  if (typeof prefix !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(prefix)) {
    throw new CollabError("invalid_actor_prefix", "actor_prefix is 1 to 40 lower-case letters, digits or dashes");
  }
  // session_<uuid>: the first 6 hex digits of the uuid, as a handle shows them.
  return validateActor(`${prefix}-${sessionId.slice("session_".length, "session_".length + 6)}`);
}

export const MAX_MODEL_LABEL = 200;

export function validateModelLabel(value: string): string {
  const model = cleanText(value, "model", MAX_MODEL_LABEL);
  if (/[\u0000-\u001f\u007f]/.test(model)) {
    throw new CollabError("invalid_model", "model must be one line of text");
  }
  return model;
}

export function validateExpectedVersion(value: number): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new CollabError(
      "invalid_expected_version",
      "expected_version must be a positive integer",
    );
  }
  return value;
}

export function validateRuntimeKind(value: string): string {
  const runtime = cleanText(value, "runtime_kind", 64).toLowerCase();
  if (!/^[a-z0-9][a-z0-9._:-]*$/.test(runtime)) {
    throw new CollabError(
      "invalid_runtime_kind",
      "runtime_kind contains unsupported characters",
    );
  }
  return runtime;
}

export function normalizeSessionCapabilities(values: string[]): string[] {
  if (!Array.isArray(values) || values.length > MAX_SESSION_CAPABILITIES) {
    throw new CollabError(
      "invalid_declared_capabilities",
      `A session may declare at most ${MAX_SESSION_CAPABILITIES} capabilities`,
    );
  }
  const normalized = values.map((value) => {
    const capability = cleanText(
      value,
      "declared_capability",
      MAX_SESSION_CAPABILITY_LENGTH,
    ).toLowerCase();
    if (!/^[a-z0-9][a-z0-9._:-]*$/.test(capability)) {
      throw new CollabError(
        "invalid_declared_capability",
        "Declared capabilities must be symbolic names, not free-form content",
      );
    }
    return capability;
  });
  return uniqueSorted(normalized);
}

export function validatePresenceTtl(value: number | undefined): number {
  const ttl = value ?? DEFAULT_PRESENCE_SECONDS;
  if (!Number.isInteger(ttl) || ttl < 30 || ttl > MAX_PRESENCE_SECONDS) {
    throw new CollabError(
      "invalid_presence_ttl",
      `ttl_seconds must be an integer between 30 and ${MAX_PRESENCE_SECONDS}`,
    );
  }
  return ttl;
}

export function validateSessionListLimit(value: number | undefined): number {
  const limit = value ?? DEFAULT_SESSION_LIST_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SESSION_LIST_LIMIT) {
    throw new CollabError(
      "invalid_session_list_limit",
      `limit must be an integer between 1 and ${MAX_SESSION_LIST_LIMIT}`,
    );
  }
  return limit;
}

export function validateNextEventLimit(value: number | undefined): number {
  const limit = value ?? DEFAULT_NEXT_EVENT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_NEXT_EVENT_LIMIT) {
    throw new CollabError(
      "invalid_event_limit",
      `event_limit must be an integer between 1 and ${MAX_NEXT_EVENT_LIMIT}`,
    );
  }
  return limit;
}

export const BOUND_AFTER_SEQUENCE_REMEDY =
  "A bound collab_next always pages from the acknowledged session cursor. Advance it with "
  + "collab_cursor_ack (next_anchor of the page you processed), or read from any position "
  + "without acknowledging with collab_events_since (after_sequence or after_anchor).";

export function requireBoundAfterSequence(
  afterSequence: number,
  session: CoordinationSessionRow,
): void {
  if (!Number.isInteger(afterSequence) || afterSequence < 0) {
    throw new CollabError("invalid_cursor", "Event cursor must be a non-negative integer");
  }
  if (afterSequence === session.cursor_sequence) return;
  throw new CollabError(
    "after_sequence_unsupported_in_bound_session",
    `after_sequence ${afterSequence} differs from this session's acknowledged cursor `
      + `(sequence ${session.cursor_sequence}). ${BOUND_AFTER_SEQUENCE_REMEDY}`,
    {
      after_sequence: afterSequence,
      cursor: {
        epoch_id: session.cursor_epoch_id,
        sequence: session.cursor_sequence,
        hash: session.cursor_hash,
      },
      cursor_version: session.cursor_version,
      remedy: BOUND_AFTER_SEQUENCE_REMEDY,
    },
  );
}

export function normalizeSessionRenewInput(input: {
  idempotency_key: string;
  task_id: string;
  lease_id: string;
  expected_version?: number;
}) {
  if (input.expected_version !== undefined) validateExpectedVersion(input.expected_version);
  const request = {
    task_id: validateId(input.task_id, "task_id"),
    lease_id: validateId(input.lease_id, "lease_id"),
    ...(input.expected_version === undefined ? {} : { expected_version: input.expected_version }),
  };
  return { ...request, request, idempotency_key: validateIdempotencyKey(input.idempotency_key) };
}

export function normalizeSessionLeaseInput(input: {
  idempotency_key: string;
  task_id: string;
  lease_id: string;
  expected_version: number;
}): {
  idempotency_key: string;
  task_id: string;
  lease_id: string;
  expected_version: number;
  request: {
    task_id: string;
    lease_id: string;
    expected_version: number;
  };
} {
  const normalized = {
    idempotency_key: validateIdempotencyKey(input.idempotency_key),
    task_id: validateId(input.task_id, "task_id"),
    lease_id: validateId(input.lease_id, "lease_id"),
    expected_version: validateExpectedVersion(input.expected_version),
  };
  return {
    ...normalized,
    request: {
      task_id: normalized.task_id,
      lease_id: normalized.lease_id,
      expected_version: normalized.expected_version,
    },
  };
}

export function validateIdempotencyKey(value: string): string {
  const key = cleanText(value, "idempotency_key", 200);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(key)) {
    throw new CollabError("invalid_idempotency_key", "Idempotency key contains unsupported characters");
  }
  return key;
}

export function validateId(value: string, field: string): string {
  const id = cleanText(value, field, 200);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id)) {
    throw new CollabError(`invalid_${field}`, `${field} contains unsupported characters`);
  }
  return id;
}

export function cleanText(value: string, field: string, max: number): string {
  const text = value.trim();
  if (!text) throw new CollabError(`invalid_${field}`, `${field} must not be empty`);
  if (text.length > max) throw new CollabError(`invalid_${field}`, `${field} exceeds ${max} characters`);
  if (text.includes("\0")) throw new CollabError(`invalid_${field}`, `${field} must not contain NUL bytes`);
  return text;
}

export function optionalText(value: string | undefined, field: string, max: number): string | null {
  if (value === undefined || value.trim() === "") return null;
  return cleanText(value, field, max);
}

export const REST_UNTIL_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-](\d{2}):(\d{2}))$/;

export const MAX_MISSED_REPORT_IDS = 20;

export function validateExpectedHeadSequence(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new CollabError("invalid_expected_head_sequence", "expected_head_sequence must be a non-negative integer");
  }
  return value;
}

export function validateEtaInstant(value: unknown, field: "eta_at" | "check_back_at"): string {
  const canonical = parseCanonicalInstant(typeof value === "string" ? value.trim() : value);
  if (canonical === null) {
    throw new CollabError(
      field === "eta_at" ? "invalid_eta_at" : "invalid_check_back_at",
      `${field} must be an RFC 3339 timestamp with seconds and a timezone (for example 2026-11-27T15:45:00Z)`,
    );
  }
  return canonical;
}

export function validateNullableEtaInstant(value: unknown, field: "eta_at" | "check_back_at"): string | null {
  if (value === null) return null;
  return validateEtaInstant(value, field);
}

export function validateRestMode(value: unknown): "resting" | "ready" {
  if (value !== "resting" && value !== "ready") {
    throw new CollabError("invalid_mode", 'mode must be "resting" or "ready"');
  }
  return value;
}

/** A calendar-exact ISO-8601 instant with seconds and a zone, stored as UTC toISOString. */
export function validateRestUntil(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  const match = REST_UNTIL_PATTERN.exec(text);
  if (match) {
    const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number) as [
      number, number, number, number, number, number,
    ];
    const offsetHours = Number(match[7] ?? 0);
    const offsetMinutes = Number(match[8] ?? 0);
    // Date.parse rolls 2026-02-30 over to March and accepts 24:00; this does not.
    const calendar = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    const parsed = Date.parse(text);
    if (
      year >= 1970
      && calendar.getUTCFullYear() === year
      && calendar.getUTCMonth() === month - 1
      && calendar.getUTCDate() === day
      && calendar.getUTCHours() === hour
      && calendar.getUTCMinutes() === minute
      && calendar.getUTCSeconds() === second
      && offsetHours <= 23
      && offsetMinutes <= 59
      && Number.isFinite(parsed)
    ) {
      return new Date(parsed).toISOString();
    }
  }
  throw new CollabError(
    "invalid_until",
    "until must be an ISO-8601 instant with seconds and a time zone, for example 2026-10-09T18:00:00Z",
  );
}

export function validateRestWakeOn(value: unknown): RestWakeOn[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value)
    || value.length > 1
    || (value.length === 1 && value[0] !== "addressed")
  ) {
    throw new CollabError("invalid_wake_on", 'wake_on accepts [] or ["addressed"] in this version');
  }
  return value.length === 1 ? ["addressed"] : [];
}

export function validateTtl(value: number | undefined): number {
  const ttl = value ?? DEFAULT_LEASE_SECONDS;
  if (!Number.isInteger(ttl) || ttl < 30 || ttl > MAX_LEASE_SECONDS) {
    throw new CollabError("invalid_ttl", `ttl_seconds must be an integer between 30 and ${MAX_LEASE_SECONDS}`);
  }
  return ttl;
}

export function validateSha256(value: string): string {
  const digest = value.toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new CollabError("invalid_sha256", "sha256 must be 64 hexadecimal characters");
  return digest;
}

export function validateGitObjectId(value: string): string {
  const oid = value.toLowerCase();
  if (!/^[a-f0-9]{40,64}$/.test(oid)) {
    throw new CollabError(
      "invalid_git_object_id",
      "Git object IDs must contain 40 to 64 hexadecimal characters",
    );
  }
  return oid;
}

export function validateArtifactKind(value: ArtifactRef["kind"]): ArtifactRef["kind"] {
  if (!["file", "commit", "test", "data", "url", "other"].includes(value)) {
    throw new CollabError("invalid_artifact_kind", "Unsupported artifact kind");
  }
  return value;
}

export function validateReportKind(value: ReportKind): ReportKind {
  if (!["observation", "inference", "proposal", "decision"].includes(value)) {
    throw new CollabError("invalid_report_kind", "Unsupported report kind");
  }
  return value;
}

export function validateReportConfidence(value: ReportConfidence): ReportConfidence {
  if (!["high", "medium", "low", "unknown"].includes(value)) {
    throw new CollabError("invalid_report_confidence", "Unsupported report confidence");
  }
  return value;
}

export function validateReportRelation(value: ReportRelation): ReportRelation {
  if (
    ![
      "informs",
      "supports",
      "challenges",
      "corrects",
      "withdraws",
      "supersedes",
      "resolves",
    ].includes(value)
  ) {
    throw new CollabError("invalid_report_relation", "Unsupported report relation");
  }
  return value;
}

export function normalizeEvidenceRefs(references: string[]): string[] {
  if (!Array.isArray(references) || references.length > MAX_REPORT_REFS) {
    throw new CollabError(
      "invalid_evidence_refs",
      `A report may contain at most ${MAX_REPORT_REFS} evidence references`,
    );
  }
  return uniqueSorted(references.map((reference) => {
    if (typeof reference !== "string") {
      throw invalidEvidenceRef("Evidence references must be strings");
    }
    try {
      return cleanText(reference, "evidence_ref", MAX_REPORT_REF_LENGTH);
    } catch (error) {
      if (error instanceof CollabError) throw invalidEvidenceRef(error.message);
      throw error;
    }
  }));
}

export function invalidEvidenceRef(reason: string): CollabError {
  return new CollabError(
    "invalid_evidence_ref",
    `${reason}. ${EVIDENCE_REFS_DESCRIPTION}`,
    { allowed_prefixes: [...EVIDENCE_REF_PREFIXES] },
  );
}

export function normalizePathScopes(scopes: string[]): string[] {
  if (!Array.isArray(scopes) || scopes.length > MAX_PATH_SCOPES) {
    throw new CollabError("invalid_path_scopes", `A task may have at most ${MAX_PATH_SCOPES} path scopes`);
  }
  let totalLength = 0;
  const normalized = scopes.map((scope) => {
    if (
      typeof scope !== "string"
      || !scope
      || scope.length > MAX_PATH_SCOPE_LENGTH
      || scope.includes("\0")
      || scope.includes("\\")
      || isAbsolute(scope)
    ) {
      throw new CollabError("invalid_path_scope", "Path scopes must be non-empty repository-relative POSIX paths", { scope });
    }
    totalLength += scope.length;
    if (totalLength > MAX_PATH_SCOPES_TOTAL) {
      throw new CollabError("invalid_path_scopes", `Combined path scopes may not exceed ${MAX_PATH_SCOPES_TOTAL} characters`);
    }
    const clean = posix.normalize(scope.replace(/^\.\//, "")).replace(/\/$/, "");
    if (!clean || clean === "." || clean === ".." || clean.startsWith("../")) {
      throw new CollabError("invalid_path_scope", "Root-wide and parent path scopes are not allowed", { scope });
    }
    return clean;
  });
  return uniqueSorted(normalized);
}

/**
 * Characters that mean a pattern was sent. Path scopes are literal prefixes,
 * so `src/**` reserves only a path literally named `**` under src and
 * conflicts with nothing a session edits. `[` and `]` are not among them: real
 * paths hold them (`app/[id]`), and as a literal prefix they reserve exactly that.
 */
export const PATH_SCOPE_GLOB = /[*?{}]/;

/** The only patterns that mean the whole repository, and nothing narrower. */
export const WHOLE_REPOSITORY_GLOB = /^(\*|\*\*|\*\*\/\*)$/;

/** How a caller turns a whole-repository pattern's literal scopes into a ready call for its own tool. */
export interface GlobPathScopeRemedy {
  ready?: (scopes: string[]) => { tool: string; input: Record<string, unknown> };
  /** A repository's top-level paths, read only when every pattern is the whole repository. */
  top_level?: () => string[] | null;
}

/**
 * The refusal for a new task's normalized path scopes when one holds a glob
 * character; null when none does. Scopes whose only patterns are `*`, `**` or
 * `**\/*` mean the whole repository, so its top-level paths make a ready
 * call. Any other pattern gets a remedy that names the literal directory it
 * is under and leaves the choice to the caller: reserving that directory may
 * be more than the pattern meant. New input only: it runs where a task is
 * first written, after the idempotency receipt is read, so a recorded create
 * still replays and a stored scope is read, claimed, recovered and reviewed
 * unchanged.
 */
export function globPathScopeRefusal(scopes: readonly string[], options: GlobPathScopeRemedy = {}): CollabError | null {
  const globs = scopes.filter((item) => PATH_SCOPE_GLOB.test(item));
  if (globs.length === 0) return null;
  const wholeRepository = globs.every((item) => WHOLE_REPOSITORY_GLOB.test(item));
  const prefixes = scopes.map((item) => PATH_SCOPE_GLOB.test(item) ? literalPathPrefix(item) : item);
  let literal: string[] | null = null;
  try {
    const top = wholeRepository ? options.top_level?.() ?? [] : [];
    // Every top-level path, or no list: part of them would not be the whole repository.
    const listed = wholeRepository ? top.length > 0 && !top.some((item) => PATH_SCOPE_GLOB.test(item)) : !prefixes.includes("");
    if (listed) {
      const all = normalizePathScopes([...top, ...prefixes.filter((item) => item !== "")]);
      literal = all.filter((item) => !all.some((other) => item.startsWith(`${other}/`)));
    }
  } catch {
    // Too many or unusable paths: the remedy says how to choose them instead.
  }
  const say = wholeRepository
    ? "For the whole repository, list its top-level paths, such as [\"src\", \"tests\", \"README.md\"]; the root itself cannot be reserved."
    : literal
      ? `Send the literal scopes ${JSON.stringify(literal)} instead, or the exact files the pattern meant.`
      : "Name the literal directory or files each pattern meant, such as [\"src\", \"README.md\"].";
  return new CollabError(
    "invalid_path_scope",
    `Path scope '${globs[0]!}' holds a glob character (*, ?, { or }). Scopes are literal repository-relative prefixes: `
      + "'src' reserves everything under src/, and 'src/**' would reserve nothing",
    {
      scope: globs[0]!,
      ...(literal ? { literal_path_scopes: literal } : {}),
      remedy: wholeRepository && literal && options.ready ? options.ready(literal) : { say: `${say} Nothing was written.` },
    },
  );
}

/** A normalized scope's segments before the first one holding a glob character. */
export function literalPathPrefix(scope: string): string {
  const segments = scope.split("/");
  return segments.slice(0, segments.findIndex((segment) => PATH_SCOPE_GLOB.test(segment))).join("/");
}

export function refuseGlobPathScopes(scopes: readonly string[]): void {
  const refusal = globPathScopeRefusal(scopes);
  if (refusal) throw refusal;
}

export function normalizeDependencies(dependencies: string[]): string[] {
  if (!Array.isArray(dependencies) || dependencies.length > MAX_DEPENDENCIES) {
    throw new CollabError("invalid_dependencies", `A task may have at most ${MAX_DEPENDENCIES} dependencies`);
  }
  return uniqueSorted(dependencies.map((id) => validateId(id, "dependency")));
}

export function pathConflicts(left: string[], right: string[]): Array<[string, string]> {
  const conflicts: Array<[string, string]> = [];
  for (const a of left) {
    for (const b of right) {
      // Conservative case-folding avoids missed conflicts on the default
      // case-insensitive macOS filesystem. It may serialize two distinct paths
      // on a case-sensitive volume, which is safer than allowing overlap.
      const leftKey = a.normalize("NFC").toLowerCase();
      const rightKey = b.normalize("NFC").toLowerCase();
      if (
        leftKey === rightKey
        || leftKey.startsWith(`${rightKey}/`)
        || rightKey.startsWith(`${leftKey}/`)
      ) conflicts.push([a, b]);
    }
  }
  return conflicts;
}

export function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort();
}

export function parseStringArray(json: string): string[] {
  return JSON.parse(json) as string[];
}

export function artifactFromRow(row: ArtifactRow): ArtifactRef {
  return { ...row };
}

export function decisionFromRow(row: DecisionRow): Decision {
  return { ...row };
}

export function handoffFromRow(row: HandoffRow): HandoffOffer {
  return { ...row };
}

export function eventFromRow(row: EventRow): CollabEvent {
  const base = {
    protocol: row.protocol,
    workspace_id: row.workspace_id,
    epoch_id: row.epoch_id,
    sequence: row.sequence,
    id: row.id,
    type: row.type,
    entity_id: row.entity_id,
    actor: row.actor,
    occurred_at: row.occurred_at,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    prev_hash: row.prev_hash,
    hash: row.hash,
  };
  return row.protocol === LEGACY_COLLAB_PROTOCOL
    ? base
    : { ...base, session_id: row.session_id };
}

export function eventHash(event: CollabEvent): string {
  if (event.protocol === LEGACY_COLLAB_PROTOCOL) {
    const { hash: _hash, session_id: _sessionId, ...body } = event;
    return sha256(canonicalJson(body));
  }
  const { hash: _hash, ...body } = event;
  return sha256(canonicalJson(body));
}

export function verifyEventPage(
  events: CollabEvent[],
  afterSequence: number,
  predecessorHash: string | null,
  headSequence: number,
  headHash: string,
): boolean {
  if (predecessorHash === null) return false;
  if (events.length === 0) {
    return afterSequence === headSequence && predecessorHash === headHash;
  }
  let expectedSequence = afterSequence + 1;
  let previous = predecessorHash;
  for (const event of events) {
    if (event.sequence !== expectedSequence || event.prev_hash !== previous) return false;
    if (event.hash !== eventHash(event)) return false;
    previous = event.hash;
    expectedSequence += 1;
  }
  const lastSequence = events.at(-1)?.sequence ?? afterSequence;
  return lastSequence !== headSequence || previous === headHash;
}

export function presenceSessionFromRow(
  row: PresenceSessionRow,
  observedAt: string,
): CollabSession {
  const presence: SessionPresence = row.left_at
    ? "left"
    : observedAt < row.presence_expires_at
      ? "live"
      : "stale";
  return {
    protocol: COLLAB_SESSION_PROTOCOL,
    id: row.id,
    workspace_id: row.workspace_id,
    epoch_id: row.epoch_id,
    client_instance_id: row.client_instance_id,
    actor_label: row.actor_label,
    actor_key: row.actor_key,
    runtime_kind: row.runtime_kind,
    provider_label: row.provider_label,
    model_label: row.model_label,
    declared_capabilities: parseStringArray(row.declared_capabilities_json),
    capability_basis: "self_declared",
    version: row.version,
    joined_at: row.joined_at,
    last_seen_at: row.last_seen_at,
    presence_expires_at: row.presence_expires_at,
    presence,
    left_at: row.left_at,
  };
}

export function requirePresenceSessionVersion(
  row: PresenceSessionRow,
  expectedVersion: number,
): void {
  if (row.version !== expectedVersion) {
    throw new CollabError(
      "session_version_conflict",
      "Presence session version changed",
      {
        session_id: row.id,
        expected_version: expectedVersion,
        actual_version: row.version,
      },
    );
  }
}

export function requireMatchingPresenceSessionJoin(
  row: PresenceSessionRow,
  input: {
    actor_label: string;
    runtime_kind: string;
    provider_label: string | null;
    model_label: string | null;
    declared_capabilities: string[];
  },
): void {
  const same = row.actor_label === input.actor_label
    && row.runtime_kind === input.runtime_kind
    && row.provider_label === input.provider_label
    && row.model_label === input.model_label
    && canonicalJson(parseStringArray(row.declared_capabilities_json))
      === canonicalJson(input.declared_capabilities);
  if (!same) {
    throw new CollabError(
      "session_instance_conflict",
      "client_instance_id was already joined with different self-declared metadata",
      { session_id: row.id },
    );
  }
}

export interface RestDeclarationRow {
  type: "session.rested" | "session.returned";
  sequence: number;
  occurred_at: string;
  payload_json: string;
}

/** Expiry is computed on read; a returned, expired or damaged declaration reads as no rest. */
export function restFromDeclaration(row: RestDeclarationRow, observedAt: string): SessionRest | null {
  if (row.type !== "session.rested") return null;
  let payload: unknown;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    return null;
  }
  if (!isRecordValue(payload) || payload.mode !== "resting") return null;
  const until = typeof payload.until === "string" ? payload.until : payload.until === null ? null : undefined;
  const reason = typeof payload.reason === "string" ? payload.reason : payload.reason === null ? null : undefined;
  const wakeOn = payload.wake_on;
  if (until === undefined || reason === undefined) return null;
  if (!Array.isArray(wakeOn) || wakeOn.length > 1 || !wakeOn.every((item) => item === "addressed")) {
    return null;
  }
  // NaN (an unparseable until or clock) fails this comparison and reads as expired.
  if (until !== null && !(Date.parse(observedAt) < Date.parse(until))) return null;
  return {
    mode: "resting",
    since: row.occurred_at,
    until,
    reason,
    wake_on: wakeOn.length === 1 ? ["addressed"] : [],
  };
}

/**
 * Lease expiry reads presence only, never a declared rest: the holder counts
 * as present while it is active and was seen within SESSION_STALE_AFTER_MS,
 * resting or not. Rest "never releases, extends, or reassigns leases", so it
 * can neither shorten nor lengthen one (README "Session-fit migration").
 */
export function leaseHolderPresent(
  row: Pick<CoordinationSessionRow, "status" | "last_seen_at">,
  observedAt: string,
): boolean {
  return sessionLiveness(row, observedAt) === "live";
}

/**
 * Presence only, never a declared rest: what a lease, a consent voice and a
 * Collab Notes view read. An ended session reads as stale here.
 */
export function sessionLiveness(
  row: Pick<CoordinationSessionRow, "status" | "last_seen_at">,
  observedAt: string,
): CoordinationPresence {
  if (row.status !== "active") return "stale";
  const age = Date.parse(observedAt) - Date.parse(row.last_seen_at);
  // NaN (an unparseable timestamp) fails this comparison and reads as stale.
  return age <= SESSION_STALE_AFTER_MS ? "live" : "stale";
}

/** The four states a session view and a delivery hint show: ended, resting, else presence. */
export function sessionLivenessWithRest(
  row: Pick<CoordinationSessionRow, "status" | "last_seen_at">,
  observedAt: string,
  rest: SessionRest | null,
): SessionLiveness {
  if (row.status !== "active") return "ended";
  if (rest) return "resting";
  return sessionLiveness(row, observedAt);
}

/**
 * Why a pending handoff offer expired, and whether that is news to the session
 * that made the offer. Its own act on its task (release, report, block,
 * complete) is not, and neither is its lease lapsing: when another session
 * takes the task, task.recovered tells the prior holder. Every expiry reason
 * the store writes is classed here; an unknown reason reads as no news.
 */
export const HANDOFF_EXPIRY_IS_NEWS_TO_OFFERER = {
  target_session_ended: true,
  offer_deadline_elapsed: true,
  task_released: false,
  task_reported_complete: false,
  task_blocked: false,
  task_completed: false,
  source_lease_expired: false,
} as const;
export type HandoffExpiryReason = keyof typeof HANDOFF_EXPIRY_IS_NEWS_TO_OFFERER;

export function handoffExpiryIsNewsToOfferer(reason: unknown): boolean {
  return typeof reason === "string"
    && Object.hasOwn(HANDOFF_EXPIRY_IS_NEWS_TO_OFFERER, reason)
    && HANDOFF_EXPIRY_IS_NEWS_TO_OFFERER[reason as HandoffExpiryReason];
}

/** The events-table columns isAddressedTo reads. */
export interface AddressedEventRow {
  type: string;
  session_id: string | null;
  payload_json: string;
}

/**
 * True when a journal event explicitly addresses sessionId from another
 * session: a report.posted whose to_session_id is sessionId (ordinary
 * addressed reports, review requests, review results), or a session-path
 * handoff.offered whose handoff.to_session_id is sessionId. Nothing else
 * matches: not task.reported_complete (its paired review-request report
 * already counts), not handoff.accepted (its to_session_id is the acceptor
 * itself), not an actor-path offer, never an event this session authored.
 * A payload that does not parse reads as not addressed; this never throws.
 */
export function isAddressedTo(event: AddressedEventRow, sessionId: string): boolean {
  if (event.session_id === sessionId) return false;
  if (event.type !== "report.posted" && event.type !== "handoff.offered") return false;
  let payload: unknown;
  try {
    payload = JSON.parse(event.payload_json);
  } catch {
    return false;
  }
  if (!isRecordValue(payload)) return false;
  if (event.type === "report.posted") {
    return payload.to_session_id === sessionId
      || (Array.isArray(payload.also_to_session_ids) && payload.also_to_session_ids.includes(sessionId));
  }
  return isRecordValue(payload.handoff) && payload.handoff.to_session_id === sessionId;
}

/**
 * Shared open-table broadcast predicate used by both `agenttool-collab-host wait --addressed --open`
 * and `collab_inbox` (`include: "open"`). Matches a `report.posted` event from a peer or the
 * person desk (`session_id: null`) that names no addressee (`to_session_id` / `also_to_session_ids`),
 * no target report (`target_report_id`), no proposal (`about_proposal_id`), and is not `to_person`.
 * Never matches an event authored by `sessionId`.
 */
export function isOpenTableReport(
  event: Pick<CollabEvent, "type" | "session_id" | "payload">,
  sessionId?: string,
): boolean {
  if (event.type !== "report.posted") return false;
  if (sessionId !== undefined && event.session_id === sessionId) return false;
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  if (typeof payload.to_session_id === "string" && payload.to_session_id.length > 0) return false;
  if (Array.isArray(payload.also_to_session_ids) && payload.also_to_session_ids.length > 0) return false;
  if (typeof payload.target_report_id === "string" && payload.target_report_id.length > 0) return false;
  if (typeof payload.about_proposal_id === "string" && payload.about_proposal_id.length > 0) return false;
  if (payload.to_person === true) return false;
  return true;
}

export function normalizeAlsoToSessionIds(ids: string[] | undefined, primaryTo: string | null): string[] {
  if (ids === undefined) return [];
  if (!Array.isArray(ids) || ids.length > MAX_ALSO_TO_SESSIONS) {
    throw new CollabError(
      "invalid_also_to_session_ids",
      `also_to_session_ids must be an array of at most ${MAX_ALSO_TO_SESSIONS} session IDs`,
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = validateId(raw, "also_to_session_ids");
    if (id === primaryTo || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export const REPORT_HEADER_SUMMARY_MAX = 200;

export function firstLineSummary(body: string): string {
  const firstNonEmpty = body.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? "";
  if (firstNonEmpty.length <= REPORT_HEADER_SUMMARY_MAX) return firstNonEmpty;
  let end = REPORT_HEADER_SUMMARY_MAX;
  // Never split a UTF-16 surrogate pair.
  const last = firstNonEmpty.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${firstNonEmpty.slice(0, end)}…`;
}

/** Compact header projection of a CollabReport for opt-in `fields: "headers"` legacy reads. */
export function toReportHeader(report: CollabReport): CollabReportHeader {
  return {
    id: report.id,
    workspace_id: report.workspace_id,
    task_id: report.task_id,
    from_session_id: report.from_session_id,
    from_actor: report.from_actor,
    to_session_id: report.to_session_id,
    ...(report.also_to_session_ids && report.also_to_session_ids.length > 0
      ? { also_to_session_ids: report.also_to_session_ids }
      : {}),
    kind: report.kind,
    relation: report.relation,
    target_report_id: report.target_report_id,
    confidence: report.confidence,
    evidence_refs: report.evidence_refs,
    authority_scope: report.authority_scope,
    created_at: report.created_at,
    event_sequence: report.event_sequence,
    summary: firstLineSummary(report.body),
    body_chars: report.body.length,
  };
}

/**
 * How far a session has read, for the count in collab_next, the tap and the
 * wake alike: its acknowledged cursor, or its Collab Notes read mark (what
 * collab_inbox has shown it) when that is further. One session has both
 * positions, and a note stops waiting once either has passed it.
 *
 * The mark is trusted only inside the journal. One past the head (a journal
 * restored from an older copy) is ignored, and so is a note_marks table that
 * is missing or that this build cannot read: the reader then counts from the
 * cursor, as every build before this one does, and never falls silent.
 */
export function knockReadThrough(db: Database, workspaceId: string, sessionId: string, cursorSequence: number): number {
  try {
    const row = db.query(`
      SELECT m.shown_through_sequence AS mark, w.event_head_sequence AS head
      FROM note_marks m JOIN workspaces w ON w.id = m.workspace_id
      WHERE m.workspace_id = ? AND m.session_id = ?
    `).get(workspaceId, sessionId) as { mark: unknown; head: unknown } | null;
    if (row && Number.isInteger(row.mark) && Number.isInteger(row.head) && (row.mark as number) <= (row.head as number)) {
      return Math.max(cursorSequence, row.mark as number);
    }
  } catch {
    // No note_marks table yet, or one another build shaped: the cursor alone.
  }
  return cursorSequence;
}

/** live: tap; resting with wake_on addressed: wake; resting otherwise or stale: held; ended: none. */
export function knockDelivery(liveness: SessionLiveness, rest: SessionRest | null): KnockDelivery {
  if (liveness === "live") return "tap";
  if (liveness === "ended") return "none";
  if (liveness === "resting" && rest?.wake_on.includes("addressed")) return "wake";
  return "held";
}

export function recoveryRequiredFirst(tasks: Task[], isOwn: (task: Task) => boolean): Task[] {
  const byExpiry = (left: Task, right: Task) =>
    (left.lease_expires_at ?? "").localeCompare(right.lease_expires_at ?? "")
    || left.id.localeCompare(right.id);
  const pending = tasks.filter((task) => task.effective_status === "recovery_required");
  return [
    ...pending.filter(isOwn).sort(byExpiry),
    ...pending.filter((task) => !isOwn(task)).sort(byExpiry),
  ];
}

export function coordinationSessionFromRow(
  row: CoordinationSessionRow,
  observedAt: string,
  rest: SessionRest | null,
): CoordinationSession {
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    worktree_id: row.worktree_id,
    actor: row.actor,
    role: row.role,
    parent_session_id: row.parent_session_id,
    status: row.status,
    generation: row.generation,
    joined_at: row.joined_at,
    last_seen_at: row.last_seen_at,
    ended_at: row.ended_at,
    cursor: {
      epoch_id: row.cursor_epoch_id,
      sequence: row.cursor_sequence,
      hash: row.cursor_hash,
    },
    cursor_version: row.cursor_version,
    reset_generation: row.reset_generation,
    cursor_recovery_required: row.cursor_recovery_required !== 0,
    liveness: sessionLivenessWithRest(row, observedAt, rest),
    rest,
  };
}

export function worktreeFromRow(row: WorktreeRow): Worktree {
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    root_path: row.root_path,
    repository_key: row.repository_key,
    git_common_dir_hash: row.git_common_dir_hash,
    branch: row.branch,
    head_sha: row.head_sha,
    dirty: sqlToBoolean(row.dirty),
    registered_at: row.registered_at,
    last_seen_at: row.last_seen_at,
  };
}

export function checkpointFromWorktreeRow(row: WorktreeRow, capturedAt: string): RepoCheckpoint {
  return {
    worktree_id: row.id,
    head_sha: row.head_sha,
    branch: row.branch,
    dirty: sqlToBoolean(row.dirty),
    captured_at: capturedAt,
  };
}

export interface ReportTimingMeta {
  eta_at: string | null;
  check_back_at: string | null;
}

export function extractReportTimingMeta(payloadJson: string | undefined): ReportTimingMeta {
  if (!payloadJson) return { eta_at: null, check_back_at: null };
  try {
    const payload = JSON.parse(payloadJson) as Record<string, unknown>;
    return {
      eta_at: typeof payload.eta_at === "string" ? payload.eta_at : null,
      check_back_at: typeof payload.check_back_at === "string" ? payload.check_back_at : null,
    };
  } catch {
    return { eta_at: null, check_back_at: null };
  }
}

export function reportFromRow(
  row: ReportRow,
  meta: ReportTimingMeta = { eta_at: null, check_back_at: null },
  observedAt = row.created_at,
): CollabReport {
  const { overdue, overdue_at } = computeEtaOverdue({
    set_at: row.created_at,
    eta_at: meta.eta_at,
    observed_at: observedAt,
    active: true,
  });
  return {
    id: row.id,
    workspace_id: row.workspace_id,
    task_id: row.task_id,
    from_session_id: row.from_session_id,
    from_actor: row.from_actor,
    to_session_id: row.to_session_id,
    kind: row.kind,
    body: row.body,
    evidence_refs: parseStringArray(row.evidence_refs_json),
    confidence: row.confidence,
    confidence_basis: row.confidence_basis,
    limits: row.limits,
    relation: row.relation,
    target_report_id: row.target_report_id,
    authority_scope: row.authority_scope,
    authority_basis: row.authority_basis,
    ...(meta.eta_at !== null
      ? { eta_at: meta.eta_at, overdue, overdue_at: overdue_at! }
      : {}),
    ...(meta.check_back_at !== null ? { check_back_at: meta.check_back_at } : {}),
    created_at: row.created_at,
    event_sequence: row.event_sequence,
  };
}

export function reviewFromRow(row: ReviewRow): TaskReview {
  return { ...row };
}

export interface ProposalTermsRow {
  report_id: string;
  workspace_id: string;
  rule: string;
  criteria: string;
  extent: string;
  known_conflicts: string | null;
  origin: ProposalOrigin;
  topic: string | null;
  closes_at: string;
  voices_json: string;
  author_voice_id: string;
  proposal_sha256: string;
  opened_event_id: string;
  created_at: string;
}

export function proposalTermsFromRow(row: ProposalTermsRow): ProposalTerms {
  if (!isConsentRule(row.rule)) {
    throw new CollabError(
      "proposal_rule_unsupported",
      "This proposal was opened under a consent rule this package does not implement",
      { proposal_report_id: row.report_id, rule: row.rule },
    );
  }
  return {
    report_id: row.report_id,
    workspace_id: row.workspace_id,
    rule: row.rule,
    criteria: row.criteria,
    extent: row.extent,
    known_conflicts: row.known_conflicts,
    origin: row.origin,
    topic: row.topic,
    closes_at: row.closes_at,
    voices: JSON.parse(row.voices_json) as ProposalVoice[],
    author_voice_id: row.author_voice_id,
    proposal_sha256: row.proposal_sha256,
    opened_event_id: row.opened_event_id,
    created_at: row.created_at,
  };
}

export interface ProposalPersonActRow {
  id: string;
  workspace_id: string;
  proposal_report_id: string;
  proposal_sha256: string;
  act: "agree" | "reject";
  party: "person";
  basis: PersonActBasis;
  reason: string | null;
  relayed_by_session_id: string | null;
  ai_snapshot_json: string;
  proof_json: string | null;
  created_at: string;
  event_sequence: number;
}

export function proposalPersonActFromRow(row: ProposalPersonActRow): ProposalPersonAct {
  const { ai_snapshot_json, proof_json, ...rest } = row;
  return {
    ...rest,
    ai_snapshot: JSON.parse(ai_snapshot_json) as AiSnapshot,
    proof: proof_json ? JSON.parse(proof_json) as PasskeyProof : null,
  };
}

export interface ProposalSetAsideRow {
  id: string;
  workspace_id: string;
  proposal_report_id: string;
  challenge_report_id: string;
  set_aside_json: string;
  created_at: string;
  event_sequence: number;
}

export function proposalSetAsideFromRow(row: ProposalSetAsideRow): ProposalSetAside {
  const record = JSON.parse(row.set_aside_json) as Omit<ProposalSetAside, "workspace_id" | "created_at" | "event_sequence">;
  return {
    ...record,
    id: row.id,
    workspace_id: row.workspace_id,
    proposal_report_id: row.proposal_report_id,
    challenge_report_id: row.challenge_report_id,
    created_at: row.created_at,
    event_sequence: row.event_sequence,
  };
}

export interface PersonPasskeyRow extends Omit<PersonPasskey, "algorithm"> {
  algorithm: number;
}

export interface ReportInternalInput {
  task_id: string | null;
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
  /** Also place the report in the person's inbox: routing, not access control. */
  to_person?: boolean;
  /** A desk report about a proposal, routed to that proposal's voices. */
  about_proposal_id?: string;
  /** The body is a rendered collab-note/1 note (spec 4, 8.3). */
  note?: typeof NOTE_FORMAT;
  /** Optional time/1 §6 reference-clock ETA (canonical UTC RFC 3339). */
  eta_at?: string;
  /** Optional time/1 §6 reference-clock check-back instant (canonical UTC RFC 3339). */
  check_back_at?: string;
}

/** One read of a workspace's obsoletions and consent voices, shared across statuses. */
export interface ProposalReadContext {
  workspaceId: string;
  obsoleted: Set<string>;
  voices: Map<string, string>;
}

/**
 * What a derived-key write re-checks in its transaction (Collab Notes spec 5):
 * `prefix` is the `n1:<eh>:` entity prefix, `latest` the key the plan was
 * made on (null when there was none), and `key` this call's key, whose
 * `:<step>` keys also count as this call's own.
 */
export interface ReceiptPlanGuard {
  prefix: string;
  latest: string | null;
  key: string;
}

export const MAX_INBOX_SCAN = 500;
export const MAX_INBOX_PROPOSALS = 50;

/**
 * The position a person is shown, compared before an act and signed by a
 * passkey. On a consent/v2 proposal an agreement binds the set-asides it
 * rests on; a consent/v1 snapshot keeps exactly its four keys and bytes.
 */
export function aiSnapshotOf(status: ProposalStatus): AiSnapshot {
  const snapshot: AiSnapshot = {
    position: status.ai.position,
    closed: status.ai.closed,
    qualifying_support_report_ids: status.ai.qualifying_support_report_ids,
    unresolved_challenge_report_ids: status.ai.unresolved_challenge_report_ids,
  };
  if (status.rule === CONSENT_RULE_V2) {
    snapshot.set_aside_challenge_report_ids = (status.set_asides ?? []).map((entry) => entry.challenge_report_id).sort();
  }
  return snapshot;
}

/** A rejection needs a reason, which is signed with it; an agreement takes none. */
export function normalizeActReason(act: "agree" | "reject", reason: string | undefined): string | null {
  if (act === "agree") {
    if (reason !== undefined && reason.trim() !== "") {
      throw new CollabError("invalid_reason", "An agreement takes no reason");
    }
    return null;
  }
  return cleanText(reason ?? "", "reason", 2_000);
}

/** Who appends a report: a credential-bound session, or the person desk (id null). */
export interface ReportAuthor {
  workspace_id: string;
  actor: string;
  id: string | null;
}

export const PERSON_DESK_ACTOR = "person:desk";
export const PERSON_TERMINAL_ACTOR = "person:terminal";
export const PERSON_PASSKEY_ACTOR = "person:passkey";
/** The author voice of a person-desk proposal; never a session id. */
export const PERSON_VOICE_ID = "person";
export const PERSON_DESK_LIMITS = "Written at the person desk, which does not authenticate the person.";

export function validatePersonAct(value: unknown): "agree" | "reject" {
  if (value !== "agree" && value !== "reject") {
    throw new CollabError("invalid_act", "act must be agree or reject");
  }
  return value;
}

export function normalizeProposalTerms(input: {
  question: string;
  criteria: string;
  extent: string;
  known_conflicts?: string;
  evidence_refs?: string[];
  topic?: string;
  consult_seconds?: number;
}) {
  return {
    question: cleanText(input.question, "question", MAX_REPORT_BODY),
    criteria: cleanText(input.criteria, "criteria", 4_000),
    extent: cleanText(input.extent, "extent", 1_000),
    known_conflicts: optionalText(input.known_conflicts, "known_conflicts", 4_000),
    evidence_refs: normalizeEvidenceRefs(input.evidence_refs ?? []),
    topic: optionalText(input.topic, "topic", 200),
    consult_seconds: validateConsultSeconds(input.consult_seconds),
  };
}

/**
 * The rule as a request field: present only when it is not consent/v1, so a
 * consent/v1 open hashes exactly as before and its receipts replay unchanged,
 * while a retry under a differently configured host is refused as a
 * different request instead of replaying the other rule's proposal.
 */
export function ruleRequestField(rule: ConsentRule | undefined): { rule?: ConsentRule } {
  const value = validateConsentRule(rule ?? CONSENT_RULE);
  return value === CONSENT_RULE ? {} : { rule: value };
}

export function validateProposalOrigin(value: ProposalOrigin): ProposalOrigin {
  if (value !== "ai" && value !== "person_relayed") {
    throw new CollabError("invalid_origin", "origin must be ai or person_relayed");
  }
  return value;
}

export function validateConsultSeconds(value: number | undefined): number {
  const seconds = value ?? DEFAULT_PROPOSAL_CONSULT_SECONDS;
  if (
    !Number.isInteger(seconds)
    || seconds < MIN_PROPOSAL_CONSULT_SECONDS
    || seconds > MAX_PROPOSAL_CONSULT_SECONDS
  ) {
    throw new CollabError(
      "invalid_consult_seconds",
      `consult_seconds must be an integer between ${MIN_PROPOSAL_CONSULT_SECONDS} and ${MAX_PROPOSAL_CONSULT_SECONDS}`,
    );
  }
  return seconds;
}

export function parseCheckpoint(json: string | null): RepoCheckpoint | null {
  return json ? JSON.parse(json) as RepoCheckpoint : null;
}

export function checkpointDigest(checkpoint: RepoCheckpoint): string {
  return sha256(canonicalJson(checkpoint));
}

export function checkpointStateMatches(left: RepoCheckpoint, right: RepoCheckpoint): boolean {
  return left.worktree_id === right.worktree_id
    && left.head_sha === right.head_sha
    && left.branch === right.branch
    && left.algorithm === right.algorithm
    && left.index_sha256 === right.index_sha256
    && left.state_sha256 === right.state_sha256
    && left.dirty === right.dirty;
}

export function requireCompleteGitCheckpoint(checkpoint: RepoCheckpoint): void {
  if (
    checkpoint.source !== "server_observed"
    || checkpoint.algorithm !== "git-state/v1"
    || checkpoint.head_sha === null
    || checkpoint.dirty === null
    || typeof checkpoint.index_sha256 !== "string"
    || !/^[a-f0-9]{64}$/.test(checkpoint.index_sha256)
    || typeof checkpoint.state_sha256 !== "string"
    || !/^[a-f0-9]{64}$/.test(checkpoint.state_sha256)
  ) {
    throw new CollabError(
      "git_checkpoint_incomplete",
      "Acceptance requires a complete server-observed Git checkpoint",
      { worktree_id: checkpoint.worktree_id },
    );
  }
}

/**
 * The repository-relative path a file artifact's uri names inside the worktree,
 * read lexically with no filesystem access: a relative path, an absolute path
 * under the worktree's real root, or a file:// URL of one. Anything else is null.
 */
export function artifactRepositoryPath(uri: string, rootPath: string): string | null {
  let value = uri;
  if (value.startsWith("file:")) {
    try {
      const url = new URL(value);
      if (url.protocol !== "file:" || (url.hostname !== "" && url.hostname !== "localhost")) {
        return null;
      }
      value = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
  }
  if (!value || value.includes("\0") || value.includes("\\")) return null;
  let relative: string;
  if (isAbsolute(value)) {
    const absolute = posix.normalize(value);
    if (!absolute.startsWith(`${rootPath}/`)) return null;
    relative = absolute.slice(rootPath.length + 1);
  } else {
    relative = posix.normalize(value);
  }
  if (
    !relative
    || relative === "."
    || relative === ".."
    || relative.startsWith("../")
    || relative.endsWith("/")
    || relative === ".git"
    || relative.startsWith(".git/")
  ) return null;
  return relative;
}

/** Exact, case-sensitive containment: the path is a scope or lies under one. */
export function pathWithinScopes(path: string, scopes: string[]): boolean {
  return scopes.some((scope) => path === scope || path.startsWith(`${scope}/`));
}

export function gitCheckpointStaleError(
  taskId: string,
  result: RepoCheckpoint,
  observed: RepoCheckpoint,
  refusal: string,
): CollabError {
  const branch = result.branch ? `"${result.branch}"` : "(none: its HEAD was detached)";
  const remedy =
    `Two ways forward. (1) Host commit: exactly one commit on branch ${branch} whose only parent `
    + `is the result checkpoint HEAD ${result.head_sha}, changing only paths inside the task's `
    + "path_scopes, each byte-equal to the newest file artifact this task attached for that uri "
    + "(since its latest request_changes), with the worktree left clean; then review again. "
    + `(2) Re-completion: review task "${taskId}" with outcome "request_changes"; once it is `
    + "claimed again, collab_task_complete captures a fresh result checkpoint for a new review. "
    + "Never amend, reset or rewrite a shared branch to meet (1): if other commits already sit "
    + "on it, use (2).";
  return new CollabError(
    "git_checkpoint_stale",
    `The completion worktree changed after its result checkpoint was captured: ${refusal}. ${remedy}`,
    {
      result_checkpoint: result,
      observed_checkpoint: observed,
      boundary: "checkpoint_validation_is_a_local_observation_not_an_atomic_git_sqlite_lock",
      host_commit_refusal: refusal,
      remedy,
    },
  );
}

export function hydrateLegacyMutationResponse(value: unknown, now: string): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => hydrateLegacyMutationResponse(item, now));
  }
  if (!isRecordValue(value)) return value;
  const hydratedEntries = Object.entries(value).map(([key, item]) => [
    key,
    hydrateLegacyMutationResponse(item, now),
  ]);
  const hydrated = Object.fromEntries(hydratedEntries) as Record<string, unknown>;
  if (
    typeof hydrated.id !== "string"
    || typeof hydrated.workspace_id !== "string"
    || !["open", "claimed", "blocked", "completed"].includes(
      typeof hydrated.status === "string" ? hydrated.status : "",
    )
    || !Array.isArray(hydrated.dependencies)
    || !Array.isArray(hydrated.path_scopes)
    || !Number.isInteger(hydrated.version)
  ) {
    return hydrated;
  }
  const expired =
    hydrated.status === "claimed"
    && typeof hydrated.lease_expires_at === "string"
    && now >= hydrated.lease_expires_at;
  return {
    ...hydrated,
    effective_status: typeof hydrated.effective_status === "string"
      ? hydrated.effective_status
      : expired ? "lease_expired" : hydrated.status,
    work_mode: typeof hydrated.work_mode === "string"
      ? hydrated.work_mode
      : "coordination",
    completion_policy: typeof hydrated.completion_policy === "string"
      ? hydrated.completion_policy
      : "reported",
    review_status: typeof hydrated.review_status === "string"
      ? hydrated.review_status
      : "legacy_unreviewed",
    expected_base_sha: hydrated.expected_base_sha ?? null,
    base_checkpoint: hydrated.base_checkpoint ?? null,
    base_checkpoint_digest: hydratedCheckpointDigest(
      hydrated.base_checkpoint_digest,
      hydrated.base_checkpoint,
    ),
    result_checkpoint: hydrated.result_checkpoint ?? null,
    result_checkpoint_digest: hydratedCheckpointDigest(
      hydrated.result_checkpoint_digest,
      hydrated.result_checkpoint,
    ),
    completion_report_id: hydrated.completion_report_id ?? null,
    assignee_session_id: hydrated.assignee_session_id ?? null,
    assignee_liveness: hydrated.assignee_liveness ?? null,
    claim_worktree_id: hydrated.claim_worktree_id ?? null,
    reported_by: hydrated.reported_by ?? null,
    reported_by_session_id: hydrated.reported_by_session_id ?? null,
    reported_at: hydrated.reported_at ?? null,
    accepted_by: hydrated.accepted_by ?? null,
    accepted_by_session_id: hydrated.accepted_by_session_id ?? null,
    accepted_at: hydrated.accepted_at ?? null,
    review_requested_session_id: hydrated.review_requested_session_id ?? null,
  };
}

export function hydratedCheckpointDigest(stored: unknown, checkpoint: unknown): string | null {
  if (typeof stored === "string") return stored;
  return isRecordValue(checkpoint)
    ? checkpointDigest(checkpoint as unknown as RepoCheckpoint)
    : null;
}

export function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function booleanToSql(value: boolean | null): number | null {
  return value === null ? null : value ? 1 : 0;
}

export function sqlToBoolean(value: number | null): boolean | null {
  return value === null ? null : value !== 0;
}

export function hashSessionToken(token: string): string {
  return sha256(`agenttool.collab/session-token/v1\0${token}`);
}

export function safeDigestEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, "hex");
  const rightBuffer = Buffer.from(right, "hex");
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

export function pragmaNumber(db: Database, name: "application_id" | "user_version"): number {
  const row = db.query(`PRAGMA ${name}`).get() as Record<string, number> | null;
  const value = row?.[name];
  if (!Number.isInteger(value)) {
    throw new CollabError("database_pragma_unavailable", `Could not read PRAGMA ${name}`);
  }
  return value!;
}

export function retrySqliteBusy(operation: () => void): void {
  const deadline = Date.now() + SQLITE_BUSY_RETRY_MS;
  let delay = 10;
  while (true) {
    try {
      operation();
      return;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      const busy =
        code === "SQLITE_BUSY"
        || (error instanceof Error && /database is (?:locked|busy)/i.test(error.message));
      if (!busy || Date.now() >= deadline) throw error;
      const remaining = deadline - Date.now();
      Atomics.wait(
        new Int32Array(new SharedArrayBuffer(4)),
        0,
        0,
        Math.min(delay, remaining),
      );
      delay = Math.min(delay * 2, 100);
    }
  }
}

export function assertSafeDatabaseFile(path: string): void {
  const stat = lstatSync(path);
  if (
    !stat.isFile()
    || stat.isSymbolicLink()
    || stat.nlink !== 1
    || (typeof process.getuid === "function" && stat.uid !== process.getuid())
  ) {
    throw new CollabError(
      "database_file_unsafe",
      "The collaboration database path must be a non-linked regular file owned by this user",
      { path },
    );
  }
}

export function quoteIdentifier(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new CollabError("invalid_sql_identifier", "Invalid internal SQL identifier");
  }
  return `"${value}"`;
}

export function assertDistinctLegacyWorktreeIdentities(
  workspaces: PreparedLegacyWorkspace[],
): void {
  const selectors = [
    {
      field: "worktrees.root_path",
      value: (workspace: PreparedLegacyWorkspace) => workspace.identity.root_path,
    },
    {
      field: "worktrees.id",
      value: (workspace: PreparedLegacyWorkspace) =>
        workspace.identity.checkpoint.worktree_id,
    },
    {
      field: "worktrees.fingerprint",
      value: (workspace: PreparedLegacyWorkspace) =>
        workspace.identity.worktree_fingerprint,
    },
  ] as const;
  const collisions: Array<{ field: string; workspace_ids: string[] }> = [];

  for (const selector of selectors) {
    const groups = new Map<string, string[]>();
    for (const workspace of workspaces) {
      const value = selector.value(workspace);
      const workspaceIds = groups.get(value) ?? [];
      workspaceIds.push(workspace.id);
      groups.set(value, workspaceIds);
    }
    for (const workspaceIds of groups.values()) {
      if (workspaceIds.length < 2) continue;
      collisions.push({
        field: selector.field,
        workspace_ids: workspaceIds.sort(),
      });
    }
  }

  if (collisions.length === 0) return;
  collisions.sort((left, right) => {
    const fieldOrder = left.field < right.field ? -1 : left.field > right.field ? 1 : 0;
    if (fieldOrder !== 0) return fieldOrder;
    const leftIds = left.workspace_ids.join("\0");
    const rightIds = right.workspace_ids.join("\0");
    return leftIds < rightIds ? -1 : leftIds > rightIds ? 1 : 0;
  });
  const workspaceIds = [
    ...new Set(collisions.flatMap((collision) => collision.workspace_ids)),
  ].sort();
  throw new CollabError(
    "migration_identity_collision",
    "Legacy workspaces resolve to the same worktree identity; migration will not merge distinct journals",
    {
      workspace_ids: workspaceIds,
      collisions,
      boundary:
        "v0_3_will_not_merge_distinct_legacy_journals_that_resolve_to_one_worktree",
      required_action:
        "keep_the_original_audit_database_and_use_a_compatible_v0_2_client_or_choose_a_fresh_v0_3_database",
    },
  );
}

export function safeRepositoryIdentity(rootPath: string): RepositoryIdentity {
  try {
    return inspectRepository(rootPath);
  } catch {
    const root = resolve(rootPath);
    const repositoryKey = `local-path:${sha256(root)}`;
    const worktreeId = `wt_${sha256(`${root}\0path:${root}`).slice(0, 24)}`;
    return {
      requested_root_path: root,
      root_path: root,
      repository_key: repositoryKey,
      git_common_dir_hash: null,
      worktree_fingerprint: `path:${sha256(root)}`,
      checkpoint: {
        worktree_id: worktreeId,
        head_sha: null,
        branch: null,
        dirty: null,
        captured_at: new Date().toISOString(),
      },
    };
  }
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function addSeconds(iso: string, seconds: number): string {
  return new Date(new Date(iso).getTime() + seconds * 1_000).toISOString();
}
