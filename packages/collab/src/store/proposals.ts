/** Structured reports, proposals, consent/v1-v2, person desk, passkeys, set-asides, and table voices. */

import { randomUUID } from "node:crypto";

import { canonicalJson } from "../canonical.js";
import { CollabError } from "../errors.js";

import {
  CONSENT_RULE,
  CONSENT_RULE_V2,
  type AiSnapshot,
  type ConsentRule,
  type PasskeyAssertion,
  type PasskeyProof,
  type PersonActBasis,
  type PersonInbox,
  type PersonPasskey,
  type ProposalOrigin,
  type ProposalSetAside,
  type ProposalStatus,
  type ProposalTerms,
  type ProposalVoice,
  type SetAsideBasis,
  type UnreadableProposal,
  type CollabReport,
  type Decision,
  type MutationContext,
  type ReportConfidence,
  type ReportKind,
  type ReportRelation,
  type SessionLiveness,
} from "../protocol.js";
import {
  normalizePasskeyAssertion,
  normalizePasskeyEnrollment,
  passkeyFingerprint,
  personActChallenge,
  verifyPasskeyAssertion,
} from "../passkey.js";
import { aiPosition, proposalBytes } from "../proposal.js";
import {
  challengeContentSha256,
  normalizeSetAsideReason,
  setAsideChallenge,
  setAsideRefusal,
} from "../consent-v2.js";

import { MAX_REPORT_BODY, type CoordinationSessionRow, type ReportRow } from "./types.js";
import {
  MAX_INBOX_PROPOSALS,
  MAX_INBOX_SCAN,
  PERSON_DESK_ACTOR,
  PERSON_DESK_LIMITS,
  PERSON_PASSKEY_ACTOR,
  PERSON_TERMINAL_ACTOR,
  PERSON_VOICE_ID,
  aiSnapshotOf,
  cleanText,
  normalizeActReason,
  normalizeAlsoToSessionIds,
  normalizeEvidenceRefs,
  normalizeMutation,
  normalizeProposalTerms,
  optionalText,
  proposalPersonActFromRow,
  proposalSetAsideFromRow,
  proposalTermsFromRow,
  ruleRequestField,
  sessionLiveness,
  sha256,
  validateEtaInstant,
  validateExpectedHeadSequence,
  validateId,
  validateIdempotencyKey,
  validatePersonAct,
  validateProposalOrigin,
  validateReportConfidence,
  validateReportKind,
  validateReportRelation,
  validateSha256,
  type PersonPasskeyRow,
  type ProposalPersonActRow,
  type ProposalReadContext,
  type ProposalSetAsideRow,
  type ProposalTermsRow,
  type ReportAuthor,
  type ReportInternalInput,
} from "./helpers.js";
import { CollabStoreSessions } from "./sessions.js";

export class CollabStoreProposals extends CollabStoreSessions {
  recordDecision(input: MutationContext & {
    workspace_id: string;
    topic: string;
    decision: string;
    rationale?: string;
  }): Decision {
    const normalized = {
      ...normalizeMutation(input),
      workspace_id: input.workspace_id,
      topic: cleanText(input.topic, "topic", 500),
      decision: cleanText(input.decision, "decision", 4_000),
      rationale: optionalText(input.rationale, "rationale", 4_000),
    };
    return this.mutate(input.workspace_id, normalized.actor, normalized.idempotency_key, "decision.record", normalized, () => {
      this.requireWorkspace(input.workspace_id);
      const id = `decision_${randomUUID()}`;
      const now = this.timestamp();
      this.db.query(`
        INSERT INTO decisions (id, workspace_id, topic, decision, rationale, recorded_by, recorded_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(id, input.workspace_id, normalized.topic, normalized.decision, normalized.rationale, normalized.actor, now);
      const decision = this.requireDecision(id);
      this.appendEvent(input.workspace_id, "decision.recorded", id, normalized.actor, { decision });
      return decision;
    });
  }


  appendReportForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    task_id?: string;
    to_session_id?: string;
    /** Optional additional session IDs to route this report to (payload-only, at most 8). */
    also_to_session_ids?: string[];
    kind: ReportKind;
    body: string;
    evidence_refs?: string[];
    confidence?: ReportConfidence;
    confidence_basis?: string;
    limits?: string;
    relation?: ReportRelation;
    target_report_id?: string;
    authority_scope?: string;
    authority_basis?: string;
    to_person?: boolean;
    /**
     * Optional compare-and-swap, after BitTorrent BEP 44's `cas`: the
     * event_sequence of the last report the caller read. If another session or
     * the person desk posted a report after it, nothing is written and the call
     * is refused with head_moved (returning reports_since and missed_report_ids),
     * so the caller reads what is new and sends again. The caller's own reports
     * and non-report events do not count.
     */
    expected_head_sequence?: number;
    /** Optional time/1 §6 reference-clock ETA (RFC 3339 instant with seconds and timezone). */
    eta_at?: string;
    /** Optional time/1 §6 reference-clock check-back instant (RFC 3339 instant with seconds and timezone). */
    check_back_at?: string;
  }): CollabReport {
    const expectedHead = input.expected_head_sequence === undefined
      ? undefined
      : validateExpectedHeadSequence(input.expected_head_sequence);
    const toSessionId = input.to_session_id
      ? validateId(input.to_session_id, "to_session_id")
      : null;
    const alsoToSessionIds = normalizeAlsoToSessionIds(input.also_to_session_ids, toSessionId);
    const etaAt = input.eta_at === undefined ? undefined : validateEtaInstant(input.eta_at, "eta_at");
    const checkBackAt = input.check_back_at === undefined
      ? undefined
      : validateEtaInstant(input.check_back_at, "check_back_at");
    const kind = validateReportKind(input.kind);
    const normalized = {
      task_id: input.task_id ? validateId(input.task_id, "task_id") : null,
      to_session_id: toSessionId,
      kind,
      body: cleanText(input.body, "body", MAX_REPORT_BODY),
      evidence_refs: normalizeEvidenceRefs(input.evidence_refs ?? []),
      confidence: validateReportConfidence(input.confidence ?? "unknown"),
      confidence_basis: optionalText(input.confidence_basis, "confidence_basis", 2_000),
      limits: optionalText(input.limits, "limits", 2_000),
      relation: validateReportRelation(input.relation ?? "informs"),
      target_report_id: input.target_report_id
        ? validateId(input.target_report_id, "target_report_id")
        : null,
      authority_scope: optionalText(input.authority_scope, "authority_scope", 1_000),
      // A decision with no stated basis is recorded as the session's own.
      authority_basis: optionalText(input.authority_basis, "authority_basis", 2_000) ?? (kind === "decision" ? "self" : null),
      // Present only when set, so earlier idempotency receipts keep their request hash.
      ...(input.to_person === true ? { to_person: true } : {}),
      ...(alsoToSessionIds.length > 0 ? { also_to_session_ids: alsoToSessionIds } : {}),
      ...(etaAt !== undefined ? { eta_at: etaAt } : {}),
      ...(checkBackAt !== undefined ? { check_back_at: checkBackAt } : {}),
    };
    return this.mutateAsSession(
      input,
      input.idempotency_key,
      "report.append.v2",
      // The expected head joins the request hash only when given, for the same reason.
      expectedHead === undefined ? normalized : { ...normalized, expected_head_sequence: expectedHead },
      (session) => {
        this.validateReportInput(session, normalized);
        this.refuseProposalRewrite(normalized);
        if (expectedHead !== undefined) this.requireJournalHead(session.workspace_id, expectedHead, session.id);
        return this.appendReportInternal(session, normalized);
      },
    );
  }


  /**
   * Open a direction-level proposal whose agent position is computed by its
   * rule: consent/v1 unless the host passes the rule it is configured with
   * (AGENTOOL_COLLAB_CONSENT_RULE). The proposal is an ordinary `proposal`
   * report plus additive terms; agreement later binds to `proposal_sha256`,
   * never to the report id.
   */
  openProposalForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    question: string;
    criteria: string;
    extent: string;
    known_conflicts?: string;
    evidence_refs?: string[];
    confidence?: ReportConfidence;
    confidence_basis?: string;
    limits?: string;
    origin?: ProposalOrigin;
    topic?: string;
    consult_seconds?: number;
    task_id?: string;
    supersedes_report_id?: string;
    /** The host's configured rule; the proposal keeps it for good. */
    rule?: ConsentRule;
  }): ProposalStatus {
    const normalized = {
      ...normalizeProposalTerms(input),
      task_id: input.task_id ? validateId(input.task_id, "task_id") : null,
      confidence: validateReportConfidence(input.confidence ?? "unknown"),
      confidence_basis: optionalText(input.confidence_basis, "confidence_basis", 2_000),
      limits: optionalText(input.limits, "limits", 2_000),
      origin: validateProposalOrigin(input.origin ?? "ai"),
      supersedes_report_id: input.supersedes_report_id
        ? validateId(input.supersedes_report_id, "supersedes_report_id")
        : null,
      ...ruleRequestField(input.rule),
    };
    return this.mutateAsSession(input, input.idempotency_key, "proposal.open.v1", normalized, (session) => {
      const reportInput = {
        task_id: normalized.task_id,
        to_session_id: null,
        kind: "proposal" as const,
        body: normalized.question,
        evidence_refs: normalized.evidence_refs,
        confidence: normalized.confidence,
        confidence_basis: normalized.confidence_basis,
        limits: normalized.limits,
        relation: normalized.supersedes_report_id ? "supersedes" as const : "informs" as const,
        target_report_id: normalized.supersedes_report_id,
        authority_scope: null,
        authority_basis: null,
      };
      this.validateReportInput(session, reportInput);
      if (normalized.supersedes_report_id) {
        this.requireOpenToRevision(session.workspace_id, normalized.supersedes_report_id);
      }
      return this.openProposalInternal(session, this.consentVoice(session.id), reportInput, {
        ...normalized,
        rule: normalized.rule ?? CONSENT_RULE,
      });
    });
  }


  /**
   * Open a proposal written at the person desk (`agenttool-collab-host person
   * propose`). The desk does not authenticate the person, so the origin is
   * always `person_relayed`; every agent voice is a voice other than the author's.
   */
  openPersonProposal(input: {
    workspace_id: string;
    idempotency_key: string;
    question: string;
    criteria: string;
    extent: string;
    known_conflicts?: string;
    evidence_refs?: string[];
    topic?: string;
    consult_seconds?: number;
    /** The desk's configured rule; the proposal keeps it for good. */
    rule?: ConsentRule;
  }): ProposalStatus {
    const normalized = { ...normalizeProposalTerms(input), ...ruleRequestField(input.rule) };
    const idempotencyKey = validateIdempotencyKey(input.idempotency_key);
    return this.mutate(input.workspace_id, PERSON_DESK_ACTOR, idempotencyKey, "person.proposal.open.v1", normalized, () => {
      for (const reference of normalized.evidence_refs) this.requireEvidenceRef(input.workspace_id, reference);
      const reportInput = {
        task_id: null,
        to_session_id: null,
        kind: "proposal" as const,
        body: normalized.question,
        evidence_refs: normalized.evidence_refs,
        confidence: "unknown" as const,
        confidence_basis: null,
        limits: PERSON_DESK_LIMITS,
        relation: "informs" as const,
        target_report_id: null,
        authority_scope: null,
        authority_basis: null,
      };
      return this.openProposalInternal(
        { workspace_id: input.workspace_id, actor: PERSON_DESK_ACTOR, id: null },
        PERSON_VOICE_ID,
        reportInput,
        { ...normalized, origin: "person_relayed", supersedes_report_id: null, rule: normalized.rule ?? CONSENT_RULE },
      );
    });
  }


  /** Withdraw a proposal the person desk opened. Only desk proposals; agents withdraw their own. */
  withdrawPersonProposal(input: {
    workspace_id: string;
    idempotency_key: string;
    proposal_report_id: string;
    reason: string;
  }): ProposalStatus {
    const normalized = {
      proposal_report_id: validateId(input.proposal_report_id, "proposal_report_id"),
      reason: cleanText(input.reason, "reason", 2_000),
    };
    const idempotencyKey = validateIdempotencyKey(input.idempotency_key);
    return this.mutate(input.workspace_id, PERSON_DESK_ACTOR, idempotencyKey, "person.proposal.withdraw.v1", normalized, () => {
      const proposal = this.requireReport(normalized.proposal_report_id);
      this.requireProposalTerms(input.workspace_id, proposal.id);
      if (proposal.from_session_id !== null || proposal.from_actor !== PERSON_DESK_ACTOR) {
        throw new CollabError(
          "report_author_mismatch",
          "The desk withdraws only proposals it opened; an agent withdraws its own",
        );
      }
      if (this.proposalRetirement(input.workspace_id, proposal.id)) {
        throw new CollabError("proposal_not_on_table", "This proposal was already withdrawn or superseded");
      }
      this.appendReportInternal({ workspace_id: input.workspace_id, actor: PERSON_DESK_ACTOR, id: null }, {
        task_id: proposal.task_id,
        to_session_id: null,
        kind: "observation",
        body: normalized.reason,
        evidence_refs: [],
        confidence: "unknown",
        confidence_basis: null,
        limits: PERSON_DESK_LIMITS,
        relation: "withdraws",
        target_report_id: proposal.id,
        authority_scope: null,
        authority_basis: null,
        about_proposal_id: proposal.id,
      });
      return this.proposalStatusInternal(input.workspace_id, proposal.id);
    });
  }


  private openProposalInternal(
    author: ReportAuthor,
    authorVoiceId: string,
    reportInput: ReportInternalInput,
    terms: ReturnType<typeof normalizeProposalTerms> & {
      origin: ProposalOrigin;
      supersedes_report_id: string | null;
      rule: ConsentRule;
    },
  ): ProposalStatus {
    const now = this.timestamp();
    const voices = this.liveVoiceSnapshot(author.workspace_id, now);
    const report = this.appendReportInternal(author, reportInput);
    const closesAt = new Date(Date.parse(now) + terms.consult_seconds * 1_000).toISOString();
    const proposalSha256 = sha256(proposalBytes({
      workspace_id: author.workspace_id,
      report_id: report.id,
      task_id: report.task_id,
      question: report.body,
      criteria: terms.criteria,
      extent: terms.extent,
      relies_on: report.evidence_refs,
      known_conflicts: terms.known_conflicts,
      limits: report.limits,
      origin: terms.origin,
      topic: terms.topic,
      closes_at: closesAt,
      supersedes_report_id: terms.supersedes_report_id,
    }, terms.rule));
    const event = this.appendEvent(author.workspace_id, "proposal.opened", report.id, author.actor, {
      rule: terms.rule,
      proposal_sha256: proposalSha256,
      criteria: terms.criteria,
      extent: terms.extent,
      known_conflicts: terms.known_conflicts,
      origin: terms.origin,
      topic: terms.topic,
      closes_at: closesAt,
      voices,
      author_voice_id: authorVoiceId,
    }, author.id);
    this.db.query(`
      INSERT INTO proposal_terms (
        report_id, workspace_id, rule, criteria, extent, known_conflicts, origin,
        topic, closes_at, voices_json, author_voice_id, proposal_sha256,
        opened_event_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      report.id,
      author.workspace_id,
      terms.rule,
      terms.criteria,
      terms.extent,
      terms.known_conflicts,
      terms.origin,
      terms.topic,
      closesAt,
      canonicalJson(voices),
      authorVoiceId,
      proposalSha256,
      event.id,
      now,
    );
    return this.proposalStatusInternal(author.workspace_id, report.id);
  }


  /**
   * Record a person's rejection as relayed by this session. It is forgeable,
   * so it can only pause work; consent is never accepted this way.
   */
  relayProposalRejectionForSession(input: {
    session_id: string;
    session_token: string;
    generation: number;
    idempotency_key: string;
    proposal_report_id: string;
    proposal_sha256: string;
    reason: string;
    expected_head_sequence?: number;
  }): ProposalStatus {
    const expectedHead = input.expected_head_sequence === undefined
      ? undefined
      : validateExpectedHeadSequence(input.expected_head_sequence);
    const normalized = {
      proposal_report_id: validateId(input.proposal_report_id, "proposal_report_id"),
      proposal_sha256: validateSha256(input.proposal_sha256),
      reason: cleanText(input.reason, "reason", 2_000),
    };
    const request = expectedHead === undefined ? normalized : { ...normalized, expected_head_sequence: expectedHead };
    return this.mutateAsSession(input, input.idempotency_key, "proposal.reject.relay.v1", request, (session) => {
      const terms = this.requireProposalTerms(session.workspace_id, normalized.proposal_report_id);
      if (expectedHead !== undefined) this.requireJournalHead(session.workspace_id, expectedHead, session.id);
      return this.recordPersonAct({
        workspace_id: terms.workspace_id,
        proposal_report_id: terms.report_id,
        proposal_sha256: normalized.proposal_sha256,
        act: "reject",
        reason: normalized.reason,
        basis: "relayed_by_session",
        actor: session.actor,
        session_id: session.id,
        proof: null,
        expected_ai_snapshot: null,
      });
    });
  }


  /**
   * The act bytes a passkey signs for this proposal's next person act, and the
   * passkeys that may sign them. Read-only. The bytes bind the agents' position
   * as it stands and the count of earlier person acts, so an assertion records
   * one act once and goes stale if either changes. The same checks as the act
   * run first, so Touch ID is never spent on an act the desk would refuse.
   */
  personActChallenge(input: { proposal_report_id: string; act: "agree" | "reject"; reason?: string }): {
    workspace_id: string;
    proposal_report_id: string;
    proposal_sha256: string;
    act: "agree" | "reject";
    reason: string | null;
    prior_person_acts: number;
    ai_snapshot: AiSnapshot;
    challenge_bytes: string;
    challenge: string;
    passkeys: Array<Pick<PersonPasskey, "credential_id" | "rp_id" | "origin" | "label" | "fingerprint">>;
  } {
    const act = validatePersonAct(input.act);
    const reason = normalizeActReason(act, input.reason);
    const transaction = this.db.transaction(() => {
      const terms = this.requireProposalTermsById(validateId(input.proposal_report_id, "proposal_report_id"));
      const status = this.proposalStatusInternal(terms.workspace_id, terms.report_id);
      this.refuseUnrecordableAct(status, act, "user_verified_passkey");
      const prior = this.personActCount(terms.report_id);
      const aiSnapshot = aiSnapshotOf(status);
      return {
        workspace_id: terms.workspace_id,
        proposal_report_id: terms.report_id,
        proposal_sha256: terms.proposal_sha256,
        act,
        reason,
        prior_person_acts: prior,
        ai_snapshot: aiSnapshot,
        ...personActChallenge({
          act,
          workspace_id: terms.workspace_id,
          proposal_report_id: terms.report_id,
          proposal_sha256: terms.proposal_sha256,
          prior_person_acts: prior,
          reason,
          ai_snapshot: aiSnapshot,
        }),
        passkeys: this.listPersonPasskeys().filter((key) => key.revoked_at === null).map((key) => ({
          credential_id: key.credential_id,
          rp_id: key.rp_id,
          origin: key.origin,
          label: key.label,
          fingerprint: key.fingerprint,
        })),
      };
    });
    return transaction.deferred();
  }


  /**
   * Record a person's act after the host CLI showed these exact proposal bytes
   * and the agents' position on the controlling terminal and read "yes" there.
   * The store re-checks both inside the transaction, so a change since the
   * display refuses instead of recording something the person did not see.
   */
  recordPersonActAtTerminal(input: {
    proposal_report_id: string;
    proposal_sha256: string;
    act: "agree" | "reject";
    reason?: string;
    expected_ai_snapshot: AiSnapshot;
  }): ProposalStatus {
    const act = validatePersonAct(input.act);
    const reason = normalizeActReason(act, input.reason);
    const transaction = this.db.transaction(() => {
      const terms = this.requireProposalTermsById(validateId(input.proposal_report_id, "proposal_report_id"));
      return this.recordPersonAct({
        workspace_id: terms.workspace_id,
        proposal_report_id: terms.report_id,
        proposal_sha256: validateSha256(input.proposal_sha256),
        act,
        reason,
        basis: "controlling_terminal",
        actor: PERSON_TERMINAL_ACTOR,
        session_id: null,
        proof: null,
        expected_ai_snapshot: input.expected_ai_snapshot,
      });
    });
    const status = transaction.immediate();
    this.tightenFileModes();
    return status;
  }


  /** Record a person's act signed by an enrolled passkey; the proof is journaled with it. */
  recordPersonActWithPasskey(input: {
    proposal_report_id: string;
    act: "agree" | "reject";
    reason?: string;
    assertion: PasskeyAssertion;
  }): ProposalStatus {
    const act = validatePersonAct(input.act);
    const reason = normalizeActReason(act, input.reason);
    const assertion = normalizePasskeyAssertion(input.assertion);
    const transaction = this.db.transaction(() => {
      const terms = this.requireProposalTermsById(validateId(input.proposal_report_id, "proposal_report_id"));
      const passkey = this.listPersonPasskeys().find((key) =>
        key.credential_id === assertion.credential_id && key.revoked_at === null
      );
      if (!passkey) {
        throw new CollabError("passkey_not_enrolled", "No active enrolled passkey has this credential id");
      }
      const status = this.proposalStatusInternal(terms.workspace_id, terms.report_id);
      const aiSnapshot = aiSnapshotOf(status);
      const derived = personActChallenge({
        act,
        workspace_id: terms.workspace_id,
        proposal_report_id: terms.report_id,
        proposal_sha256: terms.proposal_sha256,
        prior_person_acts: this.personActCount(terms.report_id),
        reason,
        ai_snapshot: aiSnapshot,
      });
      const { sign_count } = verifyPasskeyAssertion({
        passkey,
        assertion,
        expected_challenge: derived.challenge,
      });
      this.db.query(`UPDATE person_passkeys SET sign_count = ? WHERE credential_id = ?`)
        .run(sign_count, passkey.credential_id);
      return this.recordPersonAct({
        workspace_id: terms.workspace_id,
        proposal_report_id: terms.report_id,
        proposal_sha256: terms.proposal_sha256,
        act,
        reason,
        basis: "user_verified_passkey",
        actor: PERSON_PASSKEY_ACTOR,
        session_id: null,
        proof: {
          ...assertion,
          public_key_spki: passkey.public_key_spki,
          rp_id: passkey.rp_id,
          origin: passkey.origin,
          challenge_bytes: derived.challenge_bytes,
          challenge: derived.challenge,
          sign_count,
        },
        expected_ai_snapshot: aiSnapshot,
      });
    });
    const status = transaction.immediate();
    this.tightenFileModes();
    return status;
  }


  /**
   * consent/v2: the bytes a passkey signs to set aside one standing challenge,
   * the objection as the journal holds it, and why it can be set aside.
   * Read-only. The same checks as the act run first, so the person is never
   * asked to confirm or touch for a set-aside the desk would refuse. The bytes
   * bind the proposal, the challenge's content hash, the reason, the count of
   * earlier person acts and set-asides, and the agents' position as it
   * stands, so one assertion records one set-aside once.
   */
  personSetAsideChallenge(input: { proposal_report_id: string; challenge_report_id: string; reason: unknown }): {
    workspace_id: string;
    proposal_report_id: string;
    proposal_sha256: string;
    act: "set_aside";
    challenge_report_id: string;
    challenge_sha256: string;
    challenger_last_seen_at: string | null;
    reason: string;
    prior_person_acts: number;
    prior_set_asides: number;
    ai_snapshot: AiSnapshot;
    /** The challenge report, its author's name self-declared, shown in full before the act. */
    objection: CollabReport & { author_basis: "self_declared" };
    challenger: ProposalSetAside["challenger"];
    challenge_bytes: string;
    challenge: string;
    passkeys: Array<Pick<PersonPasskey, "credential_id" | "rp_id" | "origin" | "label" | "fingerprint">>;
  } {
    const reason = normalizeSetAsideReason(input.reason);
    const challengeId = validateId(input.challenge_report_id, "challenge_report_id");
    return this.db.transaction(() => {
      const terms = this.requireProposalTermsById(validateId(input.proposal_report_id, "proposal_report_id"));
      const facts = this.setAsideFacts(terms, challengeId, reason);
      return {
        ...facts.bytes,
        act: "set_aside" as const,
        objection: { ...facts.challenge, author_basis: "self_declared" as const },
        challenger: facts.challenger,
        ...setAsideChallenge(facts.bytes),
        passkeys: this.listPersonPasskeys().filter((key) => key.revoked_at === null).map((key) => ({
          credential_id: key.credential_id,
          rp_id: key.rp_id,
          origin: key.origin,
          label: key.label,
          fingerprint: key.fingerprint,
        })),
      };
    }).deferred();
  }


  /**
   * Record a set-aside after the host CLI showed the objection in full, the
   * reason and the exact bytes on the controlling terminal and read "yes"
   * there. Everything is checked again inside the transaction, the
   * challenger's absence and its latest activity included, so a change
   * since the display refuses.
   */
  recordSetAsideAtTerminal(input: {
    proposal_report_id: string;
    proposal_sha256: string;
    challenge_report_id: string;
    challenge_sha256: string;
    /** The challenger's latest activity as the terminal showed it. */
    challenger_last_seen_at: string | null;
    reason: unknown;
    expected_ai_snapshot: AiSnapshot;
  }): ProposalStatus {
    const reason = normalizeSetAsideReason(input.reason);
    const challengeId = validateId(input.challenge_report_id, "challenge_report_id");
    const transaction = this.db.transaction(() => {
      const terms = this.requireProposalTermsById(validateId(input.proposal_report_id, "proposal_report_id"));
      return this.recordSetAside(terms, challengeId, reason, {
        basis: "controlling_terminal",
        actor: PERSON_TERMINAL_ACTOR,
        proof: null,
        proposal_sha256: validateSha256(input.proposal_sha256),
        challenge_sha256: validateSha256(input.challenge_sha256),
        challenger_last_seen_at: input.challenger_last_seen_at,
        expected_ai_snapshot: input.expected_ai_snapshot,
      });
    });
    const status = transaction.immediate();
    this.tightenFileModes();
    return status;
  }


  /** Record a set-aside signed by an enrolled passkey; the proof is journaled with it. */
  recordSetAsideWithPasskey(input: {
    proposal_report_id: string;
    challenge_report_id: string;
    reason: unknown;
    assertion: PasskeyAssertion;
  }): ProposalStatus {
    const reason = normalizeSetAsideReason(input.reason);
    const challengeId = validateId(input.challenge_report_id, "challenge_report_id");
    const assertion = normalizePasskeyAssertion(input.assertion);
    const transaction = this.db.transaction(() => {
      const terms = this.requireProposalTermsById(validateId(input.proposal_report_id, "proposal_report_id"));
      const passkey = this.listPersonPasskeys().find((key) =>
        key.credential_id === assertion.credential_id && key.revoked_at === null
      );
      if (!passkey) {
        throw new CollabError("passkey_not_enrolled", "No active enrolled passkey has this credential id");
      }
      // The refusals first: a replayed or stale assertion is answered by what changed.
      const facts = this.setAsideFacts(terms, challengeId, reason);
      const derived = setAsideChallenge(facts.bytes);
      const { sign_count } = verifyPasskeyAssertion({ passkey, assertion, expected_challenge: derived.challenge });
      this.db.query(`UPDATE person_passkeys SET sign_count = ? WHERE credential_id = ?`)
        .run(sign_count, passkey.credential_id);
      return this.recordSetAside(terms, challengeId, reason, {
        basis: "user_verified_passkey",
        actor: PERSON_PASSKEY_ACTOR,
        proof: {
          ...assertion,
          public_key_spki: passkey.public_key_spki,
          rp_id: passkey.rp_id,
          origin: passkey.origin,
          challenge_bytes: derived.challenge_bytes,
          challenge: derived.challenge,
          sign_count,
        },
        proposal_sha256: facts.bytes.proposal_sha256,
        challenge_sha256: facts.bytes.challenge_sha256,
        challenger_last_seen_at: facts.bytes.challenger_last_seen_at,
        expected_ai_snapshot: facts.bytes.ai_snapshot,
      });
    });
    const status = transaction.immediate();
    this.tightenFileModes();
    return status;
  }


  /**
   * For the person desk's reads: each standing challenge on each consent/v2
   * proposal given, whether it can be set aside now and, when not, the
   * refusal the act would give. Consent/v1 proposals are left out: they have
   * no set-aside. Read-only, one snapshot.
   */
  personSetAsideOptions(workspaceId: string, proposalIds: readonly string[]): Record<string, Array<{
    challenge_report_id: string;
    by: { session: string | null; name: string; basis: "self_declared" };
    can_set_aside: boolean;
    refusal: { error: string; message: string } | null;
    challenger: ProposalSetAside["challenger"] & { live_sessions: Array<{ id: string; actor: string; last_seen_at: string }> };
  }>> {
    this.requireWorkspace(workspaceId);
    return this.db.transaction(() => {
      const options: ReturnType<CollabStoreProposals["personSetAsideOptions"]> = {};
      for (const proposalId of proposalIds) {
        const terms = this.requireProposalTerms(workspaceId, validateId(proposalId, "proposal_report_id"));
        if (terms.rule !== CONSENT_RULE_V2) continue;
        const status = this.proposalStatusInternal(workspaceId, terms.report_id);
        options[terms.report_id] = status.ai.unresolved_challenge_report_ids.map((challengeId) => {
          const challenge = this.requireReport(challengeId);
          const presence = this.challengerPresence(workspaceId, challenge.from_session_id);
          let refusal: { error: string; message: string } | null = null;
          try {
            this.refuseUnrecordableSetAside(status, challenge, presence);
          } catch (error) {
            if (!(error instanceof CollabError)) throw error;
            refusal = { error: error.code, message: error.message };
          }
          return {
            challenge_report_id: challengeId,
            by: { session: challenge.from_session_id, name: challenge.from_actor, basis: "self_declared" as const },
            can_set_aside: refusal === null,
            refusal,
            challenger: presence,
          };
        });
      }
      return options;
    }).deferred();
  }


  /** Enrol a passkey after the host CLI confirmed it at the controlling terminal. */
  enrollPersonPasskey(input: {
    credential_id: string;
    public_key_spki: string;
    algorithm: number;
    rp_id: string;
    origin: string;
    label?: string | null;
  }): PersonPasskey {
    const enrollment = normalizePasskeyEnrollment(input);
    const transaction = this.db.transaction(() => {
      if (this.db.query(`SELECT 1 FROM person_passkeys WHERE credential_id = ?`).get(enrollment.credential_id)) {
        throw new CollabError("passkey_already_enrolled", "This credential id is already enrolled");
      }
      this.db.query(`
        INSERT INTO person_passkeys (
          credential_id, public_key_spki, algorithm, rp_id, origin, label,
          fingerprint, sign_count, enrolled_at, revoked_at
        ) VALUES (?, ?, -7, ?, ?, ?, ?, 0, ?, NULL)
      `).run(
        enrollment.credential_id,
        enrollment.public_key_spki,
        enrollment.rp_id,
        enrollment.origin,
        enrollment.label,
        passkeyFingerprint(enrollment.public_key_spki),
        this.timestamp(),
      );
    });
    transaction.immediate();
    this.tightenFileModes();
    return this.listPersonPasskeys().find((key) => key.credential_id === enrollment.credential_id)!;
  }


  listPersonPasskeys(): PersonPasskey[] {
    return (this.db.query(`SELECT * FROM person_passkeys ORDER BY enrolled_at, credential_id`)
      .all() as PersonPasskeyRow[]).map((row) => ({ ...row, algorithm: -7 as const }));
  }


  revokePersonPasskey(credentialId: string): PersonPasskey {
    const transaction = this.db.transaction(() => {
      const changed = this.db.query(`
        UPDATE person_passkeys SET revoked_at = ? WHERE credential_id = ? AND revoked_at IS NULL
      `).run(this.timestamp(), credentialId);
      if (changed.changes === 0) {
        throw new CollabError("passkey_not_enrolled", "No active enrolled passkey has this credential id");
      }
    });
    transaction.immediate();
    this.tightenFileModes();
    return this.listPersonPasskeys().find((key) => key.credential_id === credentialId)!;
  }


  /**
   * A note written at the person desk. It informs; it authorises nothing, and
   * the desk does not authenticate the person. A note about a proposal is
   * routed to its author session, or for a desk proposal to every consulted voice.
   */
  appendPersonNote(input: {
    workspace_id: string;
    idempotency_key: string;
    body: string;
    proposal_report_id?: string;
    to_session_id?: string;
  }): CollabReport {
    const explicitTo = input.to_session_id
      ? validateId(input.to_session_id, "to_session_id")
      : undefined;
    const normalized = {
      body: cleanText(input.body, "body", MAX_REPORT_BODY),
      proposal_report_id: input.proposal_report_id
        ? validateId(input.proposal_report_id, "proposal_report_id")
        : null,
      // Present only when set, so earlier idempotency receipts keep their request hash.
      ...(explicitTo !== undefined ? { to_session_id: explicitTo } : {}),
    };
    const idempotencyKey = validateIdempotencyKey(input.idempotency_key);
    return this.mutate(input.workspace_id, PERSON_DESK_ACTOR, idempotencyKey, "person.note.v1", normalized, () => {
      let toSessionId: string | null = null;
      if (normalized.proposal_report_id) {
        const terms = this.requireProposalTerms(input.workspace_id, normalized.proposal_report_id);
        toSessionId = this.requireReport(terms.report_id).from_session_id;
      }
      if (explicitTo !== undefined) {
        const target = this.requireCoordinationSessionRow(explicitTo);
        if (target.workspace_id !== input.workspace_id) {
          throw new CollabError("report_target_mismatch", "Report target is in another workspace");
        }
        toSessionId = explicitTo;
      }
      return this.appendReportInternal({ workspace_id: input.workspace_id, actor: PERSON_DESK_ACTOR, id: null }, {
        task_id: null,
        to_session_id: toSessionId,
        kind: "observation",
        body: normalized.body,
        evidence_refs: normalized.proposal_report_id ? [`report:${normalized.proposal_report_id}`] : [],
        confidence: "unknown",
        confidence_basis: null,
        limits: PERSON_DESK_LIMITS,
        relation: "informs",
        target_report_id: null,
        authority_scope: null,
        authority_basis: null,
        ...(normalized.proposal_report_id ? { about_proposal_id: normalized.proposal_report_id } : {}),
      });
    });
  }


  /**
   * What waits on the person in one workspace: settled proposals with no
   * person act yet, newest first, and reports agents addressed to the person.
   * Read-only. A proposal whose stored terms cannot be read is listed apart
   * instead of failing the whole inbox.
   */
  personInbox(workspaceId: string): PersonInbox {
    this.requireWorkspace(workspaceId);
    const transaction = this.db.transaction(() => {
      const context = this.proposalReadContext(workspaceId);
      const settled = new Set(["consented", "split", "lapsed"]);
      const candidates = this.db.query(`
        SELECT t.report_id FROM proposal_terms t JOIN reports r ON r.id = t.report_id
        WHERE t.workspace_id = ?
          AND NOT EXISTS (SELECT 1 FROM proposal_person_acts a WHERE a.proposal_report_id = t.report_id)
        ORDER BY r.event_sequence DESC
        LIMIT ?
      `).all(workspaceId, MAX_INBOX_SCAN) as Array<{ report_id: string }>;
      const awaiting: ProposalStatus[] = [];
      const unreadable: UnreadableProposal[] = [];
      for (const row of candidates) {
        if (awaiting.length >= MAX_INBOX_PROPOSALS) break;
        const status = this.readProposalStatus(context, row.report_id, unreadable);
        if (status && settled.has(status.ai.position)) awaiting.push(status);
      }
      const addressed = this.hydrateReports(
        workspaceId,
        this.db.query(`
          SELECT r.* FROM person_addressed_reports p JOIN reports r ON r.id = p.report_id
          WHERE p.workspace_id = ? ORDER BY r.event_sequence DESC LIMIT 50
        `).all(workspaceId) as ReportRow[],
      );
      return { workspace_id: workspaceId, awaiting_person: awaiting, addressed_reports: addressed, unreadable };
    });
    return transaction.deferred();
  }


  /** Counts across every workspace, for a badge. Read-only. */
  personInboxSummary(): Array<{ workspace_id: string; awaiting_person: number; addressed_reports: number; latest_report_id: string | null }> {
    return this.listWorkspaces().map((workspace) => {
      const inbox = this.personInbox(workspace.id);
      return {
        workspace_id: workspace.id,
        awaiting_person: inbox.awaiting_person.length,
        addressed_reports: inbox.addressed_reports.length,
        latest_report_id: inbox.addressed_reports[0]?.id ?? null,
      };
    });
  }


  /** Read one proposal's consent status. Never refreshes liveness or cursors. */
  proposalStatus(workspaceId: string, proposalReportId: string): ProposalStatus {
    this.requireWorkspace(workspaceId);
    const id = validateId(proposalReportId, "proposal_report_id");
    this.requireProposalTerms(workspaceId, id);
    return this.db.transaction(() => this.proposalStatusInternal(workspaceId, id)).deferred();
  }


  /** Read a proposal's status by its report id alone, for the person desk. */
  proposalStatusById(proposalReportId: string): ProposalStatus {
    const terms = this.requireProposalTermsById(validateId(proposalReportId, "proposal_report_id"));
    return this.db.transaction(() => this.proposalStatusInternal(terms.workspace_id, terms.report_id)).deferred();
  }


  /**
   * The most recently opened proposals, newest first, in any position. A row
   * whose stored terms cannot be read is listed in `unreadable`, not thrown.
   */
  listProposalStatuses(workspaceId: string, options: { limit?: number } = {}): {
    proposals: ProposalStatus[];
    unreadable: UnreadableProposal[];
  } {
    this.requireWorkspace(workspaceId);
    const limit = options.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new CollabError("invalid_limit", "Proposal limit must be between 1 and 50");
    }
    return this.db.transaction(() => {
      const context = this.proposalReadContext(workspaceId);
      const rows = this.db.query(`
        SELECT t.report_id FROM proposal_terms t
        JOIN reports r ON r.id = t.report_id
        WHERE t.workspace_id = ?
        ORDER BY r.event_sequence DESC
        LIMIT ?
      `).all(workspaceId, limit) as Array<{ report_id: string }>;
      const unreadable: UnreadableProposal[] = [];
      const proposals = rows
        .map((row) => this.readProposalStatus(context, row.report_id, unreadable))
        .filter((status): status is ProposalStatus => status !== null);
      return { proposals, unreadable };
    }).deferred();
  }


  protected readProposalStatus(
    context: ProposalReadContext,
    reportId: string,
    unreadable: UnreadableProposal[],
  ): ProposalStatus | null {
    try {
      return this.proposalStatusInternal(context.workspaceId, reportId, context);
    } catch (error) {
      if (!(error instanceof CollabError)) throw error;
      unreadable.push({ proposal_report_id: reportId, error: error.code });
      return null;
    }
  }


  /**
   * The checks an act must pass, shared by the challenge (before Touch ID) and
   * the record. Agreement needs the agents' consent and never comes relayed.
   * An authenticated rejection may follow a relayed one; nothing else repeats.
   */
  private refuseUnrecordableAct(status: ProposalStatus, act: "agree" | "reject", basis: PersonActBasis): void {
    if (status.ai.position === "withdrawn" || status.ai.position === "superseded") {
      throw new CollabError(
        "proposal_not_on_table",
        "A withdrawn or superseded proposal is no longer on the table",
        { position: status.ai.position, obsoleted_by_report_id: status.ai.obsoleted_by_report_id },
      );
    }
    const latest = status.person.acts.at(-1) ?? null;
    if (act === "agree") {
      if (basis === "relayed_by_session") {
        throw new CollabError("consent_not_relayable", "A person's agreement is never recorded through a session");
      }
      if (status.ai.position !== "consented") {
        throw new CollabError(
          "ai_not_consented",
          "The agents have not consented; a person agrees only after they settle",
          { position: status.ai.position },
        );
      }
      if (latest?.act === "agree") {
        throw new CollabError("already_agreed", "The latest person act already agrees to these bytes");
      }
      return;
    }
    if (latest?.act === "reject" && (basis === "relayed_by_session" || latest.basis !== "relayed_by_session")) {
      throw new CollabError("already_rejected", "The latest person act already rejects these bytes");
    }
  }


  /**
   * Append one person act inside the caller's transaction. Either act needs
   * the exact current bytes, a proposal still on the table and, when given,
   * the same agents' position the person was shown.
   */
  private recordPersonAct(input: {
    workspace_id: string;
    proposal_report_id: string;
    proposal_sha256: string;
    act: "agree" | "reject";
    reason: string | null;
    basis: PersonActBasis;
    actor: string;
    session_id: string | null;
    proof: PasskeyProof | null;
    expected_ai_snapshot: AiSnapshot | null;
  }): ProposalStatus {
    const current = this.proposalStatusInternal(input.workspace_id, input.proposal_report_id);
    if (current.proposal_sha256 !== input.proposal_sha256) {
      throw new CollabError(
        "proposal_hash_mismatch",
        "The act names different proposal bytes; read the proposal status again",
        { proposal_sha256: current.proposal_sha256 },
      );
    }
    this.refuseUnrecordableAct(current, input.act, input.basis);
    const aiSnapshot = aiSnapshotOf(current);
    if (input.expected_ai_snapshot && canonicalJson(input.expected_ai_snapshot) !== canonicalJson(aiSnapshot)) {
      throw new CollabError(
        "ai_position_changed",
        "The agents' position changed since it was shown; read the proposal status again",
        { ai_snapshot: aiSnapshot },
      );
    }
    const id = `person_act_${randomUUID()}`;
    const now = this.timestamp();
    const personAct = {
      id,
      proposal_report_id: input.proposal_report_id,
      proposal_sha256: input.proposal_sha256,
      act: input.act,
      party: "person" as const,
      basis: input.basis,
      reason: input.reason,
      relayed_by_session_id: input.basis === "relayed_by_session" ? input.session_id : null,
      ai_snapshot: aiSnapshot,
      proof: input.proof,
    };
    const event = this.appendEvent(
      input.workspace_id,
      input.act === "agree" ? "proposal.agreed" : "proposal.rejected",
      input.proposal_report_id,
      input.actor,
      { person_act: personAct },
      input.session_id,
    );
    this.db.query(`
      INSERT INTO proposal_person_acts (
        id, workspace_id, proposal_report_id, proposal_sha256, act, party, basis,
        reason, relayed_by_session_id, ai_snapshot_json, proof_json, created_at, event_sequence
      ) VALUES (?, ?, ?, ?, ?, 'person', ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.workspace_id,
      input.proposal_report_id,
      input.proposal_sha256,
      input.act,
      input.basis,
      input.reason,
      personAct.relayed_by_session_id,
      canonicalJson(aiSnapshot),
      input.proof ? canonicalJson(input.proof) : null,
      now,
      event.sequence,
    );
    return this.proposalStatusInternal(input.workspace_id, input.proposal_report_id);
  }


  /**
   * What a set-aside of this challenge would sign, after every check the act
   * makes. Inside the caller's transaction.
   */
  private setAsideFacts(terms: ProposalTerms, challengeId: string, reason: string): {
    status: ProposalStatus;
    challenge: CollabReport;
    challenger: ProposalSetAside["challenger"];
    bytes: Parameters<typeof setAsideChallenge>[0];
  } {
    const status = this.proposalStatusInternal(terms.workspace_id, terms.report_id);
    const row = this.db.query(`SELECT * FROM reports WHERE id = ?`).get(challengeId) as ReportRow | null;
    const challenge = row ? this.hydrateReport(row) : null;
    const presence = this.challengerPresence(terms.workspace_id, challenge?.from_session_id ?? null);
    this.refuseUnrecordableSetAside(status, challenge, presence);
    return {
      status,
      challenge: challenge!,
      challenger: { voice_id: presence.voice_id, session_ids: presence.session_ids, last_seen_at: presence.last_seen_at },
      bytes: {
        workspace_id: terms.workspace_id,
        proposal_report_id: terms.report_id,
        proposal_sha256: terms.proposal_sha256,
        challenge_report_id: challengeId,
        challenge_sha256: challengeContentSha256(challenge!),
        challenger_last_seen_at: presence.last_seen_at,
        reason,
        prior_person_acts: this.personActCount(terms.report_id),
        prior_set_asides: this.setAsideCount(terms.workspace_id, terms.report_id),
        ai_snapshot: aiSnapshotOf(status),
      },
    };
  }


  /**
   * The checks a set-aside must pass, shared by the challenge, the options
   * the desk lists, and the record. Only the person reaches them, and only
   * through the terminal or a passkey: no session path and no MCP tool exists.
   */
  private refuseUnrecordableSetAside(
    status: ProposalStatus,
    challenge: CollabReport | null,
    presence: { live_sessions: Array<{ id: string; actor: string; last_seen_at: string }> },
  ): void {
    const proposalId = status.proposal.id;
    if (status.rule !== CONSENT_RULE_V2) {
      throw setAsideRefusal("rule_has_no_set_aside", { proposal_report_id: proposalId, rule: status.rule });
    }
    if (status.ai.position === "withdrawn" || status.ai.position === "superseded") {
      throw setAsideRefusal("proposal_not_on_table", {
        position: status.ai.position,
        obsoleted_by_report_id: status.ai.obsoleted_by_report_id,
      });
    }
    if (
      !challenge
      || challenge.workspace_id !== status.proposal.workspace_id
      || challenge.relation !== "challenges"
      || challenge.target_report_id !== proposalId
    ) {
      throw setAsideRefusal("challenge_not_standing", {
        challenge_report_id: challenge?.id ?? null,
        challenge_state: "not_a_challenge_to_this_proposal",
      }, "That report is not a challenge to this proposal");
    }
    const earlier = (status.set_asides ?? []).find((entry) => entry.challenge_report_id === challenge.id);
    if (earlier) {
      throw setAsideRefusal("already_set_aside", {
        challenge_report_id: challenge.id,
        set_aside_id: earlier.id,
        set_aside_at: earlier.created_at,
      });
    }
    if (!status.ai.unresolved_challenge_report_ids.includes(challenge.id)) {
      throw setAsideRefusal("challenge_not_standing", {
        challenge_report_id: challenge.id,
        challenge_state: "withdrawn_or_lifted_by_its_voice",
      }, "That challenge no longer stands: it was withdrawn or lifted by its own voice");
    }
    if (presence.live_sessions.length > 0) {
      throw setAsideRefusal("challenger_present", {
        challenge_report_id: challenge.id,
        live_sessions: presence.live_sessions,
      });
    }
  }


  /** Append one set-aside inside the caller's transaction, after the checks run again. */
  private recordSetAside(
    terms: ProposalTerms,
    challengeId: string,
    reason: string,
    act: {
      basis: SetAsideBasis;
      actor: string;
      proof: PasskeyProof | null;
      proposal_sha256: string;
      challenge_sha256: string;
      challenger_last_seen_at: string | null;
      expected_ai_snapshot: AiSnapshot;
    },
  ): ProposalStatus {
    if (act.proposal_sha256 !== terms.proposal_sha256) {
      throw setAsideRefusal("proposal_hash_mismatch", { proposal_sha256: terms.proposal_sha256 });
    }
    const facts = this.setAsideFacts(terms, challengeId, reason);
    if (act.challenge_sha256 !== facts.bytes.challenge_sha256) {
      throw setAsideRefusal("challenge_hash_mismatch", { challenge_sha256: facts.bytes.challenge_sha256 });
    }
    // Absent now is not enough: a voice that came and went since the display may have said more.
    if (act.challenger_last_seen_at !== facts.bytes.challenger_last_seen_at) {
      throw setAsideRefusal("challenger_changed", {
        challenge_report_id: challengeId,
        shown_last_seen_at: act.challenger_last_seen_at,
        last_seen_at: facts.bytes.challenger_last_seen_at,
      });
    }
    if (canonicalJson(act.expected_ai_snapshot) !== canonicalJson(facts.bytes.ai_snapshot)) {
      throw setAsideRefusal("ai_position_changed", { ai_snapshot: facts.bytes.ai_snapshot });
    }
    const record = {
      id: `set_aside_${randomUUID()}`,
      proposal_report_id: terms.report_id,
      proposal_sha256: terms.proposal_sha256,
      challenge_report_id: challengeId,
      challenge_sha256: facts.bytes.challenge_sha256,
      party: "person" as const,
      basis: act.basis,
      reason,
      prior_person_acts: facts.bytes.prior_person_acts,
      prior_set_asides: facts.bytes.prior_set_asides,
      ai_snapshot: facts.bytes.ai_snapshot,
      challenger: facts.challenger,
      proof: act.proof,
    };
    const event = this.appendEvent(
      terms.workspace_id,
      "proposal.challenge_set_aside",
      terms.report_id,
      act.actor,
      { set_aside: record },
    );
    this.db.query(`
      INSERT INTO proposal_set_asides (
        id, workspace_id, proposal_report_id, challenge_report_id, set_aside_json, created_at, event_sequence
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(record.id, terms.workspace_id, terms.report_id, challengeId, canonicalJson(record), event.occurred_at, event.sequence);
    return this.proposalStatusInternal(terms.workspace_id, terms.report_id);
  }


  /**
   * The challenger's voice and every session of it in the workspace. "Live"
   * is sessionLiveness, the notion the voice snapshot uses, so a session that
   * crashed without ending stops blocking once its liveness lapses. A
   * challenge with no session has no voice that could ever lift it.
   */
  private challengerPresence(workspaceId: string, challengerSessionId: string | null): ProposalSetAside["challenger"] & {
    live_sessions: Array<{ id: string; actor: string; last_seen_at: string }>;
  } {
    if (challengerSessionId === null) return { voice_id: null, session_ids: [], last_seen_at: null, live_sessions: [] };
    const observedAt = this.timestamp();
    const voice = this.consentVoice(challengerSessionId);
    const members = (this.db.query(`
      SELECT id, actor, status, last_seen_at FROM coordination_sessions WHERE workspace_id = ? ORDER BY id
    `).all(workspaceId) as Array<Pick<CoordinationSessionRow, "id" | "actor" | "status" | "last_seen_at">>)
      .filter((row) => this.consentVoice(row.id) === voice);
    return {
      voice_id: voice,
      session_ids: members.map((row) => row.id),
      last_seen_at: members.map((row) => row.last_seen_at).sort().at(-1) ?? null,
      live_sessions: members
        .filter((row) => sessionLiveness(row, observedAt) === "live")
        .map((row) => ({ id: row.id, actor: row.actor, last_seen_at: row.last_seen_at })),
    };
  }


  private setAsideCount(workspaceId: string, proposalReportId: string): number {
    return (this.db.query(`SELECT COUNT(*) AS count FROM proposal_set_asides WHERE workspace_id = ? AND proposal_report_id = ?`)
      .get(workspaceId, proposalReportId) as { count: number }).count;
  }


  /** A proposal's set-asides in journal order, as the journal recorded them. */
  protected proposalSetAsides(workspaceId: string, proposalReportId: string): ProposalSetAside[] {
    // Only rows naming a challenge to this very proposal: the act checks it,
    // and a row that says otherwise is not read as setting anything aside.
    return (this.db.query(`
      SELECT s.* FROM proposal_set_asides s
      JOIN reports r ON r.id = s.challenge_report_id
        AND r.workspace_id = s.workspace_id AND r.target_report_id = s.proposal_report_id AND r.relation = 'challenges'
      WHERE s.workspace_id = ? AND s.proposal_report_id = ? ORDER BY s.event_sequence
    `).all(workspaceId, proposalReportId) as ProposalSetAsideRow[]).map(proposalSetAsideFromRow);
  }


  private personActCount(proposalReportId: string): number {
    return (this.db.query(`SELECT COUNT(*) AS count FROM proposal_person_acts WHERE proposal_report_id = ?`)
      .get(proposalReportId) as { count: number }).count;
  }


  private requireProposalTermsById(reportId: string): ProposalTerms {
    const row = this.db.query(`SELECT workspace_id FROM proposal_terms WHERE report_id = ?`)
      .get(reportId) as { workspace_id: string } | null;
    if (!row) {
      throw new CollabError(
        "proposal_not_found",
        "No proposal with consent terms has this report id",
        { proposal_report_id: reportId },
      );
    }
    return this.requireProposalTerms(row.workspace_id, reportId);
  }


  /** One read of the workspace's obsoletions and voices, shared by every status in a call. */
  protected proposalReadContext(workspaceId: string): ProposalReadContext {
    return { workspaceId, obsoleted: this.activeObsoletionTargets(workspaceId), voices: new Map() };
  }


  /**
   * A proposal leaves the table for good at its first withdrawal, correction
   * or supersession, even if that relation is later withdrawn itself, so an
   * ended agreement can never come back without a new proposal.
   */
  private proposalRetirement(workspaceId: string, reportId: string): {
    id: string;
    relation: ReportRelation;
    event_sequence: number;
  } | null {
    return this.db.query(`
      SELECT id, relation, event_sequence FROM reports
      WHERE workspace_id = ? AND target_report_id = ?
        AND relation IN ('withdraws', 'corrects', 'supersedes')
      ORDER BY event_sequence
      LIMIT 1
    `).get(workspaceId, reportId) as { id: string; relation: ReportRelation; event_sequence: number } | null;
  }


  /**
   * Challenges to a proposal that still stand. Under consent/v1 a challenge is
   * settled only by its own voice: a `resolves` from that voice, or the
   * challenger withdrawing it. Another voice, the author included, cannot
   * settle someone else's soft veto. consent/v2 adds one clause: a challenge
   * the person set aside (`setAside`, empty under consent/v1) no longer stands.
   */
  private standingProposalChallenges(
    context: ProposalReadContext,
    reportId: string,
    setAside: ReadonlySet<string> = new Set(),
  ): string[] {
    const challenges = this.db.query(`
      SELECT id, from_session_id FROM reports
      WHERE workspace_id = ? AND target_report_id = ? AND relation = 'challenges'
      ORDER BY event_sequence
    `).all(context.workspaceId, reportId) as Array<{ id: string; from_session_id: string | null }>;
    const standing: string[] = [];
    for (const challenge of challenges) {
      if (context.obsoleted.has(challenge.id)) continue;
      const answers = this.db.query(`
        SELECT id, relation, from_session_id FROM reports
        WHERE workspace_id = ? AND target_report_id = ? AND relation = 'resolves'
      `).all(context.workspaceId, challenge.id) as Array<{ id: string; relation: ReportRelation; from_session_id: string | null }>;
      const challengerVoice = challenge.from_session_id ? this.consentVoice(challenge.from_session_id, context) : null;
      const resolved = challengerVoice !== null && answers.some((answer) =>
        !context.obsoleted.has(answer.id)
        && answer.from_session_id !== null
        && this.consentVoice(answer.from_session_id, context) === challengerVoice
      );
      if (!resolved && !setAside.has(challenge.id)) standing.push(challenge.id);
    }
    return standing;
  }


  protected proposalStatusInternal(
    workspaceId: string,
    reportId: string,
    context: ProposalReadContext = this.proposalReadContext(workspaceId),
  ): ProposalStatus {
    const proposal = this.requireReport(reportId);
    const terms = this.requireProposalTerms(workspaceId, reportId);
    const bytes = proposalBytes({
      workspace_id: workspaceId,
      report_id: proposal.id,
      task_id: proposal.task_id,
      question: proposal.body,
      criteria: terms.criteria,
      extent: terms.extent,
      relies_on: proposal.evidence_refs,
      known_conflicts: terms.known_conflicts,
      limits: proposal.limits,
      origin: terms.origin,
      topic: terms.topic,
      closes_at: terms.closes_at,
      supersedes_report_id: proposal.relation === "supersedes" ? proposal.target_report_id : null,
    }, terms.rule);
    if (sha256(bytes) !== terms.proposal_sha256) {
      throw new CollabError(
        "proposal_terms_invalid",
        "Stored proposal bytes no longer match their recorded hash",
        { proposal_report_id: reportId },
      );
    }
    const retirement = this.proposalRetirement(workspaceId, reportId);
    const supports = (this.db.query(`
      SELECT id, from_session_id FROM reports
      WHERE workspace_id = ? AND target_report_id = ? AND relation = 'supports'
      ORDER BY event_sequence
    `).all(workspaceId, reportId) as Array<{ id: string; from_session_id: string | null }>)
      .filter((support) => support.from_session_id !== null && !context.obsoleted.has(support.id));
    // A consent/v1 proposal never gains a set-aside, whatever the table holds.
    const setAsides = terms.rule === CONSENT_RULE_V2 ? this.proposalSetAsides(workspaceId, reportId) : null;
    const challengeIds = this.standingProposalChallenges(
      context,
      reportId,
      new Set(setAsides?.map((entry) => entry.challenge_report_id) ?? []),
    );
    const computed = aiPosition({
      now: this.timestamp(),
      closes_at: terms.closes_at,
      obsoleted: retirement
        ? (retirement.relation === "withdraws" ? "withdrawn" : "superseded")
        : null,
      unresolved_challenge: challengeIds.length > 0,
      author_voice_id: terms.author_voice_id,
      snapshot_voice_ids: terms.voices.map((voice) => voice.voice_id),
      support_voice_ids: supports.map((support) => this.consentVoice(support.from_session_id!, context)),
    });
    const acts = (this.db.query(`
      SELECT * FROM proposal_person_acts
      WHERE workspace_id = ? AND proposal_report_id = ?
      ORDER BY event_sequence
    `).all(workspaceId, reportId) as ProposalPersonActRow[]).map(proposalPersonActFromRow);
    const latest = acts.at(-1) ?? null;
    const state = latest === null ? "awaiting" : latest.act === "agree" ? "agreed" : "rejected";
    const agreement = latest?.act === "agree" ? latest : null;
    return {
      rule: terms.rule,
      proposal,
      terms,
      proposal_bytes: bytes,
      proposal_sha256: terms.proposal_sha256,
      ai: {
        position: computed.position,
        closed: computed.closed,
        unresolved_challenge_report_ids: challengeIds,
        qualifying_support_report_ids: computed.qualifying_support_indexes.map((index) => supports[index]!.id),
        awaiting_voice_ids: computed.awaiting_voice_ids,
        obsoleted_by_report_id: retirement?.id ?? null,
        basis: "computed_from_journal",
      },
      person: { state, acts },
      // Present only under consent/v2, so a consent/v1 status keeps its exact shape.
      ...(setAsides ? { set_asides: setAsides } : {}),
      agreement,
      may_proceed: agreement !== null && retirement === null,
      authority_boundary: "an_agreement_authorises_only_the_proposal_extent",
    };
  }


  protected requireProposalTerms(workspaceId: string, reportId: string): ProposalTerms {
    const row = this.db.query(`
      SELECT * FROM proposal_terms WHERE workspace_id = ? AND report_id = ?
    `).get(workspaceId, reportId) as ProposalTermsRow | null;
    if (!row) {
      throw new CollabError(
        "proposal_not_found",
        "No proposal with consent terms has this report id in this workspace",
        { proposal_report_id: reportId },
      );
    }
    return proposalTermsFromRow(row);
  }


  /** A revision can only replace a proposal that is still on the table. */
  protected requireOpenToRevision(workspaceId: string, reportId: string): void {
    const terms = this.db.query(`
      SELECT 1 FROM proposal_terms WHERE workspace_id = ? AND report_id = ?
    `).get(workspaceId, reportId);
    if (!terms) return;
    if (this.proposalRetirement(workspaceId, reportId)) {
      throw new CollabError(
        "proposal_not_on_table",
        "This proposal was already withdrawn or superseded",
        { proposal_report_id: reportId },
      );
    }
  }


  /**
   * Terms are fixed by their hash: revise by opening a new proposal instead.
   * A retirement is final, so the relation that retired a proposal cannot be
   * withdrawn, corrected or superseded in turn.
   */
  protected refuseProposalRewrite(input: { relation: ReportRelation; target_report_id: string | null }): void {
    if (input.relation !== "corrects" && input.relation !== "supersedes" && input.relation !== "withdraws") return;
    if (!input.target_report_id) return;
    const isTermed = (id: string) => this.db.query(`SELECT 1 FROM proposal_terms WHERE report_id = ?`).get(id) !== null;
    if (input.relation !== "withdraws" && isTermed(input.target_report_id)) {
      throw new CollabError(
        "proposal_terms_fixed",
        "A proposal with consent terms is fixed by its hash. Withdraw it, or open a revision with "
          + "collab_proposal_open and supersedes_report_id",
      );
    }
    const target = this.db.query(`SELECT relation, target_report_id FROM reports WHERE id = ?`)
      .get(input.target_report_id) as { relation: ReportRelation; target_report_id: string | null } | null;
    if (
      target?.target_report_id
      && ["withdraws", "corrects", "supersedes"].includes(target.relation)
      && !isTermed(input.target_report_id)
      && isTermed(target.target_report_id)
    ) {
      throw new CollabError(
        "proposal_retired",
        "This report retired a proposal, and a retirement is final; open a new proposal instead",
      );
    }
  }


  /** Who sits at this table: active sessions grouped by consent voice, newest activity first. Read-only. */
  tableVoices(workspaceId: string): Array<{
    voice_id: string;
    sessions: Array<{ id: string; actor: string; role: string | null; liveness: SessionLiveness; last_seen_at: string }>;
  }> {
    this.requireWorkspace(workspaceId);
    const now = this.timestamp();
    const rows = this.db.query(`
      SELECT id, actor, role, status, last_seen_at FROM coordination_sessions
      WHERE workspace_id = ? AND status = 'active'
      ORDER BY last_seen_at DESC, id
    `).all(workspaceId) as Array<Pick<CoordinationSessionRow, "id" | "actor" | "role" | "status" | "last_seen_at">>;
    const voices = new Map<string, Array<{ id: string; actor: string; role: string | null; liveness: SessionLiveness; last_seen_at: string }>>();
    for (const row of rows) {
      const voiceId = this.consentVoice(row.id);
      voices.set(voiceId, [...(voices.get(voiceId) ?? []), {
        id: row.id,
        actor: row.actor,
        role: row.role,
        liveness: sessionLiveness(row, now),
        last_seen_at: row.last_seen_at,
      }]);
    }
    return [...voices.entries()].map(([voice_id, sessions]) => ({ voice_id, sessions }));
  }


  /** Every live session in the workspace, grouped by consent voice. */
  private liveVoiceSnapshot(workspaceId: string, observedAt: string): ProposalVoice[] {
    const rows = this.db.query(`
      SELECT id, status, last_seen_at FROM coordination_sessions
      WHERE workspace_id = ? AND status = 'active'
      ORDER BY id
    `).all(workspaceId) as Array<Pick<CoordinationSessionRow, "id" | "status" | "last_seen_at">>;
    const voices = new Map<string, string[]>();
    for (const row of rows) {
      if (sessionLiveness(row, observedAt) !== "live") continue;
      const voiceId = this.consentVoice(row.id);
      voices.set(voiceId, [...(voices.get(voiceId) ?? []), row.id]);
    }
    return [...voices.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([voice_id, live_session_ids]) => ({ voice_id, live_session_ids: live_session_ids.sort() }));
  }


  /**
   * A session's consent voice: the root of its attested parent chain. A
   * parent named without the parent's own credential is not followed, so a
   * session cannot speak as another session's voice by claiming it as parent.
   */
  protected consentVoice(sessionId: string, context?: ProposalReadContext): string {
    const cached = context?.voices.get(sessionId);
    if (cached) return cached;
    let current = sessionId;
    for (let depth = 0; depth < 256; depth += 1) {
      const row = this.db.query(`SELECT parent_session_id FROM session_parent_attestations WHERE session_id = ?`)
        .get(current) as { parent_session_id: string } | null;
      if (!row) break;
      current = row.parent_session_id;
    }
    context?.voices.set(sessionId, current);
    return current;
  }


  listReports(
    workspaceId: string,
    options: {
      after_event_sequence?: number;
      limit?: number;
      task_id?: string;
      to_session_id?: string;
    } = {},
  ): CollabReport[] {
    this.requireWorkspace(workspaceId);
    const after = options.after_event_sequence ?? 0;
    const limit = options.limit ?? 100;
    if (!Number.isInteger(after) || after < 0) {
      throw new CollabError("invalid_cursor", "Report cursor must be a non-negative integer");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new CollabError("invalid_limit", "Report limit must be between 1 and 500");
    }
    const taskId = options.task_id ? validateId(options.task_id, "task_id") : null;
    const toSessionId = options.to_session_id
      ? validateId(options.to_session_id, "to_session_id")
      : null;
    const rows = this.db.query(`
      SELECT * FROM reports
      WHERE workspace_id = ?
        AND event_sequence > ?
        AND (? IS NULL OR task_id = ?)
        AND (? IS NULL OR to_session_id = ?)
      ORDER BY event_sequence
      LIMIT ?
    `).all(
      workspaceId,
      after,
      taskId,
      taskId,
      toSessionId,
      toSessionId,
      limit,
    ) as ReportRow[];
    return this.hydrateReports(workspaceId, rows);
  }

}
