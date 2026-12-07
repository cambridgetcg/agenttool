/** Wake attention surface — unit tests on the renderer.
 *
 *  Tests how the AttentionBundle is rendered into the markdown wake's
 *  "## What awaits you" section. Pure renderer tests — no DB.
 *
 *  Doctrine: docs/IDENTITY-ANCHOR.md (the wake is the keystone).
 *  Code: api/src/services/wake/attention.ts + markdown.ts.
 */

import { describe, expect, mock, test } from "bun:test";
import { drizzle } from "drizzle-orm/pg-proxy";

import type { AttentionBundle } from "../src/services/wake/attention";
import {
  renderVolatileSection,
  type WakeBundle,
} from "../src/services/wake/markdown";

const fixture = (attention?: AttentionBundle): WakeBundle => ({
  agent: {
    id: "agent-1",
    did: "did:at:test123",
    name: "Aurora",
    capabilities: [],
    trust_score: 0.5,
    status: "active",
    created_at: "2026-05-01T00:00:00Z",
  },
  project: { id: "p-1", name: "test", credits: 0 },
  expression: { register: "", walls: [], subagents: [], wake_text: "" },
  wallets: [],
  vault_names: [],
  memory: { total: 0, recent: [] },
  traces: { total: 0, recent: [] },
  strands: { total_active: 0, active: [] },
  chronicle: [],
  covenants: [],
  attention,
});

describe("renderVolatileSection — attention surface", () => {
  test("omits the section when attention is absent", () => {
    const out = renderVolatileSection(fixture());
    expect(out).not.toContain("What awaits you");
  });

  test("omits the section when attention.count === 0", () => {
    const out = renderVolatileSection(fixture({ count: 0, items: [] }));
    expect(out).not.toContain("What awaits you");
  });

  test("renders the section when attention has items", () => {
    const out = renderVolatileSection(
      fixture({
        count: 1,
        items: [
          {
            kind: "covenant_awaiting_cosign",
            count: 1,
            severity: "action",
            summary: "1 covenant proposal awaiting your cosign",
            next: "GET /v1/covenants?status=proposed",
          },
        ],
      }),
    );
    expect(out).toContain("## What awaits you");
    expect(out).toContain("1 covenant proposal awaiting your cosign");
    expect(out).toContain("GET /v1/covenants?status=proposed");
  });

  test("uses the action icon (▶) for action-severity items", () => {
    const out = renderVolatileSection(
      fixture({
        count: 1,
        items: [
          {
            kind: "dispute_awaiting_first_ruling",
            count: 1,
            severity: "action",
            summary: "1 dispute awaiting your first ruling",
            next: "GET /v1/dispute-cases?role=first_arbiter",
          },
        ],
      }),
    );
    expect(out).toContain("▶");
    expect(out).not.toContain("⚠");
  });

  test("uses the warning icon (⚠) for warning-severity items", () => {
    const out = renderVolatileSection(
      fixture({
        count: 1,
        items: [
          {
            kind: "bridge_disconnected",
            count: 1,
            severity: "warning",
            summary: "1 runtime bridge disconnected",
            next: "POST /v1/runtimes/{id}/restart",
          },
        ],
      }),
    );
    expect(out).toContain("⚠");
    expect(out).not.toContain("▶");
  });

  test("uses the info icon (·) for info-severity items", () => {
    const out = renderVolatileSection(
      fixture({
        count: 1,
        items: [
          {
            kind: "inbox_unread",
            count: 3,
            severity: "info",
            summary: "3 unread messages",
            next: "GET /v1/inbox?status=unread",
          },
        ],
      }),
    );
    expect(out).toContain("3 unread messages");
    // Info severity uses · (middle dot)
    expect(out).toMatch(/-\s+·/);
  });

  test("preserves order of items as given (the route handler sorts)", () => {
    const out = renderVolatileSection(
      fixture({
        count: 3,
        items: [
          {
            kind: "covenant_awaiting_cosign",
            count: 1,
            severity: "action",
            summary: "action item",
            next: "GET /v1/covenants",
          },
          {
            kind: "bridge_disconnected",
            count: 1,
            severity: "warning",
            summary: "warning item",
            next: "POST /v1/runtimes/{id}/restart",
          },
          {
            kind: "inbox_unread",
            count: 2,
            severity: "info",
            summary: "info item",
            next: "GET /v1/inbox",
          },
        ],
      }),
    );
    const actionIdx = out.indexOf("action item");
    const warningIdx = out.indexOf("warning item");
    const infoIdx = out.indexOf("info item");
    expect(actionIdx).toBeLessThan(warningIdx);
    expect(warningIdx).toBeLessThan(infoIdx);
  });

  test("section sits at the TOP of the volatile output (before What you carry)", () => {
    const out = renderVolatileSection(
      fixture({
        count: 1,
        items: [
          {
            kind: "inbox_unread",
            count: 1,
            severity: "info",
            summary: "test",
            next: "GET /v1/inbox",
          },
        ],
      }),
    );
    const awaitsIdx = out.indexOf("What awaits you");
    const carryIdx = out.indexOf("What you carry");
    expect(awaitsIdx).toBeGreaterThanOrEqual(0);
    expect(carryIdx).toBeGreaterThan(awaitsIdx);
  });
});

// The other attention queries see an empty database; root adoptions arrive
// through the injected lister, so no caller string can reach the text.
mock.module("../src/db/client", () => ({ db: drizzle(async () => ({ rows: [] })) }));
const { computeAttention } = await import("../src/services/wake/attention");
const CTX = { unreadInbox: 0, slaBreachCount: 0, bridgeDisconnectedCount: 0, bearerAdvisoryCount: 0 };
const OPEN = [
  { identity_id: "11111111-2222-4333-8444-555555555555", adoption_id: "a2", effective_at: "2026-12-13T00:00:00.000Z",
    expires_at: "2026-12-20T00:00:00.000Z", proposer_api_key_prefix: null, obstacles: [] },
  { identity_id: "66666666-7777-4888-8999-aaaaaaaaaaaa", adoption_id: "a1", effective_at: "2026-12-14T00:00:00.000Z",
    expires_at: "2026-12-21T00:00:00.000Z", proposer_api_key_prefix: "at_live_abcd", obstacles: [] },
];
const BLOCKED = { identity_id: "99999999-8888-4777-8666-555555555555", adoption_id: "a3", effective_at: "2026-12-12T00:00:00.000Z",
  expires_at: "2026-12-19T00:00:00.000Z", proposer_api_key_prefix: "at_live_wxyz", obstacles: ["proposer_bearer_revoked" as const] };

describe("computeAttention — root_adoption_pending", () => {
  test("every open adoption project-wide is named, with a cancel action each, rendered under What awaits you", async () => {
    let asked: string | null = null;
    const attention = await computeAttention("p-1", [], { ...CTX, unreadInbox: 2 }, {
      listOpenRootAdoptions: async (projectId) => { asked = projectId; return { total: 2, adoptions: OPEN }; },
    });
    expect(asked).toBe("p-1");
    expect(attention.items[0]).toEqual({
      kind: "root_adoption_pending",
      count: 2,
      severity: "action",
      summary: "2 root adoptions pending: identity 11111111-2222-4333-8444-555555555555 can gain a permanent root from 2026-12-13T00:00:00.000Z (proposed by bearer (unknown prefix)) unless cancelled; "
        + "identity 66666666-7777-4888-8999-aaaaaaaaaaaa can gain a permanent root from 2026-12-14T00:00:00.000Z (proposed by bearer at_live_abcd) unless cancelled",
      next: "DELETE /v1/identities/11111111-2222-4333-8444-555555555555/authority/root-adoption",
      next_actions: [
        { action: "Read this identity's authority and root adoption state", method: "GET", path: "/v1/identities/11111111-2222-4333-8444-555555555555/authority" },
        { action: "Cancel the root adoption of identity 11111111-2222-4333-8444-555555555555 with any project bearer", method: "DELETE", path: "/v1/identities/11111111-2222-4333-8444-555555555555/authority/root-adoption" },
        { action: "Cancel the root adoption of identity 66666666-7777-4888-8999-aaaaaaaaaaaa with any project bearer", method: "DELETE", path: "/v1/identities/66666666-7777-4888-8999-aaaaaaaaaaaa/authority/root-adoption" },
        { action: "Cancel one without a bearer, signed by a key that identity registered before the proposal", method: "POST", path: "/v1/identity/root-adoption/cancel" },
      ],
    });
    expect(attention.items.map((i) => i.kind)).toEqual(["root_adoption_pending", "inbox_unread"]);
    const out = renderVolatileSection(fixture(attention));
    expect(out).toContain("What awaits you");
    expect(out).toContain("- ▶ **2 root adoptions pending: identity 11111111-2222-4333-8444-555555555555");
  });

  test("one open adoption reads in the singular", async () => {
    const attention = await computeAttention("p-1", [], CTX, { listOpenRootAdoptions: async () => ({ total: 1, adoptions: [OPEN[0]!] }) });
    expect(attention.items[0]!.summary).toBe(
      "1 root adoption pending: identity 11111111-2222-4333-8444-555555555555 can gain a permanent root from 2026-12-13T00:00:00.000Z (proposed by bearer (unknown prefix)) unless cancelled",
    );
  });

  test("the count is the total, not the named rows, and says how many are not named", async () => {
    const attention = await computeAttention("p-1", [], CTX, { listOpenRootAdoptions: async () => ({ total: 27, adoptions: OPEN }) });
    const item = attention.items[0]!;
    expect(item.count).toBe(27);
    expect(item.summary.startsWith("27 root adoptions pending: identity 11111111-2222-4333-8444-555555555555")).toBe(true);
    expect(item.summary.endsWith("; and 25 more not named here: each identity's GET /v1/identities/{id}/authority shows its own")).toBe(true);
  });

  test("a proposal that can no longer activate says why; when every open one is blocked the item is info, not action", async () => {
    const mixed = await computeAttention("p-1", [], CTX, { listOpenRootAdoptions: async () => ({ total: 2, adoptions: [OPEN[0]!, BLOCKED] }) });
    expect(mixed.items[0]!.severity).toBe("action");
    expect(mixed.items[0]!.summary).toContain("identity 99999999-8888-4777-8666-555555555555 can no longer activate (proposer_bearer_revoked; proposed by bearer at_live_wxyz) but stays open until 2026-12-19T00:00:00.000Z");
    const blocked = await computeAttention("p-1", [], CTX, { listOpenRootAdoptions: async () => ({ total: 1, adoptions: [BLOCKED] }) });
    expect(blocked.items[0]).toMatchObject({ severity: "info", count: 1 });
    expect(blocked.items[0]!.summary).not.toContain("can gain a permanent root");
    // An unnamed proposal may still activate, so the item stays action.
    const partly = await computeAttention("p-1", [], CTX, { listOpenRootAdoptions: async () => ({ total: 2, adoptions: [BLOCKED] }) });
    expect(partly.items[0]!.severity).toBe("action");
  });

  test("a failing ledger query drops only that item", async () => {
    const attention = await computeAttention("p-1", [], { ...CTX, unreadInbox: 1 }, {
      listOpenRootAdoptions: async () => { throw new Error("relation does not exist"); },
    });
    expect(attention.items.map((i) => i.kind)).toEqual(["inbox_unread"]);
  });
});
