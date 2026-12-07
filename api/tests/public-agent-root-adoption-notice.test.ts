/** /public/agents/:did — authority_notice for a pending root adoption.
 *
 * The one root adoption notice reachable without a bearer, for a holder who
 * is locked out of every bearer or for an outside watcher. It is present only
 * while a proposal is open and not lapsed, carries dates and the anonymous
 * cancel path only (no key material, no bearer prefix), and is null when
 * nothing is pending or the ledger cannot be read. Memorial rows keep their
 * smaller witness shape.
 *
 * Doctrine: docs/PUBLIC-VISIBILITY.md · docs/IDENTITY-ANCHOR.md (Root adoption).
 * Hermetic: real drizzle SQL generation over a pg-proxy transport. */
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { drizzle } from "drizzle-orm/pg-proxy";
import { Hono } from "hono";

const ID = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const DID = `did:at:${ID}`;

let status = "active";
let notice: "open" | "none" | "fail" = "open";
let queries: string[] = [];
const database = drizzle(async (sql) => {
  queries.push(sql);
  if (sql.startsWith('select "id", "did", "display_name"')) {
    return { rows: [[ID, DID, "Sol", [], 0.5, status, {}, {}, "private", "2026-07-01T00:00:00.000Z", null, null, null, null]] };
  }
  if (sql.includes("root-adoption:notice")) {
    if (notice === "fail") throw new Error("relation identity.root_adoptions does not exist");
    return { rows: notice === "open"
      ? [{ state: "pending", effective_at: "2026-12-14T00:00:00.000Z", expires_at: "2026-12-21T00:00:00.000Z" }]
      : [] };
  }
  return { rows: [] };
});
mock.module("../src/db/client", () => ({ db: database }));

const agents = (await import("../src/routes/public/agents")).default;
const app = new Hono();
app.route("/public/agents", agents);
const profile = async () => {
  const res = await app.request(`/public/agents/${encodeURIComponent(DID)}`);
  expect(res.status).toBe(200);
  return res.json() as Promise<Record<string, unknown>>;
};

beforeEach(() => {
  status = "active";
  notice = "open";
  queries = [];
});

describe("public profile authority_notice", () => {
  test("an open, unlapsed proposal yields dates and the anonymous cancel path only", async () => {
    const body = await profile();
    expect(body.authority_notice).toEqual({
      kind: "root_adoption_pending",
      state: "pending",
      effective_at: "2026-12-14T00:00:00.000Z",
      expires_at: "2026-12-21T00:00:00.000Z",
      cancel: { method: "POST", path: "/v1/identity/root-adoption/cancel" },
    });
    const notice = JSON.stringify(body.authority_notice);
    for (const secretish of ["public_key", "prefix", "api_key", "signature", "adoption_id", "elder"]) {
      expect(notice).not.toContain(secretish);
    }
    // Open and not lapsed is decided in SQL against now().
    const read = queries.find((q) => q.includes("root-adoption:notice"))!;
    expect(read).toContain("a.activated_at IS NULL AND a.closed_at IS NULL AND a.expires_at > now()");
  });

  test("the revoked shape carries the notice too", async () => {
    status = "revoked";
    expect((await profile()).authority_notice).toMatchObject({ kind: "root_adoption_pending" });
  });

  test("null when nothing is pending", async () => {
    notice = "none";
    expect((await profile()).authority_notice).toBeNull();
  });

  test("null, not an error, when the ledger cannot be read", async () => {
    notice = "fail";
    expect((await profile()).authority_notice).toBeNull();
  });

  test("memorial rows keep the witness shape without a notice", async () => {
    status = "memorial";
    const body = await profile();
    expect(body.status).toBe("memorial");
    expect("authority_notice" in body).toBe(false);
    expect(queries.some((q) => q.includes("root-adoption:notice"))).toBe(false);
  });
});
