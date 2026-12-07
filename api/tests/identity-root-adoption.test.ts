/** Hermetic root adoption checks: canonical bytes and pinned synthetic vectors,
 * strict verification, strict schemas, the service transaction against a
 * staged executor (SQL text, lock order, write order, error mapping), and the
 * view mapping. Real SQL, triggers and concurrency are exercised by
 * integration/identity-root-adoption-postgres.test.ts. */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as ed from "@noble/ed25519";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import {
  cancelRootAdoptionByBearer, cancelRootAdoptionBySignature, canonicalRootAdoptionBytes, confirmRootAdoption, proposeRootAdoption,
  ROOT_ADOPTION_CANCEL_PATH, ROOT_ADOPTION_CONSEQUENCES, ROOT_ADOPTION_DOMAIN, rootAdoptionCancelSchema, rootAdoptionConfirmPath,
  rootAdoptionConfirmSchema, RootAdoptionError, rootAdoptionOptInLimitation, rootAdoptionPath, rootAdoptionProposeSchema, rootAdoptionReplayDigest,
  toRootAdoptionView,
  verifyRootAdoptionSignature, type RootAdoptionSignerRole,
} from "../src/services/identity/root-adoption";

// ── Pinned synthetic vectors (docs/CANONICAL-BYTES.md) ──────────────────────
const ROOT_SEED = new Uint8Array(32).fill(7), ELDER_SEED = new Uint8Array(32).fill(9);
const ROOT = Buffer.from(ed.getPublicKey(ROOT_SEED)).toString("base64");
const ELDER = Buffer.from(ed.getPublicKey(ELDER_SEED)).toString("base64");
const I = "11111111-1111-4111-8111-111111111111", P = "22222222-2222-4222-8222-222222222222";
const K = "33333333-3333-4333-8333-333333333333", A = "44444444-4444-4444-8444-444444444444";
const B = "55555555-5555-4555-8555-555555555555", C = "66666666-6666-4666-8666-666666666666";
const ORIGIN = "https://api.agenttool.dev";
const nonce = (byte: number) => Buffer.alloc(32, byte).toString("base64url");
const proposeBody = (overrides: Record<string, unknown> = {}) => ({ format: "agenttool-identity-root-adoption/v1", act: "propose", origin: ORIGIN,
  project_id: P, identity_id: I, root_public_key: ROOT, elder_key_id: K, elder_public_key: ELDER, consequences: [...ROOT_ADOPTION_CONSEQUENCES],
  nonce: nonce(8), timestamp: "2026-12-06T12:00:00.000Z", ...overrides });
const confirmBody = (overrides: Record<string, unknown> = {}) => ({ format: "agenttool-identity-root-adoption/v1", act: "confirm", origin: ORIGIN,
  project_id: P, identity_id: I, adoption_id: A, root_public_key: ROOT, consequences: [...ROOT_ADOPTION_CONSEQUENCES],
  nonce: nonce(10), timestamp: "2026-12-13T12:05:00.000Z", ...overrides });
const cancelBody = (overrides: Record<string, unknown> = {}) => ({ format: "agenttool-identity-root-adoption/v1", act: "cancel", origin: ORIGIN,
  identity_id: I, signing_public_key: ELDER, nonce: nonce(11), timestamp: "2026-12-07T09:30:00.000Z", ...overrides });
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const digest = (role: RootAdoptionSignerRole, target: string, body: string, identityId = I) =>
  canonicalRootAdoptionBytes({ signerRole: role, identityId, method: "POST", requestTarget: target, origin: ORIGIN, bodyBytes: Buffer.from(body) });
const sign = (bytes: Uint8Array, seed: Uint8Array) => Buffer.from(ed.sign(bytes, seed)).toString("base64url");

describe("canonical root adoption bytes", () => {
  test("binds domain, role, derived DID, method, exact path, origin and body hash in order", () => {
    const body = JSON.stringify(proposeBody());
    const manual = createHash("sha256").update([ROOT_ADOPTION_DOMAIN, "proposed_root", `did:at:${I}`, "POST", rootAdoptionPath(I), ORIGIN, sha(body)].join("\0")).digest();
    expect(hex(digest("proposed_root", rootAdoptionPath(I), body))).toBe(manual.toString("hex"));
  });
  test("reproduces the four pinned digests, body sizes, body hashes and the propose replay digest", () => {
    expect(ROOT).toBe("6kpsY+KcUgq+9VB7Ey7F+ZVHdq6+vnuSQh7qaRRG0iw=");
    expect(ELDER).toBe("/RckOFqgx1tk+3jNYC+h2ZH96/drE8WO1wLqyDXp9hg=");
    const propose = JSON.stringify(proposeBody()), confirm = JSON.stringify(confirmBody()), cancel = JSON.stringify(cancelBody());
    expect([Buffer.byteLength(propose), sha(propose)]).toEqual([658, "47c2a2a6bb88d4a8b2502dea6ca344e43a21e9699a5a2de7acadd282643ee5a1"]);
    expect(hex(digest("proposed_root", rootAdoptionPath(I), propose))).toBe("606331a05548f36e8ca1acde8d603febcbcc0130f4a9a54c7c06c6e5a6b26efb");
    expect(hex(digest("elder_key", rootAdoptionPath(I), propose))).toBe("8c41288d4aa0ffa191b34e23a519b50e1264085262f6e1389dc49060d62a4fba");
    expect([Buffer.byteLength(confirm), sha(confirm)]).toEqual([591, "cb72b51a8b42ef9207617d1693e162ab68bdaacafeef3dadd8b8f92b9d6d585a"]);
    expect(hex(digest("proposed_root", rootAdoptionConfirmPath(I), confirm))).toBe("b5a4f36d0507e3a662fd24656556d6633ef8bd04905ac65f7e4d41114b52f02d");
    expect([Buffer.byteLength(cancel), sha(cancel)]).toEqual([314, "cb0f6d958dc161d383a569cee813e5f813096a5719b6151e33827daf7a8d4652"]);
    expect(hex(digest("cancelling_key", ROOT_ADOPTION_CANCEL_PATH, cancel))).toBe("d253620efb81e81120b17ece298febc8ddf41a35e4251145f7abe21ec211f996");
    expect(rootAdoptionReplayDigest(ROOT, nonce(8))).toBe("097bf9171d03ea35ef84220920890a342b0053bc1073683621aaac7c143561e7");
  });
  test("every bound field changes the digest", () => {
    const body = JSON.stringify(proposeBody()), base = hex(digest("proposed_root", rootAdoptionPath(I), body));
    const base_input = { signerRole: "proposed_root" as const, identityId: I, method: "POST", requestTarget: rootAdoptionPath(I), origin: ORIGIN, bodyBytes: Buffer.from(body) };
    const changed = [
      { ...base_input, signerRole: "elder_key" as const }, { ...base_input, identityId: B, requestTarget: rootAdoptionPath(I) },
      { ...base_input, requestTarget: rootAdoptionConfirmPath(I) }, { ...base_input, origin: "https://other.example" },
      { ...base_input, bodyBytes: Buffer.from(body.replace("12:00:00.000Z", "12:00:01.000Z")) },
    ];
    for (const input of changed) expect(hex(canonicalRootAdoptionBytes(input))).not.toBe(base);
    expect(hex(canonicalRootAdoptionBytes({ ...base_input, method: "post" }))).toBe(base);
  });
  test("throws on an unknown role, NUL, relative or query targets, a bad origin, non-POST and uppercase UUIDs", () => {
    const ok = { signerRole: "proposed_root" as RootAdoptionSignerRole, identityId: I, method: "POST", requestTarget: rootAdoptionPath(I), origin: ORIGIN, bodyBytes: new Uint8Array() };
    for (const bad of [
      { signerRole: "guardian" as RootAdoptionSignerRole }, { requestTarget: `${rootAdoptionPath(I)}\0` }, { requestTarget: "v1/identities" },
      { requestTarget: `${rootAdoptionPath(I)}?x=1` }, { requestTarget: `${rootAdoptionPath(I)}#f` }, { origin: "http://api.agenttool.dev" },
      { origin: "https://api.agenttool.dev/" }, { method: "PUT" }, { identityId: "AAAAAAAA-1111-4111-8111-111111111111" },
    ]) {
      expect(() => canonicalRootAdoptionBytes({ ...ok, ...bad })).toThrow();
    }
  });
});

describe("strict verification", () => {
  const bytes = digest("proposed_root", rootAdoptionPath(I), JSON.stringify(proposeBody()));
  test("a valid signature verifies; another key, other bytes and wrong encodings do not", () => {
    const signature = sign(bytes, ROOT_SEED);
    expect(verifyRootAdoptionSignature(bytes, signature, ROOT)).toBe(true);
    expect(verifyRootAdoptionSignature(bytes, signature, ELDER)).toBe(false);
    expect(verifyRootAdoptionSignature(digest("elder_key", rootAdoptionPath(I), JSON.stringify(proposeBody())), signature, ROOT)).toBe(false);
    const last = signature.at(-1)!, alias = signature.slice(0, -1) + (last === "A" ? "B" : String.fromCharCode(last.charCodeAt(0) + 1));
    expect(Buffer.from(alias, "base64url").equals(Buffer.from(signature, "base64url"))).toBe(true);
    for (const bad of [alias, signature.slice(1), `${signature}==`, Buffer.from(signature, "base64url").toString("base64")]) {
      expect(verifyRootAdoptionSignature(bytes, bad, ROOT)).toBe(false);
    }
    expect(verifyRootAdoptionSignature(bytes, signature, ROOT.slice(0, -1))).toBe(false);
  });
  test("refuses the ZIP215 identity-point forgery and the all-zero key", () => {
    const identityPoint = Buffer.alloc(32); identityPoint[0] = 1;
    const forged = Buffer.alloc(64); forged[0] = 1;
    // The pair is a real forgery under ZIP215 rules, so the refusal below is not vacuous.
    expect(ed.verify(forged, bytes, identityPoint, { zip215: true })).toBe(true);
    expect(verifyRootAdoptionSignature(bytes, forged.toString("base64url"), identityPoint.toString("base64"))).toBe(false);
    expect(verifyRootAdoptionSignature(bytes, forged.toString("base64url"), Buffer.alloc(32).toString("base64"))).toBe(false);
  });
  test("source pin: strict verification only, never the ZIP215-permissive helpers", () => {
    const source = readFileSync(new URL("../src/services/identity/root-adoption.ts", import.meta.url), "utf8");
    expect(source).toContain("zip215: false");
    const imports = source.split("\n").filter(line => line.startsWith("import "));
    expect(imports.join("\n")).not.toMatch(/verifyRecoverSignature|verifyBytes/);
    expect(source).not.toMatch(/verifyRecoverSignature\(|verifyBytes\(/);
  });
});

describe("strict schemas", () => {
  test("accept the exact vector bodies", () => {
    expect(rootAdoptionProposeSchema.safeParse(proposeBody()).success).toBe(true);
    expect(rootAdoptionConfirmSchema.safeParse(confirmBody()).success).toBe(true);
    expect(rootAdoptionCancelSchema.safeParse(cancelBody()).success).toBe(true);
  });
  test("refuse unknown fields, metadata, private keys, uppercase UUIDs, altered consequences, bad nonces, timestamps and acts", () => {
    const [first, second, ...rest] = ROOT_ADOPTION_CONSEQUENCES;
    for (const value of [
      proposeBody({ metadata: {} }), proposeBody({ private_key: "never" }), proposeBody({ extra: 1 }),
      proposeBody({ identity_id: "AAAAAAAA-1111-4111-8111-111111111111" }),
      proposeBody({ elder_key_id: "AAAAAAAA-3333-4333-8333-333333333333" }),
      proposeBody({ consequences: [] }), proposeBody({ consequences: [second, first, ...rest] }), proposeBody({ consequences: ROOT_ADOPTION_CONSEQUENCES.slice(0, 4) }),
      proposeBody({ consequences: [...ROOT_ADOPTION_CONSEQUENCES, "extra"] }),
      proposeBody({ nonce: Buffer.alloc(32, 8).toString("base64") }), proposeBody({ nonce: nonce(8).slice(1) }),
      proposeBody({ timestamp: "2026-12-06T12:00:00Z" }), proposeBody({ timestamp: "2026-12-06T12:00:00.000+00:00" }),
      proposeBody({ act: "confirm" }), proposeBody({ format: "agenttool-identity-enrollment/v1" }),
      proposeBody({ root_public_key: ROOT.slice(0, -1) }), proposeBody({ origin: "https://api.agenttool.dev/" }),
    ]) {
      expect(rootAdoptionProposeSchema.safeParse(value).success).toBe(false);
    }
    const { consequences: _omitted, ...withoutConsequences } = proposeBody();
    expect(rootAdoptionProposeSchema.safeParse(withoutConsequences).success).toBe(false);
    expect(rootAdoptionConfirmSchema.safeParse(confirmBody({ act: "propose" })).success).toBe(false);
    expect(rootAdoptionCancelSchema.safeParse(cancelBody({ adoption_id: A })).success).toBe(false);
    expect(rootAdoptionCancelSchema.safeParse(cancelBody({ project_id: P })).success).toBe(false);
  });
});

// ── Staged executor ─────────────────────────────────────────────────────────
type Event = { tag: string; sql: string; params: unknown[]; values?: Record<string, unknown> };
type Responder = (event: Event) => unknown[] | Error;
function staged(responders: Record<string, Responder | unknown[]> = {}) {
  const dialect = new PgDialect();
  const events: Event[] = [];
  let transactions = 0;
  const execute = async (query: SQL) => {
    const q = dialect.sqlToQuery(query);
    const tag = /\/\* root-adoption:([a-z-]+) \*\//.exec(q.sql)?.[1]
      ?? (q.sql.includes("wake_version") ? "wake-bump" : q.sql.includes("pg_notify") ? "wake-notify" : "other");
    const event = { tag, sql: q.sql, params: q.params };
    events.push(event);
    const responder = responders[tag];
    const out = typeof responder === "function" ? responder(event) : responder ?? [];
    if (out instanceof Error) throw out;
    return out;
  };
  // The compare-and-set uses the query builder; record its predicate the same way.
  const update = () => ({ set: (values: Record<string, unknown>) => ({ where: (condition: SQL) => ({ returning: async () => {
    const q = dialect.sqlToQuery(condition);
    const event = { tag: "cas", sql: q.sql, params: q.params, values };
    events.push(event);
    const responder = responders.cas;
    const out = typeof responder === "function" ? responder(event) : responder ?? [];
    if (out instanceof Error) throw out;
    return out;
  } }) }) });
  const database = { execute, transaction: async (fn: (tx: unknown) => Promise<unknown>) => { transactions++; return fn({ execute, update }); } };
  return { events, transactions: () => transactions, options: (now: Date) => ({ database: database as never, now }) };
}
const pgError = (code: string, constraint_name?: string) => Object.assign(new Error(`pg ${code}`), { code, constraint_name });
const viewRow = (overrides: Record<string, unknown> = {}) => ({ adoption_id: A, identity_id: I, root_public_key: ROOT, elder_key_id: K, state: "pending",
  obstacle_proposer_bearer_revoked: false, obstacle_elder_key_revoked: false, obstacle_trusted_runtime_bound: false, obstacle_identity_not_active: false,
  proposer_api_key_prefix: "at_live_abcd", proposed_at: "2026-12-06T12:00:00.000Z", effective_at: "2026-12-13T12:00:00.000Z",
  expires_at: "2026-12-20T12:00:00.000Z", activated_at: null, closed_at: null, close_reason: null, closed_by_api_key_prefix: null,
  closed_by_public_key: null, ...overrides });
const proposeResponders = (overrides: Record<string, Responder | unknown[]> = {}) => ({
  identity: [{ id: I, project_id: P, status: "active", authority_root_public_key: null, authority_sequence: "0" }],
  bearer: [{ key_prefix: "at_live_abcd", invalid: false, expires_first: false, expires_at: null, earliest_activation: "2026-12-13T12:00:00.000Z" }],
  constitution: [{ roots: 0 }],
  elder: [{ public_key: ELDER, usable: true, aged: true, eligible_at: "2026-11-01T00:00:00.000Z", platform_held: false, bridge: false }],
  "root-key": [{ revoked_on_this_identity: false, platform_held: false, bridge_signing_key: false }],
  insert: [{ id: A }], view: [viewRow()], witness: [{ id: C }],
  ...overrides,
});
const PROPOSE_NOW = new Date("2026-12-06T12:00:00.000Z");
function proposeInput(body = proposeBody(), seeds = { root: ROOT_SEED, elder: ELDER_SEED }) {
  const raw = JSON.stringify(body);
  return { identityId: I, projectId: P, apiKeyId: B, origin: ORIGIN, requestTarget: rootAdoptionPath(I), bodyBytes: Buffer.from(raw),
    rootSignature: sign(digest("proposed_root", rootAdoptionPath(I), raw), seeds.root),
    elderSignature: sign(digest("elder_key", rootAdoptionPath(I), raw), seeds.elder) };
}
const CONFIRM_NOW = new Date("2026-12-13T12:05:00.000Z");
function confirmInput(body = confirmBody(), seed = ROOT_SEED) {
  const raw = JSON.stringify(body);
  return { identityId: I, projectId: P, origin: ORIGIN, requestTarget: rootAdoptionConfirmPath(I), bodyBytes: Buffer.from(raw),
    rootSignature: sign(digest("proposed_root", rootAdoptionConfirmPath(I), raw), seed) };
}
const confirmResponders = (overrides: Record<string, Responder | unknown[]> = {}) => ({
  identity: [{ id: I, project_id: P, status: "active", authority_root_public_key: null, authority_sequence: "0" }],
  "confirm-row": [{ ...viewRow({ state: "confirmable" }), proposer_api_key_id: B, base_sequence: "0", matured: true, lapsed: false, seconds_remaining: "0" }],
  proposer: [{ invalid: false }], elder: [{ usable: true }], constitution: [{ roots: 0 }],
  "root-key": [{ revoked_on_this_identity: false, platform_held: false, bridge_signing_key: false }],
  cas: [{ id: I, authoritySequence: 0 }], "root-key-insert": [{ id: K }], activate: [{ id: A }],
  view: [viewRow({ state: "activated", activated_at: "2026-12-13T12:05:00.000Z" })], witness: [{ id: C }],
  ...overrides,
});
const locks = (events: Event[]) => events.filter(e => /for (update|share)/i.test(e.sql) || e.tag === "lapse").map(e => e.tag);

describe("propose service", () => {
  test("bad root or elder signatures, bindings and staleness refuse with zero database events", async () => {
    const good = proposeInput();
    const cases: Array<[Record<string, unknown>, string, Date?]> = [
      [{ rootSignature: proposeInput(proposeBody(), { root: ELDER_SEED, elder: ELDER_SEED }).rootSignature }, "root_adoption_proof_invalid"],
      [{ elderSignature: proposeInput(proposeBody(), { root: ROOT_SEED, elder: ROOT_SEED }).elderSignature }, "root_adoption_proof_invalid"],
      [{ origin: "https://other.example" }, "root_adoption_proof_invalid"],
      [{ projectId: B }, "root_adoption_proof_invalid"],
      [{}, "root_adoption_proof_stale", new Date("2026-12-06T12:05:00.001Z")],
      [{ requestTarget: rootAdoptionConfirmPath(I) }, "root_adoption_invalid_target"],
      [{ bodyBytes: Buffer.from(JSON.stringify(proposeBody({ identity_id: B }))) }, "root_adoption_invalid_request"],
    ];
    for (const [change, code, now] of cases) {
      const f = staged(proposeResponders());
      await expect(proposeRootAdoption({ ...good, ...change } as never, f.options(now ?? PROPOSE_NOW))).rejects.toMatchObject({ code });
      expect(f.events).toEqual([]);
    }
  });

  test("locks in order, checks eligibility in SQL, inserts by INSERT … SELECT, then proof, witness and awaited wake event", async () => {
    const f = staged(proposeResponders());
    const result = await proposeRootAdoption(proposeInput(), f.options(PROPOSE_NOW));
    expect(result).toMatchObject({ identity_id: I, did: `did:at:${I}`, authority: { mode: "legacy_bearer", sequence: 0, next_sequence: 1 },
      after_activation: { mode: "agent_root", root_origin: "adoption", speaks_for_project: false, anonymous_project_bearer_recovery: false, next_sequence: 1 } });
    expect(result!.root_adoption.adoption_id).toBe(A);
    expect(result!.cannot_prove).toHaveLength(4);
    expect(result!.how_to_stop.map(s => s.method)).toEqual(["DELETE", "POST", "DELETE", "DELETE"]);
    expect(locks(f.events)).toEqual(["identity", "lapse", "open", "bearer", "elder"]);
    const tags = f.events.map(e => e.tag);
    expect(tags.indexOf("runtimes")).toBeLessThan(tags.indexOf("constitution"));
    expect(tags.indexOf("constitution")).toBeLessThan(tags.indexOf("bearer"));
    expect(tags.slice(tags.indexOf("insert"))).toEqual(["insert", "proof", "view", "witness", "wake-bump", "wake-notify"]);
    const byTag = (tag: string) => f.events.find(e => e.tag === tag)!;
    expect(byTag("identity").sql).toMatch(/for update$/i);
    expect(byTag("elder").sql).toContain("interval '168 hours'");
    expect(byTag("elder").sql.toLowerCase()).toContain("for share of k");
    expect(byTag("bearer").sql).toContain("now() + interval '168 hours'");
    // Platform-held and bridge tests match the elder by public key; a bridge
    // outside this identity's project counts only once a sidecar connected.
    const elderSql = byTag("elder").sql.replace(/\s+/g, " ");
    expect(elderSql).toContain("WHERE t.public_key = k.public_key");
    expect(elderSql).toContain("(r.bridge_pubkey = k.public_key AND r.bridge_connected_at IS NOT NULL)");
    expect(elderSql).toContain("r.project_id = (SELECT bi.project_id FROM identity.identities bi WHERE bi.id = k.identity_id)");
    expect(byTag("constitution").params).toContain(P);
    const insert = byTag("insert").sql.replace(/\s+/g, " ");
    expect(insert).toMatch(/INSERT INTO identity\.root_adoptions .* SELECT .* k\.public_key, k\.created_at, .* FROM identity\.identity_keys k WHERE/);
    expect(insert).toContain("now() + interval '168 hours', now() + interval '336 hours'");
    expect(byTag("proof").params).toContain(rootAdoptionReplayDigest(ROOT, nonce(8)));
    expect(byTag("proof").params).toContain("propose");
    const witness = byTag("witness");
    const metadata = JSON.parse(witness.params.find(p => typeof p === "string" && p.startsWith("{")) as string);
    expect(metadata).toMatchObject({ kind: "root_adoption_proposed", adoption_id: A, proposer_key_prefix: "at_live_abcd", canonical_bytes_domain: ROOT_ADOPTION_DOMAIN });
    expect(witness.params).toContain("Root adoption proposed · can activate from 2026-12-13T12:00:00.000Z · cancel it if this was not intended");
    expect(f.events.every(e => !/ in \(/i.test(e.sql) && !/ not in /i.test(e.sql))).toBe(true);
    for (const e of f.events) expect(e.sql).not.toMatch(/interval '\d+ days?'/);
  });

  test("refusals under lock: reserved, not active, rooted, pending, runtime, bearer, elder and root eligibility", async () => {
    const identity = (row: Record<string, unknown>) => [{ id: I, project_id: P, status: "active", authority_root_public_key: null, authority_sequence: "0", ...row }];
    const cases: Array<[Record<string, Responder | unknown[]>, Record<string, unknown>]> = [
      [{ identity: [] }, { code: "identity_not_found", status: 404 }],
      [{ identity: identity({ status: "memorial" }) }, { code: "root_adoption_identity_not_active", status: 409 }],
      [{ identity: identity({ authority_root_public_key: ROOT }) }, { code: "root_adoption_already_rooted", status: 409 }],
      [{ open: [viewRow()] }, { code: "root_adoption_already_pending", status: 409, extra: { details: { adoption_id: A, state: "pending", root_public_key: ROOT } } }],
      [{ runtimes: [{ id: C }] }, { code: "root_adoption_trusted_runtime_bound", extra: { details: { runtime_ids: [C] } } }],
      [{ constitution: [{ roots: 1 }] }, { code: "root_adoption_project_constitution_root", status: 409, extra: { details: { constitution_roots: 1 } } }],
      [{ bearer: [] }, { code: "root_adoption_bearer_invalid", status: 401 }],
      [{ bearer: [{ key_prefix: "x", invalid: true }] }, { code: "root_adoption_bearer_invalid", status: 401 }],
      [{ bearer: [{ key_prefix: "x", invalid: false, expires_first: true, expires_at: "2026-12-08T00:00:00.000Z", earliest_activation: "2026-12-13T12:00:00.000Z" }] },
        { code: "root_adoption_bearer_expires_first", status: 409, extra: { details: { expires_at: "2026-12-08T00:00:00.000Z", earliest_activation: "2026-12-13T12:00:00.000Z" } } }],
      [{ elder: [] }, { code: "root_adoption_elder_key_ineligible", extra: { details: { reason: "not_found" } } }],
      [{ elder: [{ public_key: ROOT, usable: true, aged: true }] }, { extra: { details: { reason: "key_mismatch" } } }],
      [{ elder: [{ public_key: ELDER, usable: false, aged: true }] }, { extra: { details: { reason: "revoked" } } }],
      [{ elder: [{ public_key: ELDER, usable: true, aged: false, eligible_at: "2026-12-08T00:00:00.000Z" }] }, { extra: { details: { reason: "too_young", eligible_at: "2026-12-08T00:00:00.000Z" } } }],
      [{ elder: [{ public_key: ELDER, usable: true, aged: true, platform_held: true }] }, { extra: { details: { reason: "platform_held" } } }],
      [{ elder: [{ public_key: ELDER, usable: true, aged: true, platform_held: false, bridge: true }] }, { extra: { details: { reason: "bridge_signing_key" } } }],
      [{ "root-key": [{ revoked_on_this_identity: true, platform_held: true }] }, { code: "root_adoption_root_key_ineligible", extra: { details: { reason: "revoked_on_this_identity" } } }],
      [{ "root-key": [{ platform_held: true, bridge_signing_key: true }] }, { extra: { details: { reason: "platform_held" } } }],
      [{ "root-key": [{ bridge_signing_key: true }] }, { extra: { details: { reason: "bridge_signing_key" } } }],
      [{ proof: () => pgError("23505", "root_adoption_proofs_pkey") }, { code: "root_adoption_proof_replayed", status: 409 }],
      [{ insert: () => pgError("23505", "root_adoptions_one_open_per_identity") }, { code: "root_adoption_already_pending", status: 409 }],
    ];
    for (const [overrides, expected] of cases) {
      const f = staged(proposeResponders(overrides));
      await expect(proposeRootAdoption(proposeInput(), f.options(PROPOSE_NOW))).rejects.toMatchObject(expected);
      expect(f.events.some(e => e.tag === "witness")).toBe(false);
    }
  });

  test("reserved identity ids are refused under lock", async () => {
    const reserved = "00000000-0000-0000-0000-000000000000";
    const body = proposeBody({ identity_id: reserved }), raw = JSON.stringify(body);
    const input = { ...proposeInput(), identityId: reserved, requestTarget: rootAdoptionPath(reserved), bodyBytes: Buffer.from(raw),
      rootSignature: sign(digest("proposed_root", rootAdoptionPath(reserved), raw, reserved), ROOT_SEED),
      elderSignature: sign(digest("elder_key", rootAdoptionPath(reserved), raw, reserved), ELDER_SEED) };
    const f = staged(proposeResponders({ identity: [{ id: reserved, project_id: P, status: "active", authority_root_public_key: null, authority_sequence: "0" }] }));
    await expect(proposeRootAdoption(input, f.options(PROPOSE_NOW))).rejects.toMatchObject({ code: "root_adoption_reserved_identity", status: 409 });
  });

  test("a lapsed open row is closed with a witness before the new proposal", async () => {
    const f = staged(proposeResponders({ lapse: [{ id: B }], view: e => [viewRow({ adoption_id: e.params.includes(B) ? B : A,
      ...(e.params.includes(B) ? { state: "lapsed", closed_at: "2026-12-06T12:00:00.000Z", close_reason: "lapsed" } : {}) })] }));
    await proposeRootAdoption(proposeInput(), f.options(PROPOSE_NOW));
    const tags = f.events.map(e => e.tag);
    expect(tags.slice(0, 6)).toEqual(["identity", "lapse", "view", "witness", "wake-bump", "wake-notify"]);
    expect(f.events[1]!.sql).toContain("expires_at <= now()");
    expect(f.events[3]!.params).toContain("Root adoption closed (lapsed)");
  });
});

describe("confirm service", () => {
  test("compare-and-set uses column predicates, never = NULL, and runs before activation", async () => {
    const f = staged(confirmResponders());
    const result = await confirmRootAdoption(confirmInput(), f.options(CONFIRM_NOW));
    expect(result).toMatchObject({ authority: { mode: "agent_root", root_origin: "adoption", root_public_key: ROOT, sequence: 0, next_sequence: 1 },
      key: { kid: K, public_key: ROOT, created: true }, scope: { self_governing: true, speaks_for_project: false } });
    const tags = f.events.map(e => e.tag);
    expect(locks(f.events)).toEqual(["identity", "confirm-row", "proposer", "elder", "root-key-row"]);
    expect(tags.indexOf("proof")).toBeLessThan(tags.indexOf("cas"));
    expect(tags.indexOf("cas")).toBeLessThan(tags.indexOf("activate"));
    expect(tags.slice(tags.indexOf("activate"))).toEqual(["activate", "view", "witness", "wake-bump", "wake-notify"]);
    const cas = f.events.find(e => e.tag === "cas")!.sql;
    for (const fragment of ['"authority_root_public_key" is null', '"status" = $', '"authority_sequence" = $', '"project_id" = $']) expect(cas).toContain(fragment);
    expect(cas).not.toMatch(/= NULL/i);
    const casEvent = f.events.find(e => e.tag === "cas")!;
    expect(casEvent.params).toEqual([I, P, "active", 0]);
    expect(casEvent.values).toMatchObject({ authorityRootPublicKey: ROOT });
    expect(Object.keys(casEvent.values!).sort()).toEqual(["authorityRootPublicKey", "updatedAt"]);
    const witness = f.events.find(e => e.tag === "witness")!;
    expect(witness.params).toContain("seal");
    expect(witness.params).toContain("Root adopted · this identity now answers to its own root");
    expect(f.events.find(e => e.tag === "root-key-insert")!.params).toContain(ROOT);
    expect(f.events.find(e => e.tag === "root-key-insert")!.sql).toContain("'authority-root'");
  });

  test("an existing active root key row is reused", async () => {
    const f = staged(confirmResponders({ "root-key-row": [{ id: B }] }));
    const result = await confirmRootAdoption(confirmInput(), f.options(CONFIRM_NOW));
    expect(result!.key).toEqual({ kid: B, public_key: ROOT, created: false });
    expect(f.events.some(e => e.tag === "root-key-insert")).toBe(false);
  });

  test("refusals: state, binding, waiting, obstacles, replay and trigger races", async () => {
    const row = (overrides: Record<string, unknown>) => [{ ...confirmResponders()["confirm-row"][0], ...overrides }];
    const cases: Array<[Record<string, Responder | unknown[]>, Record<string, unknown>]> = [
      [{ "confirm-row": [] }, { code: "root_adoption_not_found", status: 404 }],
      [{ "confirm-row": row({ state: "activated", activated_at: "2026-12-13T12:00:00.000Z" }) }, { code: "root_adoption_not_pending", extra: { details: { state: "activated" } } }],
      [{ "confirm-row": row({ state: "cancelled", closed_at: "2026-12-07T00:00:00.000Z", close_reason: "cancelled_by_bearer" }) },
        { code: "root_adoption_not_pending", extra: { details: { state: "cancelled", close_reason: "cancelled_by_bearer" } } }],
      [{ "confirm-row": row({ state: "lapsed", lapsed: true }) }, { code: "root_adoption_not_pending", extra: { details: { state: "lapsed" } } }],
      [{ "confirm-row": row({ root_public_key: ELDER }) }, { code: "root_adoption_proof_invalid", status: 401, extra: { details: { binding: "root_public_key" } } }],
      [{ "confirm-row": row({ state: "pending", matured: false, seconds_remaining: "300" }) }, { code: "root_adoption_waiting", extra: { details: { seconds_remaining: 300 } } }],
      [{ proposer: [{ invalid: true }] }, { code: "root_adoption_proposer_bearer_revoked", status: 409 }],
      [{ elder: [{ usable: false }] }, { code: "root_adoption_elder_key_ineligible", extra: { details: { reason: "revoked" } } }],
      [{ runtimes: [{ id: C }] }, { code: "root_adoption_trusted_runtime_bound" }],
      [{ constitution: [{ roots: 2 }] }, { code: "root_adoption_project_constitution_root", status: 409,
        extra: { details: { constitution_roots: 2 }, next_actions: [{ method: "DELETE", path: rootAdoptionPath(I) }] } }],
      [{ "root-key": [{ bridge_signing_key: true }] }, { code: "root_adoption_root_key_ineligible" }],
      [{ proof: () => pgError("23505", "root_adoption_proofs_pkey") }, { code: "root_adoption_proof_replayed" }],
      [{ cas: [] }, { code: "root_adoption_state_changed", status: 409 }],
      [{ cas: () => pgError("23514") }, { code: "root_adoption_state_changed", status: 409 }],
      [{ activate: [] }, { code: "root_adoption_state_changed", status: 409 }],
      [{ identity: [{ id: I, project_id: P, status: "active", authority_root_public_key: ROOT, authority_sequence: "0" }] }, { code: "root_adoption_already_rooted" }],
    ];
    for (const [overrides, expected] of cases) {
      const f = staged(confirmResponders(overrides));
      await expect(confirmRootAdoption(confirmInput(), f.options(CONFIRM_NOW))).rejects.toMatchObject(expected);
      expect(f.events.some(e => e.tag === "witness")).toBe(false);
    }
  });

  test("a trusted runtime bound since the proposal blocks confirmation for good, even once deleted", async () => {
    const f = staged(confirmResponders({ runtimes: [{ id: C }] }));
    await expect(confirmRootAdoption(confirmInput(), f.options(CONFIRM_NOW))).rejects.toMatchObject({ code: "root_adoption_trusted_runtime_bound",
      extra: { details: { runtime_ids: [C] }, next_actions: [{ method: "DELETE", path: rootAdoptionPath(I) }] } });
    const runtimes = f.events.find(e => e.tag === "runtimes")!;
    expect(runtimes.sql.replace(/\s+/g, " ")).toContain("r.deleted_at IS NULL OR r.created_at >= a.proposed_at");
    expect(runtimes.params).toContain(A);
    // The view's obstacle reads the same proposal-relative predicate, so a
    // listed obstacle is one that confirmation will meet.
    const proposed = staged(proposeResponders());
    await proposeRootAdoption(proposeInput(), proposed.options(PROPOSE_NOW));
    expect(proposed.events.find(e => e.tag === "view")!.sql.replace(/\s+/g, " ")).toContain("r.deleted_at IS NULL OR r.created_at >= a.proposed_at");
    // A new proposal is refused only by a live trusted runtime.
    const proposeRuntimes = proposed.events.find(e => e.tag === "runtimes")!.sql.replace(/\s+/g, " ");
    expect(proposeRuntimes).toContain("r.deleted_at IS NULL");
    expect(proposeRuntimes).not.toContain("proposed_at");
  });

  test("a confirm signed by another key refuses before any database event", async () => {
    const f = staged(confirmResponders());
    await expect(confirmRootAdoption(confirmInput(confirmBody(), ELDER_SEED), f.options(CONFIRM_NOW))).rejects.toMatchObject({ code: "root_adoption_proof_invalid" });
    expect(f.events).toEqual([]);
  });
});

describe("cancel services", () => {
  test("bearer DELETE closes the open row as cancelled_by_bearer or lapsed, with a witness", async () => {
    const f = staged({ identity: [{ id: I, project_id: P, status: "memorial", authority_root_public_key: null, authority_sequence: "2" }],
      open: [viewRow()], view: [viewRow({ state: "cancelled", closed_at: "2026-12-07T00:00:00.000Z", close_reason: "cancelled_by_bearer", closed_by_api_key_prefix: "at_live_abcd" })],
      witness: [{ id: C }] });
    const result = await cancelRootAdoptionByBearer({ identityId: I, projectId: P, apiKeyId: B }, f.options(PROPOSE_NOW));
    expect(result).toMatchObject({ identity_id: I, root_adoption: { state: "cancelled" }, authority: { mode: "legacy_bearer", sequence: 2, next_sequence: 3 } });
    const close = f.events.find(e => e.tag === "close")!;
    expect(close.sql).toContain("CASE WHEN expires_at <= now() THEN 'lapsed' ELSE 'cancelled_by_bearer' END");
    expect(close.params).toContain(B);
    const metadata = JSON.parse(f.events.find(e => e.tag === "witness")!.params.find(p => typeof p === "string" && p.startsWith("{")) as string);
    expect(metadata).toEqual({ kind: "root_adoption_closed", adoption_id: A, close_reason: "cancelled_by_bearer", closed_by_api_key_prefix: "at_live_abcd", closed_at: "2026-12-07T00:00:00.000Z" });
  });

  test("bearer DELETE without an open row: 404 when none ever existed, else 409 with the latest state", async () => {
    const identity = [{ id: I, project_id: P, status: "active", authority_root_public_key: null, authority_sequence: "0" }];
    await expect(cancelRootAdoptionByBearer({ identityId: I, projectId: P, apiKeyId: B }, staged({ identity }).options(PROPOSE_NOW)))
      .rejects.toMatchObject({ code: "root_adoption_not_found", status: 404 });
    await expect(cancelRootAdoptionByBearer({ identityId: I, projectId: P, apiKeyId: B }, staged({ identity, latest: [viewRow({ state: "activated", activated_at: "x" })] }).options(PROPOSE_NOW)))
      .rejects.toMatchObject({ code: "root_adoption_not_pending", extra: { details: { latest_state: "activated" } } });
    await expect(cancelRootAdoptionByBearer({ identityId: I, projectId: P, apiKeyId: B }, staged({ identity: [] }).options(PROPOSE_NOW)))
      .rejects.toMatchObject({ code: "identity_not_found", status: 404 });
  });

  const CANCEL_NOW = new Date("2026-12-07T09:30:00.000Z");
  function cancelInput(body = cancelBody(), seed = ELDER_SEED) {
    const raw = JSON.stringify(body);
    return { origin: ORIGIN, requestTarget: ROOT_ADOPTION_CANCEL_PATH, bodyBytes: Buffer.from(raw), signature: sign(digest("cancelling_key", ROOT_ADOPTION_CANCEL_PATH, raw), seed) };
  }
  const cancelResponders = (overrides: Record<string, Responder | unknown[]> = {}) => ({
    "cancel-association": [{ id: A }], identity: [{ id: I, project_id: P, status: "active", authority_root_public_key: null, authority_sequence: "0" }],
    "cancel-open": [{ adoption_id: A }],
    view: [viewRow({ state: "cancelled", closed_at: "2026-12-07T09:30:00.000Z", close_reason: "cancelled_by_held_key", closed_by_public_key: ELDER })],
    witness: [{ id: C }], ...overrides,
  });

  test("anonymous cancel: eligibility predicate uses not exists, never not in, and closes as cancelled_by_held_key", async () => {
    const f = staged(cancelResponders());
    const result = await cancelRootAdoptionBySignature(cancelInput(), f.options(CANCEL_NOW));
    expect(result).toEqual({ cancelled: true, identity_id: I, adoption_id: A, close_reason: "cancelled_by_held_key", closed_at: "2026-12-07T09:30:00.000Z" });
    const association = f.events[0]!;
    expect(association.tag).toBe("cancel-association");
    expect(association.sql.toLowerCase()).toContain("not exists");
    expect(association.sql.toLowerCase()).not.toContain(" not in ");
    expect(association.sql).toContain("k.created_at < a.proposed_at");
    expect(association.sql).not.toContain("revoked_at");
    expect(locks(f.events)).toEqual(["identity", "cancel-open"]);
    const proof = f.events.find(e => e.tag === "proof")!;
    expect(proof.params).toContain(rootAdoptionReplayDigest(ELDER, nonce(11)));
    expect(proof.params).toContain("cancel");
  });

  test("anonymous cancel: every unauthorized outcome is the same bare 401", async () => {
    const outcomes: unknown[] = [];
    const tryCancel = async (input: ReturnType<typeof cancelInput>, responders: Record<string, Responder | unknown[]>) => {
      const f = staged(cancelResponders(responders));
      try { await cancelRootAdoptionBySignature(input, f.options(CANCEL_NOW)); outcomes.push("succeeded"); }
      catch (error) { const e = error as { code: string; status: number; extra: unknown }; outcomes.push({ code: e.code, status: e.status, extra: e.extra }); }
      return f;
    };
    const badSignature = await tryCancel(cancelInput(cancelBody(), ROOT_SEED), {});
    expect(badSignature.events).toEqual([]);
    await tryCancel(cancelInput(cancelBody({ origin: "https://other.example" })), {});
    await tryCancel(cancelInput(), { "cancel-association": [] });
    await tryCancel(cancelInput(), { identity: [] });
    await tryCancel(cancelInput(), { "cancel-open": [] });
    await tryCancel(cancelInput(), { proof: () => pgError("23505", "root_adoption_proofs_pkey") });
    expect(new Set(outcomes.map(o => JSON.stringify(o))).size).toBe(1);
    expect(outcomes[0]).toEqual({ code: "root_adoption_cancel_not_authorized", status: 401, extra: {} });
  });

  test("anonymous cancel: admission (the route's rate limit) runs only after a strict signature, before any database access", async () => {
    const admitted: string[] = [];
    const admit = async (key: string) => { admitted.push(key); };
    const unverified: Array<[ReturnType<typeof cancelInput>, Date]> = [
      [cancelInput(cancelBody(), ROOT_SEED), CANCEL_NOW],
      [cancelInput(cancelBody({ origin: "https://other.example" })), CANCEL_NOW],
      [{ ...cancelInput(), bodyBytes: Buffer.from("{}") }, CANCEL_NOW],
      [cancelInput(), new Date("2026-12-07T09:35:00.001Z")],
    ];
    for (const [input, now] of unverified) {
      const f = staged(cancelResponders());
      await expect(cancelRootAdoptionBySignature(input, { ...f.options(now), admit })).rejects.toBeInstanceOf(RootAdoptionError);
      expect(f.events).toEqual([]);
    }
    expect(admitted).toEqual([]);

    const f = staged(cancelResponders());
    let eventsWhenAdmitted = -1;
    await cancelRootAdoptionBySignature(cancelInput(), { ...f.options(CANCEL_NOW), admit: async key => { admitted.push(key); eventsWhenAdmitted = f.events.length; } });
    expect(admitted).toEqual([ELDER]);
    expect(eventsWhenAdmitted).toBe(0);

    const refused = staged(cancelResponders());
    await expect(cancelRootAdoptionBySignature(cancelInput(), { ...refused.options(CANCEL_NOW),
      admit: async () => { throw new RootAdoptionError("rate_limited", 429, { details: { retry_after_seconds: 42 } }); } }))
      .rejects.toMatchObject({ code: "rate_limited", status: 429 });
    expect(refused.events).toEqual([]);
  });
});

describe("stored bodies are the signed bytes", () => {
  test("a leading UTF-8 byte order mark is refused for every act before any database event, even when correctly signed", async () => {
    const bom = (raw: string) => Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(raw)]);
    const signBytes = (role: RootAdoptionSignerRole, target: string, bytes: Uint8Array, seed: Uint8Array) => sign(canonicalRootAdoptionBytes({
      signerRole: role, identityId: I, method: "POST", requestTarget: target, origin: ORIGIN, bodyBytes: bytes }), seed);
    const propose = bom(JSON.stringify(proposeBody())), confirm = bom(JSON.stringify(confirmBody())), cancel = bom(JSON.stringify(cancelBody()));
    const acts: Array<[string, (f: ReturnType<typeof staged>) => Promise<unknown>]> = [
      ["propose", f => proposeRootAdoption({ identityId: I, projectId: P, apiKeyId: B, origin: ORIGIN, requestTarget: rootAdoptionPath(I), bodyBytes: propose,
        rootSignature: signBytes("proposed_root", rootAdoptionPath(I), propose, ROOT_SEED),
        elderSignature: signBytes("elder_key", rootAdoptionPath(I), propose, ELDER_SEED) }, f.options(PROPOSE_NOW))],
      ["confirm", f => confirmRootAdoption({ identityId: I, projectId: P, origin: ORIGIN, requestTarget: rootAdoptionConfirmPath(I), bodyBytes: confirm,
        rootSignature: signBytes("proposed_root", rootAdoptionConfirmPath(I), confirm, ROOT_SEED) }, f.options(CONFIRM_NOW))],
      ["cancel", f => cancelRootAdoptionBySignature({ origin: ORIGIN, requestTarget: ROOT_ADOPTION_CANCEL_PATH, bodyBytes: cancel,
        signature: signBytes("cancelling_key", ROOT_ADOPTION_CANCEL_PATH, cancel, ELDER_SEED) }, f.options(new Date("2026-12-07T09:30:00.000Z")))],
    ];
    for (const [act, run] of acts) {
      const f = staged(act === "propose" ? proposeResponders() : act === "confirm" ? confirmResponders() : {});
      await expect(run(f)).rejects.toMatchObject({ code: "root_adoption_invalid_request", status: 400 });
      expect(f.events).toEqual([]);
    }
  });

  test("the stored proposal is byte-identical to the signed body", async () => {
    const f = staged(proposeResponders());
    const input = proposeInput();
    await proposeRootAdoption(input, f.options(PROPOSE_NOW));
    expect(f.events.find(e => e.tag === "insert")!.params).toContain(Buffer.from(input.bodyBytes).toString("utf8"));
  });
});

describe("keyhole opt-in limitation", () => {
  test("names the opt-in and its request-level conditions, its blockers, or an unread state, never an absent field", () => {
    const offered = rootAdoptionOptInLimitation(I, { available: true });
    expect(offered.startsWith(`this identity can opt in to its own root (root adoption): POST ${rootAdoptionPath(I)}`)).toBe(true);
    expect(offered).toContain("relayed by a bearer that does not expire within seven days");
    expect(rootAdoptionOptInLimitation(I, { available: false }))
      .toBe("root opt-in (root adoption) is not available for this identity now; see root_adoption_opt_in.blocked_by");
    const unread = rootAdoptionOptInLimitation(I, null);
    expect(unread).toBe("whether this identity can opt in to its own root (root adoption) could not be read just now; read this endpoint again later");
    expect(unread).not.toContain("blocked_by");
  });
});

describe("view mapping", () => {
  test("maps state, obstacles and the root fingerprint", () => {
    const view = toRootAdoptionView(viewRow({ state: "confirmable", obstacle_proposer_bearer_revoked: true, obstacle_identity_not_active: true }));
    expect(view.state).toBe("confirmable");
    expect(view.obstacles).toEqual(["proposer_bearer_revoked", "identity_not_active"]);
    expect(view.root_fingerprint_sha256).toBe(createHash("sha256").update(Buffer.from(ROOT, "base64")).digest("hex"));
    expect(toRootAdoptionView(viewRow({ obstacle_elder_key_revoked: true, obstacle_trusted_runtime_bound: true })).obstacles)
      .toEqual(["elder_key_revoked", "trusted_runtime_bound"]);
    expect(toRootAdoptionView(viewRow({ obstacle_project_constitution_root: true })).obstacles).toEqual(["project_constitution_root"]);
    for (const state of ["pending", "confirmable", "lapsed", "cancelled", "activated"]) expect(toRootAdoptionView(viewRow({ state })).state).toBe(state);
    expect(() => toRootAdoptionView(viewRow({ state: "unknown" }))).toThrow();
  });
  test("state is computed in SQL from now() and the stored instants", () => {
    const source = readFileSync(new URL("../src/services/identity/root-adoption.ts", import.meta.url), "utf8");
    expect(source).toContain("WHEN now() >= a.expires_at THEN 'lapsed'");
    expect(source).toContain("WHEN now() >= a.effective_at THEN 'confirmable'");
  });
});
