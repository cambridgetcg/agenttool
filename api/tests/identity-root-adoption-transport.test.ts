/** Root adoption transport: exact targets and bytes, bounded bodies, header
 * presence, private no-store on every response, guided envelopes, the uniform
 * anonymous cancel refusal, and the production wiring pins. Service behaviour
 * is in identity-root-adoption.test.ts and the Postgres integration test. */
import { describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import * as ed from "@noble/ed25519";
import { Hono } from "hono";
import type { ProjectContext } from "../src/auth/middleware";
import { apiCors } from "../src/middleware/api-cors";
import { earlyDataReplayProtection } from "../src/middleware/early-data";
import { idempotency } from "../src/middleware/idempotency";
import { createRootAdoptionCancelRouter } from "../src/routes/identity-root-adoption-cancel";
import { createRootAdoptionRouter, identityRootAdoptionCacheBoundary, isIdentityRootAdoptionPath } from "../src/routes/identity/root-adoption";
import {
  cancelNotAuthorized, canonicalRootAdoptionBytes, ROOT_ADOPTION_CANCEL_PATH, ROOT_ADOPTION_FORMAT, ROOT_ADOPTION_HEADERS, ROOT_ADOPTION_MAX_BYTES,
  RootAdoptionError, rootAdoptionConfirmPath, rootAdoptionPath,
} from "../src/services/identity/root-adoption";

const P = "11111111-1111-4111-8111-111111111111", K = "22222222-2222-4222-8222-222222222222", I = "3333abcd-3333-4333-8333-33333333cdef";
const ORIGIN = "https://api.agenttool.dev";
type Seen = Record<string, unknown>;
function fixture(overrides: { propose?: (input: Seen) => Promise<unknown>; cancel?: (input: Seen) => Promise<unknown> } = {}) {
  const seen: Seen[] = [];
  const app = new Hono<ProjectContext>();
  app.use("*", identityRootAdoptionCacheBoundary());
  app.use("*", earlyDataReplayProtection());
  app.use("*", apiCors());
  app.use("/v1/identities/*", async (c, next) => {
    if (c.req.header("Authorization") !== "Bearer at_admin") return c.body(null, 401);
    c.set("project", { id: P } as ProjectContext["Variables"]["project"]); c.set("apiKeyId", K);
    await next();
  });
  app.use("/v1/identities/*", idempotency({ bypass: c => isIdentityRootAdoptionPath(c.req.path) }));
  app.route("/v1/identities/:id/authority/root-adoption", createRootAdoptionRouter({
    origin: () => ORIGIN,
    propose: (async (input: Seen) => { seen.push({ act: "propose", ...input }); return overrides.propose ? overrides.propose(input) : { identity_id: input.identityId }; }) as never,
    confirm: (async (input: Seen) => { seen.push({ act: "confirm", ...input }); return { identity_id: input.identityId }; }) as never,
    cancel: (async (input: Seen) => { seen.push({ act: "cancel", ...input }); return { identity_id: input.identityId }; }) as never,
  }));
  app.route("/v1/identity/root-adoption", createRootAdoptionCancelRouter({
    origin: () => ORIGIN,
    rateLimit: async () => ({ allowed: true as const, remaining: 29, resetAt: new Date() }),
    cancelBySignature: (async (input: Seen) => { seen.push({ act: "anonymous", ...input }); return overrides.cancel ? overrides.cancel(input) : { cancelled: true }; }) as never,
  }));
  return { app, seen };
}
const signed = (extra: Record<string, string> = {}) => ({
  Authorization: "Bearer at_admin", "Content-Type": "application/json", "Idempotency-Key": "never-replayed",
  [ROOT_ADOPTION_HEADERS.root]: "root-proof", [ROOT_ADOPTION_HEADERS.elder]: "elder-proof", ...extra,
});
const PROPOSE = rootAdoptionPath(I);

describe("root adoption transport", () => {
  test("propose forwards exact bytes, the authenticated project, bearer, configured origin and exact target", async () => {
    const f = fixture(), raw = '{ "act": "propose", "note": "雨夜" }';
    const result = await f.app.request(`https://untrusted.example${PROPOSE}`, { method: "POST", headers: signed({ Host: "spoof.example" }), body: raw });
    expect(result.status).toBe(202);
    expect(result.headers.get("Cache-Control")).toBe("private, no-store");
    expect(result.headers.get("Idempotent-Replay")).toBeNull();
    expect(f.seen[0]).toMatchObject({ act: "propose", identityId: I, projectId: P, apiKeyId: K, origin: ORIGIN, requestTarget: PROPOSE,
      rootSignature: "root-proof", elderSignature: "elder-proof" });
    expect(Buffer.from(f.seen[0]!.bodyBytes as Uint8Array).toString()).toBe(raw);
    const confirm = await f.app.request(rootAdoptionConfirmPath(I), { method: "POST", headers: signed({ [ROOT_ADOPTION_HEADERS.elder]: "" }), body: "{}" });
    expect(confirm.status).toBe(200);
    expect(f.seen[1]).toMatchObject({ act: "confirm", requestTarget: rootAdoptionConfirmPath(I), rootSignature: "root-proof" });
  });

  test("refuses aliases, queries, uppercase ids, encodings and content types before the service", async () => {
    const f = fixture();
    for (const target of [PROPOSE + "?", PROPOSE + "?x=1", rootAdoptionPath(I.toUpperCase()), PROPOSE.replace("root-adoption", "root-%61doption")]) {
      const result = await f.app.request(target, { method: "POST", headers: signed(), body: "{}" });
      expect(result.status).toBe(400);
      expect((await result.json()).error).toBe("root_adoption_invalid_target");
    }
    const encoded = await f.app.request(PROPOSE, { method: "POST", headers: signed({ "Content-Encoding": "gzip" }), body: "{}" });
    expect(encoded.status).toBe(400); expect((await encoded.json()).error).toBe("root_adoption_content_encoding_not_supported");
    const typed = await f.app.request(PROPOSE, { method: "POST", headers: signed({ "Content-Type": "text/plain" }), body: "{}" });
    expect(typed.status).toBe(415); expect((await typed.json()).error).toBe("root_adoption_json_required");
    const empty = await f.app.request(PROPOSE, { method: "POST", headers: signed(), body: "" });
    expect(empty.status).toBe(400); expect((await empty.json()).error).toBe("root_adoption_invalid_request");
    expect(f.seen).toEqual([]);
  });

  test("bounds bytes by Content-Length and by stream", async () => {
    const f = fixture();
    for (const init of [
      { body: "x".repeat(ROOT_ADOPTION_MAX_BYTES + 1) },
      { body: "{}", headers: signed({ "Content-Length": String(ROOT_ADOPTION_MAX_BYTES + 1) }) },
      { body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(ROOT_ADOPTION_MAX_BYTES)); c.enqueue(new Uint8Array(1)); c.close(); } }) },
    ]) {
      const result = await f.app.request(PROPOSE, { method: "POST", headers: signed(), ...init });
      expect(result.status).toBe(413);
      expect((await result.json()).error).toBe("root_adoption_body_too_large");
    }
    expect(f.seen).toEqual([]);
  });

  test("missing signature headers give 428 with the missing header names", async () => {
    const f = fixture();
    const both = await f.app.request(PROPOSE, { method: "POST", headers: signed({ [ROOT_ADOPTION_HEADERS.root]: "", [ROOT_ADOPTION_HEADERS.elder]: "" }), body: "{}" });
    expect(both.status).toBe(428);
    const body = await both.json();
    expect(body.error).toBe("root_adoption_proof_required");
    expect(body.details.missing_headers).toEqual([ROOT_ADOPTION_HEADERS.root, ROOT_ADOPTION_HEADERS.elder]);
    const confirm = await f.app.request(rootAdoptionConfirmPath(I), { method: "POST", headers: signed({ [ROOT_ADOPTION_HEADERS.root]: "" }), body: "{}" });
    expect(confirm.status).toBe(428);
    expect((await confirm.json()).details.missing_headers).toEqual([ROOT_ADOPTION_HEADERS.root]);
    const cancel = await f.app.request(ROOT_ADOPTION_CANCEL_PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(cancel.status).toBe(428);
    expect((await cancel.json()).details.missing_headers).toEqual([ROOT_ADOPTION_HEADERS.cancel]);
    expect(f.seen).toEqual([]);
  });

  test("every response is private no-store, including auth failures, preflight and early data", async () => {
    const f = fixture();
    for (const [path, init] of [
      [PROPOSE, { method: "POST", headers: signed({ Authorization: "" }), body: "{}" }],
      [PROPOSE, { method: "POST", headers: signed({ "Early-Data": "1" }), body: "{}" }],
      [PROPOSE, { method: "OPTIONS", headers: { Origin: "https://admin.example", "Access-Control-Request-Method": "POST" } }],
      [ROOT_ADOPTION_CANCEL_PATH, { method: "OPTIONS", headers: { Origin: "https://admin.example", "Access-Control-Request-Method": "POST" } }],
      [ROOT_ADOPTION_CANCEL_PATH, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" }],
      [rootAdoptionConfirmPath(I) + "/", { method: "POST", headers: signed(), body: "{}" }],
    ] as const) {
      const result = await f.app.request(path, init as RequestInit);
      expect(result.headers.get("Cache-Control")).toBe("private, no-store");
      expect(result.headers.get("ETag")).toBeNull();
    }
  });

  test("bearer DELETE refuses a body, accepts an empty one, and carries guided envelopes", async () => {
    const f = fixture();
    const withBody = await f.app.request(PROPOSE, { method: "DELETE", headers: signed(), body: "{}" });
    expect(withBody.status).toBe(400);
    const refusal = await withBody.json();
    expect(refusal.error).toBe("delete_body_not_allowed");
    expect(refusal.docs).toContain("IDENTITY-ANCHOR.md#root-adoption");
    expect(Array.isArray(refusal.next_actions)).toBe(true);
    const ok = await f.app.request(PROPOSE, { method: "DELETE", headers: { Authorization: "Bearer at_admin" } });
    expect(ok.status).toBe(200);
    expect(f.seen.at(-1)).toMatchObject({ act: "cancel", identityId: I, projectId: P, apiKeyId: K });
  });

  test("service refusals keep their code, carry docs and next_actions, and unexpected failures are sanitized", async () => {
    const pending = fixture({ propose: async () => { throw new RootAdoptionError("root_adoption_already_pending", 409, { details: { adoption_id: K } }); } });
    const refused = await pending.app.request(PROPOSE, { method: "POST", headers: signed(), body: "{}" });
    expect(refused.status).toBe(409);
    const body = await refused.json();
    expect(body).toMatchObject({ error: "root_adoption_already_pending", details: { adoption_id: K } });
    expect(body.docs).toBe("https://docs.agenttool.dev/IDENTITY-ANCHOR.md#root-adoption");
    expect(body.next_actions.length).toBeGreaterThan(0);
    const broken = fixture({ propose: async () => { throw new Error("SECRET-SQL-PARAMETERS"); } });
    const unavailable = await broken.app.request(PROPOSE, { method: "POST", headers: signed(), body: "{}" });
    expect(unavailable.status).toBe(503);
    const text = await unavailable.text();
    expect(text).not.toContain("SECRET-SQL-PARAMETERS");
    expect(JSON.parse(text)).toMatchObject({ error: "root_adoption_unavailable" });
    expect(JSON.parse(text).hint).toContain("do not automatically retry");
  });

  test("anonymous cancel answers a byte-identical 401 for every unauthorized reason", async () => {
    const reasons = ["bad_signature", "unknown_identity", "no_open_proposal", "ineligible_key", "replay"];
    const bodies = new Set<string>();
    for (const reason of reasons) {
      const f = fixture({ cancel: async () => {
        // Even a service error carrying detail must leave the wire uniform.
        throw reason === "replay" ? cancelNotAuthorized() : new RootAdoptionError("root_adoption_cancel_not_authorized", 401, { details: { reason } });
      } });
      const result = await f.app.request(ROOT_ADOPTION_CANCEL_PATH, { method: "POST",
        headers: { "Content-Type": "application/json", [ROOT_ADOPTION_HEADERS.cancel]: "cancel-proof" }, body: "{}" });
      expect(result.status).toBe(401);
      expect(result.headers.get("Cache-Control")).toBe("private, no-store");
      bodies.add(await result.text());
    }
    expect(bodies.size).toBe(1);
    expect([...bodies][0]).not.toContain("reason");
  });

  test("anonymous cancel charges its rate limit only after a strict signature, keyed by the verified signing key", async () => {
    // A shared proxy edge address must not be a bucket a stranger can fill:
    // junk and foreign signatures from that address are never charged.
    const charged: string[] = [];
    const app = new Hono();
    app.use("*", identityRootAdoptionCacheBoundary());
    app.route("/v1/identity/root-adoption", createRootAdoptionCancelRouter({ origin: () => ORIGIN,
      rateLimit: async ({ key }) => { charged.push(key); return { allowed: false as const, resetAt: new Date(), retryAfterSec: 42 }; } }));
    const holderSeed = new Uint8Array(32).fill(9), strangerSeed = new Uint8Array(32).fill(13);
    const holderKey = Buffer.from(ed.getPublicKey(holderSeed)).toString("base64");
    const body = () => JSON.stringify({ format: ROOT_ADOPTION_FORMAT, act: "cancel", origin: ORIGIN, identity_id: I, signing_public_key: holderKey,
      nonce: randomBytes(32).toString("base64url"), timestamp: new Date().toISOString() });
    const signWith = (seed: Uint8Array, raw: string) => Buffer.from(ed.sign(canonicalRootAdoptionBytes({ signerRole: "cancelling_key", identityId: I,
      method: "POST", requestTarget: ROOT_ADOPTION_CANCEL_PATH, origin: ORIGIN, bodyBytes: Buffer.from(raw) }), seed)).toString("base64url");
    const send = (raw: string, signature: string) => app.request(ROOT_ADOPTION_CANCEL_PATH, { method: "POST", body: raw,
      headers: { "Content-Type": "application/json", "Fly-Client-IP": "198.51.100.1", [ROOT_ADOPTION_HEADERS.cancel]: signature } });
    for (let i = 0; i < 31; i++) {
      const junk = await send(i % 2 ? "{}" : body(), "junk");
      expect(junk.status).toBe(i % 2 ? 400 : 401);
    }
    const foreign = body();
    expect((await send(foreign, signWith(strangerSeed, foreign))).status).toBe(401);
    expect(charged).toEqual([]);

    const holder = body();
    const refused = await send(holder, signWith(holderSeed, holder));
    expect(refused.status).toBe(429);
    expect(refused.headers.get("Retry-After")).toBe("42");
    expect(refused.headers.get("Cache-Control")).toBe("private, no-store");
    expect((await refused.json()).error).toBe("rate_limited");
    const fingerprint = createHash("sha256").update(Buffer.from(holderKey, "base64")).digest("hex");
    expect(charged).toEqual([`root-adoption-cancel:key:${fingerprint}`]);
  });

  test("anonymous cancel forwards exact bytes and the configured origin", async () => {
    const f = fixture(), raw = '{"act":"cancel"}';
    const ok = await f.app.request(ROOT_ADOPTION_CANCEL_PATH, { method: "POST",
      headers: { "Content-Type": "application/json", [ROOT_ADOPTION_HEADERS.cancel]: "cancel-proof" }, body: raw });
    expect(ok.status).toBe(200);
    expect(f.seen[0]).toMatchObject({ act: "anonymous", origin: ORIGIN, requestTarget: ROOT_ADOPTION_CANCEL_PATH, signature: "cancel-proof" });
    expect(Buffer.from(f.seen[0]!.bodyBytes as Uint8Array).toString()).toBe(raw);
    for (const target of [ROOT_ADOPTION_CANCEL_PATH + "?x=1", ROOT_ADOPTION_CANCEL_PATH + "?"]) {
      expect((await f.app.request(target, { method: "POST", headers: { "Content-Type": "application/json", [ROOT_ADOPTION_HEADERS.cancel]: "p" }, body: "{}" })).status).toBe(400);
    }
  });

  test("isIdentityRootAdoptionPath matches propose, confirm, encoded aliases and trailing slashes only", () => {
    for (const path of [PROPOSE, rootAdoptionConfirmPath(I), PROPOSE + "/", rootAdoptionConfirmPath(I) + "//", PROPOSE.replace("root-adoption", "root-%61doption")]) {
      expect(isIdentityRootAdoptionPath(path)).toBe(true);
    }
    for (const path of [`/v1/identities/${I}/authority`, `${PROPOSE}/x`, `${PROPOSE}/confirm/x`, ROOT_ADOPTION_CANCEL_PATH, "/v1/identities/%E0%A4%A"]) {
      expect(isIdentityRootAdoptionPath(path)).toBe(false);
    }
  });

  test("production wiring: cache boundary before auth, idempotency bypass, unauthenticated cancel mount, route order", () => {
    const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
    const boundary = index.indexOf('app.use("*", identityRootAdoptionCacheBoundary())');
    expect(boundary).toBeGreaterThan(index.indexOf('app.use("*", identityEnrollmentCacheBoundary())'));
    expect(boundary).toBeLessThan(index.indexOf('app.use("*", apiCors())'));
    expect(boundary).toBeLessThan(index.indexOf('app.use("/v1/identities/*", authMiddleware)'));
    expect(index).toContain("isLocalContextGrantPath(c.req.path) || isIdentityEnrollmentPath(c.req.path) || isIdentityRootAdoptionPath(c.req.path)");
    expect(index).toContain('app.route("/v1/identity/root-adoption", identityRootAdoptionCancelRouter)');
    expect(index).not.toMatch(/app\.use\("\/v1\/identity\/root-adoption/);
    expect(index).not.toMatch(/app\.use\("\/v1\/identity\/\*"/);
    const domain = readFileSync(new URL("../src/routes/identity/index.ts", import.meta.url), "utf8");
    expect(domain.indexOf('app.route("/identities/:id/authority/root-adoption"')).toBeGreaterThan(-1);
    expect(domain.indexOf('app.route("/identities/:id/authority/root-adoption"')).toBeLessThan(domain.indexOf('app.route("/identities/:id/authority",'));
  });
});
