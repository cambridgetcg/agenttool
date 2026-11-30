/**
 * Shared read-only projection kernel over local AgentTool state.
 *
 * Doctrine: docs/PROTOCOL-RENAISSANCE.md · docs/CORE.md · docs/AGENT-DATA-PROTOCOL.md
 *
 * Hard boundaries enforced in code:
 * - Every SQLite database is opened strictly `{ readonly: true, create: false }`.
 * - Never selects session credentials or private mappings (only allowlisted
 *   non-secret columns from collab, lobby, and data stores).
 * - Local-starter notes are read only from the exact 8 canonical filenames
 *   using lstat + O_NOFOLLOW + O_NONBLOCK + regular-file-only + byte ceilings,
 *   mirroring packages/local-starter/src/files.mjs.
 * - Zero network I/O, zero filesystem writes, zero child process execution.
 */

import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { AUTHORITY_BOUNDARY, parseJsonSafe, sanitizeLine } from "./sanitize.js";

const MAX_ANCHOR_LEDGER_BYTES = 4 * 1024 * 1024;
const DEFAULT_EVENT_TAIL_LIMIT = 50;
const MANIFEST_MAX_BYTES = 8 * 1024;
const NOTE_MAX_BYTES = 16 * 1024;

/** Exact canonical slot filenames owned by @agenttool/local-starter. */
export const LOCAL_STARTER_FILES: readonly { readonly name: string; readonly maxBytes: number }[] = [
  { name: "manifest.json", maxBytes: MANIFEST_MAX_BYTES },
  { name: "foundations.md", maxBytes: NOTE_MAX_BYTES },
  { name: "orientation.md", maxBytes: NOTE_MAX_BYTES },
  { name: "handoff.md", maxBytes: NOTE_MAX_BYTES },
  { name: "identity.md", maxBytes: NOTE_MAX_BYTES },
  { name: "preferences.md", maxBytes: NOTE_MAX_BYTES },
  { name: "relationships.md", maxBytes: NOTE_MAX_BYTES },
  { name: "memories.md", maxBytes: NOTE_MAX_BYTES },
];

export interface RetroDoorsOptions {
  collabDbPath?: string;
  lobbyDbPath?: string;
  dataDbPath?: string;
  notesDir?: string;
  anchorLedgerPath?: string;
  eventTailLimit?: number;
}

export interface WorkspaceRecord {
  id: string;
  epoch_id: string;
  name: string;
  created_at: string;
  event_head_sequence: number;
  event_head_hash: string;
}

export interface TaskRecord {
  id: string;
  workspace_id: string;
  title: string;
  description: string | null;
  status: "open" | "claimed" | "blocked" | "completed";
  dependencies_json: string;
  path_scopes_json: string;
  assignee: string | null;
  lease_id: string | null;
  lease_expires_at: string | null;
  blocker: string | null;
  latest_progress: string | null;
  version: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface SafeSessionRecord {
  id: string;
  workspace_id: string;
  worktree_id: string;
  actor: string;
  role: string | null;
  parent_session_id: string | null;
  status: string;
  generation: number;
  joined_at: string;
  last_seen_at: string;
  ended_at: string | null;
  cursor_epoch_id: string;
  cursor_sequence: number;
  cursor_hash: string;
  cursor_recovery_required: number;
}

export interface ReportRecord {
  id: string;
  workspace_id: string;
  task_id: string | null;
  from_session_id: string | null;
  from_actor: string;
  to_session_id: string | null;
  kind: "observation" | "inference" | "proposal" | "decision";
  body: string;
  evidence_refs_json: string;
  confidence: string;
  confidence_basis: string | null;
  limits: string | null;
  relation: string;
  target_report_id: string | null;
  created_at: string;
  event_sequence: number;
}

export interface EventRecord {
  workspace_id: string;
  epoch_id: string;
  sequence: number;
  id: string;
  protocol: string;
  type: string;
  entity_id: string;
  actor: string;
  occurred_at: string;
  payload_json: string;
  prev_hash: string;
  hash: string;
}

export interface LobbyRoomRecord {
  room_id: string;
  card: string;
  status: string;
  door: string;
  visibility: string;
  residency: string;
  hostable: number;
  device_pinned: number;
  created_at: string;
  updated_at: string;
}

export interface DataCollectionRecord {
  id: string;
  definition_json: string;
  created_at: string;
}

export interface DataItemRecord {
  id: string;
  collection_id: string;
  envelope_json: string;
  content_sha256: string;
  created_at: string;
}

export interface DataTombstoneRecord {
  record_id: string;
  collection_id: string;
  reason: string | null;
  tombstoned_at: string;
}

export interface DataChangeRecord {
  sequence: number;
  type: "record" | "tombstone";
  collection_id: string;
  record_id: string;
  at: string;
  payload_json: string;
}

export interface SafeLocalNote {
  name: string;
  bytes: number;
  sha256: string;
  modified_at: string;
  mtime_sec: number;
  content: string;
}

export interface AnchorSummary {
  readonly authority: "none";
  readonly settlement: "none";
  readonly automatic_action: "never";
  readonly read_only: true;
  workspace_id: string;
  status: "unanchored" | "anchor_pending" | "anchored" | "anchor_stale" | "anchor_conflict";
  head_sequence: number;
  head_hash: string;
  ledger_readable: boolean;
  anchor: {
    sequence: number;
    head_hash: string;
    network: string;
    tx_hash: string | null;
    status: string;
  } | null;
  lag_events: number | null;
}

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function listTables(db: Database): Set<string> {
  const rows = db
    .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all();
  return new Set(rows.map((r) => r.name));
}

function openReadOnlySqlite(
  dbPath: string | undefined,
  role: "collab" | "lobby" | "data",
): { db: Database | null; tables: Set<string> } {
  if (!dbPath || !existsSync(dbPath)) {
    return { db: null, tables: new Set() };
  }
  try {
    const st = lstatSync(dbPath);
    if (!st.isFile() || st.isSymbolicLink()) {
      return { db: null, tables: new Set() };
    }
  } catch {
    return { db: null, tables: new Set() };
  }
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, create: false });
    return { db, tables: listTables(db) };
  } catch (err) {
    db?.close();
    const detail = err instanceof Error ? err.message : String(err);
    if (role === "collab" && basename(dbPath) === "collab.sqlite" && /not a database/i.test(detail)) {
      throw new Error(
        "collab database path points to a non-SQLite placeholder file (collab.sqlite); pass the live collab-v3.sqlite journal instead",
      );
    }
    throw new Error(`${role} database path is not a readable SQLite database`);
  }
}

function readRegularFileBounded(filePath: string, maxBytes: number): { bytes: Buffer; stat: Stats } | null {
  let before: Stats;
  try {
    before = lstatSync(filePath);
  } catch {
    return null;
  }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > maxBytes) {
    return null;
  }
  let fd: number;
  try {
    const flags =
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    fd = openSync(filePath, flags);
  } catch {
    return null;
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || !sameFile(before, opened) || opened.size > maxBytes) {
      return null;
    }
    const buf = Buffer.alloc(maxBytes + 1);
    let len = 0;
    while (len < buf.length) {
      const n = readSync(fd, buf, len, buf.length - len, len);
      if (n <= 0) break;
      len += n;
    }
    if (len > maxBytes) return null;
    const after = fstatSync(fd);
    const named = lstatSync(filePath);
    if (
      !sameFile(opened, after) ||
      !sameFile(after, named) ||
      after.size !== len ||
      opened.mtimeMs !== after.mtimeMs
    ) {
      return null;
    }
    return { bytes: buf.subarray(0, len), stat: after };
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function resolveSafeNotesRoot(input?: string): { path: string; stat: Stats } | null {
  if (!input || /[\u0000-\u001f\u007f]/.test(input)) return null;
  const requested = resolve(input);
  let before: Stats;
  try {
    before = lstatSync(requested);
  } catch {
    return null;
  }
  if (!before.isDirectory() || before.isSymbolicLink()) return null;
  try {
    const canonical = realpathSync(requested);
    const after = lstatSync(canonical);
    if (!after.isDirectory() || !sameFile(before, after)) return null;
    return { path: canonical, stat: after };
  } catch {
    return null;
  }
}

function readAnchorEntries(ledgerPath?: string): unknown[] | null {
  if (!ledgerPath) return null;
  const read = readRegularFileBounded(ledgerPath, MAX_ANCHOR_LEDGER_BYTES);
  if (!read) return null;
  try {
    const parsed = JSON.parse(read.bytes.toString("utf8"));
    if (Array.isArray(parsed)) return parsed;
    if (
      parsed &&
      typeof parsed === "object" &&
      Array.isArray((parsed as { anchors?: unknown[] }).anchors)
    ) {
      return (parsed as { anchors: unknown[] }).anchors;
    }
    return null;
  } catch {
    return null;
  }
}

export class AgentToolProjection {
  private readonly collabDb: Database | null;
  private readonly collabTables: Set<string>;
  private readonly lobbyDb: Database | null;
  private readonly lobbyTables: Set<string>;
  private readonly dataDb: Database | null;
  private readonly dataTables: Set<string>;
  private readonly notesRoot: { path: string; stat: Stats } | null;
  private readonly anchorLedgerPath?: string;
  readonly eventTailLimit: number;

  constructor(options: RetroDoorsOptions) {
    this.anchorLedgerPath = options.anchorLedgerPath;
    this.eventTailLimit = Math.max(
      1,
      Math.min(options.eventTailLimit ?? DEFAULT_EVENT_TAIL_LIMIT, 500),
    );

    const collab = openReadOnlySqlite(options.collabDbPath, "collab");
    let lobby: { db: Database | null; tables: Set<string> };
    let data: { db: Database | null; tables: Set<string> };
    try {
      lobby = openReadOnlySqlite(options.lobbyDbPath, "lobby");
    } catch (err) {
      collab.db?.close();
      throw err;
    }
    try {
      data = openReadOnlySqlite(options.dataDbPath, "data");
    } catch (err) {
      lobby.db?.close();
      collab.db?.close();
      throw err;
    }
    this.collabDb = collab.db;
    this.collabTables = collab.tables;
    this.lobbyDb = lobby.db;
    this.lobbyTables = lobby.tables;
    this.dataDb = data.db;
    this.dataTables = data.tables;

    this.notesRoot = resolveSafeNotesRoot(options.notesDir);
  }

  get hasCollab(): boolean {
    return this.collabDb !== null;
  }
  get hasLobby(): boolean {
    return this.lobbyDb !== null;
  }
  get hasData(): boolean {
    return this.dataDb !== null;
  }
  get hasNotes(): boolean {
    return this.notesRoot !== null;
  }

  close(): void {
    this.collabDb?.close();
    this.lobbyDb?.close();
    this.dataDb?.close();
  }

  // --- Collab projections (never queries secret credentials) ---

  listWorkspaces(): WorkspaceRecord[] {
    if (!this.collabDb || !this.collabTables.has("workspaces")) return [];
    return this.collabDb
      .query<WorkspaceRecord, []>(
        "SELECT id, epoch_id, name, created_at, event_head_sequence, event_head_hash FROM workspaces ORDER BY id ASC",
      )
      .all();
  }

  getWorkspace(id: string): WorkspaceRecord | null {
    if (!this.collabDb || !this.collabTables.has("workspaces")) return null;
    return (
      this.collabDb
        .query<WorkspaceRecord, [string]>(
          "SELECT id, epoch_id, name, created_at, event_head_sequence, event_head_hash FROM workspaces WHERE id = ?1",
        )
        .get(id) ?? null
    );
  }

  listTasks(workspaceId: string): TaskRecord[] {
    if (!this.collabDb || !this.collabTables.has("tasks")) return [];
    return this.collabDb
      .query<TaskRecord, [string]>(
        `SELECT id, workspace_id, title, description, status, dependencies_json, path_scopes_json,
                assignee, lease_id, lease_expires_at, blocker, latest_progress, version,
                created_at, updated_at, completed_at
           FROM tasks
          WHERE workspace_id = ?1
          ORDER BY created_at ASC, id ASC`,
      )
      .all(workspaceId);
  }

  listSafeSessions(workspaceId: string): SafeSessionRecord[] {
    if (!this.collabDb || !this.collabTables.has("coordination_sessions")) return [];
    return this.collabDb
      .query<SafeSessionRecord, [string]>(
        `SELECT id, workspace_id, worktree_id, actor, role, parent_session_id,
                status, generation, joined_at, last_seen_at, ended_at,
                cursor_epoch_id, cursor_sequence, cursor_hash, cursor_recovery_required
           FROM coordination_sessions
          WHERE workspace_id = ?1
          ORDER BY joined_at ASC, id ASC`,
      )
      .all(workspaceId);
  }

  listReports(workspaceId: string): ReportRecord[] {
    if (!this.collabDb || !this.collabTables.has("reports")) return [];
    return this.collabDb
      .query<ReportRecord, [string]>(
        `SELECT id, workspace_id, task_id, from_session_id, from_actor, to_session_id,
                kind, body, evidence_refs_json, confidence, confidence_basis, limits,
                relation, target_report_id, created_at, event_sequence
           FROM reports
          WHERE workspace_id = ?1
          ORDER BY event_sequence ASC, id ASC`,
      )
      .all(workspaceId);
  }

  listReportsSince(workspaceId: string, afterSeq: number, limit = 100): ReportRecord[] {
    if (!this.collabDb || !this.collabTables.has("reports")) return [];
    return this.collabDb
      .query<ReportRecord, [string, number, number]>(
        `SELECT id, workspace_id, task_id, from_session_id, from_actor, to_session_id,
                kind, body, evidence_refs_json, confidence, confidence_basis, limits,
                relation, target_report_id, created_at, event_sequence
           FROM reports
          WHERE workspace_id = ?1 AND event_sequence > ?2
          ORDER BY event_sequence ASC, id ASC
          LIMIT ?3`,
      )
      .all(workspaceId, afterSeq, Math.max(1, Math.min(limit, 500)));
  }

  listTailEvents(workspaceId: string, limit = this.eventTailLimit): EventRecord[] {
    if (!this.collabDb || !this.collabTables.has("events")) return [];
    const rows = this.collabDb
      .query<EventRecord, [string, number]>(
        `SELECT workspace_id, epoch_id, sequence, id, protocol, type, entity_id,
                actor, occurred_at, payload_json, prev_hash, hash
           FROM events
          WHERE workspace_id = ?1
          ORDER BY sequence DESC
          LIMIT ?2`,
      )
      .all(workspaceId, Math.max(1, Math.min(limit, 500)));
    return rows.reverse();
  }

  listEventsSince(workspaceId: string, afterSeq: number, limit = 100): EventRecord[] {
    if (!this.collabDb || !this.collabTables.has("events")) return [];
    return this.collabDb
      .query<EventRecord, [string, number, number]>(
        `SELECT workspace_id, epoch_id, sequence, id, protocol, type, entity_id,
                actor, occurred_at, payload_json, prev_hash, hash
           FROM events
          WHERE workspace_id = ?1 AND sequence > ?2
          ORDER BY sequence ASC
          LIMIT ?3`,
      )
      .all(workspaceId, afterSeq, Math.max(1, Math.min(limit, 500)));
  }

  computeAnchorSummary(ws: WorkspaceRecord): AnchorSummary {
    const entries = readAnchorEntries(this.anchorLedgerPath);
    if (!entries) {
      return {
        ...AUTHORITY_BOUNDARY,
        workspace_id: ws.id,
        status: "unanchored",
        head_sequence: ws.event_head_sequence,
        head_hash: ws.event_head_hash,
        ledger_readable: false,
        anchor: null,
        lag_events: null,
      };
    }
    const matching = entries.filter(
      (e): e is Record<string, unknown> =>
        Boolean(e) &&
        typeof e === "object" &&
        (e as Record<string, unknown>).workspace_id === ws.id &&
        (e as Record<string, unknown>).epoch_id === ws.epoch_id,
    );
    if (matching.length === 0) {
      return {
        ...AUTHORITY_BOUNDARY,
        workspace_id: ws.id,
        status: "unanchored",
        head_sequence: ws.event_head_sequence,
        head_hash: ws.event_head_hash,
        ledger_readable: true,
        anchor: null,
        lag_events: null,
      };
    }
    matching.sort((a, b) => Number(b.sequence ?? 0) - Number(a.sequence ?? 0));
    const latest = matching[0]!;
    const seq = Number(latest.sequence ?? 0);
    const isExact = seq === ws.event_head_sequence && latest.head_hash === ws.event_head_hash;
    const status =
      latest.status === "pending"
        ? "anchor_pending"
        : isExact
          ? "anchored"
          : seq < ws.event_head_sequence
            ? "anchor_stale"
            : "anchor_conflict";
    return {
      ...AUTHORITY_BOUNDARY,
      workspace_id: ws.id,
      status,
      head_sequence: ws.event_head_sequence,
      head_hash: ws.event_head_hash,
      ledger_readable: true,
      anchor: {
        sequence: seq,
        head_hash: sanitizeLine(String(latest.head_hash ?? ""), 128),
        network: sanitizeLine(String(latest.network ?? ""), 64),
        tx_hash: latest.tx_hash ? sanitizeLine(String(latest.tx_hash), 128) : null,
        status: sanitizeLine(String(latest.status ?? ""), 32),
      },
      lag_events: Math.max(0, ws.event_head_sequence - seq),
    };
  }

  // --- Lobby projections (queries rooms table ONLY; never private mappings/grants/secrets) ---

  listLobbyRooms(): LobbyRoomRecord[] {
    if (!this.lobbyDb || !this.lobbyTables.has("rooms")) return [];
    return this.lobbyDb
      .query<LobbyRoomRecord, []>(
        `SELECT room_id, card, status, door, visibility, residency, hostable,
                device_pinned, created_at, updated_at
           FROM rooms
          ORDER BY room_id ASC`,
      )
      .all();
  }

  getLobbyRoom(roomId: string): LobbyRoomRecord | null {
    if (!this.lobbyDb || !this.lobbyTables.has("rooms")) return null;
    return (
      this.lobbyDb
        .query<LobbyRoomRecord, [string]>(
          `SELECT room_id, card, status, door, visibility, residency, hostable,
                  device_pinned, created_at, updated_at
             FROM rooms
            WHERE room_id = ?1`,
        )
        .get(roomId) ?? null
    );
  }

  // --- agent-data/v1 local store projections (omits raw blob_ref filesystem paths) ---

  listDataCollections(): DataCollectionRecord[] {
    if (!this.dataDb || !this.dataTables.has("collections")) return [];
    return this.dataDb
      .query<DataCollectionRecord, []>(
        "SELECT id, definition_json, created_at FROM collections ORDER BY id ASC",
      )
      .all();
  }

  getDataCollection(collectionId: string): DataCollectionRecord | null {
    if (!this.dataDb || !this.dataTables.has("collections")) return null;
    return (
      this.dataDb
        .query<DataCollectionRecord, [string]>(
          "SELECT id, definition_json, created_at FROM collections WHERE id = ?1",
        )
        .get(collectionId) ?? null
    );
  }

  listLiveDataRecords(collectionId: string, limit = 200): DataItemRecord[] {
    if (!this.dataDb || !this.dataTables.has("records")) return [];
    const hasTombstones = this.dataTables.has("tombstones");
    const sql = hasTombstones
      ? `SELECT r.id, r.collection_id, r.envelope_json, r.content_sha256, r.created_at
           FROM records r
           LEFT JOIN tombstones t ON t.record_id = r.id
          WHERE r.collection_id = ?1 AND t.record_id IS NULL
          ORDER BY r.created_at ASC, r.id ASC
          LIMIT ?2`
      : `SELECT id, collection_id, envelope_json, content_sha256, created_at
           FROM records
          WHERE collection_id = ?1
          ORDER BY created_at ASC, id ASC
          LIMIT ?2`;
    return this.dataDb
      .query<DataItemRecord, [string, number]>(sql)
      .all(collectionId, Math.max(1, Math.min(limit, 500)));
  }

  listDataTombstones(collectionId: string): DataTombstoneRecord[] {
    if (!this.dataDb || !this.dataTables.has("tombstones")) return [];
    return this.dataDb
      .query<DataTombstoneRecord, [string]>(
        `SELECT record_id, collection_id, reason, tombstoned_at
           FROM tombstones
          WHERE collection_id = ?1
          ORDER BY tombstoned_at ASC, record_id ASC`,
      )
      .all(collectionId);
  }

  listDataChanges(collectionId: string, limit = 100): DataChangeRecord[] {
    if (!this.dataDb || !this.dataTables.has("changes")) return [];
    const rows = this.dataDb
      .query<DataChangeRecord, [string, number]>(
        `SELECT sequence, type, collection_id, record_id, at, payload_json
           FROM changes
          WHERE collection_id = ?1
          ORDER BY sequence DESC
          LIMIT ?2`,
      )
      .all(collectionId, Math.max(1, Math.min(limit, 500)));
    return rows.reverse();
  }

  /**
   * Redact host-local `blob_ref` paths when projecting an agent-data/v1 envelope.
   */
  sanitizeDataEnvelope(rawJson: string): unknown {
    const parsed = parseJsonSafe(rawJson, {});
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed;
    const copy = { ...(parsed as Record<string, unknown>) };
    if (copy.content && typeof copy.content === "object" && !Array.isArray(copy.content)) {
      const content = { ...(copy.content as Record<string, unknown>) };
      delete content.blob_ref;
      copy.content = content;
    }
    return copy;
  }

  // --- @agenttool/local-starter bounded read-only notes ---

  listLocalNotes(): SafeLocalNote[] {
    if (!this.notesRoot) return [];
    try {
      const current = lstatSync(this.notesRoot.path);
      if (!current.isDirectory() || current.isSymbolicLink() || !sameFile(current, this.notesRoot.stat)) {
        return [];
      }
    } catch {
      return [];
    }

    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const notes: SafeLocalNote[] = [];
    for (const slot of LOCAL_STARTER_FILES) {
      const target = join(this.notesRoot.path, slot.name);
      const read = readRegularFileBounded(target, slot.maxBytes);
      if (!read) continue;
      let content: string;
      try {
        content = decoder.decode(read.bytes);
        if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(content)) continue;
      } catch {
        continue;
      }
      notes.push({
        name: slot.name,
        bytes: read.bytes.byteLength,
        sha256: createHash("sha256").update(read.bytes).digest("hex"),
        modified_at: read.stat.mtime.toISOString(),
        mtime_sec: Math.floor(read.stat.mtimeMs / 1000),
        content,
      });
    }
    return notes;
  }

  formatWorkspaceStatusText(ws: WorkspaceRecord): string {
    const tasks = this.listTasks(ws.id);
    const sessions = this.listSafeSessions(ws.id);
    const reports = this.listReports(ws.id);
    const anchor = this.computeAnchorSummary(ws);
    const counts = { open: 0, claimed: 0, blocked: 0, completed: 0 };
    for (const t of tasks) counts[t.status] += 1;
    const activeSessions = sessions.filter((s) => s.status === "active").length;
    return [
      `workspace: ${sanitizeLine(ws.id, 64)} (${sanitizeLine(ws.name, 80)})`,
      `boundary: authority=none settlement=none automatic_action=never read_only=true`,
      `journal_head: seq=${ws.event_head_sequence} hash=${sanitizeLine(ws.event_head_hash, 64)}`,
      `anchor: ${anchor.status}`,
      `sessions: total=${sessions.length} active=${activeSessions}`,
      `tasks: open=${counts.open} claimed=${counts.claimed} blocked=${counts.blocked} completed=${counts.completed}`,
      `reports: total=${reports.length}`,
      "",
    ].join("\n");
  }

  formatLatestReportsText(ws: WorkspaceRecord): string {
    const reports = this.listReports(ws.id);
    const header = `# AgentTool Collab Reports (workspace=${sanitizeLine(ws.id, 64)}, authority=none, automatic_action=never)\n`;
    if (reports.length === 0) return `${header}(no reports)\n`;
    const lines = reports.slice(-25).map((r) => {
      const actor = sanitizeLine(r.from_actor, 64);
      const body = sanitizeLine(r.body, 240);
      return `[seq=${r.event_sequence}] [${r.kind}/${r.relation}/${r.confidence}] ${actor}: ${body}`;
    });
    return `${header}${lines.join("\n")}\n`;
  }
}
