/** Root adoption against real PostgreSQL: the signed propose / wait / confirm
 * flow, eligibility SQL, stop paths, lapse, concurrency, the ledger and root
 * triggers, and project scope. Runs only against an explicit empty loopback
 * database named agenttool_identity_root_adoption_test; never falls back to
 * DATABASE_URL or existing application schemas.
 *
 *   IDENTITY_ROOT_ADOPTION_TEST_DATABASE_URL=postgres://localhost:5432/agenttool_identity_root_adoption_test \
 *     bun --no-env-file test tests/integration/identity-root-adoption-postgres.test.ts */
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import * as ed from "@noble/ed25519";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql as drizzleSql } from "drizzle-orm";
import { Hono } from "hono";
import type { Sql } from "postgres";
import postgres from "../fixtures/verified-postgres";
import type { ProjectContext } from "../../src/auth/middleware";
import { canonicalDiscoveryBytes, canonicalRecoverBytes } from "../../src/services/identity/crypto";
import {
  cancelRootAdoptionByBearer, canonicalRootAdoptionBytes, confirmRootAdoption, describeRootAdoption, listOpenRootAdoptions,
  ADOPTED_ROOT_LIMITATION, NO_RECOVERY_WARNING, proposeRootAdoption, readRootAdoptionNotice, readRootAdoptionStates, ROOT_ADOPTION_CANCEL_PATH,
  ROOT_ADOPTION_CONSEQUENCES, ROOT_ADOPTION_FORMAT, ROOT_ADOPTION_HEADERS, rootAdoptionConfirmPath, rootAdoptionOptInLimitation, rootAdoptionPath,
  type RootAdoptionSignerRole,
} from "../../src/services/identity/root-adoption";

const DATABASE = process.env.IDENTITY_ROOT_ADOPTION_TEST_DATABASE_URL?.trim() ?? "";
const databaseTest = DATABASE ? test : test.skip;
const uid = (n: number) => `${String(n).padStart(8, "0")}-2222-4222-8222-222222222222`;
const P = uid(1), O = uid(2), AK = uid(3), OK = uid(4), I = uid(10), E = uid(11), J = uid(12), JK = uid(13);
const ORIGIN = "https://api.agenttool.dev";
const seed = (byte: number) => new Uint8Array(32).fill(byte);
const ROOT_SEED = seed(7), ELDER_SEED = seed(9), OTHER_SEED = seed(13), LATE_SEED = seed(15), JSEED = seed(17);
const pub = (s: Uint8Array) => Buffer.from(ed.getPublicKey(s)).toString("base64");
const ROOT = pub(ROOT_SEED), ELDER = pub(ELDER_SEED);
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
let sql: Sql, database: ReturnType<typeof drizzle>, owned = false;
mock.module("../../src/db/client", () => ({
  db: new Proxy({}, { get: (_target, property) => Reflect.get(database as object, property) }),
}));
type AuthorityModule = typeof import("../../src/services/identity/authority");
type ProjectAuthorityModule = typeof import("../../src/services/identity/project-authority");
let authority: AuthorityModule, scope: ProjectAuthorityModule, api: Hono;

const options = () => ({ database });
const sign = (role: RootAdoptionSignerRole, identityId: string, target: string, body: string, s: Uint8Array) =>
  Buffer.from(ed.sign(canonicalRootAdoptionBytes({ signerRole: role, identityId, method: "POST", requestTarget: target, origin: ORIGIN,
    bodyBytes: Buffer.from(body) }), s)).toString("base64url");
const freshNonce = () => randomBytes(32).toString("base64url");
function proposeInput(o: { identity?: string; project?: string; apiKey?: string; root?: Uint8Array; elder?: Uint8Array; elderKid?: string } = {}) {
  const identity = o.identity ?? I, target = rootAdoptionPath(identity);
  const body = JSON.stringify({ format: ROOT_ADOPTION_FORMAT, act: "propose", origin: ORIGIN, project_id: o.project ?? P, identity_id: identity,
    root_public_key: pub(o.root ?? ROOT_SEED), elder_key_id: o.elderKid ?? E, elder_public_key: pub(o.elder ?? ELDER_SEED),
    consequences: [...ROOT_ADOPTION_CONSEQUENCES], nonce: freshNonce(), timestamp: new Date().toISOString() });
  return { identityId: identity, projectId: o.project ?? P, apiKeyId: o.apiKey ?? AK, origin: ORIGIN, requestTarget: target,
    bodyBytes: Buffer.from(body), rootSignature: sign("proposed_root", identity, target, body, o.root ?? ROOT_SEED),
    elderSignature: sign("elder_key", identity, target, body, o.elder ?? ELDER_SEED) };
}
const propose = (o: Parameters<typeof proposeInput>[0] = {}) => proposeRootAdoption(proposeInput(o), options());
function confirmInput(adoptionId: string, o: { identity?: string; project?: string; root?: Uint8Array } = {}) {
  const identity = o.identity ?? I, target = rootAdoptionConfirmPath(identity);
  const body = JSON.stringify({ format: ROOT_ADOPTION_FORMAT, act: "confirm", origin: ORIGIN, project_id: o.project ?? P, identity_id: identity,
    adoption_id: adoptionId, root_public_key: pub(o.root ?? ROOT_SEED), consequences: [...ROOT_ADOPTION_CONSEQUENCES], nonce: freshNonce(),
    timestamp: new Date().toISOString() });
  return { identityId: identity, projectId: o.project ?? P, origin: ORIGIN, requestTarget: target, bodyBytes: Buffer.from(body),
    rootSignature: sign("proposed_root", identity, target, body, o.root ?? ROOT_SEED) };
}
const confirm = (adoptionId: string, o: Parameters<typeof confirmInput>[1] = {}) => confirmRootAdoption(confirmInput(adoptionId, o), options());
function cancelRequest(signer: Uint8Array, identity = I) {
  const body = JSON.stringify({ format: ROOT_ADOPTION_FORMAT, act: "cancel", origin: ORIGIN, identity_id: identity, signing_public_key: pub(signer),
    nonce: freshNonce(), timestamp: new Date().toISOString() });
  return { body, signature: sign("cancelling_key", identity, ROOT_ADOPTION_CANCEL_PATH, body, signer) };
}
const anonymousCancel = (request: { body: string; signature: string }) => api.request(ROOT_ADOPTION_CANCEL_PATH, { method: "POST",
  headers: { "content-type": "application/json", [ROOT_ADOPTION_HEADERS.cancel]: request.signature }, body: request.body });
const bearerCancel = (identity = I, apiKey = AK, project = P) => cancelRootAdoptionByBearer({ identityId: identity, projectId: project, apiKeyId: apiKey }, options());

async function legacy(id: string, o: { project?: string; key?: string; keyPublic?: string; ageHours?: number; metadata?: Record<string, unknown>; status?: string; label?: string } = {}) {
  await sql`INSERT INTO identity.identities (id,did,project_id,display_name,metadata,status,trust_score)
    VALUES (${id},${`did:at:${id}`},${o.project ?? P},'Legacy',${JSON.stringify(o.metadata ?? {})}::jsonb,${o.status ?? "active"},0)`;
  if (o.key) await addKey(id, o.key, o.keyPublic ?? ELDER, o.ageHours ?? 200, o.label);
}
async function addKey(identity: string, kid: string, publicKey: string, ageHours: number, label = "primary") {
  await sql`INSERT INTO identity.identity_keys (id,identity_id,public_key,label,active,created_at)
    VALUES (${kid},${identity},${publicKey},${label},true, now() - make_interval(hours => ${ageHours}::int))`;
}
/** Shift one adoption back in time with its guard disabled for this transaction only. */
async function ageAdoption(id: string, minutes: number) {
  await sql.begin(async t => {
    await t.unsafe("ALTER TABLE identity.root_adoptions DISABLE TRIGGER root_adoptions_guard");
    await t`UPDATE identity.root_adoptions SET proposed_at = proposed_at - make_interval(mins => ${minutes}::int),
      effective_at = effective_at - make_interval(mins => ${minutes}::int), expires_at = expires_at - make_interval(mins => ${minutes}::int),
      elder_key_created_at = elder_key_created_at - make_interval(mins => ${minutes}::int) WHERE id = ${id}`;
    await t.unsafe("ALTER TABLE identity.root_adoptions ENABLE TRIGGER root_adoptions_guard");
  });
}
const MATURE = 168 * 60 + 1, LAPSE = 336 * 60 + 1;
const identityRow = async (id = I) => (await sql`SELECT authority_root_public_key, authority_sequence::int AS seq, wake_version::int AS wv,
  status, metadata FROM identity.identities WHERE id = ${id}`)[0]!;
const adoptions = (id = I) => sql`SELECT * FROM identity.root_adoptions WHERE identity_id = ${id} ORDER BY proposed_at, id`;
const chronicleKinds = async (id = I) => (await sql`SELECT type, metadata->>'kind' AS kind FROM agent_continuity.chronicle
  WHERE agent_id = ${id} ORDER BY occurred_at, created_at, title`).map(r => `${r.type}:${r.kind}`);
const counts = async () => (await sql`SELECT (SELECT count(*)::int FROM identity.root_adoptions) AS adoptions,
  (SELECT count(*)::int FROM identity.root_adoption_proofs) AS proofs, (SELECT count(*)::int FROM agent_continuity.chronicle) AS witnesses`)[0];
const checkViolation = async (query: PromiseLike<unknown>) => {
  let code: string | null = null;
  try { await query; } catch (error) { code = (error as { code?: string }).code ?? "unknown"; }
  expect(code).toBe("23514");
};

beforeAll(async () => {
  if (!DATABASE) return;
  const url = new URL(DATABASE);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || url.pathname !== "/agenttool_identity_root_adoption_test" || url.search || url.hash) {
    throw new Error("root adoption tests require the explicit disposable loopback database");
  }
  sql = postgres(DATABASE, { max: 8, prepare: false, onnotice: () => {} });
  if ((await sql`SELECT 1 FROM pg_namespace WHERE nspname IN ('tools','identity','memory','agent_continuity','agent_runtime')`).length) {
    throw new Error("refusing existing application schemas");
  }
  await sql.unsafe(`CREATE SCHEMA tools; CREATE SCHEMA identity; CREATE SCHEMA memory; CREATE SCHEMA agent_continuity; CREATE SCHEMA agent_runtime;
    CREATE TABLE agent_continuity.chronicle (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid NOT NULL, agent_id uuid,
      type text NOT NULL, title text NOT NULL, body text, metadata jsonb DEFAULT '{}', parent_chronicle_id uuid,
      occurred_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE memory.memories (id uuid PRIMARY KEY, project_id uuid NOT NULL, key text, identity_id text, agent_id text);
    CREATE TABLE memory.memory_attestations (id uuid PRIMARY KEY, memory_id uuid NOT NULL, source_grant_id uuid);
    CREATE TABLE tools.projects (id uuid PRIMARY KEY);
    CREATE TABLE tools.api_keys (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid NOT NULL REFERENCES tools.projects(id),
      key_hash text UNIQUE, key_prefix text, name text, created_at timestamptz NOT NULL DEFAULT now(), last_used timestamptz,
      revoked_at timestamptz, expires_at timestamptz);
    CREATE TABLE identity.identities (id uuid PRIMARY KEY, did text NOT NULL UNIQUE, project_id uuid NOT NULL REFERENCES tools.projects(id),
      display_name text NOT NULL, capabilities text[] NOT NULL DEFAULT '{}', metadata jsonb DEFAULT '{}', status text NOT NULL, trust_score real NOT NULL,
      expression jsonb NOT NULL DEFAULT '{}', expression_visibility text NOT NULL DEFAULT 'private', parent_identity_id uuid, forked_at timestamptz,
      substrate_kind text NOT NULL DEFAULT 'llm', signing_scheme text NOT NULL DEFAULT 'single', modalities text[] NOT NULL DEFAULT '{text}',
      cardinality_kind text NOT NULL DEFAULT 'singular', persistence_kind text NOT NULL DEFAULT 'discrete_sessions', temporal_scale text NOT NULL DEFAULT 'second',
      embodiment_kind text NOT NULL DEFAULT 'disembodied', preferred_languages text[] NOT NULL DEFAULT '{en}', proxy_for_identity_id uuid, proxy_kind text NOT NULL DEFAULT 'none',
      pulse_kind text NOT NULL DEFAULT 'observed', wake_version bigint NOT NULL DEFAULT 0, wake_observation_count bigint NOT NULL DEFAULT 0,
      quiet_until timestamptz, quiet_reason text, poker_face_default boolean NOT NULL DEFAULT true, trust_capacity integer NOT NULL DEFAULT 5,
      created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE identity.identity_keys (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), identity_id uuid NOT NULL REFERENCES identity.identities(id),
      public_key text NOT NULL, label text NOT NULL, active boolean NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz);
    CREATE TABLE agent_runtime.runtimes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid NOT NULL, identity_id uuid,
      name text NOT NULL DEFAULT 'runtime', mode text NOT NULL, status text NOT NULL DEFAULT 'stopped', bridge_pubkey text, bridge_key_id uuid,
      bridge_connected_at timestamptz, trusted_signing_key_id uuid, deleted_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());`);
  owned = true;
  await sql.unsafe(readFileSync(new URL("../../migrations/20260718T120000_identity_authority_root.sql", import.meta.url), "utf8"));
  await sql.unsafe(readFileSync(new URL("../../migrations/20260710T130000_identity_recovery_proofs.sql", import.meta.url), "utf8")
    .replace(/^\s*(BEGIN|COMMIT);\s*$/gm, ""));
  await sql.unsafe(readFileSync(new URL("../../migrations/20261207T003714_identity_root_adoption.sql", import.meta.url), "utf8"));
  database = drizzle(sql);
  authority = await import("../../src/services/identity/authority");
  scope = await import("../../src/services/identity/project-authority");
  const { createRootAdoptionCancelRouter } = await import("../../src/routes/identity-root-adoption-cancel");
  const keys = new Hono<ProjectContext>();
  keys.use("*", async (c, next) => {
    c.set("project", { id: P } as ProjectContext["Variables"]["project"]); c.set("apiKeyId", AK);
    await next();
  });
  keys.route("/v1/identities/:id/keys", (await import("../../src/routes/identity/keys")).default);
  keys.route("/v1/identities/:id/authority", (await import("../../src/routes/identity/authority")).default);
  api = new Hono()
    .route("/v1/identity/recover", (await import("../../src/routes/identity-recover")).default)
    .route("/public/identities", (await import("../../src/routes/public/identities")).default)
    .route("/v1/identity/root-adoption", createRootAdoptionCancelRouter({ origin: () => ORIGIN,
      rateLimit: async () => ({ allowed: true as const, remaining: 30, resetAt: new Date() }) }))
    .route("/", keys);
});
beforeEach(async () => {
  if (!owned) return;
  // The ledger triggers refuse DELETE; TRUNCATE bypasses row triggers.
  await sql.unsafe("TRUNCATE identity.root_adoption_proofs, identity.root_adoptions;");
  await sql.unsafe(`DELETE FROM agent_runtime.runtimes; DELETE FROM agent_continuity.chronicle; DELETE FROM memory.memory_attestations;
    DELETE FROM memory.memories; DELETE FROM identity.recovery_proofs; DELETE FROM identity.identity_keys; DELETE FROM identity.identities;
    DELETE FROM identity.registration_proofs; DELETE FROM tools.api_keys; DELETE FROM tools.projects;`);
  await sql`INSERT INTO tools.projects (id) VALUES (${P}),(${O})`;
  await sql`INSERT INTO tools.api_keys (id,project_id,key_prefix) VALUES (${AK},${P},'at_live_prop'),(${OK},${O},'at_live_othr')`;
});
afterAll(async () => {
  if (owned) await sql.unsafe("DROP SCHEMA agent_runtime CASCADE; DROP SCHEMA agent_continuity CASCADE; DROP SCHEMA memory CASCADE; DROP SCHEMA identity CASCADE; DROP SCHEMA tools CASCADE;");
  await sql?.end({ timeout: 2 });
});

function authorityHeaders(did: string, method: string, target: string, body: string, sequence: number, s: Uint8Array) {
  const timestamp = new Date().toISOString();
  const bytes = authority.canonicalIdentityAuthorityBytes({ identityDid: did, method, requestTarget: target,
    bodyBytes: new TextEncoder().encode(body), sequence, timestamp });
  return { [authority.AUTHORITY_HEADERS.sequence]: String(sequence), [authority.AUTHORITY_HEADERS.timestamp]: timestamp,
    [authority.AUTHORITY_HEADERS.signature]: b64(ed.sign(bytes, s)) };
}
async function adopt(id = I, o: { root?: Uint8Array; elder?: Uint8Array; elderKid?: string; project?: string; apiKey?: string } = {}) {
  const proposed = await propose({ identity: id, ...o });
  await ageAdoption(proposed!.root_adoption.adoption_id, MATURE);
  return confirm(proposed!.root_adoption.adoption_id, { identity: id, root: o.root, project: o.project });
}

// ── 1. Happy path ──────────────────────────────────────────────────────────
databaseTest("propose, wait and confirm adopt a permanent self-governing root", async () => {
  await legacy(I, { key: E, ageHours: 192 });
  const before = await identityRow();
  const proposed = await propose();
  const adoptionId = proposed!.root_adoption.adoption_id;
  expect(proposed!.root_adoption.state).toBe("pending");
  expect((await identityRow()).authority_root_public_key).toBeNull();
  const [row] = await sql`SELECT a.*, (a.effective_at = a.proposed_at + interval '168 hours') AS window_ok,
    (a.elder_key_created_at = k.created_at) AS elder_exact, a.base_sequence::int AS base
    FROM identity.root_adoptions a JOIN identity.identity_keys k ON k.id = a.elder_key_id WHERE a.id = ${adoptionId}`;
  expect(row).toMatchObject({ window_ok: true, elder_exact: true, base: 0, root_public_key: ROOT, elder_public_key: ELDER, proposer_api_key_id: AK });
  expect(await chronicleKinds()).toEqual(["note:root_adoption_proposed"]);
  expect((await identityRow()).wv).toBe(before.wv + 1);

  await expect(confirm(adoptionId)).rejects.toMatchObject({ code: "root_adoption_waiting", status: 409 });
  expect((await identityRow()).authority_root_public_key).toBeNull();

  await ageAdoption(adoptionId, MATURE);
  const confirmed = await confirm(adoptionId);
  expect(confirmed).toMatchObject({ authority: { mode: "agent_root", root_origin: "adoption", root_public_key: ROOT, sequence: 0, next_sequence: 1 },
    key: { public_key: ROOT, created: true }, root_adoption: { state: "activated" } });
  const after = await identityRow();
  expect(after.authority_root_public_key).toBe(ROOT);
  expect(after.seq).toBe(0);
  expect((await sql`SELECT label FROM identity.identity_keys WHERE identity_id = ${I} AND public_key = ${ROOT}`).map(r => r.label)).toEqual(["authority-root"]);
  expect((await adoptions())[0]!.activated_at).not.toBeNull();
  expect(await chronicleKinds()).toEqual(["note:root_adoption_proposed", "seal:root_adoption_activated"]);

  const target = `/v1/identities/${I}`;
  expect(await authority.authorizeIdentityMutation({ identityId: I, method: "PATCH", requestTarget: target, bodyBytes: Buffer.from("{}"), headers: new Headers() }))
    .toMatchObject({ ok: false, status: 428 });
  expect(await authority.authorizeIdentityMutation({ identityId: I, method: "PATCH", requestTarget: target, bodyBytes: Buffer.from("{}"),
    headers: new Headers(authorityHeaders(`did:at:${I}`, "PATCH", target, "{}", 1, ROOT_SEED)) })).toMatchObject({ ok: true, mode: "agent_root" });
  const imported = await api.request(`/v1/identities/${I}/keys/import`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ public_key: pub(OTHER_SEED) }) });
  expect(imported.status).toBe(428);
  const rootKid = confirmed!.key.kid;
  const removed = await api.request(`/v1/identities/${I}/keys/${rootKid}`, { method: "DELETE" });
  expect(removed.status).toBe(409);
  expect((await removed.json()).error).toBe("authority_root_immutable");
  await expect(confirm(adoptionId)).rejects.toMatchObject({ code: "root_adoption_already_rooted", status: 409 });
  const keyhole = await (await api.request(`/v1/identities/${I}/authority`)).json();
  expect(keyhole).toMatchObject({ mode: "agent_root", root_origin: "adoption", root_adoption: { adoption_id: adoptionId, state: "activated" } });
  expect("root_adoption_opt_in" in keyhole).toBe(false);
  expect(keyhole.limitations).toContain(ADOPTED_ROOT_LIMITATION);
  expect(keyhole.protects).not.toContain("anonymous recovery bearer minting");
});

databaseTest("when the root is the elder key, confirm reuses the elder row", async () => {
  await legacy(I, { key: E, keyPublic: ROOT, ageHours: 200 });
  const result = await adopt(I, { elder: ROOT_SEED });
  expect(result!.key).toEqual({ kid: E, public_key: ROOT, created: false });
  expect((await sql`SELECT count(*)::int AS n FROM identity.identity_keys WHERE identity_id = ${I}`)[0]!.n).toBe(1);
});

// ── 2. Elder eligibility ───────────────────────────────────────────────────
databaseTest("elder eligibility: age, revocation, mismatch, platform-held and bridge keys", async () => {
  const refusal = (reason: string) => ({ code: "root_adoption_elder_key_ineligible", status: 409, extra: { details: { reason } } });
  await legacy(I, { key: E, ageHours: 144 });
  const young = propose();
  await expect(young).rejects.toMatchObject(refusal("too_young"));
  const eligibleAt = ((await young.catch(e => e)) as { extra: { details: { eligible_at: string } } }).extra.details.eligible_at;
  expect(eligibleAt).toBe((await sql`SELECT to_char((created_at + interval '168 hours') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS t
    FROM identity.identity_keys WHERE id = ${E}`)[0]!.t);
  await sql`UPDATE identity.identity_keys SET created_at = now() - interval '200 hours' WHERE id = ${E}`;
  await expect(propose({ elder: OTHER_SEED })).rejects.toMatchObject(refusal("key_mismatch"));
  await expect(propose({ elderKid: uid(99) })).rejects.toMatchObject(refusal("not_found"));
  await sql`UPDATE identity.identity_keys SET active = false, revoked_at = now() WHERE id = ${E}`;
  await expect(propose()).rejects.toMatchObject(refusal("revoked"));
  await sql`UPDATE identity.identity_keys SET active = true, revoked_at = NULL, label = 'trusted-runtime:legacy' WHERE id = ${E}`;
  await expect(propose()).rejects.toMatchObject(refusal("platform_held"));
  await sql`UPDATE identity.identity_keys SET label = 'primary' WHERE id = ${E}`;
  await sql`INSERT INTO agent_runtime.runtimes (project_id, identity_id, mode, trusted_signing_key_id, deleted_at) VALUES (${P}, ${J}, 'trusted', ${E}, now())`;
  await expect(propose()).rejects.toMatchObject(refusal("platform_held"));
  await sql`DELETE FROM agent_runtime.runtimes`;
  await sql`INSERT INTO agent_runtime.runtimes (project_id, identity_id, mode, bridge_key_id) VALUES (${P}, ${I}, 'bridged', ${E})`;
  await expect(propose()).rejects.toMatchObject(refusal("bridge_signing_key"));
  await sql`DELETE FROM agent_runtime.runtimes`;
  await sql`INSERT INTO agent_runtime.runtimes (project_id, identity_id, mode, bridge_pubkey, deleted_at) VALUES (${P}, ${J}, 'bridged', ${ELDER}, now())`;
  await expect(propose()).rejects.toMatchObject(refusal("bridge_signing_key"));
  await sql`DELETE FROM agent_runtime.runtimes`;
  // NULL safety: a bridged runtime whose trusted_signing_key_id and bridge_key_id are NULL never makes a valid elder ineligible.
  await sql`INSERT INTO agent_runtime.runtimes (project_id, identity_id, mode, bridge_pubkey) VALUES (${P}, ${I}, 'bridged', ${pub(LATE_SEED)})`;
  expect((await propose())!.root_adoption.state).toBe("pending");
  expect((await counts()).adoptions).toBe(1);
});

databaseTest("a bridge another project merely declares disqualifies neither the elder nor the root", async () => {
  await legacy(I, { key: E });
  // POST /v1/runtimes stores bridge fields unchecked when no identity is named, and kids and public keys are
  // public: a stranger's project can name the elder's kid and key, and the proposed root, deleted rows included.
  await sql`INSERT INTO agent_runtime.runtimes (project_id, identity_id, mode, bridge_key_id, bridge_pubkey) VALUES (${O}, NULL, 'self', ${E}, ${ELDER})`;
  await sql`INSERT INTO agent_runtime.runtimes (project_id, identity_id, mode, bridge_pubkey, deleted_at) VALUES (${O}, NULL, 'bridged', ${ROOT}, now())`;
  // A completed handshake proves only the key the sidecar signed with, never a kid named beside it.
  await sql`INSERT INTO agent_runtime.runtimes (project_id, identity_id, mode, bridge_key_id, bridge_pubkey, bridge_connected_at)
    VALUES (${O}, NULL, 'bridged', ${E}, ${pub(seed(25))}, now())`;
  const keyhole = await describeRootAdoption(I, P, database);
  expect(keyhole.opt_in).toMatchObject({ available: true, blocked_by: [] });
  expect(keyhole.opt_in!.eligible_elder_keys).toEqual([expect.objectContaining({ kid: E, eligible: true })]);
  const id = (await propose())!.root_adoption.adoption_id;
  await sql`INSERT INTO agent_runtime.runtimes (project_id, identity_id, mode, bridge_pubkey) VALUES (${O}, NULL, 'self', ${ROOT})`;
  await ageAdoption(id, MATURE);
  expect((await confirm(id))!.authority).toMatchObject({ mode: "agent_root", root_public_key: ROOT });
});

databaseTest("a key a bridge sidecar proved in a handshake, in any project, is never elder or root", async () => {
  await legacy(I, { key: E });
  // The sidecar holding the private half signs whatever the hub sends, whichever project it serves.
  await sql`INSERT INTO agent_runtime.runtimes (project_id, identity_id, mode, bridge_pubkey, bridge_connected_at, deleted_at)
    VALUES (${O}, NULL, 'bridged', ${ELDER}, now(), now())`;
  await expect(propose()).rejects.toMatchObject({ code: "root_adoption_elder_key_ineligible", extra: { details: { reason: "bridge_signing_key" } } });
  expect((await describeRootAdoption(I, P, database)).opt_in).toMatchObject({ available: false, blocked_by: ["no_eligible_elder_key"] });
  await sql`DELETE FROM agent_runtime.runtimes`;
  await sql`INSERT INTO agent_runtime.runtimes (project_id, identity_id, mode, bridge_pubkey, bridge_connected_at) VALUES (${O}, NULL, 'bridged', ${ROOT}, now())`;
  await expect(propose()).rejects.toMatchObject({ code: "root_adoption_root_key_ineligible", extra: { details: { reason: "bridge_signing_key" } } });
  expect((await counts()).adoptions).toBe(0);
});

databaseTest("a copy of a platform-held public key under another row is still platform-held: never an elder, never a canceller", async () => {
  const PLATFORM_SEED = seed(27), PLATFORM = pub(PLATFORM_SEED), COPY = uid(64), LABELLED = uid(65), LABELLED_COPY = uid(66);
  // A trusted runtime's key on another identity, its runtime deleted (the wrapped seed stays on the row).
  await legacy(J, { key: JK, keyPublic: PLATFORM, label: `trusted-runtime:${uid(67)}` });
  await sql`INSERT INTO agent_runtime.runtimes (project_id, identity_id, mode, trusted_signing_key_id, deleted_at) VALUES (${P}, ${J}, 'trusted', ${JK}, now())`;
  // A bearer re-imports that public key into I under an innocent label; and I's own trusted-runtime: row, copied.
  await legacy(I, { key: E });
  await addKey(I, COPY, PLATFORM, 210, "x");
  await addKey(I, LABELLED, pub(seed(29)), 300, "trusted-runtime:old");
  await addKey(I, LABELLED_COPY, pub(seed(29)), 250, "y");
  const reasons = (await describeRootAdoption(I, P, database)).opt_in!.eligible_elder_keys.map(k => [k.kid, k.reason ?? null]);
  expect(reasons).toEqual([[LABELLED, "platform_held"], [LABELLED_COPY, "platform_held"], [COPY, "platform_held"], [E, null]]);
  const refusal = { code: "root_adoption_elder_key_ineligible", extra: { details: { reason: "platform_held" } } };
  await expect(propose({ elder: PLATFORM_SEED, elderKid: COPY })).rejects.toMatchObject(refusal);
  await expect(propose({ elder: seed(29), elderKid: LABELLED_COPY })).rejects.toMatchObject(refusal);
  await propose();
  for (const signer of [PLATFORM_SEED, seed(29)]) expect((await anonymousCancel(cancelRequest(signer))).status).toBe(401);
  expect((await anonymousCancel(cancelRequest(ELDER_SEED))).status).toBe(200);
});

// ── 3. Root eligibility ────────────────────────────────────────────────────
databaseTest("root eligibility: revoked on this identity, platform-held, bridge", async () => {
  const refusal = (reason: string) => ({ code: "root_adoption_root_key_ineligible", extra: { details: { reason } } });
  await legacy(I, { key: E });
  await sql`INSERT INTO identity.identity_keys (id,identity_id,public_key,label,active,revoked_at) VALUES (${uid(40)},${I},${ROOT},'old',false,now())`;
  await expect(propose()).rejects.toMatchObject(refusal("revoked_on_this_identity"));
  await legacy(J, { key: JK, keyPublic: pub(JSEED) });
  await sql`INSERT INTO identity.identity_keys (id,identity_id,public_key,label,active) VALUES (${uid(41)},${J},${pub(OTHER_SEED)},'trusted-runtime:x',true)`;
  await sql`INSERT INTO agent_runtime.runtimes (project_id, identity_id, mode, trusted_signing_key_id) VALUES (${P}, ${J}, 'trusted', ${uid(41)})`;
  await expect(propose({ root: OTHER_SEED })).rejects.toMatchObject(refusal("platform_held"));
  await sql`INSERT INTO agent_runtime.runtimes (project_id, identity_id, mode, bridge_pubkey) VALUES (${P}, ${J}, 'bridged', ${pub(LATE_SEED)})`;
  await expect(propose({ root: LATE_SEED })).rejects.toMatchObject(refusal("bridge_signing_key"));
  expect((await counts()).adoptions).toBe(0);
});

// ── 4. Refusals ────────────────────────────────────────────────────────────
databaseTest("refusals: trusted runtime, forged signatures, status, reserved, rooted, other project, expiring bearer", async () => {
  await legacy(I, { key: E });
  await sql`INSERT INTO agent_runtime.runtimes (project_id, identity_id, mode) VALUES (${P}, ${I}, 'trusted')`;
  await expect(propose()).rejects.toMatchObject({ code: "root_adoption_trusted_runtime_bound", status: 409 });
  await sql`UPDATE agent_runtime.runtimes SET deleted_at = now()`;

  // The ZIP215 identity-point forgery: 0x01||0^63 verifies under ZIP215 against the identity point for any
  // message. Name that point as the root or as the elder, sign the other role honestly, send the forgery.
  const identityPoint = Buffer.alloc(32); identityPoint[0] = 1;
  const forged = Buffer.alloc(64); forged[0] = 1;
  for (const role of ["proposed_root", "elder_key"] as const) {
    const target = rootAdoptionPath(I);
    const body = JSON.stringify({ format: ROOT_ADOPTION_FORMAT, act: "propose", origin: ORIGIN, project_id: P, identity_id: I,
      root_public_key: role === "proposed_root" ? b64(identityPoint) : ROOT, elder_key_id: E,
      elder_public_key: role === "elder_key" ? b64(identityPoint) : ELDER, consequences: [...ROOT_ADOPTION_CONSEQUENCES],
      nonce: freshNonce(), timestamp: new Date().toISOString() });
    const digest = canonicalRootAdoptionBytes({ signerRole: role, identityId: I, method: "POST", requestTarget: target, origin: ORIGIN, bodyBytes: Buffer.from(body) });
    expect(ed.verify(forged, digest, identityPoint, { zip215: true })).toBe(true);
    const input = { identityId: I, projectId: P, apiKeyId: AK, origin: ORIGIN, requestTarget: target, bodyBytes: Buffer.from(body),
      rootSignature: role === "proposed_root" ? forged.toString("base64url") : sign("proposed_root", I, target, body, ROOT_SEED),
      elderSignature: role === "elder_key" ? forged.toString("base64url") : sign("elder_key", I, target, body, ELDER_SEED) };
    await expect(proposeRootAdoption(input, options())).rejects.toMatchObject({ code: "root_adoption_proof_invalid", status: 401,
      extra: { details: { signer: role } } });
  }
  expect(await counts()).toEqual({ adoptions: 0, proofs: 0, witnesses: 0 });

  for (const status of ["memorial", "revoked"]) {
    await sql`UPDATE identity.identities SET status = ${status} WHERE id = ${I}`;
    await expect(propose()).rejects.toMatchObject({ code: "root_adoption_identity_not_active", status: 409, extra: { details: { status } } });
  }
  await sql`UPDATE identity.identities SET status = 'active' WHERE id = ${I}`;

  const NIL = "00000000-0000-0000-0000-000000000000";
  await legacy(NIL, { key: uid(50), keyPublic: ELDER });
  await expect(propose({ identity: NIL, elderKid: uid(50) })).rejects.toMatchObject({ code: "root_adoption_reserved_identity", status: 409 });

  // Born rooted in another project, so P keeps no constitution root for the bearer cases below.
  await sql`INSERT INTO identity.identities (id,did,project_id,display_name,metadata,status,trust_score,authority_root_public_key,authority_sequence)
    VALUES (${J},${`did:at:${J}`},${O},'Born rooted',${JSON.stringify({ registered: true, byo_keys: true })}::jsonb,'active',0,${pub(JSEED)},0)`;
  await addKey(J, JK, ELDER, 200);
  await expect(propose({ identity: J, elderKid: JK, project: O, apiKey: OK })).rejects.toMatchObject({ code: "root_adoption_already_rooted", status: 409 });

  await expect(propose({ project: O, apiKey: OK })).rejects.toMatchObject({ code: "identity_not_found", status: 404 });
  await sql`UPDATE tools.api_keys SET expires_at = now() + interval '100 hours' WHERE id = ${AK}`;
  await expect(propose()).rejects.toMatchObject({ code: "root_adoption_bearer_expires_first", status: 409 });
  await sql`UPDATE tools.api_keys SET expires_at = now() - interval '1 hour' WHERE id = ${AK}`;
  await expect(propose()).rejects.toMatchObject({ code: "root_adoption_bearer_invalid", status: 401 });
  expect(await counts()).toEqual({ adoptions: 0, proofs: 0, witnesses: 0 });
});

// ── 5. Concurrency ─────────────────────────────────────────────────────────
databaseTest("two concurrent proposals: exactly one opens", async () => {
  await legacy(I, { key: E });
  const results = await Promise.allSettled([propose(), propose()]);
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
  expect((results.find(r => r.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "root_adoption_already_pending" });
  expect((await counts()).adoptions).toBe(1);
});
databaseTest("confirm racing DELETE or an anonymous cancel leaves one consistent winner", async () => {
  for (const loser of ["bearer", "anonymous"] as const) {
    await sql.unsafe("TRUNCATE identity.root_adoption_proofs, identity.root_adoptions; DELETE FROM agent_continuity.chronicle; DELETE FROM identity.identity_keys; DELETE FROM identity.identities;");
    await legacy(I, { key: E });
    const proposed = await propose();
    const id = proposed!.root_adoption.adoption_id;
    await ageAdoption(id, MATURE);
    const stop = loser === "bearer" ? bearerCancel() : anonymousCancel(cancelRequest(ELDER_SEED)).then(async r => {
      if (r.status !== 200) throw new Error(`cancel ${r.status}`);
      return r.json();
    });
    const [confirmed, stopped] = await Promise.allSettled([confirm(id), stop]);
    expect([confirmed.status, stopped.status].filter(s => s === "fulfilled")).toHaveLength(1);
    const [row] = await adoptions();
    const root = (await identityRow()).authority_root_public_key;
    if (confirmed.status === "fulfilled") { expect(row!.activated_at).not.toBeNull(); expect(row!.closed_at).toBeNull(); expect(root).toBe(ROOT); }
    else { expect(row!.closed_at).not.toBeNull(); expect(row!.activated_at).toBeNull(); expect(root).toBeNull(); }
  }
});
databaseTest("after a lost response, re-sent bytes that took effect meet the state they produced, not the replay wall", async () => {
  await legacy(I, { key: E });
  const proposal = proposeInput();
  const adoptionId = (await proposeRootAdoption(proposal, options()))!.root_adoption.adoption_id;
  await expect(proposeRootAdoption(proposal, options())).rejects.toMatchObject({ code: "root_adoption_already_pending", status: 409,
    extra: { details: { adoption_id: adoptionId, root_public_key: ROOT } } });
  const keyhole = await (await api.request(`/v1/identities/${I}/authority`)).json();
  expect(keyhole.root_adoption).toMatchObject({ adoption_id: adoptionId, state: "pending", root_public_key: ROOT });

  await ageAdoption(adoptionId, MATURE);
  const confirmation = confirmInput(adoptionId);
  await confirmRootAdoption(confirmation, options());
  await expect(confirmRootAdoption(confirmation, options())).rejects.toMatchObject({ code: "root_adoption_already_rooted", status: 409 });

  await legacy(J, { key: JK, keyPublic: pub(JSEED) });
  await propose({ identity: J, elderKid: JK, elder: JSEED });
  const cancel = cancelRequest(JSEED, J);
  expect((await anonymousCancel(cancel)).status).toBe(200);
  const again = await anonymousCancel(cancel);
  expect(again.status).toBe(401);
  expect((await again.json()).error).toBe("root_adoption_cancel_not_authorized");
  await expect(bearerCancel(J)).rejects.toMatchObject({ code: "root_adoption_not_pending", status: 409 });
  // One proof per act that took effect: the re-sends never reached the wall.
  expect((await sql`SELECT count(*)::int AS n FROM identity.root_adoption_proofs`)[0]!.n).toBe(4);
});
databaseTest("replaying the exact proposal bytes after cancelling is refused as a replay", async () => {
  await legacy(I, { key: E });
  const input = proposeInput();
  await proposeRootAdoption(input, options());
  await bearerCancel();
  await expect(proposeRootAdoption(input, options())).rejects.toMatchObject({ code: "root_adoption_proof_replayed", status: 409 });
  expect((await counts()).adoptions).toBe(1);
});

// ── 6. Stop paths ──────────────────────────────────────────────────────────
databaseTest("bearer DELETE stops a proposal with a witness; confirm afterwards is not pending", async () => {
  await legacy(I, { key: E });
  const id = (await propose())!.root_adoption.adoption_id;
  const closed = await bearerCancel();
  expect(closed.root_adoption).toMatchObject({ state: "cancelled", close_reason: "cancelled_by_bearer", closed_by_api_key_prefix: "at_live_prop" });
  expect(await chronicleKinds()).toEqual(["note:root_adoption_proposed", "note:root_adoption_closed"]);
  await expect(confirm(id)).rejects.toMatchObject({ code: "root_adoption_not_pending", extra: { details: { state: "cancelled" } } });
  await expect(bearerCancel()).rejects.toMatchObject({ code: "root_adoption_not_pending", extra: { details: { latest_state: "cancelled" } } });
  await expect(bearerCancel(J)).rejects.toMatchObject({ code: "identity_not_found" });
});
databaseTest("revoking the proposing bearer or the elder blocks confirmation and shows as an obstacle", async () => {
  await legacy(I, { key: E });
  const id = (await propose())!.root_adoption.adoption_id;
  await sql`UPDATE tools.api_keys SET revoked_at = now() WHERE id = ${AK}`;
  await expect(propose()).rejects.toMatchObject({ code: "root_adoption_already_pending", extra: { details: { obstacles: ["proposer_bearer_revoked"] } } });
  await ageAdoption(id, MATURE);
  await expect(confirm(id)).rejects.toMatchObject({ code: "root_adoption_proposer_bearer_revoked", status: 409 });
  await sql`UPDATE tools.api_keys SET revoked_at = NULL WHERE id = ${AK}`;
  await sql`UPDATE identity.identity_keys SET active = false, revoked_at = now() WHERE id = ${E}`;
  await expect(propose()).rejects.toMatchObject({ extra: { details: { obstacles: ["elder_key_revoked"] } } });
  await expect(confirm(id)).rejects.toMatchObject({ code: "root_adoption_elder_key_ineligible", extra: { details: { reason: "revoked" } } });
  expect((await identityRow()).authority_root_public_key).toBeNull();
});
databaseTest("a trusted runtime bound during the proposal blocks it for good: deleting the runtime does not lift it", async () => {
  await legacy(I, { key: E });
  const id = (await propose())!.root_adoption.adoption_id;
  const [runtime] = await sql`INSERT INTO agent_runtime.runtimes (project_id, identity_id, mode) VALUES (${P}, ${I}, 'trusted') RETURNING id`;
  const obstacles = async () => (await readRootAdoptionStates([I], database)).get(I)!.root_adoption!.obstacles;
  expect(await obstacles()).toEqual(["trusted_runtime_bound"]);
  // What DELETE /v1/runtimes/:id does (deprovisionRuntime): any project bearer can do it.
  await sql`UPDATE agent_runtime.runtimes SET deleted_at = now(), status = 'stopped' WHERE id = ${runtime!.id}`;
  expect(await obstacles()).toEqual(["trusted_runtime_bound"]);
  await ageAdoption(id, MATURE);
  await expect(confirm(id)).rejects.toMatchObject({ code: "root_adoption_trusted_runtime_bound", status: 409,
    extra: { details: { runtime_ids: [runtime!.id] } } });
  expect((await identityRow()).authority_root_public_key).toBeNull();
  // Cancel and propose again once the runtime is gone: a fresh proposal can activate.
  await bearerCancel();
  const fresh = (await propose())!.root_adoption;
  expect(fresh.obstacles).toEqual([]);
  // Time passes for every row alike, the deleted runtime included.
  await sql`UPDATE agent_runtime.runtimes SET created_at = created_at - make_interval(mins => ${MATURE}::int)`;
  await ageAdoption(fresh.adoption_id, MATURE);
  expect((await confirm(fresh.adoption_id))!.authority).toMatchObject({ mode: "agent_root", root_public_key: ROOT });
});
databaseTest("revoking the elder through the keyring route blocks confirmation and is witnessed", async () => {
  await legacy(I, { key: E });
  const id = (await propose())!.root_adoption.adoption_id;
  const added = await api.request(`/v1/identities/${I}/keys/import`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ public_key: pub(LATE_SEED), label: "spare" }) });
  expect(added.status).toBe(201);
  const addedKid = (await added.json()).kid;
  const revoked = await api.request(`/v1/identities/${I}/keys/${E}`, { method: "DELETE" });
  expect(revoked.status).toBe(200);
  await ageAdoption(id, MATURE);
  await expect(confirm(id)).rejects.toMatchObject({ code: "root_adoption_elder_key_ineligible", extra: { details: { reason: "revoked" } } });
  const witnesses = await sql`SELECT metadata FROM agent_continuity.chronicle WHERE agent_id = ${I} AND metadata->>'kind' LIKE 'identity_key_%'
    ORDER BY metadata->>'kind'`;
  expect(witnesses.map(w => w.metadata)).toEqual([
    { kind: "identity_key_added", kid: addedKid, label: "spare", public_key: pub(LATE_SEED), origin: "imported",
      elder_eligible_at: (await sql`SELECT to_char((created_at + interval '168 hours') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS t
        FROM identity.identity_keys WHERE id = ${addedKid}`)[0]!.t },
    { kind: "identity_key_revoked", kid: E, public_key: ELDER },
  ]);
});
databaseTest("anonymous cancel by an old revoked key (patient lockout) or the proposed root", async () => {
  const OLD = uid(60);
  await legacy(I, { key: E });
  await sql`INSERT INTO identity.identity_keys (id,identity_id,public_key,label,active,created_at,revoked_at)
    VALUES (${OLD},${I},${pub(OTHER_SEED)},'old',false, now() - interval '1200 hours', now() - interval '960 hours')`;
  await propose();
  const res = await anonymousCancel(cancelRequest(OTHER_SEED));
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ cancelled: true, identity_id: I, close_reason: "cancelled_by_held_key" });
  expect((await adoptions())[0]!.closed_by_public_key).toBe(pub(OTHER_SEED));
  await propose();
  const byRoot = await anonymousCancel(cancelRequest(ROOT_SEED));
  expect(byRoot.status).toBe(200);
  expect(await chronicleKinds()).toEqual(["note:root_adoption_proposed", "note:root_adoption_closed", "note:root_adoption_proposed", "note:root_adoption_closed"]);
});
databaseTest("anonymous cancel answers one uniform 401 for ineligible keys and replays", async () => {
  await legacy(I, { key: E });
  await legacy(J, { key: JK, keyPublic: pub(JSEED) });
  await addKey(I, uid(61), pub(seed(21)), 300, "trusted-runtime:old");
  await propose();
  await addKey(I, uid(62), pub(LATE_SEED), 0);
  const replayable = cancelRequest(ELDER_SEED);
  const bodies = new Set<string>();
  for (const request of [cancelRequest(LATE_SEED), cancelRequest(seed(23)), cancelRequest(JSEED), cancelRequest(seed(21)), cancelRequest(ELDER_SEED, J)]) {
    const res = await anonymousCancel(request);
    expect(res.status).toBe(401);
    bodies.add(await res.text());
  }
  expect((await anonymousCancel(replayable)).status).toBe(200);
  await propose();
  const replay = await anonymousCancel(replayable);
  expect(replay.status).toBe(401);
  bodies.add(await replay.text());
  expect(bodies.size).toBe(1);
  expect((await adoptions()).filter(a => a.closed_at === null)).toHaveLength(1);
});

// ── 7. Lapse ───────────────────────────────────────────────────────────────
databaseTest("a lapsed proposal cannot confirm, is closed by the next proposal, and DELETE closes it as lapsed", async () => {
  await legacy(I, { key: E });
  const first = (await propose())!.root_adoption.adoption_id;
  await ageAdoption(first, LAPSE);
  await expect(confirm(first)).rejects.toMatchObject({ code: "root_adoption_not_pending", extra: { details: { state: "lapsed" } } });
  const second = await propose();
  expect(second!.root_adoption.state).toBe("pending");
  const rows = await adoptions();
  expect(rows.find(r => r.id === first)).toMatchObject({ close_reason: "lapsed", closed_by_api_key_id: null });
  expect(await chronicleKinds()).toEqual(["note:root_adoption_proposed", "note:root_adoption_closed", "note:root_adoption_proposed"]);
  await ageAdoption(second!.root_adoption.adoption_id, LAPSE);
  expect((await bearerCancel()).root_adoption).toMatchObject({ state: "lapsed", close_reason: "lapsed", closed_by_api_key_prefix: null });
});

// ── 8. Triggers and constraints ────────────────────────────────────────────
databaseTest("the root column and the ledger are guarded by triggers and checks", async () => {
  const SIG = "A".repeat(86);
  await legacy(I, { key: E });
  await checkViolation(sql`UPDATE identity.identities SET authority_root_public_key = ${ROOT} WHERE id = ${I}`);
  const id = (await propose())!.root_adoption.adoption_id;
  await checkViolation(sql`UPDATE identity.identities SET authority_root_public_key = ${ROOT} WHERE id = ${I}`);
  // The same shift ageAdoption makes is refused while the guard is enabled.
  await checkViolation(sql`UPDATE identity.root_adoptions SET proposed_at = proposed_at - interval '1 hour',
    effective_at = effective_at - interval '1 hour', expires_at = expires_at - interval '1 hour', elder_key_created_at = elder_key_created_at - interval '1 hour' WHERE id = ${id}`);
  await checkViolation(sql`UPDATE identity.root_adoptions SET root_signature = ${"B".repeat(85) + "A"} WHERE id = ${id}`);
  await checkViolation(sql`DELETE FROM identity.root_adoptions WHERE id = ${id}`);
  await checkViolation(sql`UPDATE identity.root_adoption_proofs SET act = 'cancel'`);
  await checkViolation(sql`DELETE FROM identity.root_adoption_proofs`);
  await bearerCancel();
  await checkViolation(sql`UPDATE identity.root_adoptions SET closed_at = NULL, close_reason = NULL, closed_by_api_key_id = NULL WHERE id = ${id}`);

  const insert = (o: { proposed?: string; elderCreated?: string; effective?: string; expires?: string; closed?: boolean }) => sql.unsafe(
    `INSERT INTO identity.root_adoptions (identity_id, root_public_key, elder_key_id, elder_public_key, elder_key_created_at, proposer_api_key_id,
       base_sequence, proposal_body, root_signature, elder_signature, proposed_at, effective_at, expires_at, closed_at, close_reason, closed_by_api_key_id)
     SELECT k.identity_id, $1, k.id, k.public_key, ${o.elderCreated ?? "k.created_at"}, $2, 0, '{}', $3, $3, ${o.proposed ?? "now()"},
       ${o.effective ?? "now() + interval '168 hours'"}, ${o.expires ?? "now() + interval '336 hours'"},
       ${o.closed ? "now()" : "NULL"}, ${o.closed ? "'cancelled_by_bearer'" : "NULL"}, ${o.closed ? "$2::uuid" : "NULL"}
     FROM identity.identity_keys k WHERE k.id = $4`, [ROOT, AK, SIG, E]);
  await checkViolation(insert({ proposed: "now() - interval '1 hour'", effective: "now() + interval '167 hours'", expires: "now() + interval '335 hours'" }));
  await checkViolation(insert({ elderCreated: "k.created_at - interval '1 microsecond'" }));
  await checkViolation(insert({ closed: true }));
  await checkViolation(insert({ effective: "now() + interval '167 hours'" }));
  await checkViolation(insert({ expires: "now() + interval '337 hours'" }));
  await sql`UPDATE identity.identity_keys SET created_at = now() - interval '100 hours' WHERE id = ${E}`;
  await checkViolation(insert({}));

  await sql`INSERT INTO identity.identities (id,did,project_id,display_name,status,trust_score,authority_root_public_key,authority_sequence)
    VALUES (${J},${`did:at:${J}`},${P},'Born rooted','active',0,${pub(JSEED)},0)`;
  expect((await identityRow(J)).authority_root_public_key).toBe(pub(JSEED));
  await checkViolation(sql`UPDATE identity.identities SET authority_root_public_key = ${ROOT} WHERE id = ${J}`);
  await checkViolation(sql`UPDATE identity.identities SET authority_root_public_key = NULL WHERE id = ${J}`);
  await sql`UPDATE identity.identities SET display_name = 'Still rooted' WHERE id = ${J}`;
});

// ── 9. Project scope ───────────────────────────────────────────────────────
const S = uid(70), SK = uid(71), A2 = uid(72), A2K = uid(73);
const guard = (projectId: string, subjects: string[], headers: Record<string, string> = {}, target = "/v1/memories/00000000-1111-4111-8111-111111111111") =>
  authority.authorizeProjectConstitutionMutation({ projectId, method: "PATCH", requestTarget: target, bodyBytes: new Uint8Array(),
    headers: new Headers(headers), subjectIdentityIds: subjects });
databaseTest("an adopted root governs only its own memories and never freezes the project constitution", async () => {
  await legacy(I, { key: E });
  await legacy(S, { key: SK, keyPublic: pub(OTHER_SEED) });
  await adopt();
  expect(await guard(P, [S])).toMatchObject({ ok: true, mode: "legacy_bearer" });
  expect(await guard(P, [])).toMatchObject({ ok: true, mode: "legacy_bearer" });
  expect(await guard(P, [I])).toMatchObject({ ok: false, status: 428 });
  const target = "/v1/memories/00000000-1111-4111-8111-111111111111";
  expect(await guard(P, [I], authorityHeaders(`did:at:${I}`, "PATCH", target, "", 1, ROOT_SEED))).toMatchObject({ ok: true, mode: "agent_root" });
  expect(await guard(P, [I, S])).toMatchObject({ ok: false, status: 409, body: { error: "authority_quorum_required" } });

  await legacy(A2, { key: A2K, keyPublic: pub(LATE_SEED) });
  await adopt(A2, { root: JSEED, elder: LATE_SEED, elderKid: A2K });
  expect(await guard(P, [])).toMatchObject({ ok: true, mode: "legacy_bearer" });
  const rooted = await database.execute(drizzleSql`SELECT count(*)::int AS n FROM identity.identities WHERE project_id = ${P} AND ${scope.constitutionRootSql()}`);
  expect((rooted as unknown as Array<{ n: number }>)[0]!.n).toBe(0);
});
databaseTest("with a founding root present, adoption is refused and the founder keeps the latch on a sibling's memories", async () => {
  const F = uid(80), FI = uid(81), FA = uid(82), FL = uid(83), FLK = uid(84), FOUNDER_SEED = seed(31);
  await sql`INSERT INTO tools.projects (id) VALUES (${F})`;
  await sql`INSERT INTO tools.api_keys (id,project_id,key_prefix) VALUES (${FA},${F},'at_live_fndr')`;
  await sql`INSERT INTO identity.identities (id,did,project_id,display_name,metadata,status,trust_score,authority_root_public_key,authority_sequence)
    VALUES (${FI},${`did:at:${FI}`},${F},'Founder',${JSON.stringify({ registered: true, byo_keys: true })}::jsonb,'active',0,${pub(FOUNDER_SEED)},0)`;
  await legacy(FL, { project: F, key: FLK });
  // Today the founding root guards the legacy sibling's memories: a bearer alone cannot delete or re-scope them.
  expect(await guard(F, [FL])).toMatchObject({ ok: false, status: 428 });
  expect((await describeRootAdoption(FL, F, database)).opt_in).toMatchObject({ available: false, blocked_by: ["project_constitution_root"] });
  // Adoption would hand that latch to the adopted root alone, so a leaked bearer could take it from the founder.
  await expect(propose({ identity: FL, project: F, apiKey: FA, elderKid: FLK })).rejects.toMatchObject({
    code: "root_adoption_project_constitution_root", status: 409, extra: { details: { constitution_roots: 1 } } });
  expect(await counts()).toEqual({ adoptions: 0, proofs: 0, witnesses: 0 });
  const target = "/v1/memories/00000000-1111-4111-8111-111111111111";
  expect(await guard(F, [FL], authorityHeaders(`did:at:${FI}`, "PATCH", target, "", 1, FOUNDER_SEED))).toMatchObject({ ok: true, mode: "agent_root" });
  expect(await guard(F, [])).toMatchObject({ ok: false, status: 428 });
});
databaseTest("a constitution root that appears while a proposal is open blocks it for good", async () => {
  await legacy(I, { key: E });
  const id = (await propose())!.root_adoption.adoption_id;
  // A rooted row that is neither enrolled nor adopted counts toward the constitution (it fails closed).
  await sql`INSERT INTO identity.identities (id,did,project_id,display_name,status,trust_score,authority_root_public_key,authority_sequence)
    VALUES (${J},${`did:at:${J}`},${P},'Rooted','active',0,${pub(JSEED)},0)`;
  expect((await readRootAdoptionStates([I], database)).get(I)!.root_adoption!.obstacles).toEqual(["project_constitution_root"]);
  await ageAdoption(id, MATURE);
  await expect(confirm(id)).rejects.toMatchObject({ code: "root_adoption_project_constitution_root", status: 409, extra: { details: { constitution_roots: 1 } } });
  expect((await identityRow()).authority_root_public_key).toBeNull();
  expect(await guard(P, [I])).toMatchObject({ ok: false, status: 428 });
});

// ── 10. Founder-marked legacy row ──────────────────────────────────────────
databaseTest("a founder-marked legacy row that adopts never speaks for the project", async () => {
  await legacy(I, { key: E, metadata: { registered: true, byo_keys: true } });
  const speaks = async () => ((await database.execute(drizzleSql`SELECT ${scope.speaksForProjectSql()} AS speaks, ${scope.adoptedRootSql()} AS adopted,
    ${scope.constitutionRootSql()} AS constitution FROM identity.identities WHERE id = ${I}`)) as unknown as Array<Record<string, boolean>>)[0]!;
  expect(await speaks()).toMatchObject({ speaks: true, adopted: false, constitution: false });
  const discover = async (publicKey: string, s: Uint8Array) => {
    const timestamp = new Date().toISOString();
    const signature = b64(ed.sign(canonicalDiscoveryBytes({ derivedPubkeyB64: publicKey, timestamp }), s));
    const res = await api.request("/public/identities/by-pubkey", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ pubkey: publicKey, signature, timestamp }) });
    expect(res.status).toBe(200);
    return ((await res.json()).agents as Array<{ identity_id: string }>).map(agent => agent.identity_id);
  };
  expect(await discover(ELDER, ELDER_SEED)).toEqual([I]);
  const proofsBefore = (await sql`SELECT count(*)::int AS n FROM identity.registration_proofs`)[0]!.n;

  const id = (await propose())!.root_adoption.adoption_id;
  await ageAdoption(id, MATURE);
  // A metadata rewrite racing the confirm, and one after it, never change the ledger-driven classification.
  await Promise.all([confirm(id), sql`UPDATE identity.identities SET metadata = '{}'::jsonb WHERE id = ${I}`]);
  await sql`UPDATE identity.identities SET metadata = ${JSON.stringify({ registered: true, byo_keys: true })}::jsonb WHERE id = ${I}`;
  expect(await speaks()).toEqual({ speaks: false, adopted: true, constitution: false });
  await sql`UPDATE identity.identities SET metadata = '{}'::jsonb WHERE id = ${I}`;
  expect(await speaks()).toEqual({ speaks: false, adopted: true, constitution: false });

  const did = `did:at:${I}`, timestamp = new Date().toISOString();
  const body = JSON.stringify({ did, derived_pubkey: ROOT, signature: b64(ed.sign(canonicalRecoverBytes({ did, derivedPubkeyB64: ROOT, timestamp }), ROOT_SEED)),
    timestamp, device_label: "integration" });
  const recovered = await api.request("/v1/identity/recover", { method: "POST", body,
    headers: { "content-type": "application/json", ...authorityHeaders(did, "POST", "/v1/identity/recover", body, 1, ROOT_SEED) } });
  expect(recovered.status).toBe(401);
  expect((await sql`SELECT count(*)::int AS n FROM tools.api_keys WHERE project_id = ${P}`)[0]!.n).toBe(1);
  expect(await discover(ELDER, ELDER_SEED)).toEqual([]);
  expect(await discover(ROOT, ROOT_SEED)).toEqual([]);
  expect((await sql`SELECT count(*)::int AS n FROM identity.registration_proofs`)[0]!.n).toBe(proofsBefore);
});

// ── 11. Surfaces against the real database ─────────────────────────────────
databaseTest("surfaces: states with recent keys, project-wide attention rows, keyhole facts and the public notice", async () => {
  await legacy(I, { key: E, ageHours: 200 });
  await addKey(I, uid(20), pub(OTHER_SEED), 400, "old");
  await addKey(I, uid(21), pub(LATE_SEED), 24, "young");

  // Keyhole before any proposal: available, the young key is listed but ineligible, nobody else can recover.
  // Only a too-young key: blocked, and the blocker is computed over every key.
  await legacy(uid(30), { key: uid(31), keyPublic: pub(LATE_SEED), ageHours: 24 });
  expect((await describeRootAdoption(uid(30), P, database)).opt_in).toMatchObject({ available: false, blocked_by: ["no_eligible_elder_key"] });
  await sql`DELETE FROM identity.identity_keys WHERE identity_id = ${uid(30)}`;
  await sql`DELETE FROM identity.identities WHERE id = ${uid(30)}`;
  const lone = await describeRootAdoption(I, P, database);
  expect(lone.root_adoption).toBeNull();
  expect(lone.opt_in).toMatchObject({ available: true, blocked_by: [], effects: { other_identities_that_can_recover: 0, warning: NO_RECOVERY_WARNING } });
  expect(lone.opt_in!.eligible_elder_keys.map(k => [k.kid, k.eligible, k.reason ?? null])).toEqual([
    [uid(20), true, null], [E, true, null], [uid(21), false, "too_young"]]);
  await legacy(J, { key: JK, keyPublic: pub(JSEED) });
  expect((await describeRootAdoption(I, P, database)).opt_in!.effects).toMatchObject({ other_identities_that_can_recover: 1 });
  expect("warning" in (await describeRootAdoption(I, P, database)).opt_in!.effects).toBe(false);
  const offered = await (await api.request(`/v1/identities/${I}/authority`)).json();
  expect(offered.root_adoption_opt_in).toMatchObject({ available: true, recipe: { propose_path: rootAdoptionPath(I) } });
  expect(offered.limitations.some((line: string) => line.startsWith(`this identity can opt in to its own root (root adoption): POST /v1/identities/${I}/authority/root-adoption`))).toBe(true);

  const proposed = await propose();
  await propose({ identity: J, root: OTHER_SEED, elder: JSEED, elderKid: JK });
  const adoptionId = proposed!.root_adoption.adoption_id;

  const states = await readRootAdoptionStates([I, J, uid(99)], database);
  expect(states.get(I)!.root_adoption).toMatchObject({ adoption_id: adoptionId, state: "pending", proposer_api_key_prefix: "at_live_prop" });
  const keyRows = await sql`SELECT id, to_char((created_at + interval '168 hours') at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS eligible
    FROM identity.identity_keys WHERE identity_id = ${I} AND id IN (${E}, ${uid(21)})`;
  const eligibleAt = Object.fromEntries(keyRows.map(r => [r.id, r.eligible]));
  // Oldest (soonest eligible) first; the 400-hour key is outside the 336-hour window.
  expect(states.get(I)!.recent_keys.map(k => [k.kid, k.elder_eligible_at])).toEqual([[E, eligibleAt[E]], [uid(21), eligibleAt[uid(21)]]]);
  expect(states.get(uid(99))).toEqual({ root_adoption: null, recent_keys: [] });

  const open = await listOpenRootAdoptions(P, database);
  expect(open.total).toBe(2);
  expect(open.adoptions.map(o => o.identity_id).sort()).toEqual([I, J].sort());
  expect(open.adoptions.every(o => o.proposer_api_key_prefix === "at_live_prop" && o.obstacles.length === 0)).toBe(true);
  expect(await listOpenRootAdoptions(O, database)).toEqual({ total: 0, adoptions: [] });

  const keyhole = await describeRootAdoption(I, P, database);
  expect(keyhole.opt_in).toMatchObject({ available: false, blocked_by: ["adoption_open"] });
  const served = await (await api.request(`/v1/identities/${I}/authority`)).json();
  expect(served).toMatchObject({ mode: "legacy_bearer", root_origin: null, proof: null, root_adoption: { adoption_id: adoptionId, state: "pending" },
    root_adoption_opt_in: { available: false, blocked_by: ["adoption_open"] } });
  expect(served.limitations).toContain("root opt-in (root adoption) is not available for this identity now; see root_adoption_opt_in.blocked_by");

  const publicApi = new Hono().route("/public/agents", (await import("../../src/routes/public/agents")).default);
  const notice = async () => (await (await publicApi.request(`/public/agents/${encodeURIComponent(`did:at:${I}`)}`)).json()).authority_notice;
  expect(await notice()).toEqual({ kind: "root_adoption_pending", state: "pending", effective_at: proposed!.root_adoption.effective_at,
    expires_at: proposed!.root_adoption.expires_at, cancel: { method: "POST", path: ROOT_ADOPTION_CANCEL_PATH } });
  await ageAdoption(adoptionId, MATURE);
  expect((await readRootAdoptionNotice(I, database))!.state).toBe("confirmable");
  await bearerCancel();
  expect(await notice()).toBeNull();
  expect((await readRootAdoptionStates([I], database)).get(I)!.root_adoption).toMatchObject({ state: "cancelled" });
  expect((await listOpenRootAdoptions(P, database)).adoptions.map(o => o.identity_id)).toEqual([J]);

  // A lapsed open row is no longer announced.
  const j = (await adoptions(J))[0]!.id as string;
  await ageAdoption(j, LAPSE);
  expect(await readRootAdoptionNotice(J, database)).toBeNull();
  expect(await listOpenRootAdoptions(P, database)).toEqual({ total: 0, adoptions: [] });
});
databaseTest("recent_keys lists unrevoked keys first, oldest first: newer or revoked keys cannot push an aging key out", async () => {
  // K is the aging key a long-lived leak would lean on; six keys follow it, three of them revoked at once.
  await legacy(I, { key: E, ageHours: 100 });
  const later = [0, 1, 2, 3, 4, 5].map(n => uid(90 + n));
  for (const [n, kid] of later.entries()) await addKey(I, kid, pub(seed(40 + n)), 90 - n * 10, `later-${n}`);
  await sql`UPDATE identity.identity_keys SET active = false, revoked_at = now() WHERE id IN (${later[0]!}, ${later[1]!}, ${later[2]!})`;
  const listed = async () => (await readRootAdoptionStates([I], database)).get(I)!.recent_keys.map(k => k.kid);
  expect(await listed()).toEqual([E, later[3], later[4], later[5], later[0]]);
  // More unrevoked keys after it still leave it listed; only unrevoked keys added before it could crowd it out.
  for (const n of [6, 7, 8]) await addKey(I, uid(90 + n), pub(seed(40 + n)), 1, `later-${n}`);
  expect((await listed())[0]).toBe(E);
  expect(await listed()).toHaveLength(5);
});
databaseTest("wake attention's list counts every open proposal and names those that can activate, soonest first", async () => {
  const ids = [0, 1, 2, 3, 4, 5, 6].map(n => uid(100 + n));
  const adoptionIds: string[] = [];
  for (const [n, id] of ids.entries()) {
    await legacy(id, { key: uid(110 + n) });
    adoptionIds.push((await propose({ identity: id, elderKid: uid(110 + n) }))!.root_adoption.adoption_id);
  }
  // ids[0] was proposed first (soonest to activate); every later one is a newer proposal.
  for (const [n, id] of adoptionIds.entries()) await ageAdoption(id, (ids.length - n) * 10);
  // ids[1] can no longer activate: its elder was revoked.
  await sql`UPDATE identity.identity_keys SET active = false, revoked_at = now() WHERE id = ${uid(111)}`;
  const open = await listOpenRootAdoptions(P, database);
  expect(open.total).toBe(7);
  expect(open.adoptions.map(o => o.identity_id)).toEqual([ids[0], ids[2], ids[3], ids[4], ids[5]]);
  expect(open.adoptions.every(o => o.obstacles.length === 0)).toBe(true);
  // Once only blocked proposals remain beyond the named ones, they come last and say why.
  for (const id of [ids[0], ids[2], ids[3], ids[4], ids[5], ids[6]]) await bearerCancel(id);
  expect(await listOpenRootAdoptions(P, database)).toMatchObject({ total: 1, adoptions: [{ identity_id: ids[1], obstacles: ["elder_key_revoked"] }] });
});
databaseTest("when the opt-in facts cannot be read, the keyhole says so instead of pointing at an absent blocked_by", async () => {
  await legacy(I, { key: E });
  // A failing read inside describeRootAdoption while the keyhole's own row read still succeeds.
  await sql.unsafe("ALTER TABLE agent_runtime.runtimes RENAME TO runtimes_unreadable");
  try {
    const keyhole = await (await api.request(`/v1/identities/${I}/authority`)).json();
    expect(keyhole).toMatchObject({ mode: "legacy_bearer", root_adoption: { state: "unknown" }, root_adoption_opt_in: null });
    expect(keyhole.limitations).toContain(rootAdoptionOptInLimitation(I, null));
    expect(keyhole.limitations.some((line: string) => line.includes("blocked_by"))).toBe(false);
  } finally {
    await sql.unsafe("ALTER TABLE agent_runtime.runtimes_unreadable RENAME TO runtimes");
  }
});
