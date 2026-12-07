/** Who may speak for a whole project.
 *
 * A rooted identity governs its own constitution. Only a root that FOUNDED its
 * project also speaks for that project: register-agent and MATHOS births create
 * the project together with its first identity and mark that identity with the
 * server-managed metadata `registered: true` and `byo_keys: true`
 * (metadata.ts keeps both out of caller PATCH/POST). Enrollment admits a guest
 * root into an EXISTING project and writes neither marker, so a guest root never
 * recovers a project bearer, never governs the project's other memories, and is
 * never advertised as a recovery path for the administrator's project. The
 * guest's own memories, profile, keys and removal still need its own signature
 * (authority.ts authorizeProjectConstitutionMutation subjects; Yu, 2026-10-09).
 *
 * A legacy identity that completes a signed root adoption
 * (services/identity/root-adoption.ts, docs/IDENTITY-ANCHOR.md "Root adoption")
 * is SELF-GOVERNING in the same way as an enrolled guest: its root governs this
 * identity's profile, keys, lifecycle and the memories bound to it, is never a
 * founding root, never counts in the project's memory constitution and never
 * mints a project bearer through anonymous recovery. That classification comes
 * only from the append-only ledger identity.root_adoptions (adoptedRootSql),
 * never from metadata: lullaby, hearth, elevate and others rewrite metadata from
 * unlocked reads, and fork copies founder and admission markers into children.
 *
 * Legacy rootless identities keep their bearer posture unchanged.
 *
 * Recovery, its discovery and wake use an allowlist: a rooted identity without
 * both exact jsonb `true` markers cannot mint a project bearer (fails closed).
 * The project constitution excludes only a PROVABLE self-governing root (an
 * enrolled guest or an adopted root), so a root that lacks markers without
 * having been enrolled or adopted keeps counting (also fails closed). The
 * enrollment markers already exist on every founding root, enrolled rows carry
 * `{}`, and each enrollment writes its proof and identity row in one
 * transaction (equal `now()` timestamps). Every row that existed before root
 * adoption has adoptedRootSql = false, so its classification is unchanged.
 */
import { and, isNotNull, isNull, not, or, sql, type SQL } from "drizzle-orm";

import { identities, identityRegistrationProofs, identityRootAdoptions } from "../../db/schema/identity";
import { ENROLLMENT_DOMAIN } from "./enrollment";

export interface ProjectAuthorityFacts {
  authorityRootPublicKey: string | null;
  metadata: unknown;
  /** `adoptedRootSql()` evaluated for the row: the root came from a signed
   * root adoption recorded in identity.root_adoptions. Required, so every
   * classifying surface must select it. */
  adoptedRoot: boolean;
}

function hasFounderMarkers(metadata: unknown): boolean {
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return false;
  const record = metadata as Record<string, unknown>;
  return record.registered === true && record.byo_keys === true;
}

/** A rooted identity whose root founded its project. An adopted root is never
 * founding, even when the row carries (pre-July or fork-copied) markers. */
export function isFoundingRoot(identity: ProjectAuthorityFacts): boolean {
  return identity.authorityRootPublicKey !== null && hasFounderMarkers(identity.metadata)
    && identity.adoptedRoot !== true;
}

/** A root this identity adopted through a signed root adoption. */
export function isAdoptedRoot(identity: ProjectAuthorityFacts): boolean {
  return identity.authorityRootPublicKey !== null && identity.adoptedRoot === true;
}

/** A legacy identity, or a founding root: never an enrolled guest or adopted root. */
export function speaksForProject(identity: ProjectAuthorityFacts): boolean {
  return identity.authorityRootPublicKey === null || isFoundingRoot(identity);
}

/** SQL form of `isFoundingRoot`. Compares jsonb booleans exactly so a string
 * "true" cannot satisfy the marker, matching the JS rule. A row whose root
 * came from a root adoption is never founding, whatever its markers say. */
export function foundingRootSql(): SQL {
  return and(
    isNotNull(identities.authorityRootPublicKey),
    sql`${identities.metadata} -> 'registered' = 'true'::jsonb`,
    sql`${identities.metadata} -> 'byo_keys' = 'true'::jsonb`,
    not(adoptedRootSql()),
  )!;
}

/** SQL form of `speaksForProject`. */
export function speaksForProjectSql(): SQL {
  return or(isNull(identities.authorityRootPublicKey), foundingRootSql())!;
}

/** Whether anonymous registered-key recovery would mint a bearer for this
 * identity today. Wake surfaces must not advertise recovery anywhere the
 * recovery route refuses it. */
export function registeredKeyRecoveryAvailable(
  identity: ProjectAuthorityFacts & { status: string; activeRegisteredKeys: number },
): boolean {
  return identity.status === "active" && identity.activeRegisteredKeys > 0 && speaksForProject(identity);
}

/** Protection labels whose scope depends on project authority: the memory
 * latch (a guest keeps it for its own memories) and recovery minting (only
 * identities that speak for the project). */
export const PROJECT_SCOPED_PROTECTIONS = [
  "memory visibility, deletion, and constitutional elevation",
  "anonymous recovery bearer minting",
] as const;

/** A keyhole must promise exactly what the guards enforce. Recovery minting
 * belongs only to identities that speak for the project. Every root keeps the
 * memory latch: a guest's or adopted root guards the memories bound to it (see
 * authorizeProjectConstitutionMutation's subjects). */
export function scopeIdentityProtections(
  protects: readonly string[],
  identity: ProjectAuthorityFacts & { enrolledGuest?: boolean },
): string[] {
  const recoveryMinting = PROJECT_SCOPED_PROTECTIONS[1];
  if (speaksForProject(identity)) return [...protects];
  return protects.filter(item => item !== recoveryMinting);
}

/** A root admitted by enrollment. Enrollment now writes the server-managed
 * `metadata.admission = "enrollment"` on the row itself. Rows enrolled before
 * that marker are recognised through the proof ledger: enrollment writes its
 * proof and identity row in one transaction, so `claimed_at` equals
 * `created_at`; a self-registered identity using the same key claims its proof
 * in an earlier statement under a different domain, so it never matches. The
 * ledger is therefore load-bearing for those rows and must not be pruned.
 * Always a strict boolean (never NULL), so negating it cannot drop a root. */
export function enrolledGuestSql(): SQL {
  return sql`(${identities.authorityRootPublicKey} is not null and (coalesce(${identities.metadata} -> 'admission' = '"enrollment"'::jsonb, false) or exists (select 1 from ${identityRegistrationProofs} where ${identityRegistrationProofs.domain} = ${ENROLLMENT_DOMAIN} and ${identityRegistrationProofs.rootPublicKey} = ${identities.authorityRootPublicKey} and ${identityRegistrationProofs.claimedAt} = ${identities.createdAt})))`;
}

/** A root adopted through a signed root adoption: an ACTIVATED ledger row
 * whose root equals the stored root. Driven only by identity.root_adoptions,
 * which a trigger keeps append-only (fresh inserts, immutable proposal fields,
 * one transition out of open, no DELETE); metadata is never consulted. Always
 * a strict boolean (never NULL), so negating it cannot drop a root. */
export function adoptedRootSql(): SQL {
  return sql`(${identities.authorityRootPublicKey} is not null and exists (select 1 from ${identityRootAdoptions} a where a.identity_id = ${identities.id} and a.activated_at is not null and a.root_public_key = ${identities.authorityRootPublicKey}))`;
}

/** Roots that govern only their own identity: enrolled guests and adopted roots. */
export function selfGoverningRootSql(): SQL {
  return sql`(${enrolledGuestSql()} or ${adoptedRootSql()})`;
}

/** Roots that count toward a project-scoped constitutional mutation: founding
 * roots, and every other root that is not provably self-governing (an enrolled
 * guest or an adopted root). No adoption can therefore add, remove or freeze a
 * project constitution root. */
export function constitutionRootSql(): SQL {
  return and(isNotNull(identities.authorityRootPublicKey), or(foundingRootSql(), not(selfGoverningRootSql())))!;
}
