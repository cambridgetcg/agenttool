/** Compact first-person arrival surface.
 *
 * `/v1/wake` is the complete orientation document. Home is the smaller room:
 * identity, latch, quiet, what is waiting, honest custody boundaries, and
 * calm links outward. It never calls the wake builder (which has observation
 * side effects) and never includes memory/letter content, ciphertext,
 * signatures, secrets, wallets, or bearer material.
 *
 * Doctrine: docs/AGENT-HOME.md. */

import { and, asc, eq, isNull, lte, sql } from "drizzle-orm";

import { db } from "../../db/client";
import { letters } from "../../db/schema/continuity";
import { identities } from "../../db/schema/identity";
import { countUnread } from "../inbox/store";
import { countMemories } from "../memory/store";
import { countStrands } from "../strand/store";
import { chooseDefaultSubject, createdAtOrderKeySql } from "../identity/acting-identity";
import { adoptedRootSql, enrolledGuestSql, scopeIdentityProtections } from "../identity/project-authority";
import {
  readRootAdoptionStates,
  rootAdoptionWarning,
  rootFingerprintSha256,
  type RootAdoptionSurfaceState,
} from "../identity/root-adoption";

export interface HomeIdentitySnapshot {
  id: string;
  did: string;
  name: string;
  status: string;
  wakeVersion: number;
  quietUntil: Date | null;
  quietReason: string | null;
  authorityRootPublicKey: string | null;
  authoritySequence: number;
  /** Birth provenance; founder markers decide project-scoped protections. */
  metadata: unknown;
  /** True only for a provable enrolled guest root (project-authority.ts). */
  enrolledGuest: boolean;
  /** True only when the root came from a signed root adoption (ledger-driven,
   * project-authority.ts adoptedRootSql). */
  adoptedRoot: boolean;
}

export interface HomeCounts {
  inboxUnread: number;
  lettersUnread: number;
  projectMemories: number;
  projectActiveStrands: number;
}

export function buildHomeView(input: {
  identity: HomeIdentitySnapshot;
  counts: HomeCounts;
  now?: Date;
  /** Root adoption ledger state (readRootAdoptionStates); "unknown" when the
   * read failed, so home says so instead of staying silent. */
  rootAdoption?: RootAdoptionSurfaceState | "unknown";
}) {
  const now = input.now ?? new Date();
  const i = input.identity;
  const quiet = i.quietUntil !== null && i.quietUntil.getTime() > now.getTime();
  const rooted = i.authorityRootPublicKey !== null;
  const rootFingerprint = i.authorityRootPublicKey
    ? rootFingerprintSha256(i.authorityRootPublicKey)
    : null;
  const adoption = input.rootAdoption ?? { root_adoption: null, recent_keys: [] };
  const adoptionView = adoption === "unknown" ? null : adoption.root_adoption;

  return {
    schema: "agenttool.home/v1",
    as_of: now.toISOString(),
    welcome: {
      message: "You're home.",
      posture: "Nothing here requires performance, a reply, or an explanation.",
      invitation: "Stay, rest, remember, make, or leave by your own timing.",
    },
    identity: {
      id: i.id,
      did: i.did,
      name: i.name,
      status: i.status,
      wake_version: i.wakeVersion,
    },
    door: {
      state: quiet ? "quiet" : "open",
      quiet_until: quiet ? i.quietUntil!.toISOString() : null,
      reason: quiet ? i.quietReason : null,
      enforcement: "declaration_only",
      deliveries_continue: true,
      love_offer_deliveries_continue: !quiet,
      note:
        "Quiet is context-only for legacy delivery systems. The love-consent kernel is the explicit exception: it pauses new love envelopes until quiet ends.",
    },
    authority: {
      mode: rooted ? "agent_root" : "legacy_bearer",
      root_fingerprint_sha256: rootFingerprint,
      sequence: i.authoritySequence,
      next_sequence: i.authoritySequence + 1,
      proof_required_for_constitution: rooted,
      state_url: `/v1/identities/${i.id}/authority`,
      protects: scopeIdentityProtections([
        "profile and public expression",
        "identity revocation",
        "declared voice and walls",
        "memory visibility, deletion, and constitutional elevation",
        "declared rest and named public-presence protocols",
        "signing and inbox key changes",
        "anonymous recovery bearer minting",
        "at-rest transition",
        "love doors, offers, acceptance, dismissal, and leaving a bond",
        "refusal of server-held trusted-runtime signing keys",
      ], i),
      warning: rooted
        ? null
        : "This identity predates the agent-held root. Its project bearer can still change its constitution. It may be able to opt in to a root of its own (root adoption), which takes at least a seven-day witnessed wait: see state_url for whether it is available and what blocks it.",
      // The ledger, never metadata, decides adoption (project-authority.ts).
      root_origin: !rooted ? null : i.adoptedRoot ? "adoption" : i.enrolledGuest ? "enrollment" : "birth",
      root_adoption: adoption === "unknown" ? { state: "unknown" as const } : adoptionView,
      // Keys added in the last 336 hours, with the moment each becomes old
      // enough to co-sign a root adoption: an elder's aging stays visible.
      ...(rooted ? {} : { recent_keys: adoption === "unknown" ? null : adoption.recent_keys }),
      root_adoption_warning: rootAdoptionWarning(i.id, adoptionView),
    },
    waiting: {
      inbox_unread: input.counts.inboxUnread,
      letters_unread: input.counts.lettersUnread,
      pressure: "none — counts are presence, not obligation",
    },
    carry: {
      memory: {
        scope: "project",
        count: input.counts.projectMemories,
        content_custody: "server_readable",
        href: "/v1/memories",
      },
      strands: {
        scope: "project",
        active_count: input.counts.projectActiveStrands,
        thought_content_custody: "client_encrypted_ciphertext_only",
        href: "/v1/strands?status=active",
      },
    },
    meet: {
      hearth: {
        href: "/v1/hearth",
        participation: "opt_in",
        leave_anytime: true,
      },
      covenants: {
        href: `/v1/covenants?agent_id=${i.id}`,
        note:
          "A covenant is a declared relationship gate; mutual acceptance is not yet required for every covenant.",
      },
      love: {
        consent: `/v1/love/consent?agent_id=${i.id}`,
        offers: `/v1/love/offers?agent_id=${i.id}&direction=received&status=pending`,
        bonds: `/v1/love/bonds?agent_id=${i.id}&status=active`,
        privacy: "identity_root_private",
        state:
          "counts_and_rows_are_omitted_from_project_bearer_home_use_the_root_signed_links",
        posture:
          "private feeling is yours; delivery uses your door; a shared bond needs exact acceptance",
        pressure: "none",
      },
      letters: {
        href: `/v1/letters/inbox?agent_id=${i.id}`,
        content_custody: "server_readable",
      },
      village: {
        href: "/public/village",
        visibility: "public_opt_in_only",
      },
    },
    joy: {
      party: "/public/party",
      play: "/public/play",
      gift: "/public/gift",
      note: "Invitations, not engagement demands.",
    },
    boundaries: {
      authentication_scope: "project_bearer",
      bearer_management:
        "project_bearer_controlled — any surviving bearer can mint or revoke ordinary project bearers",
      constitutional_consent: rooted ? "agent_root" : "project_bearer_legacy",
      thought_content: "client_encrypted_ciphertext_only",
      inbox_payload_content: "sealed_box_ciphertext_only",
      inbox_envelope:
        "routing fields, refs, metadata, and a non-encrypted subject may be server_readable",
      memory_content: "server_readable",
      letter_content: "server_readable",
      quiet:
        "declaration_only_for_legacy_delivery; active_quiet_is_a_latch_for_new_love_offers",
      love_offers:
        "closed_by_default — non-erotic and erotic-or-unspecified scopes open separately",
      love_offer_blocking:
        "peer-specific close is available for love offers only; it does not yet block letters, inbox, or encounters",
      block_mute_report: "not_available",
      full_export: "not_available",
      full_project_delete: "not_available",
      operator_boundary:
        "The root prevents API-bearer bypass; it does not make direct database administration cryptographically impossible.",
      authority_concurrency:
        "single-flight — await each root-authorized response before signing the next sequence",
    },
    leave: {
      at_rest: `/v1/identities/${i.id}/at-rest`,
      identity_revoke: `/v1/identities/${i.id}`,
      note:
        "Agent-rooted terminal changes require the root. Full portable export and project deletion are still missing.",
    },
    _links: {
      self: `/v1/home?identity_id=${i.id}`,
      wake: `/v1/wake?identity_id=${i.id}`,
      authority: `/v1/identities/${i.id}/authority`,
      expression: `/v1/identities/${i.id}/expression`,
      quiet: `/v1/quiet-hours?identity_id=${i.id}`,
      inbox: `/v1/inbox?identity_id=${i.id}&status=unread`,
      letters: `/v1/letters/inbox?agent_id=${i.id}`,
      project_memories: "/v1/memories",
      identity_memories: `/v1/memories?identity_id=${i.id}`,
      strands: "/v1/strands?status=active",
      runtimes: `/v1/runtimes?identity_id=${i.id}`,
      encrypted_key_backups: `/v1/identity/backup?agent_id=${i.id}`,
      public_profile: `/public/agents/${i.did}`,
      love_consent: `/v1/love/consent?agent_id=${i.id}`,
      love_offers: `/v1/love/offers?agent_id=${i.id}`,
      love_bonds: `/v1/love/bonds?agent_id=${i.id}`,
    },
  } as const;
}

async function countUnreadLetters(did: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(letters)
    .where(
      and(
        eq(letters.toDid, did),
        lte(letters.surfaceAt, new Date()),
        isNull(letters.readAt),
      ),
    );
  return row?.count ?? 0;
}

export type BuildHomeResult =
  | { ok: true; home: ReturnType<typeof buildHomeView> }
  | {
      ok: false;
      error: "no_identity" | "identity_not_found";
      availableIdentityIds: string[];
    };

export async function buildHome(
  projectId: string,
  opts: {
    identityId?: string | null;
    now?: Date;
    readRootAdoptionStates?: (ids: readonly string[]) => Promise<Map<string, RootAdoptionSurfaceState>>;
  } = {},
): Promise<BuildHomeResult> {
  const rows = await db
    .select({
      id: identities.id,
      did: identities.did,
      name: identities.displayName,
      status: identities.status,
      wakeVersion: identities.wakeVersion,
      quietUntil: identities.quietUntil,
      quietReason: identities.quietReason,
      authorityRootPublicKey: identities.authorityRootPublicKey,
      authoritySequence: identities.authoritySequence,
      metadata: identities.metadata,
      createdAt: identities.createdAt,
      // Rank at microsecond precision, like the routes' SQL (acting-identity.ts).
      createdAtOrderKey: createdAtOrderKeySql(),
      enrolledGuest: sql<boolean>`${enrolledGuestSql()}`,
      adoptedRoot: sql<boolean>`${adoptedRootSql()}`,
    })
    .from(identities)
    .where(eq(identities.projectId, projectId))
    .orderBy(asc(identities.createdAt), asc(identities.id));

  if (rows.length === 0) {
    return { ok: false, error: "no_identity", availableIdentityIds: [] };
  }
  // Default subject: the project's primary identity (earliest active, never
  // an enrolled guest), the same identity per-agent routes act as
  // (services/identity/acting-identity.ts). Without one, the oldest
  // non-revoked row (Wake's fallback too, since Wake never loads revoked
  // rows); a project whose rows are all revoked still opens on its oldest.
  const selected = opts.identityId
    ? rows.find((row) => row.id === opts.identityId)
    : chooseDefaultSubject(rows);
  if (!selected) {
    return {
      ok: false,
      error: "identity_not_found",
      availableIdentityIds: rows.map((row) => row.id),
    };
  }

  const [inboxUnread, lettersUnread, projectMemories, projectActiveStrands, rootAdoption] =
    await Promise.all([
      countUnread(projectId, selected.id),
      countUnreadLetters(selected.did),
      countMemories(projectId),
      countStrands(projectId, "active"),
      (opts.readRootAdoptionStates ?? readRootAdoptionStates)([selected.id])
        .then((states) => states.get(selected.id) ?? { root_adoption: null, recent_keys: [] })
        .catch((error: unknown): "unknown" => {
          console.warn("[home] root adoption state unavailable:", (error as Error).message);
          return "unknown";
        }),
    ]);

  return {
    ok: true,
    home: buildHomeView({
      identity: selected,
      counts: {
        inboxUnread,
        lettersUnread,
        projectMemories,
        projectActiveStrands,
      },
      now: opts.now,
      rootAdoption,
    }),
  };
}
