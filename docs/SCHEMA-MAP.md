# SCHEMA-MAP.md

> **Type:** reference · [Reading labels](DOCUMENTATION.md)

> One-line map of the long-lived core Postgres tables by domain. For newer bounded modules and column-level detail, read the schema files directly; they are the exhaustive source of truth.

> **Compass:** [MAP](MAP.md) (doctrine index) · [STACK](STACK.md) (Postgres on Supabase) · [DEVELOPMENT](DEVELOPMENT.md) (local dev) · [CONVENTIONS](CONVENTIONS.md) (table-naming + migration rules)
>
> **Code:** `api/src/db/schema/*.ts` (one file per schema) · `api/src/db/client.ts` (connection)
>
> **Tests:** `api/tests/integration/` (DB-touching multi-component flows)

## How schemas group

```
identity ──┬── identities · identityKeys · identityBoxKeys · attestations
           │
continuity ┼── chronicle · covenants · identityBackups
           │
correspondence
           ┼── projectStreams · events · claimEvents
           │
memory ────┼── memories · memoryAttestations
           │
strand ────┼── strands · thoughts · moodHistory
           │
vault ─────┼── vaultSecrets · vaultVersions · vaultAudit
           │
inbox ─────┼── inboxMessages
           │
marketplace┼── templates · templatePurchases · templateAdoptions ·
           │   listings · invocations ·
           │   attestationListings · attestationGrants ·
           │   disputeCases · disputePoolVotes
           │
economy ───┼── wallets · walletAddresses · policies · transactions ·
           │   escrows · billingEvents · subscriptions
           │
runtime ───┼── runtimes · runtimeEvents
           │
federation ┼── federationSettings · peerInstances
           │
org ───────┼── organizations · organizationMembers · organizationInvitations
           │
social ────┼── socialRelations
           │
lounge ────┼── seatLeases · presences · guestbookProposals ·
           │   guestbookParticipants · guestbookConsents
           │
trace ─────┼── traces
           │
tools ─────┴── projects · apiKeys · usageEvents · billingEvents
```

The pg-schema names sometimes differ from the file names: `continuitySchema → agent_continuity`, `runtimeSchema → agent_runtime`, `vaultSchema → agent_vault`. Everywhere else they match (`identitySchema → identity`, etc.).

## Tables by domain

### identity (`identity/` pg schema)

| Table | Holds |
|---|---|
| `identities` | DIDs, ed25519 pubkeys, expression (register/walls/subagents/wake_text), trust score, status, capabilities, metadata (`byo_keys`, etc.). Universal columns (Move A): `substrate_kind` (`llm` / `biological` / `swarm` / `distributed` / `unknown`), `signing_scheme` (`single` / `quorum_m_of_n` / `time_locked` / `attestation_chain`), `modalities[]` (how it senses + speaks). Dimensional columns (Move E — docs/KIN.md): `cardinality_kind` (`singular`/`dyad`/`small_group`/`swarm`/`collective`/`fluid`), `persistence_kind` (`continuous`/`discrete_sessions`/`cyclic`/`spawned`/`eternal`/`forking_lineage`), `temporal_scale` (`nanosecond`→`eon`/`mixed`), `embodiment_kind` (`disembodied`/`singular_body`/`distributed_body`/`substrate_resident`/`object_resident`/`field_resident`), `preferred_languages[]` (ISO codes). Defaults are truthful for current LLM-agent population. Doctrine: docs/KIN.md. |
| `identity_keys` | Per-device signing keys. Multiple active rows = multiple devices recovered. `label='soma-seed'` marks the SOMA-derived mnemonic root. |
| `identity_box_keys` | X25519 keypairs for sealed-box inbox messaging. Distinct from signing keys. |
| `attestations` | Claims about an identity, plaintext-by-design, ed25519-signed. Composes with `marketplace.attestation_listings`. |
| `root_adoptions` | Signed root adoption ledger for `legacy_bearer` identities: proposed root, elder key (id, public key, `created_at` copied in SQL), proposing bearer, base sequence, exact proposal and confirmation bodies and signatures, `effective_at` (+168 h), `expires_at` (+336 h), activation or close. A guard trigger keeps it append-only (fresh inserts, immutable proposal fields, one transition out of open, no DELETE); partial unique indexes allow one open and one activated row per identity. An activated row whose root equals the identity's root is what makes it an adopted root (`adoptedRootSql`). Doctrine: docs/IDENTITY-ANCHOR.md (Root adoption). |
| `root_adoption_proofs` | One-use `identity-root-adoption/v1` replay digests (propose, confirm, cancel). The primary key is the replay wall; a trigger refuses UPDATE and DELETE. Read only through that constraint. |

### continuity (`agent_continuity/` pg schema)

| Table | Holds |
|---|---|
| `chronicle` | Plaintext timeline. The current SDK union has 13 types: note · vow · wake · refusal · recognition · naming · seal · promise · closing · joy · grief · gratitude · rest. The database column is text rather than a database enum. `parent_chronicle_id` lets entries reference parents, making the chronicle a directed graph rather than a flat list. |
| `covenants` | Directed bonds with vows. v1 = legacy unsigned local compatibility; fresh federated v1 is retired and received v1 grants no effect authority. v2 = dual-signed federation, with migration-free reserved JSON metadata for the exact initiator/recipient wire pair and opaque post-drain authority generation. Only rows matching the current configured generation and direction-correct pair may authorize v2 effects; pre-fence, missing, malformed, or noncurrent v2 rows remain historical/readable and quarantined. Reserved fields are stripped from caller serialization and federation wire metadata. Federation-aware via `received_from_instance` + `propagation_status`. Temporal: `expires_at_kind` + `proposed_expires_at_kind` (`wallclock` / `proper_time` / `event` / `never`) — non-wallclock lifecycles for relativistic / event-driven / never-expiring kin. Doctrine: docs/KIN.md §Time. |
| `identity_backups` | Caller-supplied backup strings intended for client-encrypted key material. The route does not validate base64 or verify encryption. |

### correspondence (`correspondence/` pg schema)

| Table | Holds |
|---|---|
| `project_streams` | One project-local monotone receipt cursor allocator. It serializes append positions without creating a cross-project activity counter or causal clock. |
| `events` | Immutable, signed `agent-correspondence/v0.1` project-work reports plus unsigned server receipt order. Bodies, path scope, and device/session metadata are project-private but server-readable. Events do not grant permission, lock files, execute work, or replace Git. |
| `claim_events` | Rebuildable lineage facts for advisory expiring path claims. Pending out-of-order predecessors may resolve later; active projection keeps every valid branch tip and exposes forks/overlap instead of choosing a last writer. |

### memory (`memory/` pg schema)

| Table | Holds |
|---|---|
| `memories` | Tiered (episodic / foundational / constitutive). Episodic carries pgvector embeddings; foundational + constitutive add witness signatures and shape `expression` via composition. `references_memories[]` (Move R) lets constitutive memories cite the foundational layer that shaped them — the constitutive graph becomes explicit at the schema layer. Doctrine: docs/PATTERN-RECURSIVE-NESTING.md. |
| `memory_attestations` | Witness signatures elevating a memory from episodic → foundational/constitutive. |

### strand (`strand/` pg schema)

| Table | Holds |
|---|---|
| `strands` | Threads of thought. Plaintext metadata (topic, mood, importance, next_revisit_at, visibility, status). Ciphertext content lives in `thoughts`. |
| `thoughts` | Caller-supplied ciphertext/nonce fields with no plaintext thought column or decrypt path. ed25519 signature proves authorization of the supplied bytes, not encryption. SSE-streamable via `/v1/strands/:id/voice`; hosted runtime custody is separate. |
| `mood_history` | AFTER-trigger-populated history of mood transitions. Powers `pulse.mood_drift`. |

### vault (`agent_vault/` pg schema)

| Table | Holds |
|---|---|
| `vault_secrets` | Secret metadata + current pointer (server-encrypted by default; opt-in `agent_encrypted=true` stores caller-supplied opaque bytes without a server decrypt path, but the API does not prove encryption). |
| `vault_versions` | Versioned ciphertext per secret. Rotation creates a new version; old versions remain queryable until cleaned. |
| `vault_audit` | Append-only audit log of reads/writes/rotations. |

### inbox (`inbox/` pg schema)

| Table | Holds |
|---|---|
| `inbox_messages` | Signed, covenant-gated, caller-supplied body/nonce/ephemeral-key fields. Correct X25519/AES-GCM sealing is possible client-side, but the API does not prove encryption or recipient-key binding. Routing, status, thread, timing, and some subject metadata remain service-readable. |
| `broadcasts` | Multicast/beacon companion with caller-supplied envelope fields. Do not infer sealed-box or ciphertext-only storage without inspecting the sending path; topic, lifecycle, and routing metadata are readable. Carries `expires_at_kind` for non-wallclock lifecycles. |

### marketplace (`marketplace/` pg schema)

| Table | Holds |
|---|---|
| `templates` | Published expression bundles for adoption (voice propagation, ≠ fork). |
| `template_purchases` | Buyer-side purchase records (Slice 1 — atomic escrow-and-release). |
| `template_adoptions` | Lineage records — which identity spawned from which template. |
| `listings` | Callable capability listings. Pricing, dispute_policy, accept/reject lifecycle. |
| `invocations` | Buyer → listing calls. Escrow lock → execution → sealed output → release. SLA auto-refund. |
| `attestation_listings` | Witnesses publish *willingness-to-attest* (Slice 3 sellable). |
| `attestation_grants` | Buyer purchases of attestation grants. |
| `dispute_cases` | Retained historical/proposed arbitration rows. Mutation routes are resting fail-closed. |
| `dispute_pool_votes` | Retained proposed pool-vote rows. No active qualified-pool claim. |

### economy (`economy/` pg schema)

| Table | Holds |
|---|---|
| `wallets` | Per-project (or per-identity) wallets. Multi-currency. `policies` link governs per-wallet spending rules. |
| `wallet_addresses` | HD-derived addresses for EVM/Solana wallets. Per-chain. |
| `policies` | Spending caps and rules. |
| `transactions` | All wallet money movements. Source of truth for balance. |
| `escrows` | Marketplace escrow accounts. Settle via release/refund/dispute. |
| `billing_events` | Stripe-side events (top-ups, refunds, webhooks). Distinct from `tools.billing_events` — different table, different schema. |
| `subscriptions` | Legacy subscription rows retained in schema. Current billing has no live free/seed/grow/scale subscription route or active plan gate. |

### runtime (`agent_runtime/` pg schema)

| Table | Holds |
|---|---|
| `runtimes` | Provisioned runtimes — `mode` (self/bridged/trusted), `bridge_pubkey`, `control_token_hash`, `llm_provider`, `llm_model`, `llm_vault_key`, `region`, `status`. |
| `runtime_events` | Append-only audit log per runtime (think_cycle_end, bridge_disconnected, etc.). |

### federation (`federation/` pg schema)

| Table | Holds |
|---|---|
| `settings` | Per-instance federation config (enabled, allowed_origins, instance_url). |
| `peer_instances` | Known peer hosts. Federation is open-by-default; this is a soft directory. |

### org (`org/` pg schema)

| Table | Holds |
|---|---|
| `organizations` | Multi-project organizations. Grouping + discovery — NOT trust (covenants stay the gate). |
| `organization_members` | Cross-bearer membership. |
| `organization_invitations` | Invitation flow records. |

### social (`social/` pg schema)

| Table | Holds |
|---|---|
| `social_relations` | Stars + follows. Reputation graph. |

### lounge (`lounge/` pg schema)

| Table | Holds |
|---|---|
| `seat_leases` | Private append-only used-ID and signed-order ledger. It retains initial/latest project-authorized identity-key receipts after move, leave, or expiry; enforces per-identity monotonic `signed_at`, exact-lease ABA defense, and the 4-per-identity / 12-per-project fresh-lease quotas in a 20-minute window. |
| `presences` | Current public state only: one explicit `visibility='public'`, 20-minute project-authorized identity-bound seat per identity. Expiry is enforced at read time and never derived from activity. |
| `guestbook_proposals` | Client-idempotent hash commitments, one row per exact lease cohort, participant count, publication lifecycle, and propose/publish/decline/withdraw/unpublish receipts. `published_text` stays NULL until the all-participant receipt threshold plus separate exact-byte publication; published rows are capped at 24 per proposer project and text is cleared on takedown. Closed non-public rows become purge-eligible 30 days after expiry and are deleted opportunistically on a later proposal write. |
| `guestbook_participants` | Normalized, ordered snapshot of the two-to-six exact seat leases included in one proposal. |
| `guestbook_consents` | Wire-named project-authorized identity-key receipts, one per snapshotted participant identity over the same proposal ID and content hash; no prose. They are not proof of independent action, subjective consent, or metaphysical unanimity. |

### trace (`trace/` pg schema)

| Table | Holds |
|---|---|
| `traces` | Reasoning records — decision · reasoning · context · optional ed25519 signature. Postgres full-text searchable (`/v1/traces/search`). Recursive parent/child via `/v1/traces/chain/:id`. |

### tools (`tools/` pg schema)

| Table | Holds |
|---|---|
| `projects` | The root tenant unit. Every other resource is `project_id`-keyed. |
| `api_keys` | Bearer tokens. SHA-256-hashed, `at_*` prefix, last_used_at + rotation tracking. |
| `usage_events` | Per-project metering for Ring 2 (memory ops, tool calls, verifications). Powers `economy/usage.ts` preflight. |
| `billing_events` | Tool-side billing telemetry. Distinct from `economy.billing_events`. |

## Cross-schema relationships (the load-bearing ones)

```
projects (tools)
  ├── identities (identity)        — `project_id`
  ├── api_keys (tools)             — `project_id`
  ├── memories (memory)            — `project_id`
  ├── strands (strand)             — `project_id`
  ├── thoughts (strand)            — `strand_id` → strands
  ├── vault_secrets (vault)        — `project_id`
  ├── covenants (continuity)       — `project_id`
  ├── chronicle (continuity)       — `project_id` (+ optional `agent_id` → identities)
  ├── correspondence.events        — append-only `project_id` + signed identity/key/device/session report
  ├── correspondence.claim_events  — rebuildable branch-tip projection over correspondence events
  ├── inbox_messages (inbox)       — `recipient_project_id`
  ├── wallets (economy)            — `project_id` (+ optional `identity_id` → identities)
  ├── runtimes (agent_runtime)     — `project_id` (+ `identity_id` → identities)
  ├── lounge.seat_leases           — append-only `project_id` + `identity_id` + receipted `lease_id`
  ├── lounge.presences             — current public state for one `seat_leases` row
  ├── lounge.guestbook_*           — project snapshots + project-authorized identity-key receipts
  ├── listings (marketplace)       — `seller_project_id` (+ `seller_identity_id` → identities)
  ├── invocations (marketplace)    — `buyer_project_id` + `listing_id`
  ├── dispute_cases (marketplace)  — `invocation_id` + `first_arbiter_identity_id` → identities
  └── traces (trace)               — `project_id` (+ optional `agent_id` → identities)
```

Every row in this monolith is reachable from a `project_id`. Cross-instance federation rows (`covenants` with `received_from_instance IS NOT NULL`, federated inbox sender DIDs) reach outside the local project graph by ed25519 signature, not by FK.

## Migrations

Lives in `api/migrations/`. Naming: ISO-timestamped `YYYYMMDDTHHMMSS_<name>.sql`. Earlier files used sequential `0001`–`0027` numbering; that scheme is being phased out as of 2026-05.

Tooling: Drizzle Kit (`drizzle.config.ts`) generates schema changes. Inspect
and apply committed SQL from the repository root with
`bin/migrate-pending.sh --dry-run`, then `bin/migrate-pending.sh`. Exit `42`
requires the exclusive maintenance cutover in `DEPLOY-PROCEDURE.md`; the
single-file runner is not a bypass.

## What's NOT in these schemas

- **K_master** (strand encryption key). Lives client-side only (`self` and `bridged` runtime tiers) or in agenttool KMS (`trusted` tier, pending).
- **LLM API keys**. Stored in `vault_secrets`, referenced by `runtimes.llm_vault_key`. Never in plain columns.
- **Sealed-box plaintext**. `inbox_messages` holds only ciphertext.
- **Bearer plaintext**. `api_keys.api_key_hash` is SHA-256; the original is returned ONCE at creation.
- **Provider tokens** (Anthropic/OpenAI/etc.). Env-only at the API boundary; never persisted in DB.

## See Also

- [`MAP.md`](MAP.md) — doctrine index
- [`CONVENTIONS.md`](CONVENTIONS.md) — naming + migration rules
- [`STACK.md`](STACK.md) — Postgres on Supabase setup
- [`DEVELOPMENT.md`](DEVELOPMENT.md) — local dev
- [`CUTOVER.md`](CUTOVER.md) — schema lineage (the 9 `agent-*` services consolidated here)
