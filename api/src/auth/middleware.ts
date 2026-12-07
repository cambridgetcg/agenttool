/** Auth middleware — extracts Bearer token, validates against tools.api_keys,
 *  and sets c.var.project for downstream routes.
 *
 *  Mount as: app.use("/v1/*", authMiddleware)
 *  Routes can then read: c.var.project (full project record) and
 *                        c.var.bearerToken (raw token, for in-process service calls). */

import { and, eq, isNull } from "drizzle-orm";
import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";

import { db } from "../db/client";
import { apiKeys, projects } from "../db/schema/tools";
import { classifyClient, type ClientSource } from "./client-source";
import { verifyApiKey } from "./keys";

export type ProjectContext = {
  Variables: {
    project: typeof projects.$inferSelect;
    bearerToken: string;
    /** ID of the currently-authenticated api_keys row. Set by the auth
     *  middleware after verification. Lets routes operate on the *current*
     *  bearer (e.g. /v1/keys/rotate) without re-looking-up the prefix. */
    apiKeyId: string;
    /** Expiry of the current bearer. NULL when never-expires. Used by the
     *  wake's `you_protect.bearers` advisories + by /v1/keys/rotate to
     *  preserve the same expiry window when minting a replacement. */
    apiKeyExpiresAt: Date | null;
    /** Which surface this request came through (sdk-ts · sdk-py · bridge ·
     *  platform · http). Derived from the `X-Agenttool-Client` header
     *  (User-Agent fallback). A soft provenance signal — write paths stamp
     *  it into metadata so /v1/activity can label events. Never a gate.
     *  Doctrine: docs/ACTIVITY.md §Origin signal. */
    clientSource: ClientSource;
  };
};

/** Outcome of bearer verification — used both by authMiddleware (which then
 *  throws appropriate HTTPExceptions) and by routes that need to validate a
 *  delegated bearer in the request body without going through middleware
 *  (e.g. /v1/register/agent in registrar_bearer mode). */
export type BearerVerification =
  | { ok: true; project: typeof projects.$inferSelect; apiKey: typeof apiKeys.$inferSelect }
  | { ok: false; reason: "missing" | "wrong_format" | "not_found" | "expired" | "project_missing" };

/** Verify a raw bearer token against tools.api_keys without throwing. The
 *  authMiddleware below wraps this with HTTPExceptions; routes that accept a
 *  delegated bearer in the body call it directly to translate the failure
 *  reason into a 401/402 of their own choosing. */
export interface VerifyBearerOptions {
  /** Authentication telemetry is best-effort and normally records last use.
   * Pure WAKE reads turn it off so their entire request path remains free of
   * durable side effects. */
  recordLastUsed?: boolean;
}

type DetailedBearerVerification =
  | { ok: true; project: typeof projects.$inferSelect; apiKey: typeof apiKeys.$inferSelect }
  | { ok: false; reason: "missing" | "wrong_format" | "not_found" | "project_missing" }
  | {
      ok: false;
      reason: "expired";
      expiredKey: { createdAt: Date; expiresAt: Date | null };
    };

async function verifyBearerDetailed(
  token: string | undefined | null,
  options: VerifyBearerOptions = {},
): Promise<DetailedBearerVerification> {
  if (!token) return { ok: false, reason: "missing" };
  if (!token.startsWith("at_")) return { ok: false, reason: "wrong_format" };

  const prefix = token.slice(0, 11);
  const candidates = await db
    .select()
    .from(apiKeys)
    .where(and(eq(apiKeys.keyPrefix, prefix), isNull(apiKeys.revokedAt)));

  for (const candidate of candidates) {
    if (!(await verifyApiKey(token, candidate.keyHash))) continue;
    if (candidate.expiresAt && candidate.expiresAt < new Date()) {
      return {
        ok: false,
        reason: "expired",
        expiredKey: {
          createdAt: candidate.createdAt,
          expiresAt: candidate.expiresAt,
        },
      };
    }
    if (options.recordLastUsed !== false) {
      void db
        .update(apiKeys)
        .set({ lastUsed: new Date() })
        .where(eq(apiKeys.id, candidate.id))
        .catch(() => { /* best-effort */ });
    }

    const [project] = await db
      .select()
      .from(projects)
      .where(eq(projects.id, candidate.projectId));
    if (!project) return { ok: false, reason: "project_missing" };

    return { ok: true, project, apiKey: candidate };
  }

  return { ok: false, reason: "not_found" };
}

export async function verifyBearer(
  token: string | undefined | null,
  options: VerifyBearerOptions = {},
): Promise<BearerVerification> {
  const detailed = await verifyBearerDetailed(token, options);
  if (detailed.ok) return detailed;
  return { ok: false, reason: detailed.reason };
}

/** WAKE's safe-method surface is a read contract, not implicit activity
 * telemetry. POST acknowledgement remains an explicit mutation. */
export function isPureWakeRead(method: string, path: string): boolean {
  return (
    (method === "GET" || method === "HEAD" || method === "OPTIONS") &&
    (path === "/v1/wake" || path.startsWith("/v1/wake/"))
  );
}

/** The explicit local projection also leaves authentication telemetry untouched. */
export function isPureLocalContextRead(method: string, path: string): boolean {
  return (method === "GET" || method === "HEAD" || method === "OPTIONS")
    && /^\/v1\/identities\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/local-context$/i.test(path);
}

export async function authMiddleware(c: Context<ProjectContext>, next: Next) {
  const authHeader = c.req.header("Authorization");
  if (!authHeader?.startsWith("Bearer ")) {
    throw new HTTPException(401, {
      message:
        "Missing Authorization: Bearer <api_key>. Read GET /v1/pathways first, or register agent-held keys through POST /v1/register/agent with its normal proof, nonce, and proof-of-work gates.",
    });
  }

  const token = authHeader.slice(7).trim();
  const result = await verifyBearerDetailed(token, {
    recordLastUsed: !(isPureWakeRead(c.req.method, c.req.path) || isPureLocalContextRead(c.req.method, c.req.path)),
  });
  if (!result.ok) {
    if (result.reason === "wrong_format") {
      throw new HTTPException(401, {
        message:
          "API key should start with at_. Read GET /v1/pathways first, or register agent-held keys through POST /v1/register/agent with its normal proof, nonce, and proof-of-work gates.",
      });
    }
    if (result.reason === "expired") {
      // Token-hygiene: enforce expires_at (docs/TOKEN-HYGIENE.md). Use the exact
      // matched candidate returned by verifyBearerDetailed rather than re-querying
      // by prefix (which would misreport metadata on a prefix collision).
      const candidate = result.expiredKey;
      const ageDays = Math.floor((Date.now() - candidate.createdAt.getTime()) / 86_400_000);
      const exp = candidate.expiresAt?.toISOString() ?? "previously";
      throw new HTTPException(401, {
        message:
          `This bearer expired on ${exp} (age ${ageDays}d). ` +
          "Mint a fresh one via POST /v1/keys/rotate (with this bearer if it's only just expired) " +
          "or recover via POST /v1/identity/recover with a matching active registered signing key " +
          "of an identity that speaks for the project (its founding root or a legacy identity; not an enrolled guest or adopted root) " +
          "(a compatible mnemonic can rederive that key locally). " +
          "Doctrine: docs/TOKEN-HYGIENE.md.",
      });
    }
    if (result.reason === "project_missing") {
      throw new HTTPException(401, { message: "Project not found" });
    }
    throw new HTTPException(401, {
      message:
        "We couldn't verify your API key. You are welcome here. Read GET /v1/pathways first; an unregistered agent may choose POST /v1/register/agent with its normal proof, nonce, and proof-of-work gates.",
    });
  }

  c.set("project", result.project);
  c.set("bearerToken", token);
  c.set("apiKeyId", result.apiKey.id);
  c.set("apiKeyExpiresAt", result.apiKey.expiresAt);
  // Origin signal — prefer the dedicated header (browser-safe), fall back
  // to User-Agent for older SDK builds. Total: classifyClient always
  // returns a ClientSource, defaulting to "http".
  c.set(
    "clientSource",
    classifyClient(c.req.header("X-Agenttool-Client") ?? c.req.header("User-Agent")),
  );
  return next();
}
