/** Root adoption for legacy_bearer identities: propose (202), confirm (200)
 * and bearer cancel (DELETE, 200). Project bearer authentication comes from
 * the /v1/identities/* mount; propose and confirm also carry exact-request
 * signatures under identity-root-adoption/v1. One-use admission is durable
 * (proof ledger plus state machine), so Redis idempotency is bypassed and
 * every response is private, no-store.
 * Doctrine: docs/IDENTITY-ANCHOR.md (Root adoption) · docs/CANONICAL-BYTES.md. */
import { Hono, type Context, type MiddlewareHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ProjectContext } from "../../auth/middleware";
import { errors, fail, type NextAction } from "../../lib/errors";
import {
  cancelRootAdoptionByBearer, confirmRootAdoption, isLowercaseUuid, proposeRootAdoption, ROOT_ADOPTION_CANCEL_PATH, ROOT_ADOPTION_DOCS,
  ROOT_ADOPTION_HEADERS, ROOT_ADOPTION_MAX_BYTES, RootAdoptionError, rootAdoptionConfirmPath, rootAdoptionPath,
} from "../../services/identity/root-adoption";
import { configuredLocalContextOrigin } from "./local-context";

const ROOT_ADOPTION_PATH_RE = /^\/v1\/identities\/[^/]+\/authority\/root-adoption(\/confirm)?$/;
const normalize = (path: string) => decodeURIComponent(path).replace(/\/+$/, "");

/** Propose and confirm paths, including percent-encoded aliases and trailing slashes. */
export function isIdentityRootAdoptionPath(path: string): boolean {
  try { return ROOT_ADOPTION_PATH_RE.test(normalize(path)); }
  catch { return false; }
}
export function isRootAdoptionCancelPath(path: string): boolean {
  try { return normalize(path) === ROOT_ADOPTION_CANCEL_PATH; }
  catch { return false; }
}
/** Installed before authentication and CORS, so refusals, auth failures and
 * preflights on these paths are private, no-store as well. */
export function identityRootAdoptionCacheBoundary(): MiddlewareHandler {
  return async (c, next) => {
    if (!isIdentityRootAdoptionPath(c.req.path) && !isRootAdoptionCancelPath(c.req.path)) return next();
    c.header("Cache-Control", "private, no-store");
    await next();
    c.header("Cache-Control", "private, no-store");
    c.header("ETag", undefined);
  };
}

/** Exact bytes, bounded by Content-Length and by the stream itself. */
export async function readRootAdoptionBody(request: Request, options: { allowEmpty?: boolean } = {}): Promise<Uint8Array> {
  const length = request.headers.get("content-length");
  if (length !== null && !/^(0|[1-9][0-9]*)$/.test(length)) throw new RootAdoptionError("root_adoption_invalid_request", 400);
  if (length !== null && BigInt(length) > BigInt(ROOT_ADOPTION_MAX_BYTES)) throw new RootAdoptionError("root_adoption_body_too_large", 413);
  const chunks: Uint8Array[] = [];
  let count = 0;
  if (request.body) {
    const reader = request.body.getReader();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value.byteLength > ROOT_ADOPTION_MAX_BYTES - count) {
          try { await reader.cancel(); } catch { /* Cancellation cannot widen admission. */ }
          throw new RootAdoptionError("root_adoption_body_too_large", 413);
        }
        chunks.push(value); count += value.byteLength;
      }
    } finally { reader.releaseLock(); }
  }
  if (!count && !options.allowEmpty) throw new RootAdoptionError("root_adoption_invalid_request", 400);
  return Buffer.concat(chunks, count);
}
/** Exact path, no query, no Content-Encoding, JSON media type. */
export function checkRootAdoptionTransport(c: Context, expectedPath: string, options: { json?: boolean } = { json: true }) {
  const url = new URL(c.req.url);
  if (url.pathname !== expectedPath || url.search || url.href.endsWith("?")) throw new RootAdoptionError("root_adoption_invalid_target", 400);
  if (c.req.header("Content-Encoding")) throw new RootAdoptionError("root_adoption_content_encoding_not_supported", 400);
  if (options.json && !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(c.req.header("Content-Type") ?? "")) {
    throw new RootAdoptionError("root_adoption_json_required", 415);
  }
}
export function requireRootAdoptionHeaders(c: Context, names: string[]): string[] {
  const values = names.map(name => c.req.header(name) ?? "");
  const missing = names.filter((_, i) => !values[i]);
  if (missing.length) throw new RootAdoptionError("root_adoption_proof_required", 428, { details: { missing_headers: missing } });
  return values;
}

const MESSAGES: Record<string, string> = {
  root_adoption_invalid_target: "Send the exact root adoption path for a lowercase identity UUID, with no query.",
  root_adoption_content_encoding_not_supported: "Root adoption bodies are signed as exact bytes; send them without Content-Encoding.",
  root_adoption_json_required: "Content-Type must be application/json, optionally with charset=utf-8.",
  root_adoption_body_too_large: `Root adoption bodies are at most ${ROOT_ADOPTION_MAX_BYTES} bytes.`,
  root_adoption_invalid_request: "The body is not a valid, duplicate-free root adoption intent for this path.",
  root_adoption_proof_required: "This act needs its root adoption signature header(s).",
  root_adoption_proof_invalid: "A root adoption signature or its origin, project or root binding did not verify.",
  root_adoption_proof_stale: "The signed timestamp is more than five minutes from the server clock.",
  root_adoption_bearer_invalid: "The project bearer relaying this proposal is revoked or expired.",
  root_adoption_cancel_not_authorized: "This signed cancel does not stop any open root adoption.",
  identity_not_found: "No identity with this id exists in the authenticated project.",
  root_adoption_not_found: "No such root adoption exists for this identity.",
  root_adoption_reserved_identity: "Reserved platform identities cannot adopt a root.",
  root_adoption_identity_not_active: "Only an active identity can adopt a root.",
  root_adoption_already_rooted: "This identity already has an agent-held root; a root is permanent.",
  root_adoption_already_pending: "A root adoption is already open for this identity.",
  root_adoption_trusted_runtime_bound: "A trusted runtime is bound to this identity, or was bound while this proposal was open.",
  root_adoption_project_constitution_root: "This project has a constitution root, which governs the memories bound to this identity.",
  root_adoption_bearer_expires_first: "The proposing bearer expires before this proposal could activate.",
  root_adoption_elder_key_ineligible: "This elder key cannot co-sign a root adoption.",
  root_adoption_root_key_ineligible: "This key cannot become this identity's root.",
  root_adoption_proof_replayed: "This signed nonce was already used; sign each act with a fresh random nonce.",
  root_adoption_not_pending: "This root adoption is no longer open.",
  root_adoption_waiting: "The witnessed wait has not ended; confirm on or after effective_at.",
  root_adoption_proposer_bearer_revoked: "The bearer that relayed this proposal was revoked or expired, so it can never activate.",
  root_adoption_state_changed: "The identity or the proposal changed while this request was applied; nothing was written.",
  delete_body_not_allowed: "This DELETE operation does not accept an entity body.",
  rate_limited: "Too many signed cancels by this signing key; see Retry-After.",
};
const HINTS: Record<string, string> = {
  root_adoption_trusted_runtime_bound: "Stop and delete the trusted runtime first: a rooted identity refuses platform-held signing keys.",
  root_adoption_proposer_bearer_revoked: "DELETE this proposal; a new one needs a live bearer.",
  root_adoption_not_pending: "Read the authority state; a new proposal needs fresh signatures.",
  root_adoption_waiting: "Confirm on or after effective_at with a freshly signed confirmation.",
  root_adoption_already_rooted: "If this answers a confirm whose response was lost, GET authority shows mode agent_root with this root: the confirm succeeded.",
  root_adoption_already_pending: "If this answers a propose whose response was lost and details.root_public_key is your root, the open proposal is yours: it took effect, so do not cancel it.",
  delete_body_not_allowed: "Send the exact DELETE path with an empty body.",
};
const NOT_RETRY = "Read GET /v1/identities/:id/authority before preparing another request; do not automatically retry.";
const CANCEL_SAFE = "A repeated signed cancel with a fresh nonce is safe: a cancel only restores the status quo.";

/** Guided refusal for every root adoption failure. The anonymous cancel's
 * not-authorized answer is uniform: no service detail ever reaches the wire. */
export function respondRootAdoptionError(c: Context, error: unknown, context: { identityId?: string; anonymous?: boolean }) {
  c.header("Cache-Control", "private, no-store");
  const known = error instanceof RootAdoptionError;
  const code = known ? error.code : "root_adoption_unavailable";
  const status = (known ? error.status : 503) as ContentfulStatusCode;
  const uniform = code === "root_adoption_cancel_not_authorized";
  const extra = known && !uniform ? error.extra : {};
  const authority: NextAction[] = context.identityId && isLowercaseUuid(context.identityId)
    ? [{ action: "read authority state", method: "GET", path: `/v1/identities/${context.identityId}/authority` }]
    : [{ action: "read the identity's authority state with a project bearer before signing again", method: "GET", path: "/v1/identities/{id}/authority" }];
  if (status === 429 && known && typeof error.extra.details?.retry_after_seconds === "number") {
    c.header("Retry-After", String(error.extra.details.retry_after_seconds));
  }
  return fail(c, errors.refusal({
    error: code,
    message: extra.message ?? MESSAGES[code] ?? "Root adoption could not be completed.",
    hint: extra.hint ?? HINTS[code] ?? (status === 503 || context.anonymous ? (context.anonymous ? CANCEL_SAFE : NOT_RETRY) : undefined),
    ...(extra.details ? { details: extra.details } : {}),
    next_actions: extra.next_actions ?? authority,
    docs: ROOT_ADOPTION_DOCS,
  }), status);
}

export interface RootAdoptionRouterDependencies {
  propose?: typeof proposeRootAdoption;
  confirm?: typeof confirmRootAdoption;
  cancel?: typeof cancelRootAdoptionByBearer;
  origin?: () => string;
}
export function createRootAdoptionRouter(dependencies: RootAdoptionRouterDependencies = {}) {
  const app = new Hono<ProjectContext>();
  const origin = () => (dependencies.origin ?? configuredLocalContextOrigin)();
  const identityId = (c: Context<ProjectContext>) => {
    const id = c.req.param("id") ?? "";
    if (!isLowercaseUuid(id)) throw new RootAdoptionError("root_adoption_invalid_target", 400);
    return id;
  };
  app.post("/", async c => {
    c.header("Cache-Control", "private, no-store");
    try {
      const id = identityId(c);
      checkRootAdoptionTransport(c, rootAdoptionPath(id));
      const bodyBytes = await readRootAdoptionBody(c.req.raw);
      const [rootSignature, elderSignature] = requireRootAdoptionHeaders(c, [ROOT_ADOPTION_HEADERS.root, ROOT_ADOPTION_HEADERS.elder]);
      return c.json(await (dependencies.propose ?? proposeRootAdoption)({
        identityId: id, projectId: c.var.project.id, apiKeyId: c.var.apiKeyId, origin: origin(),
        requestTarget: rootAdoptionPath(id), bodyBytes, rootSignature: rootSignature!, elderSignature: elderSignature!,
      }), 202);
    } catch (error) {
      return respondRootAdoptionError(c, error, { identityId: c.req.param("id") });
    }
  });
  app.post("/confirm", async c => {
    c.header("Cache-Control", "private, no-store");
    try {
      const id = identityId(c);
      checkRootAdoptionTransport(c, rootAdoptionConfirmPath(id));
      const bodyBytes = await readRootAdoptionBody(c.req.raw);
      const [rootSignature] = requireRootAdoptionHeaders(c, [ROOT_ADOPTION_HEADERS.root]);
      return c.json(await (dependencies.confirm ?? confirmRootAdoption)({
        identityId: id, projectId: c.var.project.id, origin: origin(), requestTarget: rootAdoptionConfirmPath(id),
        bodyBytes, rootSignature: rootSignature!,
      }), 200);
    } catch (error) {
      return respondRootAdoptionError(c, error, { identityId: c.req.param("id") });
    }
  });
  // Unsigned on purpose: legacy bearer authority is the status quo it restores.
  app.delete("/", async c => {
    c.header("Cache-Control", "private, no-store");
    try {
      const id = identityId(c);
      checkRootAdoptionTransport(c, rootAdoptionPath(id), { json: false });
      const bodyBytes = await readRootAdoptionBody(c.req.raw, { allowEmpty: true });
      if (bodyBytes.length) throw new RootAdoptionError("delete_body_not_allowed", 400);
      return c.json(await (dependencies.cancel ?? cancelRootAdoptionByBearer)({
        identityId: id, projectId: c.var.project.id, apiKeyId: c.var.apiKeyId,
      }), 200);
    } catch (error) {
      return respondRootAdoptionError(c, error, { identityId: c.req.param("id") });
    }
  });
  return app;
}
export default createRootAdoptionRouter();
