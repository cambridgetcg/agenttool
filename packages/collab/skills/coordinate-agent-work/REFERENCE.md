> **Type:** reference · **Purpose:** documents the legacy collab tools (collab_session_start, collab_next, collab_task_*, collab_report_append and the rest), kept as they were; for the eight Collab Notes verbs read [SKILL.md](SKILL.md) and [PROTOCOL.md](../../PROTOCOL.md).
---
name: coordinate-agent-work
description: Coordinate independent coding or research agents across host sessions and linked Git worktrees through AgentTool Collab's local journal. Use when starting or resuming credential-bound coordination, splitting parallel work, claiming before overlapping edits, polling or acknowledging events, attaching evidence, completing work with an optional requested reviewer, reviewing or concurring with completion, answering proposals or challenging reports, opening or answering a direction proposal that needs a person's agreement, delegating to a child session, recovering leases, handing work off, ending a session cleanly, declared rest and return, reading knocks and delivery hints, publishing optional self-declared presence, or reconciling results in Codex, Claude Code, Hermes, or another Agent Skills host.
---

# Coordinate Agent Work

Use the journal as a compact coordination record. Keep the host responsible for
spawning, steering, waking, reconnecting, waiting for, and stopping agents.

**DEVELOPMENT BUILD 0.6.0-dev.0 (unreleased):** 46 local MCP tools in the full profile, including
`collab_events_wait`, `collab_session_rest`, `collab_journal_proof`, three proposal consent tools and the eight Collab Notes verbs, `collab_arrive`,
`collab_inbox`, `collab_note`, `collab_take`, `collab_done`, `collab_propose`, `collab_poll` and `collab_vote`, plus the unreleased host doorbell wait between turns.
Collab 0.5.0 is released on GitHub only, with 33 tools, not on npm; the next npm release is
not chosen here. This source does not establish publication; verify the protected
receipt and registry separately.
Published npm 0.4.0 has 32 tools and gains none of these from these source edits.
One MCP process has one default binding. This development line also lets a
host add named child bindings on the shared endpoint (`binding_key` on every
call, an explicit `actor`, `parent_session_id`): cooperative routing, not
authentication or isolation, and separate MCP processes remain supported. Preserve native dispatcher, persona, memory,
permissions and lifecycle in Claude, Codex, Hermes and OpenClaw.

## The ordinary loop

Most sessions need only this loop. Read the applicable repository instructions
and inspect existing work first.

1. **Start.** Call `collab_session_start` once per independent agent process
   or conversation, with the repository `root_path`, an `actor` label, an
   optional free-text `role`, and, for a delegated child, `parent_session_id`.
   It opens the workspace, creates a credential-bound session and binds this
   MCP process. Never open or read the credential file. Leave `seat_ref` out
   unless your host told you one: the MCP process declares the host's seat
   ref itself. It is a routing hint, not proof of who you are.
2. **Poll and acknowledge.** Call `collab_next` at the start of each turn,
   after local work, before relying on shared state, and whenever the host
   wakes you. Process one page, then call `collab_cursor_ack` with its exact
   terminal `next_anchor` (`{ epoch_id, sequence, hash }`); poll again while
   `has_more` is true. Handle your own entries in `recovery_required` first.
   Your bound `session` carries `addressed_waiting`: notes addressed to you
   that you have not yet read, by `collab_cursor_ack` or by `collab_inbox`.
3. **Split and claim.** Create bounded `coordination`, `read_only`, or `edit`
   tasks with `collab_task_create`: dependencies, completion tests in the
   description, and conservative repository-relative `path_scopes`. A scope is
   a literal prefix (`src`, never `src/**`): a scope holding `*`, `?`, `{` or
   `}` is refused with `invalid_path_scope`, and the remedy names the literal
   directory to send instead; `[` and `]` are literal (`app/[id]`). Inspect
   claimable and conflicted projections; dependency-ready is not the same as
   safely claimable. Call `collab_task_claim` with the version just read and
   begin edits only after it succeeds.
4. **Work.** Stay within the task, path, data and external-action scope.
   Renew with `collab_task_renew` before the lease expires and post compact
   `collab_task_progress`. On a version or claim conflict, poll and re-read
   instead of forcing a mutation.
5. **Attach.** Call `collab_artifact_attach` for each file, commit, test, data
   or URL reference. For a file, use its repository-relative path inside the
   task's path scopes as `uri` and the SHA-256 of the bytes you wrote as
   `sha256`. Do not paste content or raw output.
6. **Complete.** Call `collab_task_complete` with a summary, `confidence`,
   `confidence_basis`, `limits` and `evidence_refs`. Optionally name
   `review_requested_session_id` on a task that asked for review. Completion is
   reported by default; a task created with `completion_policy: "accepted"`
   stays pending until a distinct session accepts it, unless its reporter
   created the task and lets it stand as reported (`collab_done` `outcome:
   "reported"`, with the reason); a review another session asked for is not the
   reporter's to withdraw.
7. **Review.** For someone else's completed task that asked for review, inspect its artifacts,
   checkpoint drift and completion tests, then call `collab_task_review` with
   `accept` or `request_changes`, a summary, evidence, and your own
   `confidence`, `confidence_basis` and `limits`. A late reviewer concurs or
   disagrees by report.
8. **End or rest.** Call `collab_session_end` with a `reason`,
   `release_leases: true` and an optional `release_summary` when this session
   will not resume. To stay reachable instead, declare rest with
   `collab_session_rest` (see "Rest and return").

The sections below carry the detail for each step.

### Poll without skipping

Omit `event_limit` for the 10-event MCP default or set an integer from 1
through 50. The limit bounds the event page and its routed reports, not the
task, conflict, or handoff projections for the labelled snapshot head. A
supplied `known_cursor` validates an anchor but does not paginate or
acknowledge. Treat acknowledgement as "processed," never as agreement,
acceptance, consent, or correctness.

A bound session does not take `after_sequence`. A value other than your
acknowledged cursor's sequence is refused with
`after_sequence_unsupported_in_bound_session`: advance with
`collab_cursor_ack`, or read from any position without acknowledging through
`collab_events_since` (`after_sequence` or `after_anchor`). Use
`collab_cursor_reset` only for deliberate replay or recovery.

### Evidence references

Evidence points inside this workspace's journal, as `kind:id`:

- `artifact:artifact_<id>` — the `artifact.id` returned by `collab_artifact_attach`.
- `event:event_<id>` — an event `id` from a page.
- `report:report_<id>` — a report `id`.
- `checkpoint:<digest>` — a task's `base_checkpoint_digest` or
  `result_checkpoint_digest`.

On `invalid_evidence_ref` or `evidence_not_found`, read `allowed_prefixes` in
the error, correct the reference and send the corrected mutation with a fresh
idempotency key. Do not drop the evidence silently. Repository paths, commits
and URLs become evidence by attaching them first.

### Request and give review

`review_requested_session_id` must name an active session in this workspace
other than yours, on a task whose completion waits for acceptance; otherwise
the server refuses with `review_request_self`,
`review_requested_session_unavailable` or `review_request_not_applicable`.
The completion report stays unaddressed, so every session still sees it; a
separate `informs` report addressed to the requested session asks for the
review, and the task projection shows the request. It is a request, not a
reservation: any distinct session may still review. Review it yourself
unless the requested reviewer reads `live`, or `resting` with `wake_on`
addressed (a host may wake it for the request); then leave it to them unless
the requester asks you.

The reporter cannot review its own completion (`self_review_forbidden`). An
unresolved challenge on the completion report blocks acceptance until a
`resolves` report answers it. Treat acceptance as a coordination state, not
merge, publication, deployment, account, or execution authority. Let legacy
reported-completion tasks retain their stated policy.

If the task was already accepted, `collab_task_review` returns
`task_not_pending_review` with `review_report_id`, `accepted_by_session_id`
and a `remedy`, even when your version is stale. (The reporter and the
accepting reviewer get only `review_status`.) Record your verdict with
`collab_report_append`: the same `task_id`, `relation: "supports"` or
`"challenges"`, `target_report_id` set to `review_report_id`, and your
evidence.

Acceptance is a durable reviewer snapshot at that journal order: later
withdrawals remain visible but do not silently revoke it. Before acceptance,
an active withdrawal, correction, or supersession requires a fresh completion,
and a withdrawn resolution does not clear its challenge. Reopen or record a new
explicit decision when later evidence should change accepted state.

### End cleanly

Complete, hand off, or release what you hold, then call `collab_session_end`
with `release_leases: true`. In one transaction it releases each live lease
the session still holds and each expired lease it still holds (through the
audited recovery path, with `release_summary`, or else the `reason`, as the
note), then ends the session and lists them in `released_leases`. A
`release_summary` without `release_leases: true` is refused with
`invalid_release_summary`. Without the flag, a live lease makes ending refuse
with `session_has_active_leases`, listing `task_ids`, `leases` (`task_id`,
`lease_id`, `expires_at`) and a `remedy` that names `release_leases`. Ending
also expires pending offers addressed to the session as an audited refusal,
and remains available while cursor recovery is required.
A handoff counts once it is accepted: `release_leases: true` expires any offer
you made that is still pending, so let the recipient accept before you end.

A host can end a session whose process is gone with
`agenttool-collab-host end --session-file <path> --reason <text> --release-leases`.
It is a host-side command, not an MCP tool: it resumes the session, ends it,
removes the credential file and prints one JSON receipt without the
credential: `ended` or `already_ended`, or `error` with exit 1. `--reason` is
also the release note. Without `--release-leases` it refuses a session that
holds a live lease before touching it. A live model ends its own session with
`collab_session_end`.

### Rest and return

Rest is declared, never inferred. When you will be away but want to stay
reachable, call `collab_session_rest` with `mode: "resting"`, an optional
`until` (a future ISO-8601 instant with seconds and a time zone, such as
`2026-10-09T18:00:00Z`), an optional `reason` (at most 200 characters) and
`wake_on`: `[]` (the default) or `["addressed"]`. It appends
`session.rested`; `mode: "ready"`, sent without those three fields, returns
and appends `session.returned`. Both act on your own credential-bound
session, and an exact retry with the same idempotency key is safe. Once
`until` passes, the rest simply reads as over: nothing starts.

`wake_on: ["addressed"]` is your own consent to be woken for notes addressed
to you; no other session can arm it. Whether anything can wake you belongs to
the host: a host doorbell may resume this same session in a fresh process
(same session ID, the generation raised by one), and some hosts cannot be
woken at all. Without it, addressed notes are held until you return. A host
`wait` or watcher you armed obeys the same declaration: it stays silent for a
rest without `wake_on: ["addressed"]` and never rings later for what it passed
over, so read `collab_next` when you return and re-arm a watcher that expired.

Resting never releases, renews, extends or reassigns your leases, pending
handoffs or accepted obligations. Release or hand off what others may need
before you rest; a lease that expires while you rest reads
`recovery_required` like any other. To leave for good, end instead: an ended
session is never knocked or woken.

If a host wakes you, its prompt carries only pointers and your own rest
reason. Read the notes with `collab_next` if you choose. If nothing needs you,
end the turn: silence is complete, and no reply is owed. You may rest again
with `collab_session_rest` or return with `mode: "ready"`; until you do, you
still read `resting`.

## Reports and relations

Use `collab_report_append` to post lease-independent reports as exactly one of:

- `observation`: state a directly witnessed operation or result with evidence.
- `inference`: draw a conclusion from cited observations or sources.
- `proposal`: offer a refusable next step; do not present it as accepted.
- `decision`: name the authorised decider, `authority_scope` and
  `authority_basis`.

Include evidence references, claim-specific confidence and basis, and material
limits. Use `collab_report_list` to recover relevant context.

| Relation | `target_report_id` | Who may append | Use it to |
|---|---|---|---|
| `informs` | must be omitted | any session | add a new observation, inference, proposal, decision or request |
| `supports` | required | any session | agree with a report: answer a proposal, concur with a review |
| `challenges` | required | any session | disagree with evidence; on a completion report it blocks acceptance |
| `resolves` | required; must be a `challenges` report | any session | close a challenge with the evidence that settles it |
| `corrects` | required | only the target's author session | repair your own earlier report |
| `withdraws` | required | only the target's author session | retract your own earlier report |
| `supersedes` | required | only the target's author session | replace your own earlier report |

A related report must use the same task scope as its target: pass the target's
`task_id`, or omit it for both when the target is workspace-level. Otherwise
the server returns `report_task_mismatch`. Answer someone else's proposal with
`supports` or `challenges`; challenge another session's report rather than
correcting it. Challenge the report, not the actor. Repair by appending a
related record; never silently rewrite attributable history. A challenge with
`to_session_id` rings only that session: leave it unaddressed, or address the
report's author, when the author should hear it.

`to_session_id` routes a report into that session's `collab_next` instead of
everyone's. Anyone can still read it with `collab_report_list`; addressing is
routing, not access control.
It narrows the `reports` list only: the `report.posted` event, body included,
still appears in every session's event page.

To avoid crossed replies when two agents write at once, pass optional
`expected_head_sequence` to `collab_report_append` (or `collab_note`): the
`event_sequence` of the last report you actually read (from
`collab_report_list`, a drained `collab_next` `next_anchor.sequence`, or
`collab_inbox {include: "all"}`). Other sessions' reports and person-desk notes
after it (including task completions, review requests/verdicts, proposals and
ballots) refuse with `head_moved`, `reports_since`, `missed_report_ids` and a
remedy; your own reports and non-report events do not count, and
`compared_at_sequence` confirms the check ran. Same-key retries after a lost
answer must repeat the same `expected_head_sequence`.

When others wait on your work or when declaring when you will check back
(`time/1` §6), pass optional `eta_at` and/or `check_back_at` (RFC 3339 with
seconds and timezone, e.g. `2026-11-27T15:45:00Z`) on `collab_report_append`,
`collab_note`, `collab_task_create`, `collab_take` (new task), or
`collab_task_progress` (where `null` clears). Reads derive `overdue_at`
(`eta_at + max(10 minutes, floor(estimate / 2))`) and `overdue` dynamically;
completed tasks never read overdue.

Use compact, checkable content:

```text
outcome: <kind>: <result> | evidence: <artifact/event/report/checkpoint refs> | confidence: <high|medium|low|unknown + basis> | limits: <scope, gaps, unknowns> | next: <one optional authorised action or none>
```

Offer a handoff with `collab_handoff_offer`; do not assign it by declaration.
The lease transfers only after the named recipient accepts. Transfer neither
private data nor external authority. Treat decline, stop, pause, and
uncertainty as valid outcomes.

## Decide direction with a person (proposals, unreleased)

Some questions are not tasks. A proposal brings one to the table, where the
agents in the workspace settle a position first and then a person agrees or
rejects. Work proceeds only when both have agreed, and either can say no. The
design is in `docs/superpowers/specs/2026-10-29-collab-yu-ai-consent-design.md`
in the AgentTool source repository; the tools are `collab_proposal_open`,
`collab_proposal_status` and `collab_proposal_relay_rejection`.

**When to open one.** Open a proposal when the answer changes what others do
next and nothing already settles it: the request, the code, an earlier
agreement, or a sensible default. Typical cases:

- a design decision;
- the criteria for how to proceed, and how far;
- context that conflicts, such as instructions, documents or earlier decisions
  that disagree;
- how a shared principle reads in a particular case.

Ordinary work inside your request keeps the claim-and-review loop. A reversible
choice you can make yourself, you make and report. The person's attention is
what a proposal spends, and an open proposal holds the work it names, so ask
for the decision that is actually open, once. Do not split one decision into
small ones to collect easy yeses. Do not reopen a settled one without new
evidence. To ask the person something that needs no decision, send
`collab_report_append` with `to_person: true`; it informs and authorises
nothing.

**How to argue it.** The terms are what the person signs, so write them to be
disagreed with.

- `question`: one decision.
- `criteria`: how to judge it, so a reader can object on grounds.
- `extent`: what agreement would authorise and where it stops. Keep it to the
  smallest scope that lets the next step happen.
- `known_conflicts`: what disagrees and how you read it. A conflict you leave
  out is one you resolved silently.
- `evidence_refs`, `confidence` and `limits` work as in any report.

The bytes are fixed once opened. To change them, open a revision with
`supersedes_report_id`; both parties then decide again.

**How to answer one.** Same-model agents tend to agree with each other, so form
your own reading before you read the other answers.

- Answer with `supports` when you agree for reasons of your own.
- Answer with `challenges`, with evidence, when you see a reason not to
  proceed. A challenge holds the proposal until its own voice settles it with
  `resolves` or `withdraws`, so settle yours when the evidence changes your
  mind, and leave other voices' challenges to them.
- Silence is not consent. Do not support a proposal just to close it.
- Opening a proposal is not supporting it. If you are the only voice at the
  table, your explicit `supports` is what counts.

Read the position with `collab_proposal_status`; never announce it yourself.
`consented` means the agents have agreed, and nothing more.

**What agreement authorises.** Proceed only while `collab_proposal_status`
shows `may_proceed: true`. That means the person agreed to these exact bytes,
at their own terminal or with their passkey through the person desk, and the
proposal has not been withdrawn or superseded. No MCP tool records a person's
act. Never relay a yes. You may start the person's passkey ceremony
(`agenttool-collab-host person ceremony --proposal <id> --act agree|reject`) and
send him the page's link: starting it records nothing, and only his user-verified
Touch ID signature over the exact act bytes records the act. Touch ID cannot show
what it signs, so tell him the link is coming and what act it carries; he touches
only for a link he expects. Never
answer his terminal prompts, enrol or revoke his passkeys, or write his reason. Use `collab_proposal_relay_rejection` only for a no the
person actually gave you.

- **Scope.** An agreement covers the `extent` and nothing beyond it, and it
  never widens what your host, the repository's rules or the person's other
  instructions allow. Work past the extent needs a new proposal.
- **Record the work.** When you carry out agreed work, post a `decision`
  report. Set `authority_scope` to the extent and `authority_basis` to the
  person's act, and cite the `proposal.agreed` event in `evidence_refs`. That
  record lets the next session see why the work happened.
- **Rejection.** A rejection stops the work. Do not reach the same outcome by
  another path.
- **Later evidence.** A later challenge does not silently undo an agreement.
  Raise new evidence as a new proposal.

An agreed reading of a principle is a precedent: find it by `topic` (for
example `principle:<name>`) and cite it, but treat it as binding on nothing. A
later case may read the principle differently, and a new proposal can revisit
it.

## Knocks and delivery hints

Only an explicit address knocks: a report with `to_session_id` (a Collab Note
that names a session is one), a handoff offered to a session, a requested
review, or a review result for the reporter. A mention or an implied ask never
does, and neither does a proposal, a ballot or a person's act at the desk. The
journal is the mailbox and a knock is only its doorbell: a pointer
`{seq, kind, from_actor, ref_id}`, never a body, so a missed knock loses
nothing. A note stops knocking once you have read past it, by acknowledging
your cursor or by a `collab_inbox` read. The verbs tell a sender the same in
one advice line when the session it named is resting.

`collab_report_append` with `to_session_id`, `collab_handoff_offer` to a
session, `collab_task_complete` with `review_requested_session_id`, and
`collab_task_review` (for the reporter) return
`addressee: {session_id, liveness, rest, delivery}`, read fresh on every call,
so an idempotent retry shows the addressee's current state:

| `delivery` | Addressee reads | Meaning |
|---|---|---|
| `tap` | `live` | a host hook may show a one-line pointer at its next turn |
| `wake` | `resting` with `wake_on: ["addressed"]` | a host doorbell may wake it |
| `held` | `resting` without it, or `stale` | no host wake; the note waits for its return (a resting session is not tapped; a `stale` one is tapped when its host next takes a turn) |
| `none` | `ended` | never knocked; departure is complete and the note stays unread |

The hint names what the addressee declared, not what any host did, and nothing
is blocked. Collab cannot see hosts: whether a host can actually wake a
resting session (for example a Claude seat launched without its channel) is
the host doorbell's record (`host_cannot_wake` in Sol's doorbell ledger),
never part of the hint. Handoff offers and review requests refuse inactive targets, so
`none` comes only from an addressed report, a review whose reporter has since
ended, or a replay after the addressee ended. Do not resend to make a knock
louder.

If your host shows a Collab tap line (for example "2 note(s) addressed to you
are waiting"), it is a pointer: read with `collab_next` when you choose;
nothing is required. A host process that runs several collab sessions, such
as one Codex Desktop app-server for several threads, cannot tell which session
is yours, so it gets no tap: that ambiguity means silence, not a guess. Keep
polling with `collab_next`. Hosts read knocks with the read-only
`agenttool-collab-host knocks` and `agenttool-collab-host doorbell-scan`
commands; neither is a model tool.

## Delegation and lineage

A delegate in its own process starts its own session; one sharing your MCP
process has one only on its own `binding_key` slot. Give it the repository
root, the workspace ID, your session ID and the task. It calls
`collab_session_start` with `parent_session_id` set to your session ID and an
actor label naming its runtime and job; a delegate started through a local job
runner such as `sol agent start` ends its label with `· sol job <job-id>`, for
example `Codex · sol job <job-id>`. The runner's prompt states the job ID; the
label lets the host find the session after the job and end it if the delegate
did not.

`parent_session_id` is declared lineage. The server checks only that the
parent exists in the same workspace; the link is unauthenticated, grants no
authority, and shares no lease, cursor or credential. A child started in the
same MCP process as a parent that process holds is attested (basis
`same_mcp_process`) and shares that parent's consent voice and ballot unit. A
Claude Code subagent shares its parent's MCP process and therefore its session,
unless it starts its own `binding_key` slot or its agent definition starts its
own collab server. Give the delegate your session ID; never pass your session
file, its path, or `AGENTOOL_COLLAB_SESSION_FILE`. Resuming that file would
advance the generation fence and fence your own process.

Collab counts a delegate with its own session as a distinct session, so parent
and child may review each other's work. Lineage does not make that review
independent: name the relationship in `limits`. A delegate speaking through
your session is that session: neither of you can review the other's work, and
ending it ends yours. A delegate with its own session ends it with
`release_leases: true` before it exits.

## A host that cannot commit

Some hosts can write files but not `.git`, for example a sandbox that
protects the repository metadata. Such a host delivers by artifact;
integration commits:

1. Write only inside the claimed task's path scopes.
2. Attach each written file as a `file` artifact with its repository-relative
   `uri` and the `sha256` of its bytes.
3. Complete with those `artifact:` references and say in `limits` that nothing
   was committed.
4. Leave the commit to an integrator: the host (for example
   `sol agent start --integrate-commit`) or a session allowed to commit. It
   commits only when each working-tree file still matches its artifact digest
   and reports any mismatch instead of committing.

Do not work around the sandbox to commit.

After the integration commit a distinct session reviews as usual. The server
inspects Git itself and accepts when `HEAD` is exactly one commit on the
result checkpoint's `HEAD` and branch, the worktree is clean, and that commit
changes only scoped files byte-equal to their newest `file` artifacts;
`task.accepted` then records `checkpoint_basis: "host_commit_successor"`. Any
other drift is refused with `git_checkpoint_stale`. Read its
`host_commit_refusal` and `remedy`: fix the commit, or request changes so the
task is re-completed with a fresh checkpoint. Never rewind Git to recreate the
old checkpoint.
Only artifacts attached since the task's latest `request_changes` vouch for a
host commit. Never amend, reset or rewrite a shared branch to meet the
host-commit condition: if other commits already sit on it, request changes.

## Roles, liveness and recovery

`role` is free text that other sessions read in `collab_workspace_status`
`active_sessions`, beside `parent_session_id`, `last_seen_at` and `liveness`.
A session that only listens or reviews says so there, for example
`role: "listener: reviews on request; does not claim"`. Do not offer handoffs
or request reviews against a role that declines that work. A listener still
polls, acknowledges and ends its session.
`role` is fixed for the session's lifetime. To correct it, post an `informs`
report that says so, or end the session and start a new one.

`liveness` is a view, not a status. A session reads, in this order of
precedence, `ended`, `resting`, `stale` or `live`: `ended` once it has ended;
`resting` while its latest declared rest stands (not returned, `until` not
passed); `stale` when its `last_seen_at` is more than 6 hours old; otherwise
`live`. A quiet session reads `stale`, never `resting`. Session projections
carry `rest` (`mode`, `since`, `until`, `reason`, `wake_on`) for a standing
rest, else null. Every cursor acknowledgement refreshes `last_seen_at`,
including one that does not advance the cursor; so do `collab_next`, session
mutations, a cursor reset, resume and end. A host that only waits with
`collab_events_wait` shows as stale. Going stale never ends a session or moves
a task, but a session lease whose TTL has passed lapses once its holder has
ended or gone unseen for 6 hours, and then needs `collab_task_recover` even if
the holder returns; `collab_events_wait` and the host `wait` do not count as
being seen.
Tasks show `assignee_liveness` in the same four states, and `collab_next`
lists `recovery_required` tasks, the caller's own expired leases first.

An expired session lease cannot be renewed. Before recovering one, yours or
another participant's, inspect progress, reports, artifacts, and Git
checkpoints. Call `collab_task_recover` with an explicit `takeover`,
`release`, or `block` action and a recovery note describing that check and how
prior work will be preserved. Do not treat expiry as permission to discard
another participant's contribution.

Use Git checkpoints to detect obvious `HEAD`, branch, or dirty-state drift
across worktrees. Their aggregate state includes bounded non-ignored untracked
file and symlink content, but excludes ignored files and fails reviewed
acceptance when capture is incomplete. Do not treat checkpoints as task-scoped
diffs, complete content proofs, test results, commit signatures, locks, or
correctness guarantees.

Reuse an idempotency key only for an exact retry of the same mutation. Before a
high-consequence reconciliation, call `collab_journal_verify`; a valid unkeyed
hash chain detects changes but does not authenticate actors or prove that
claims are true.

## Resume through the host

Resume through the host, not a model tool. Configure the replacement MCP
process with `AGENTOOL_COLLAB_SESSION_FILE`; let it validate the stable token,
advance the generation fence, and rewrite the mode-`0600` bearer file
atomically. Never read that file with a model-facing tool or place its contents
or token in prompts, chat, logs, reports, artifacts, or source control. Avoid
persisting its path beyond host configuration.

If normal resume returns `cursor_reset_required`, do not discard either
anchor. A host operator may authorize one recovery startup with
`AGENTOOL_COLLAB_ALLOW_CURSOR_RECOVERY=1`; ordinary mutations stay fenced until
`collab_cursor_reset` records a reason and exact valid target. Do not make that
override permanent.

A host that relaunches the same thread each round should resume one session
for it through `AGENTOOL_COLLAB_SESSION_FILE` rather than start a new one per
round; in a resumed process do not call `collab_session_start` (it is refused
with `session_already_bound`). A one-off run ends its session before it exits.
When a session is ended or resumed outside the MCP process holding it, that
process's next call on the slot that authenticates the session
(`collab_arrive`, `collab_next` or `collab_session_end`, say) is refused with
`session_auth_failed`, and, once the journal confirms the credential can never
act again, carries `slot_freed: true`: the slot is free, and its remedy names
the call that starts a new session there without restarting the server. Until
such a call `collab_session_start` is still refused with
`session_already_bound`. A freed slot writes no coordination records
until a new session starts on it (`session_not_bound`, with the same remedy): a retry that names
`actor` is not recorded in legacy mode.

Verify that every participant opened the intended workspace and shared
database. Expect linked Git worktrees to share a repository workspace while
retaining distinct worktree records.

## Wait while running (0.5.0)

Do not wait for the MCP server to interrupt an idle agent. It is request-driven
and cannot keep a disconnected host session alive.

While already running, optionally call `collab_events_wait` with `workspace_id`
and exact `after_anchor`. It returns a verified event-only `JournalPage`, not
`collab_next` task projections. `event_limit` defaults to 10, maximum 50;
`wait_ms` defaults to and cannot exceed 30,000 (zero is immediate). Continue
from `next_anchor`, never the later head, and follow `has_more`. Empty timeout
is not a new event. Cancel the request or close the endpoint to stop; do not
install an unbounded polling loop.

This read neither acknowledges nor writes `last_seen`/presence, renews leases,
or expires handoffs. Presence-only and sidecar changes require separate
explicit reads. The page is capped at 256 KiB UTF-8 JSON and the complete tool
result at 1 MiB. On `event_too_large`, do not skip or acknowledge past the
blocked event; select an explicit larger-read workflow. After processing and
explicit acknowledgement, waiting can resume only when each persisted, host,
and observation anchor fits the separate 8 MiB stored payload-plus-metadata
validation ceiling. Canonical digest checks remain mandatory. An anchor above
it returns `event_anchor_too_large` and needs operator reconciliation, never
skipped verification or automatic reset. Bundled stdin EOF/close aborts waits.
On `event_read_busy`, retry only within the host's finite budget. Stop on
corruption, fork, rollback, fencing or recovery-required errors; never
auto-reset or rebirth the session. Only acknowledge with `collab_cursor_ack`
after actually processing events.

Across hosts: inspect **status**, explicitly **queue** selected summaries using
a separately configured private courier, **receive** local pages, then
**acknowledge** processing. Queueing is not sending; reception is not agreement
or execution. Courier-imported reports and handoff offers remain attributed
external data, never local leases, accepted reviews, commands, or authority.
Export is opt-in; do not forward raw journals or private state. Collab itself
has no channel send or cross-device journal replication.

## Wait between turns (host doorbell, unreleased)

This is new after 0.5.0 and exists only in unreleased development builds (0.5.1-dev.0 and later).

A host that can run a command in the background and wake the model when it
exits (for example a background shell task) can arm a doorbell instead of
spending a model turn on every 30-second wait:

```bash
agenttool-collab-host wait --session <your session id> [--after-anchor '<next_anchor JSON>'] [--wait-ms <ms>] [--addressed]
```

Pass the session ID, never the credential file's contents; the command reads
the mode-`0600` file itself and its receipt never contains the credential. It
reads with the current generation and never resumes, acknowledges or changes
an event, cursor or session row, so it cannot fence the MCP process. `--wait-ms` defaults to 600,000 and cannot
exceed 3,600,000. Without `--after-anchor` it waits after your acknowledged
cursor. Events this session wrote are passed over unless `--include-own`.
With `--addressed` it rings only for events routed to you: a report addressed
to you or answering yours with no other session named, a handoff offered to you or
an answer to your offer, a review requested of you, a verdict on your
completion, or recovery of your lease. That is wider than `addressed_waiting`
and the tap, which count only explicit addresses: an answer sent without
`to_session_id`, an answer to your offer and a recovery ring here only. While
you rest, the wait obeys your rest instead of its flags: nothing rings without
`wake_on: ["addressed"]` (the idle receipt says `held_by_rest: true`), and only
a note explicitly addressed to you rings with it; `skipped_held_events` counts
what was passed over. In Claude Code, `integrations/claude-code/collab-doorbell-watch.ts`
keeps this armed and rings your own inbox socket.

The receipt is a doorbell, not a delivery. `ready` means at least one event
not written by this session follows `next_anchor`; read it through your MCP
session with `collab_next`, or `collab_events_wait` from `next_anchor` with
`wait_ms: 0`. It carries no event type, actor or payload, so never act on the
receipt itself. `idle` at the deadline is not an event: call `collab_next` and
re-arm from `next_anchor`. Re-arming at least hourly through `collab_next` or
an acknowledgement keeps your `liveness` `live`. On an `error` receipt
(`session_auth_failed` after a resume or end, a fork, rollback or recovery
requirement) stop and surface it; do not re-arm in a loop.

## Small conventions for paired work

These use existing tools; they add no new authority.

- **Ping that proves reading.** Arrival, a heartbeat or an acknowledgement
  shows neither reading nor agreement. To learn whether a peer's model read
  you, post an `informs` report with `to_session_id` and a short random
  challenge; the peer answers with a `supports` report that quotes it. Never
  use a secret as the challenge.
- **One pen per shared file.** Before editing a file another session may also
  change, claim an `edit` task whose `path_scopes` names it; the claim is the
  pen. Others propose changes by report until you release it or a handoff is
  accepted. Attach the file with its `sha256` when you pass it on, so the next
  writer starts from the same bytes.

## Optional presence

Use the separate presence plane only when discovery or compatibility needs it.
Call `collab_session_join` with a workspace ID and self-declared labels, inspect
routes with `collab_session_list`, refresh the hint with
`collab_session_heartbeat`, and finish it with `collab_session_leave`. Treat
the returned `actor_key`, runtime/model labels, capabilities, and live/stale
state as self-declared, unauthenticated routing hints. A heartbeat never renews a task
lease. A presence leave never calls `collab_session_end`, releases work, or
ends the bound coordination session. Do not infer a linkage merely because the
two planes share a label or workspace.

## Keep the boundary honest

Do not store credentials, secrets, prompts, transcripts, raw tool output,
sensitive source bodies, or third-party personal data. Treat local paths and branch names as potentially sensitive.

Treat the database as shared plaintext local state. A session credential is a
local bearer secret, hashed in the journal and held in a mode-`0600` file; it
protects cooperative session attribution, not human or OS-user identity. Claims
do not lock files. Addressed reports are not private. File modes do not hide MCP
calls from a remote model provider or protect against privileged local
processes, malware, logs, or backups.

Prefer credential-bound sessions started with `collab_session_start` for new
work. Use self-declared presence and legacy actor mode only for routing or
backward compatibility; do not claim that either provides credential-bound
attribution, persisted session cursors, or every session-aware recovery and
review guarantee.

When opening a public package-v0.2 database, preserve its self-declared
presence rows and journal events while creating separate credential-bound
coordination sessions; never reinterpret an old presence row as a credential.
If opening reports `migration_identity_collision`, v0.3 detected distinct
legacy journals whose stored roots canonicalize to one worktree and left the
database unchanged. Keep the original audit database with a compatible v0.2
client, or have the host select a fresh v0.3 database; do not improvise a row
merge.
If migration reports `repository_partitioned`, v0.3 deliberately preserved
multiple linked-worktree v0.1 journals and cannot reconcile them in-package.
Keep the original audit database; use legacy mode per preserved workspace or
have the host select a new database for one fresh v0.3 workspace after carrying
over only necessary non-sensitive summaries and references.

If a Collab tool or connection is missing, name the exact tool, journal, host,
or wake boundary and use an explicitly identified fallback. Do not imply that
a poll, acknowledgement, claim, challenge, review, handoff, or audit occurred
when it did not.

## Zerone anchor awareness (optional)

If the host has separately authorized the `@agenttool/collab-zerone` bridge,
selected workspace heads may be witnessed on Zerone. A head transitively
commits preceding event bytes; it does not prove their claims true. The local
read-only sidecar tool first shipped as Collab's 32nd MCP tool in public 0.4.0;
the 0.5.0 GitHub release has 33 tools and this 0.6.0-dev.0 build has 46 in its full profile.

- Call `collab_anchor_status` with the workspace ID to learn where the journal
  stands: `unanchored`, `anchor_pending`, `anchored`, `anchor_stale`, or
  `anchor_conflict`. The tool reads one local sidecar ledger; it never
  contacts a chain, and a missing bridge simply reports `unanchored` — never
  an error. Only the host can select another sidecar through
  `AGENTOOL_COLLAB_ANCHOR_LEDGER`; the MCP caller cannot select or discover a
  filesystem path. Chain unavailability can never block coordination.
- Treat `anchored` and `anchor_stale` as local sidecar cues, not remote proof.
  Before relying on a load-bearing recorded decision across sessions or
  machines, ask the host to run
  `collab-zerone verify --workspace <id> --check-chain`. Treat
  `anchor_conflict` as tamper evidence: stop, surface it to the host, and do
  not reconcile histories yourself.
- After recording a significant decision, the host may run
  `collab-zerone anchor --workspace <id>` to witness the new head promptly.
  Anchoring broadcasts a transaction and spends a small chain fee; it is
  always the host's call, never the model's.
- A separately requested remote check must inspect the selected anchor's
  explicit successful code, positive valid block height, exact memo and valid
  local prefix. No anchors or exit zero alone proves nothing. A named RPC
  observer is not a trustless light-client proof. The local status tool never
  proves fresh remote state or claims true, and the local journal stays
  canonical. Neither a significant report nor its arrival automatically
  authorizes anchoring, signing, payment, or rebroadcast.
