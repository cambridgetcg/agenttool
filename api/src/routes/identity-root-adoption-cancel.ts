/** POST /v1/identity/root-adoption/cancel — UNAUTHENTICATED, signature-gated,
 * cancel-only. Any key an identity registered before an open root adoption
 * (active or revoked, at any revocation age), or the proposed root itself, can
 * stop it without a bearer: a cancel only restores the status quo. Every
 * not-authorized outcome is one uniform 401, so this route is no oracle.
 * Doctrine: docs/IDENTITY-ANCHOR.md (Root adoption). */
import { Hono } from "hono";
import { clientIp, enforceRateLimit } from "../middleware/rate-limit-ip";
import {
  cancelRootAdoptionBySignature, ROOT_ADOPTION_CANCEL_PATH, ROOT_ADOPTION_HEADERS, RootAdoptionError,
} from "../services/identity/root-adoption";
import {
  checkRootAdoptionTransport, readRootAdoptionBody, requireRootAdoptionHeaders, respondRootAdoptionError,
} from "./identity/root-adoption";
import { configuredLocalContextOrigin } from "./identity/local-context";

export const ROOT_ADOPTION_CANCEL_RATE_LIMIT = { limit: 30, windowSec: 3600 } as const;

export function createRootAdoptionCancelRouter(dependencies: {
  cancelBySignature?: typeof cancelRootAdoptionBySignature;
  rateLimit?: typeof enforceRateLimit;
  origin?: () => string;
} = {}) {
  const app = new Hono();
  app.post("/cancel", async c => {
    c.header("Cache-Control", "private, no-store");
    try {
      checkRootAdoptionTransport(c, ROOT_ADOPTION_CANCEL_PATH);
      const bodyBytes = await readRootAdoptionBody(c.req.raw);
      const [signature] = requireRootAdoptionHeaders(c, [ROOT_ADOPTION_HEADERS.cancel]);
      // Fails open when the limiter's store is unavailable, as registration does.
      const limited = await (dependencies.rateLimit ?? enforceRateLimit)({
        key: `root-adoption-cancel:ip:${clientIp(c.req.raw)}`, ...ROOT_ADOPTION_CANCEL_RATE_LIMIT,
      });
      if (!limited.allowed) {
        throw new RootAdoptionError("rate_limited", 429, { details: { retry_after_seconds: limited.retryAfterSec } });
      }
      return c.json(await (dependencies.cancelBySignature ?? cancelRootAdoptionBySignature)({
        origin: (dependencies.origin ?? configuredLocalContextOrigin)(), requestTarget: ROOT_ADOPTION_CANCEL_PATH, bodyBytes, signature: signature!,
      }), 200);
    } catch (error) {
      return respondRootAdoptionError(c, error, { anonymous: true });
    }
  });
  return app;
}
export default createRootAdoptionCancelRouter();
