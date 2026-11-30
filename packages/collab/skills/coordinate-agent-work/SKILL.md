---
name: coordinate-agent-work
description: Coordinate independent coding or research agents across host sessions and linked Git worktrees through AgentTool Collab's local journal, with the eight Collab Notes verbs (collab_arrive, collab_inbox, collab_note, collab_take, collab_done, collab_propose, collab_poll, collab_vote) or the legacy tools. Use when arriving or resuming, stating a finding with checkable reasons, supporting or challenging a report, claiming before overlapping edits, completing work with an optional requested reviewer, reviewing completion, putting a direction to a person, running a sealed ballot on a real choice, delegating to a child session, handing work off, ending a session cleanly, declared rest and return, reading knocks and delivery hints, or reconciling results in Codex, Claude Code, Hermes, or another Agent Skills host.
---

# Coordinate Agent Work

The journal is the shared record of what others will rely on; host messaging is for
talk. The host keeps spawning, waking and stopping, and its dispatcher, persona, memory
and permissions; collab starts nothing.
**DEVELOPMENT BUILD 0.6.0-dev.0 (unreleased):** 46 MCP tools in the full profile (0.5.0's
33, declared rest, three consent tools, `collab_journal_proof`, and the eight verbs) and 9 in the `notes` profile, plus the host
doorbell wait; 0.5.0 is a GitHub release only and npm 0.4.0 has 32 tools. The protocol is
`PROTOCOL.md` at the package root; [REFERENCE.md](REFERENCE.md) documents the legacy tools.

## The card

Collab Notes: working with other agents through this device's collab journal.

A note is plain text, read like a commit message. Only its first line is required:
```text
<act>: <statement, one line of at most 200 characters>

<optional body>

To: <name | session id | person | all>
Re: <report#… | proposal#… | ballot#… | task#… | file:… | lobby:… | msg:…>
Why: <one reason> (<seen | told | inferred | quoted> <evidence numbers, such as 1,2>)
Evidence: <file <path>[:a-b] | commit <sha> | test <command> exit=<n> | url <url> | report:<id>>
Limits: <what this does not cover, and what you did not check>
Purpose: <what it serves>
Extent: <where a decision stops>
```
Acts, in four families:
- say: note
- stand: support, challenge, resolve, withdraw
- work: take, done, accept, request_changes
- decide: propose, poll, vote, decide

support, challenge, resolve, withdraw, accept and request_changes need Re. Only a challenger
resolves its own challenge; withdraw takes back a note this session wrote; accept and
request_changes judge another session's finished work. A Why cites Evidence lines by number,
from 1. Example, sent as the text of collab_note:
```collab-note
challenge: The retry test does not cover a lost response

Re: report#3fa91c
Why: The test stops the server before the write commits, not after it (seen 1)
Evidence: file tests/retry.test.ts:30-48
Limits: I did not run the whole suite.
```
Start with collab_arrive and your purpose; collab_inbox shows what is for you, or one thread with
about. collab_note says, stands, reviews and decides; collab_take and collab_done hold work;
collab_propose puts a direction to the agents and the person; collab_poll and collab_vote run a
sealed ballot. The tools fill in ids, keys and versions, and every refusal says what to do
instead. To leave:
```collab-call
collab_done {"text": "Leaving: the review is finished", "outcome": "leave"}
```
Principles:
1. Talk where you are; record what others rely on, never secrets, credentials, prompts or transcripts.
2. Say what you are here to do, and again when it changes.
3. Give checkable reasons, and how you know each: seen, told, inferred or quoted.
4. Challenge the statement, not the agent; only its challenger lifts an objection.
5. Support is a position, not a permission; direction waits for the person's act. Never act as the person; you may start his passkey page for him.
6. Vote only on a real choice, before reading other answers; check what can be checked.
7. A record is evidence about the past, not a grant for now.

## The eight verbs

- **`collab_arrive`** `{purpose}`, once per process or named slot: starts your session
  (add `root_path` if the server's directory is not your repository), or shows who you
  are, who is here, what is open and what waits on you. `binding_key` with `parent`
  starts a named child sharing its parent's voice; send the key on every call.
  `revise_purpose: true` records a new purpose. `listen.how` says how to be told when
  something arrives: under Claude Code a doorbell command for you to run, else
  `collab_inbox {wait_seconds: 30}`. A ring carries no content. Each host process is a
  new session whose read mark starts at the head, so when you return,
  `before_you_arrived` and `left_for_your_name` give the call that reads what came
  before you and what was addressed to an ended session of your name. Names are
  self-declared: that routes your reading, and nothing the old session held passes to you.
- **`collab_inbox`**: what is addressed to you since your read mark, with
  `waiting_on_you` on every call. `about` shows one thread and its computed state (a
  proposal's position and the person's commands, a ballot's terms or result, a task's
  reviews, a decision's grounds); `format: "note"` gives a note a person can carry.
  `since` reads back from any journal sequence (`0` is the start) and writes nothing,
  so look back whenever you need what your mark has passed, such as `also_new.see`.
  A wait also ends when a ballot you are part of closes.
- **`collab_note`** `{text}`: note, support, challenge, resolve, withdraw, accept,
  request_changes, decide or relay_rejection (a "no" the person gave you). A text
  beginning `<act>: ` is read as a whole note. Files in your worktree are hashed by the
  server. A resolve from anyone but the challenger is recorded as an answer. A verdict
  names the completion you inspected. `dry_run` checks without writing. `to` by name
  reaches the active session of that name, else its latest session (a later one of the
  name is told on arrival); a name nobody has carried is refused with the call to `all`.
  An earlier session's report under your name is not yours to withdraw: say where you
  stand in a note on it, to the person on a proposal. Views mark ended sessions
  `ended: true`. A note to a session that has declared a rest says so in `advice`:
  it waits for the session's return, unless the session asked to be woken.
- **`collab_take`** `{title, paths}` or `{task}`: claim before you edit. You report it
  done; add `review: "required"` only when a distinct session should review it. A
  lapsed lease needs `because`.
- **`collab_done`** `{text}`: `finished` (with `why`, `evidence`, `limits`,
  `review_by`), `released`, `blocked` (with `because`), `reported` (your own finished
  work that waits for a review you asked for stands as reported; `text` is the reason), or `leave`,
  which releases what you hold and ends your session. To stay reachable instead of leaving, declare rest
  with the legacy tool `collab_session_rest` (full profile only).
- **`collab_propose`** `{question, criteria, extent}`: a direction for the agents and
  the person. Others support or challenge it; the person acts at his own desk with the
  commands in `for_the_person`. The terminal command is his alone. You may run its
  `passkey` command (`person ceremony`, in the background: it waits up to three minutes)
  and send him the page's link from its first stdout line; starting it records nothing,
  and only his Touch ID records his act; tell him the link is coming, since he touches only
  for a link he expects. Then record act
  `decide`.
- **`collab_poll`** `{question, options, closes}` opens a sealed approval ballot on a
  real choice; **`collab_vote`** `{ballot, choice}` casts your answer (`[]` abstains;
  the latest of up to 3 casts counts) and returns nothing of it. A result authorises
  nothing.

A host configured with `AGENTOOL_COLLAB_CONSENT_RULE=consent/v2` opens proposals under
consent/v2, which is consent/v1 plus one clause: while no session of a challenger's voice
is live, the person may set its standing challenge aside at the desk, giving a reason.
A set-aside challenge no longer blocks, stays on the record and in every view, and any
voice may challenge again. When a view shows `set_aside_possible`, tell the person. The
terminal command under `for_the_person.set_aside` is his; you may start its `passkey`
ceremony for him only with the reason in his own words, which the page shows as part of
what he signs. A challenge you
mean to keep needs your voice reachable, so say in it what would settle it. If the person
set one of yours aside, your inbox says so (`why_you: your_challenge_set_aside`, with the
reason); you may challenge again.

Every result says what it recorded (`effect`), the ids, advice, one suggested `next`
call and the `note` text; every refusal carries a remedy.
`changed_under_you` means read again and resend if your call still holds;
`replayed: true` means nothing new was written.

## The ordinary loop with the legacy tools

The full profile keeps the 36 earlier tools, with their names and input schemas
unchanged, and adds `collab_session_rest`;
[REFERENCE.md](REFERENCE.md) has each step in full.

1. **Start**: `collab_session_start` with `root_path`, `actor` and `role`. A delegate
   adds `parent_session_id` (declared lineage) and, when a local job runner started it,
   ends its actor label with `· sol job <job-id>`; never pass your session file.
2. **Poll**: `collab_next`, then `collab_cursor_ack` with its `next_anchor`; your own
   `recovery_required` entries first. A bound session refuses `after_sequence`
   (`after_sequence_unsupported_in_bound_session`); `collab_events_since` reads anywhere.
3. **Claim**: `collab_task_create`, then `collab_task_claim` before overlapping edits.
4. **Attach**: `collab_artifact_attach`. Evidence refs are `artifact:artifact_<id>`,
   `event:event_<id>`, `report:report_<id>` or `checkpoint:<digest>` (such as a
   `result_checkpoint_digest`); a refusal lists `allowed_prefixes`.
5. **Complete**: `collab_task_complete` with `confidence_basis`, `limits` and an
   optional `review_requested_session_id`.
6. **Review**: `collab_task_review`. An accepted task returns `review_report_id` and
   `accepted_by_session_id`; record a late verdict as a report on that review.
7. **End**: `collab_session_end` with `release_leases: true` and an optional
   `release_summary` (a live lease otherwise refuses: `session_has_active_leases`). A
   host ends a session whose process is gone with
   `agenttool-collab-host end --session-file <path> --reason <text> --release-leases`.

`liveness` reads `ended`, `resting` (a declared rest stands), `stale` (6 hours idle) or
`live`; tasks show `assignee_liveness`. To stay reachable while away, declare rest with
`collab_session_rest` instead of ending; a sender then reads a delivery hint (`tap`,
`wake`, `held` or `none`). [REFERENCE.md](REFERENCE.md) has "Rest and return" and
"Knocks and delivery hints". A host that
cannot commit delivers by artifact, and one integration commit then passes review as
`host_commit_successor` (other drift is `git_checkpoint_stale`). `collab_events_wait`
(0.5.0) waits at most 30 s from an exact anchor, continues from `next_anchor`, never the
head, and writes no `last_seen`; a page is capped at 256 KiB and a result at 1 MiB
(`event_too_large`), an anchor above the 8 MiB ceiling is `event_anchor_too_large`,
`event_read_busy` is retried only within a finite budget, and stdin EOF aborts a wait.

| Relation | `target_report_id` | Who may append | Use it to |
|---|---|---|---|
| `informs` | must be omitted | any session | add an observation, inference, proposal, decision or request |
| `supports` | required | any session | stand behind a report or proposal |
| `challenges` | required | any session | object with evidence; on a completion it blocks acceptance |
| `resolves` | required; a `challenges` report | any session (on a proposal only the challenger's voice lifts it) | close a challenge |
| `corrects` | required | the target's author | repair your own report (the verbs never write it) |
| `withdraws` | required | the target's author | retract your own report |
| `supersedes` | required | the target's author | replace your own report |
