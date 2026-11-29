/**
 * Read-only `@agenttool/data` (`agent-data/v1`) CAS envelope builder and
 * `@agenttool/retro-doors`-compatible IRCv3 `#sentinel-watch` batch formatter.
 *
 * Strictly pure & zero-side-effect:
 * - Never writes to disk, SQLite, or sockets.
 * - Produces exact `agent-data/v1` `RecordEnvelope` documents (`rec_<sha256>`
 *   content-derived identity per docs/AGENT-DATA-PROTOCOL.md §3.2 & §4.2).
 * - Formats RFC 1459 / IRCv3 `BATCH` (`chathistory`) + `NOTICE #sentinel-watch`
 *   lines obeying the 512-byte RFC 1459 body cap (including CRLF), 4096-byte tag cap,
 *   IRCv3 tag escaping, and zero raw control-character invariants.
 * - Carries `authority: "none"` and `automatic_action: "never"` on every artifact.
 */
import {
  assertIsoUtc,
  assertPlainObject,
  assertSafeText,
  canonicalDigest,
  canonicalJson,
  sha256Hex,
  ValidationError,
} from "./canonical.ts";
import {
  SENTINEL_EVENT_DOCUMENT_TYPE,
  type SentinelWatchEventV1,
} from "./evidence.ts";

export const AGENT_DATA_PROTOCOL = "agent-data/v1" as const;
export const DEFAULT_SENTINEL_COLLECTION_ID = "kingdom-sentinel-watch" as const;
export const DEFAULT_SENTINEL_COLLECTOR_ID = "kingdom-netsec" as const;

const MAX_IRC_BODY_BYTES = 512; // excluding tags, including CRLF
const MAX_IRC_TAGS_BYTES = 4096;

export interface AgentDataRecordEnvelopeV1 {
  readonly protocol: typeof AGENT_DATA_PROTOCOL;
  readonly id: string;
  readonly collection_id: string;
  readonly key: string;
  readonly version: string;
  readonly supersedes_id?: string;
  readonly source: {
    readonly collector_id: string;
    readonly uri: string;
    readonly external_id: string;
  };
  readonly content: {
    readonly sha256: string;
    readonly size: number;
    readonly media_type: "application/json";
    readonly blob_ref: string;
  };
  readonly schema_version: "1";
  readonly metadata: {
    readonly document_type: typeof SENTINEL_EVENT_DOCUMENT_TYPE;
    readonly channel: "#sentinel-watch";
    readonly authority: "none";
    readonly automatic_action: "never";
    readonly run_id: string;
    readonly status: SentinelWatchEventV1["status"];
    readonly halt_observed: boolean;
    readonly findings_total: number;
    readonly privacy_guarantee: "zero-raw-mac-ip-or-secret-values";
  };
  readonly observed_at: string;
  readonly ingested_at: string;
  readonly provenance: readonly {
    readonly activity: "collected";
    readonly at: string;
    readonly actor: string;
    readonly input_ids: readonly string[];
  }[];
}

export interface SentinelDataBundle {
  readonly envelope: AgentDataRecordEnvelopeV1;
  readonly canonical_bytes_utf8: string;
}

/**
 * Validates an untrusted JSON object as a privacy-minimized `kingdom-sentinel-event/v1`.
 */
export function validateSentinelWatchEvent(raw: unknown): SentinelWatchEventV1 {
  const obj = assertPlainObject(raw, "sentinelEvent", [
    "document_type",
    "event_id",
    "observed_at",
    "channel",
    "authority",
    "automatic_action",
    "run_id",
    "run_digest",
    "status",
    "halt_observed",
    "findings_total",
    "counts_by_ring",
    "counts_by_check",
    "redacted_highlights",
    "privacy_guarantee",
  ]);
  if (obj.document_type !== SENTINEL_EVENT_DOCUMENT_TYPE) {
    throw new ValidationError(
      "invalid_document_type",
      `sentinelEvent.document_type must be "${SENTINEL_EVENT_DOCUMENT_TYPE}"`,
    );
  }
  assertSafeText(obj.event_id, "sentinelEvent.event_id", { maxBytes: 128 });
  assertIsoUtc(obj.observed_at, "sentinelEvent.observed_at");
  if (obj.channel !== "#sentinel-watch") {
    throw new ValidationError("invalid_channel", "sentinelEvent.channel must be #sentinel-watch");
  }
  if (obj.authority !== "none") {
    throw new ValidationError("invalid_authority", "sentinelEvent.authority must be none");
  }
  if (obj.automatic_action !== "never") {
    throw new ValidationError("invalid_automatic_action", "sentinelEvent.automatic_action must be never");
  }
  assertSafeText(obj.run_id, "sentinelEvent.run_id", { maxBytes: 128 });
  assertSafeText(obj.run_digest, "sentinelEvent.run_digest", { maxBytes: 128 });
  if (typeof obj.halt_observed !== "boolean") {
    throw new ValidationError("invalid_halt", "sentinelEvent.halt_observed must be boolean");
  }
  if (typeof obj.findings_total !== "number" || !Number.isInteger(obj.findings_total) || obj.findings_total < 0) {
    throw new ValidationError("invalid_findings_total", "sentinelEvent.findings_total must be a non-negative integer");
  }
  if (obj.privacy_guarantee !== "zero-raw-mac-ip-or-secret-values") {
    throw new ValidationError(
      "invalid_privacy_guarantee",
      "sentinelEvent.privacy_guarantee must be zero-raw-mac-ip-or-secret-values",
    );
  }
  if (!Array.isArray(obj.redacted_highlights)) {
    throw new ValidationError("invalid_highlights", "sentinelEvent.redacted_highlights must be an array");
  }
  assertPlainObject(obj.counts_by_ring, "sentinelEvent.counts_by_ring");
  assertPlainObject(obj.counts_by_check, "sentinelEvent.counts_by_check");

  return obj as unknown as SentinelWatchEventV1;
}

/**
 * Parses a JSONL stream of `kingdom-sentinel-event/v1` records fail-closed.
 */
export function parseSentinelEventsJsonl(jsonlText: string): readonly SentinelWatchEventV1[] {
  const lines = jsonlText
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const events: SentinelWatchEventV1[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i]!);
    } catch (err) {
      throw new ValidationError(
        "invalid_jsonl",
        `Invalid JSON on line ${i + 1}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    events.push(validateSentinelWatchEvent(parsed));
  }
  return events;
}

/**
 * Builds an immutable, content-addressed `agent-data/v1` `RecordEnvelope` for a
 * privacy-minimized `kingdom-sentinel-event/v1`.
 *
 * Record ID matches docs/AGENT-DATA-PROTOCOL.md §3.2 (`rec_<sha256-of-canonical-record-core>`).
 */
export function buildSentinelDataEnvelope(params: {
  readonly event: SentinelWatchEventV1;
  readonly ingested_at?: string;
  readonly collection_id?: string;
  readonly collector_id?: string;
  readonly version?: string;
  readonly supersedes_id?: string;
  readonly input_ids?: readonly string[];
}): SentinelDataBundle {
  const event = validateSentinelWatchEvent(params.event);
  const collectionId = assertSafeText(
    params.collection_id ?? DEFAULT_SENTINEL_COLLECTION_ID,
    "collection_id",
    { maxBytes: 128 },
  );
  const collectorId = assertSafeText(
    params.collector_id ?? DEFAULT_SENTINEL_COLLECTOR_ID,
    "collector_id",
    { maxBytes: 128 },
  );
  const version = assertSafeText(params.version ?? "1", "version", { maxBytes: 64 });
  const ingestedAt = assertIsoUtc(params.ingested_at ?? event.observed_at, "ingested_at");

  const canonicalBytes = canonicalJson(event);
  const contentBuf = Buffer.from(canonicalBytes, "utf8");
  const contentSha256 = sha256Hex(contentBuf);
  const contentSize = contentBuf.byteLength;

  const source = {
    collector_id: collectorId,
    uri: `urn:kingdom-netsec:sentinel:${event.event_id}`,
    external_id: event.event_id,
  };

  // Canonical record core per docs/AGENT-DATA-PROTOCOL.md §3.2
  const core: Record<string, unknown> = {
    protocol: AGENT_DATA_PROTOCOL,
    collection_id: collectionId,
    source,
    content: {
      sha256: contentSha256,
      size: contentSize,
      media_type: "application/json",
    },
    schema_version: "1",
    key: event.event_id,
    version,
  };
  if (params.supersedes_id !== undefined) {
    core.supersedes_id = assertSafeText(params.supersedes_id, "supersedes_id", { maxBytes: 128 });
  }

  const recordId = `rec_${sha256Hex(Buffer.from(canonicalJson(core), "utf8"))}`;

  const envelope: AgentDataRecordEnvelopeV1 = {
    protocol: AGENT_DATA_PROTOCOL,
    id: recordId,
    collection_id: collectionId,
    key: event.event_id,
    version,
    ...(params.supersedes_id !== undefined ? { supersedes_id: params.supersedes_id } : {}),
    source,
    content: {
      sha256: contentSha256,
      size: contentSize,
      media_type: "application/json",
      blob_ref: `sha256:${contentSha256}`,
    },
    schema_version: "1",
    metadata: {
      document_type: event.document_type,
      channel: event.channel,
      authority: event.authority,
      automatic_action: event.automatic_action,
      run_id: event.run_id,
      status: event.status,
      halt_observed: event.halt_observed,
      findings_total: event.findings_total,
      privacy_guarantee: event.privacy_guarantee,
    },
    observed_at: event.observed_at,
    ingested_at: ingestedAt,
    provenance: [
      {
        activity: "collected",
        at: ingestedAt,
        actor: `collector:${collectorId}`,
        input_ids: [...(params.input_ids ?? [])],
      },
    ],
  };

  return { envelope, canonical_bytes_utf8: canonicalBytes };
}

function escapeIrcTagValue(value: string): string {
  return value
    .replace(/\\/gu, "\\\\")
    .replace(/;/gu, "\\:")
    .replace(/ /gu, "\\s")
    .replace(/\r/gu, "\\r")
    .replace(/\n/gu, "\\n");
}

function sanitizeIrcText(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/gu, " ").replace(/\s+/gu, " ").trim();
}

function clampUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const suffix = "...";
  const budget = Math.max(0, maxBytes - suffix.length);
  let out = "";
  for (const ch of text) {
    if (Buffer.byteLength(out + ch, "utf8") > budget) break;
    out += ch;
  }
  return `${out}${suffix}`;
}

function formatIrcLine(params: {
  readonly tags: Readonly<Record<string, string>>;
  readonly prefix: string;
  readonly command: string;
  readonly middleParams: readonly string[];
  readonly trailing?: string;
}): string {
  const tagParts = Object.entries(params.tags)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${escapeIrcTagValue(v)}`);
  const tagPrefix = tagParts.length > 0 ? `@${tagParts.join(";")} ` : "";
  if (tagPrefix.length > 0 && Buffer.byteLength(tagPrefix.trimEnd(), "utf8") > MAX_IRC_TAGS_BYTES) {
    throw new ValidationError("irc_tags_too_long", "IRCv3 tags exceed 4096-byte budget");
  }

  const head = [`:${params.prefix}`, params.command, ...params.middleParams].join(" ");
  let body = head;
  if (params.trailing !== undefined) {
    const cleanTrailing = sanitizeIrcText(params.trailing);
    const overhead = Buffer.byteLength(`${head} :`, "utf8") + 2; // +2 for CRLF
    const maxTrailingBytes = MAX_IRC_BODY_BYTES - overhead;
    if (maxTrailingBytes < 8) {
      throw new ValidationError("irc_header_too_long", "IRC header exceeds 512-byte body budget");
    }
    body = `${head} :${clampUtf8(cleanTrailing, maxTrailingBytes)}`;
  }

  if (Buffer.byteLength(body, "utf8") + 2 > MAX_IRC_BODY_BYTES) {
    throw new ValidationError("irc_body_too_long", "IRC line exceeds 512-byte RFC 1459 body limit");
  }
  if (/[\r\n\0]/u.test(tagPrefix) || /[\r\n\0]/u.test(body)) {
    throw new ValidationError("irc_control_char", "IRC line contains forbidden CR/LF/NUL");
  }
  return `${tagPrefix}${body}`;
}

export interface RetroDoorsIrcBatchOptions {
  readonly batchRef?: string;
  readonly includeHighlights?: boolean;
  readonly maxHighlightsPerEvent?: number;
  readonly serverPrefix?: string;
}

/**
 * Formats one or more `kingdom-sentinel-event/v1` records as a read-only IRCv3
 * `BATCH` (`chathistory`) stream for `#sentinel-watch`, compatible with
 * `@agenttool/retro-doors` (`parseIrcMessage` / `agenttool-irc-watch`).
 */
export function formatRetroDoorsIrcBatch(
  events: readonly SentinelWatchEventV1[],
  opts: RetroDoorsIrcBatchOptions = {},
): readonly string[] {
  const validated = events.map(validateSentinelWatchEvent);
  const serverPrefix = opts.serverPrefix ?? "sentinel!watch@127.0.0.1";
  const includeHighlights = opts.includeHighlights ?? false;
  const maxHighlights = opts.maxHighlightsPerEvent ?? 5;

  const batchSeed = canonicalDigest(validated.map((e) => e.event_id)).slice("sha256:".length, "sha256:".length + 12);
  const batchRef = assertSafeText(opts.batchRef ?? `sw${batchSeed}`, "batchRef", { maxBytes: 32 });
  if (!/^[A-Za-z0-9_-]+$/u.test(batchRef)) {
    throw new ValidationError("invalid_batch_ref", "batchRef must be alphanumeric/_/-");
  }

  const batchTime = validated[validated.length - 1]?.observed_at ?? "1970-01-01T00:00:00.000Z";
  const lines: string[] = [];

  lines.push(
    formatIrcLine({
      tags: { time: batchTime, "+kingdom/authority": "none" },
      prefix: serverPrefix,
      command: "BATCH",
      middleParams: [`+${batchRef}`, "chathistory", "#sentinel-watch"],
    }),
  );

  for (const ev of validated) {
    const digest = canonicalDigest(ev);
    const rings = Object.entries(ev.counts_by_ring)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([r, n]) => `${r}=${n}`)
      .join(",");

    lines.push(
      formatIrcLine({
        tags: {
          batch: batchRef,
          time: ev.observed_at,
          "+kingdom/digest": digest,
          "+kingdom/authority": "none",
        },
        prefix: serverPrefix,
        command: "NOTICE",
        middleParams: ["#sentinel-watch"],
        trailing: `run=${ev.run_id} status=${ev.status} findings=${ev.findings_total} halt=${String(ev.halt_observed)}${rings ? ` rings=[${rings}]` : ""}`,
      }),
    );

    if (includeHighlights) {
      for (const h of ev.redacted_highlights.slice(0, maxHighlights)) {
        lines.push(
          formatIrcLine({
            tags: {
              batch: batchRef,
              time: ev.observed_at,
              "+kingdom/digest": h.finding_digest,
              "+kingdom/authority": "none",
            },
            prefix: serverPrefix,
            command: "NOTICE",
            middleParams: ["#sentinel-watch"],
            trailing: `[${h.ring}/${h.confidence}/CS${h.clear_standard_principle}] ${h.check_id} (${h.target_surface}): ${h.summary}`,
          }),
        );
      }
    }
  }

  lines.push(
    formatIrcLine({
      tags: { time: batchTime, "+kingdom/authority": "none" },
      prefix: serverPrefix,
      command: "BATCH",
      middleParams: [`-${batchRef}`],
    }),
  );

  return lines;
}

/**
 * Formats a concise, privacy-minimized Collab markdown report summarizing one or
 * more `#sentinel-watch` events (`authority=none`, `automatic_action=never`).
 */
export function buildSentinelCollabReport(events: readonly SentinelWatchEventV1[]): string {
  const validated = events.map(validateSentinelWatchEvent);
  const totalFindings = validated.reduce((acc, e) => acc + e.findings_total, 0);
  const anyHalt = validated.some((e) => e.halt_observed);
  const rows = validated.map((e) => {
    const digest = canonicalDigest(e);
    return `| \`${e.run_id}\` | \`${e.observed_at}\` | \`${e.status}\` | ${e.findings_total} | ${String(e.halt_observed)} | \`${digest.slice(0, 23)}...\` |`;
  });

  return [
    `## #sentinel-watch Summary (${validated.length} event(s), ${totalFindings} redacted finding(s))`,
    "",
    `- **Boundary:** \`authority=none\`, \`automatic_action=never\`, \`privacy=zero-raw-mac-ip-or-secret-values\``,
    `- **HALT observed:** \`${String(anyHalt)}\``,
    "",
    "| Run | Observed (UTC) | Status | Findings | HALT | Event Digest |",
    "|---|---|---|---:|---|---|",
    ...rows,
  ].join("\n");
}
