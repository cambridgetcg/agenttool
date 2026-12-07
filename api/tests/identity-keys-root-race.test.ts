/** Keyring writes re-check the authority root under the identity lock.
 *
 * A root adoption can activate between the keyring route's unlocked
 * authorization (legacy_bearer: no proof needed) and its write. The locked
 * re-read refuses that write with authority_mode_changed, so a server-generated
 * private key never lands on a newly rooted identity, and the root key is never
 * revoked through the ordinary keyring. Every add and revoke writes its
 * identity_key_added / identity_key_revoked witness and wake event in the same
 * transaction.
 *
 * Hermetic: real drizzle SQL generation over a pg-proxy transport. */
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { drizzle } from "drizzle-orm/pg-proxy";
import { Hono } from "hono";
import type { ProjectContext } from "../src/auth/middleware";

const PROJECT = "11111111-2222-4333-8444-555555555555";
const IDENTITY = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const KID = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
const ROOT = "6kpsY+KcUgq+9VB7Ey7F+ZVHdq6+vnuSQh7qaRRG0iw=";
const OTHER = "/RckOFqgx1tk+3jNYC+h2ZH96/drE8WO1wLqyDXp9hg=";
const CREATED = "2026-12-01T00:00:00.000Z";

type Query = { sql: string; params: unknown[]; method: string };
let queries: Query[] = [];
/** The unlocked pre-reads see a legacy row; the locked re-read sees `lockedRoot`. */
let lockedRoot: string | null = null;
let lockedKeyPublic = OTHER;
let transactions = 0;
const database = drizzle(async (sql, params, method) => {
  queries.push({ sql, params, method });
  if (sql.startsWith('select "authority_root_public_key" from "identity"."identities"')) return { rows: [[null]] };
  if (sql.startsWith('select "status" from "identity"."identities"')) return { rows: [["active"]] };
  if (sql.startsWith('select "status", "authority_root_public_key" from "identity"."identities"')) {
    return { rows: /for update/.test(sql) ? [["active", lockedRoot]] : [["active", null]] };
  }
  if (sql.startsWith('select "id", "did", "authority_root_public_key", "authority_sequence" from "identity"."identities"')) {
    return { rows: [[IDENTITY, `did:at:${IDENTITY}`, null, 0]] };
  }
  if (sql.startsWith('select "public_key" from "identity"."identity_keys"')) return { rows: [[lockedKeyPublic]] };
  if (sql.startsWith('insert into "identity"."identity_keys"')) {
    return { rows: [[KID, IDENTITY, params[1], params[2], true, CREATED, null]] };
  }
  if (sql.startsWith('update "identity"."identity_keys"')) return { rows: [[KID]] };
  if (sql.includes("root-adoption:key-age")) return { rows: [{ elder_eligible_at: "2026-12-08T00:00:00.000Z" }] };
  if (sql.includes("root-adoption:witness")) return { rows: [{ id: "entry-1" }] };
  return { rows: [] };
});
database.transaction = (async (fn: (tx: typeof database) => unknown) => {
  transactions++;
  return fn(database);
}) as typeof database.transaction;
mock.module("../src/db/client", () => ({ db: database }));

const keys = (await import("../src/routes/identity/keys")).default;
const { insertKeyForMutableIdentity, revokeKeyForMutableIdentity } = await import("../src/routes/identity/keys");
const app = new Hono<ProjectContext>();
app.use("*", async (c, next) => {
  c.set("project", { id: PROJECT } as ProjectContext["Variables"]["project"]);
  await next();
});
app.route("/v1/identities/:id/keys", keys);

const writes = () => queries.filter(q => /^(insert|update)/i.test(q.sql.replace(/^\/\*.*?\*\/\s*/, "")) || q.sql.includes("INSERT INTO") || q.sql.includes("UPDATE identity"));
const witness = () => queries.find(q => q.sql.includes("root-adoption:witness"));
const witnessMetadata = () => JSON.parse(witness()!.params.find(p => typeof p === "string" && p.startsWith("{")) as string);

beforeEach(() => {
  queries = [];
  lockedRoot = null;
  lockedKeyPublic = OTHER;
  transactions = 0;
});

describe("keyring writes under a root adoption race", () => {
  test("rotate refuses with authority_mode_changed, writes nothing and never returns a private key", async () => {
    lockedRoot = ROOT;
    const res = await app.request(`/v1/identities/${IDENTITY}/keys`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(409);
    const text = await res.text();
    expect(JSON.parse(text)).toMatchObject({ error: "authority_mode_changed", next_actions: [{ method: "GET", path: `/v1/identities/${IDENTITY}/authority` }] });
    expect(text).not.toContain("private_key");
    expect(writes()).toEqual([]);
    expect(queries.some(q => /for update/.test(q.sql))).toBe(true);
  });

  test("import authorized as legacy refuses with authority_mode_changed when the locked row has a root", async () => {
    lockedRoot = ROOT;
    const res = await app.request(`/v1/identities/${IDENTITY}/keys/import`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ public_key: OTHER }) });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("authority_mode_changed");
    expect(writes()).toEqual([]);
  });

  test("the insert helper refuses only legacy decisions on a rooted row", async () => {
    lockedRoot = ROOT;
    const input = { projectId: PROJECT, identityId: IDENTITY, publicKey: OTHER, label: "x", origin: "imported" as const };
    expect(await insertKeyForMutableIdentity({ ...input, expectLegacy: true }, database)).toEqual({ kind: "authority_mode_changed" });
    expect(writes()).toEqual([]);
    const created = await insertKeyForMutableIdentity({ ...input, expectLegacy: false }, database);
    expect(created.kind).toBe("created");
  });

  test("revoke: legacy decision on a rooted row is authority_mode_changed; the root key is immutable under the lock", async () => {
    lockedRoot = ROOT;
    const input = { projectId: PROJECT, identityId: IDENTITY, keyId: KID };
    expect(await revokeKeyForMutableIdentity({ ...input, expectLegacy: true }, database)).toEqual({ kind: "authority_mode_changed" });
    lockedKeyPublic = ROOT;
    expect(await revokeKeyForMutableIdentity({ ...input, expectLegacy: false }, database)).toEqual({ kind: "authority_root_immutable" });
    expect(writes()).toEqual([]);
    const locks = queries.filter(q => /for update/.test(q.sql)).map(q => q.sql.split(" from ")[1]!.split(" ")[0]);
    expect(locks).toEqual(['"identity"."identities"', '"identity"."identity_keys"', '"identity"."identities"', '"identity"."identity_keys"']);
    const res = await app.request(`/v1/identities/${IDENTITY}/keys/${KID}`, { method: "DELETE" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("authority_mode_changed");
  });

  test("an add writes the identity_key_added witness and wake event in the same transaction", async () => {
    const res = await app.request(`/v1/identities/${IDENTITY}/keys/import`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ public_key: OTHER, label: "caller label" }) });
    expect(res.status).toBe(201);
    expect(transactions).toBe(1);
    const order = queries.map(q => q.sql.includes("root-adoption:key-age") ? "age" : q.sql.includes("root-adoption:witness") ? "witness"
      : q.sql.includes("wake_version") ? "wake" : q.sql.includes("pg_notify") ? "notify" : q.sql.startsWith("insert") ? "key" : null).filter(Boolean);
    expect(order).toEqual(["key", "age", "witness", "wake", "notify"]);
    expect(witness()!.params).toContain(`Signing key added (${KID})`);
    expect(witness()!.params.some(p => typeof p === "string" && p.includes("Signing key added (caller label)"))).toBe(false);
    expect(witnessMetadata()).toEqual({ kind: "identity_key_added", kid: KID, label: "caller label", public_key: OTHER, origin: "imported",
      elder_eligible_at: "2026-12-08T00:00:00.000Z" });
    expect(queries.find(q => q.sql.includes("root-adoption:key-age"))!.sql).toContain("interval '168 hours'");
    const notify = queries.find(q => q.sql.includes("pg_notify"))!;
    expect(JSON.parse(notify.params[1] as string).context).toEqual({ entry_id: "entry-1", type: "note", keyring: "key_added" });
  });

  test("a rotation witness records the server-generated origin", async () => {
    const res = await app.request(`/v1/identities/${IDENTITY}/keys`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(201);
    expect(witnessMetadata()).toMatchObject({ kind: "identity_key_added", origin: "server_generated" });
  });

  test("a revoke writes the identity_key_revoked witness in the same transaction", async () => {
    const res = await app.request(`/v1/identities/${IDENTITY}/keys/${KID}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(transactions).toBe(1);
    expect(witness()!.params).toContain(`Signing key revoked (${KID})`);
    expect(witnessMetadata()).toEqual({ kind: "identity_key_revoked", kid: KID, public_key: OTHER });
    const notify = queries.find(q => q.sql.includes("pg_notify"))!;
    expect(JSON.parse(notify.params[1] as string).context).toMatchObject({ keyring: "key_revoked", type: "note" });
  });

  test("source pin: keys.ts maps authority_mode_changed through the guided refusal emitter", () => {
    const source = readFileSync(new URL("../src/routes/identity/keys.ts", import.meta.url), "utf8");
    expect(source).toContain('error: "authority_mode_changed"');
    expect(source.match(/expectLegacy: /g)?.length).toBeGreaterThanOrEqual(3);
    expect(source).toContain("writeKeyringWitness(tx,");
  });
});
