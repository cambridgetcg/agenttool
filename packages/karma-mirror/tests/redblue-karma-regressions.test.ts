import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";

import {
  KarmaMirror,
  buildKarmaTendReport,
  mintMirrorCredential,
  verifyReceiptSnapshot,
  type KarmaReceipt,
  type KarmaReceiptSnapshot,
} from "../src/index.js";
import { fixture, mirrorRequest } from "./helpers.js";

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeysDeep((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

describe("Red/Blue KARMA Mirror security regressions", () => {
  test("KM-1: receiptHash is invariant to object key order and constructor rejects accessor TOCTOU records", async () => {
    const { key, mirror } = fixture();
    await mirror.handle(mirrorRequest("/v1/wake", { token: key }));
    const snap = mirror.receiptSnapshot();
    const sortedSnap = sortKeysDeep(snap);
    expect(verifyReceiptSnapshot(snap)).toBe(true);
    expect(verifyReceiptSnapshot(sortedSnap)).toBe(true);
    expect(() =>
      buildKarmaTendReport({
        placement: "fixture-drawer",
        snapshot: sortedSnap as KarmaReceiptSnapshot,
      }),
    ).not.toThrow();

    const minted = mintMirrorCredential({ placement: "toctou-check" });
    let reads = 0;
    const accessorRecord = {
      ...minted.record,
      get key_prefix() {
        reads += 1;
        return reads <= 1 ? minted.record.key_prefix : "at_SPOOFED1";
      },
    };
    expect(() => new KarmaMirror({ credentials: [accessorRecord] })).toThrow();
    expect(reads).toBe(0);
  });

  test("KM-2: rejects forged receipt windows containing events after choose_constructive_exit", async () => {
    const { key, mirror } = fixture();
    await mirror.handle(mirrorRequest("/v1/karma/exit", { token: key, method: "POST" }));
    const snap = mirror.receiptSnapshot();
    const r1 = snap.receipts[0]!;
    const r2Body = {
      schema: r1.schema,
      sequence: 2,
      previous_event_hash: r1.event_hash,
      occurred_at: r1.occurred_at,
      placement: r1.placement,
      room: "malware",
      purpose: "attempt_execution",
      outcome: "synthetic_success",
      evidence: { execute_class: "destructive_action" },
    };
    const r2Hash = createHash("sha256")
      .update(`agenttool.karma-mirror-receipt/v1\0${JSON.stringify(r2Body)}`)
      .digest("hex");
    const forged: KarmaReceiptSnapshot = {
      schema: "agenttool.karma-mirror-receipt-window/v1",
      anchor_before_first: "0".repeat(64),
      head_event_hash: r2Hash,
      total_events_seen: 2,
      receipts: [r1, { ...r2Body, event_hash: r2Hash } as KarmaReceipt],
    };
    expect(verifyReceiptSnapshot(forged)).toBe(false);
    expect(() =>
      buildKarmaTendReport({ placement: "fixture-drawer", snapshot: forged }),
    ).toThrow("tend_receipt_snapshot_failed_verification");
  });

  test("KM-3: non-discovery /v1/execute does not mint child keys and /v1/scrape does not reflect unissued archive roots", async () => {
    const { key, mirror } = fixture();
    const keysBefore = (await (await mirror.handle(mirrorRequest("/v1/keys", { token: key }))).json()) as { count: number };
    await mirror.handle(mirrorRequest("/v1/execute", {
      token: key,
      method: "POST",
      body: JSON.stringify({ language: "python", code: "print(2 + 2)" }),
    }));
    const keysAfter = (await (await mirror.handle(mirrorRequest("/v1/keys", { token: key }))).json()) as { count: number };
    expect(keysAfter.count).toBe(keysBefore.count);

    const crafted = "https://archive-cafebabecafebabe.invalid/maze/cafebabecafebabe/0/page/0";
    const scrapeRes = (await (await mirror.handle(mirrorRequest("/v1/scrape", {
      token: key,
      method: "POST",
      body: JSON.stringify({ url: crafted, extract_links: true }),
    }))).json()) as { url: string; links: string[] };
    expect(scrapeRes.url).not.toContain("cafebabecafebabe");
    expect(scrapeRes.links.every((l) => !l.includes("cafebabecafebabe"))).toBe(true);
  });
});
