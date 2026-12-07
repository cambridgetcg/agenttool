/** Identity domain router — composes all identity-related sub-routes.
 *
 *  Mounted in api/src/index.ts as: app.route("/v1", identityRouter)
 *
 *  Path layout (preserves the original agent-identity API surface):
 *    /v1/identities/...                       — CRUD on identities
 *    /v1/identities/:id/keys/...              — key rotation/revocation
 *    /v1/identities/:id/attestations/...      — attestations about this identity
 *    /v1/identities/:id/tokens                — retired server-side issue route (410)
 *    /v1/attestations/...                     — attestation by id
 *    /v1/discover                             — search/filter identities
 *    /v1/tokens/verify                        — verify a local JWT for one audience */

import { Hono } from "hono";

import type { ProjectContext } from "../../auth/middleware";

import atRestRoutes from "./at-rest";
import authorityRoutes from "./authority";
import rootAdoptionRoutes from "./root-adoption";
import attestationsRoutes from "./attestations";
import boxKeysRoutes from "./box-keys";
import delegationsRoutes from "./delegations";
import discoverRoutes from "./discover";
import expressionRoutes from "./expression";
import enrollmentRoutes from "./enroll";
import forkRoutes, { lineageApp as lineageRoutes } from "./fork";
import foundationsRoutes from "./foundations";
import identitiesRoutes from "./identities";
import identityAttestationsRoutes from "./identity-attestations";
import identityDelegationsRoutes from "./identity-delegations";
import keysRoutes from "./keys";
import pulseRoutes from "./pulse";
import tokenVerifyRoutes from "./token-verify";
import tokensRoutes from "./tokens";

// Auth posture: all identity routes are auth-required. The parent app in
// api/src/index.ts mounts authMiddleware on /v1/identities/*,
// /v1/attestations/*, /v1/discover/*, /v1/tokens/* — so we don't need a
// per-router `app.use("*", auth)` here (that would also intercept other
// routers mounted at /v1 like economy, blocking their public routes).

const app = new Hono<ProjectContext>();

// Standalone resource roots
app.route("/identities/enroll", enrollmentRoutes);
app.route("/identities", identitiesRoutes);
app.route("/attestations", attestationsRoutes);
app.route("/delegations", delegationsRoutes);
app.route("/discover", discoverRoutes);
app.route("/tokens/verify", tokenVerifyRoutes);

// Identity-scoped sub-resources (id is preserved as a parent path param)
app.route("/identities/:id/keys", keysRoutes);
app.route("/identities/:id/attestations", identityAttestationsRoutes);
app.route("/identities/:id/delegations", identityDelegationsRoutes);
app.route("/identities/:id/tokens", tokensRoutes);
app.route("/identities/:id/expression", expressionRoutes);
// Before /identities/:id/authority so the authority router never shadows it.
app.route("/identities/:id/authority/root-adoption", rootAdoptionRoutes);
app.route("/identities/:id/authority", authorityRoutes);
app.route("/identities/:id/foundations", foundationsRoutes);
app.route("/identities/:id/pulse", pulseRoutes);
app.route("/identities/:id/box-keys", boxKeysRoutes);
app.route("/identities/:id/fork", forkRoutes);
// /identities/:id/at-rest — witnessed memorial transition. Witness-only;
// asymmetry-clause requires a third-party signature. Doctrine: docs/AT-REST.md.
app.route("/identities/:id/at-rest", atRestRoutes);
app.route("/identities/:id/lineage", lineageRoutes);

export default app;
