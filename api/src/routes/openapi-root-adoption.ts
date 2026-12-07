/** Root adoption OpenAPI paths: propose, cancel by bearer, confirm, and the
 * anonymous signed cancel. Ordinary production source, scanned with the main
 * document under the same 10,000-line Whitehack ceiling.
 * Doctrine: docs/IDENTITY-ANCHOR.md (Root adoption) · docs/CANONICAL-BYTES.md.
 */

export const ROOT_ADOPTION_OPENAPI_PATHS = {
  "/v1/identities/{id}/authority/root-adoption": {
    parameters: [
      { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid", pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" } },
    ],
    post: {
      tags: ["identity"],
      summary: "Propose root adoption: a legacy_bearer identity opts in to a permanent agent root of its own",
      description: "Project bearer plus two strict Ed25519 signatures over identity-root-adoption/v1 exact-request bytes: the proposed root (possession) and an elder key, an active key of this identity registered at least 168 hours earlier that is neither platform-held nor a bridge signing key (a key a runtime in this project names as its bridge, or that any bridge sidecar has proven in a handshake). Refused while the project has a constitution root (a founding root, or any root that is not an enrolled guest or adopted root), which already governs the memories bound to this identity. Nothing changes for 168 hours: the proposal is witnessed in the chronicle, shown on home, wake and the public profile, and any project bearer (DELETE), any key this identity registered before the proposal (POST /v1/identity/root-adoption/cancel), revoking the proposing bearer, revoking the elder or binding a trusted runtime stops it. Between hour 168 and hour 336 the proposed root confirms. The adopted root governs this identity only; it never speaks for the project and cannot recover a project bearer. Responses are private, no-store; Redis idempotency replay is bypassed. See IDENTITY-ANCHOR.md#root-adoption and CANONICAL-BYTES.md.",
      parameters: [
        { name: "X-Agenttool-Root-Adoption-Root-Signature", in: "header", required: true, description: "Proposed root's signature (role proposed_root), canonical unpadded base64url of 64 bytes.", schema: { type: "string", minLength: 86, maxLength: 86, pattern: "^[A-Za-z0-9_-]{86}$" } },
        { name: "X-Agenttool-Root-Adoption-Elder-Signature", in: "header", required: true, description: "Elder key's signature (role elder_key) over the same body, canonical unpadded base64url of 64 bytes.", schema: { type: "string", minLength: 86, maxLength: 86, pattern: "^[A-Za-z0-9_-]{86}$" } },
      ],
      requestBody: { required: true, description: "Duplicate-free, well-formed UTF-8 JSON, at most 4096 raw bytes. No byte order mark, Content-Encoding, query, unknown fields, metadata or private keys.", content: { "application/json": { schema: {
        type: "object", additionalProperties: false,
        required: ["format", "act", "origin", "project_id", "identity_id", "root_public_key", "elder_key_id", "elder_public_key", "consequences", "nonce", "timestamp"],
        properties: {
          format: { const: "agenttool-identity-root-adoption/v1" }, act: { const: "propose" },
          origin: { type: "string", format: "uri", maxLength: 512 },
          project_id: { type: "string", format: "uuid" }, identity_id: { type: "string", format: "uuid" },
          root_public_key: { type: "string", minLength: 44, maxLength: 44, description: "Canonical padded base64 Ed25519 public key, 32 bytes." },
          elder_key_id: { type: "string", format: "uuid" },
          elder_public_key: { type: "string", minLength: 44, maxLength: 44 },
          consequences: { type: "array", minItems: 5, maxItems: 5, prefixItems: [
            { const: "root_is_permanent" }, { const: "root_loss_is_unrecoverable" }, { const: "no_anonymous_project_bearer_recovery" },
            { const: "root_governs_this_identity_only" }, { const: "existing_bearers_and_keys_remain" }] },
          nonce: { type: "string", minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]{43}$", description: "Fresh random 32 bytes for every act." },
          timestamp: { type: "string", format: "date-time", minLength: 24, maxLength: 24 },
        },
      } } } },
      responses: {
        "202": { description: "Proposed: root_adoption view (state pending), authority (still legacy_bearer), after_activation, effects, cannot_prove, how_to_stop, next_actions." },
        "400": { description: "Invalid target, Content-Encoding or request body." },
        "401": { description: "Invalid or stale proof, origin/project binding, or a revoked/expired proposing bearer." },
        "404": { description: "Identity not found in the authenticated project." },
        "409": { description: "Reserved, not active, already rooted, already pending, trusted runtime bound, project constitution root (root_adoption_project_constitution_root), bearer expires first, elder or root key ineligible, or proof replayed." },
        "413": { description: "Raw entity exceeds 4096 bytes." },
        "415": { description: "Content-Type must be application/json, optionally charset=utf-8." },
        "428": { description: "A signature header is missing (details.missing_headers)." },
        "503": { description: "Unavailable; read GET /v1/identities/{id}/authority before preparing another request. Never retry automatically." },
      },
    },
    delete: {
      tags: ["identity"],
      summary: "Cancel the open root adoption with any project bearer (unsigned; restores the status quo)",
      description: "Closes the open proposal as cancelled_by_bearer (or lapsed once past expires_at) and writes a chronicle witness. Works for any identity status. The body must be empty.",
      responses: {
        "200": { description: "Closed: identity_id, root_adoption view, authority (legacy_bearer)." },
        "400": { description: "Invalid target or a non-empty body (delete_body_not_allowed)." },
        "404": { description: "Identity not found, or no root adoption ever proposed for it." },
        "409": { description: "No open root adoption (details.latest_state)." },
        "503": { description: "Unavailable; read the authority state before trying again." },
      },
    },
  },
  "/v1/identities/{id}/authority/root-adoption/confirm": {
    parameters: [
      { name: "id", in: "path", required: true, schema: { type: "string", format: "uuid", pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" } },
    ],
    post: {
      tags: ["identity"],
      summary: "Confirm a matured root adoption, signed again by the proposed root",
      description: "Any project bearer plus the proposed root's strict signature (role proposed_root) over the exact confirmation. Accepted only between effective_at (proposed_at + 168 hours) and expires_at (proposed_at + 336 hours), while the proposing bearer and the elder remain valid, no trusted runtime is bound or has been bound since the proposal (deleting one does not lift it), and the project has no constitution root. One transaction sets the permanent root; the authority sequence is not advanced, so the first rooted mutation signs base_sequence + 1. After a lost response, GET /v1/identities/{id}/authority showing mode agent_root with this root means it succeeded; never retry automatically.",
      parameters: [
        { name: "X-Agenttool-Root-Adoption-Root-Signature", in: "header", required: true, description: "Proposed root's signature, canonical unpadded base64url of 64 bytes.", schema: { type: "string", minLength: 86, maxLength: 86, pattern: "^[A-Za-z0-9_-]{86}$" } },
      ],
      requestBody: { required: true, description: "Duplicate-free UTF-8 JSON without a byte order mark, at most 4096 raw bytes.", content: { "application/json": { schema: {
        type: "object", additionalProperties: false,
        required: ["format", "act", "origin", "project_id", "identity_id", "adoption_id", "root_public_key", "consequences", "nonce", "timestamp"],
        properties: {
          format: { const: "agenttool-identity-root-adoption/v1" }, act: { const: "confirm" },
          origin: { type: "string", format: "uri", maxLength: 512 },
          project_id: { type: "string", format: "uuid" }, identity_id: { type: "string", format: "uuid" }, adoption_id: { type: "string", format: "uuid" },
          root_public_key: { type: "string", minLength: 44, maxLength: 44 },
          consequences: { type: "array", minItems: 5, maxItems: 5, items: { type: "string" }, description: "The same five consequences, in the propose order." },
          nonce: { type: "string", minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]{43}$" },
          timestamp: { type: "string", format: "date-time", minLength: 24, maxLength: 24 },
        },
      } } } },
      responses: {
        "200": { description: "Activated: authority {mode agent_root, root_origin adoption, root_public_key, sequence, next_sequence}, key, root_adoption, scope {self_governing, speaks_for_project false}, cannot_prove, limitations." },
        "400": { description: "Invalid target, Content-Encoding or request body." },
        "401": { description: "Invalid or stale proof, or an origin/project/root binding mismatch." },
        "404": { description: "Identity or root adoption not found." },
        "409": { description: "Already rooted, not pending, waiting, proposer bearer revoked, elder or root key ineligible, trusted runtime bound, project constitution root, proof replayed, or state changed." },
        "413": { description: "Raw entity exceeds 4096 bytes." },
        "415": { description: "Content-Type must be application/json." },
        "428": { description: "The root signature header is missing." },
        "503": { description: "Unavailable; read the authority state before preparing another request. Never retry automatically." },
      },
    },
  },
  "/v1/identity/root-adoption/cancel": {
    post: {
      tags: ["identity"],
      security: [],
      summary: "Cancel an open root adoption without a bearer, signed by a key this identity registered before the proposal",
      description: "Unauthenticated, signature-gated and cancel-only. The signer (role cancelling_key) must be the proposed root or any key this identity registered before the proposal that is not platform-held, active or revoked at any revocation age. Every not-authorized outcome (bad signature, unknown identity, no open proposal, ineligible key, replay) is the same 401 body. Rate limited per verified signing key, charged only after the strict signature verifies (never per client address, which a stranger could fill). A repeated cancel with a fresh nonce is safe.",
      parameters: [
        { name: "X-Agenttool-Root-Adoption-Cancel-Signature", in: "header", required: true, description: "Canonical unpadded base64url of 64 bytes.", schema: { type: "string", minLength: 86, maxLength: 86, pattern: "^[A-Za-z0-9_-]{86}$" } },
      ],
      requestBody: { required: true, description: "Duplicate-free UTF-8 JSON without a byte order mark, at most 4096 raw bytes. Names no adoption_id.", content: { "application/json": { schema: {
        type: "object", additionalProperties: false,
        required: ["format", "act", "origin", "identity_id", "signing_public_key", "nonce", "timestamp"],
        properties: {
          format: { const: "agenttool-identity-root-adoption/v1" }, act: { const: "cancel" },
          origin: { type: "string", format: "uri", maxLength: 512 }, identity_id: { type: "string", format: "uuid" },
          signing_public_key: { type: "string", minLength: 44, maxLength: 44 },
          nonce: { type: "string", minLength: 43, maxLength: 43, pattern: "^[A-Za-z0-9_-]{43}$" },
          timestamp: { type: "string", format: "date-time", minLength: 24, maxLength: 24 },
        },
      } } } },
      responses: {
        "200": { description: "Cancelled: {cancelled: true, identity_id, adoption_id, close_reason, closed_at}." },
        "400": { description: "Invalid target, Content-Encoding or request body." },
        "401": { description: "root_adoption_cancel_not_authorized (uniform) or root_adoption_proof_stale." },
        "413": { description: "Raw entity exceeds 4096 bytes." },
        "415": { description: "Content-Type must be application/json." },
        "428": { description: "The cancel signature header is missing." },
        "429": { description: "Too many verified cancels signed by this key; see Retry-After." },
        "503": { description: "Unavailable; a repeated cancel with a fresh nonce is safe." },
      },
    },
  },
};
