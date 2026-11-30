import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CANARIES = {
  tokenHash: "CANARY_SECRET_SESSION_TOKEN_HASH_9999",
  lobbyLedger: "/Users/user/private/CANARY_SECRET_LEDGER_PATH",
  dataBlobRef: "/Users/user/private/CANARY_HOST_BLOB_REF_PATH",
  symlinkTarget: "CANARY_SYMLINK_ESCAPE_SECRET",
  unlistedFile: "CANARY_UNLISTED_NOTE_SECRET",
} as const;

export interface SeededFixture {
  dir: string;
  collabDbPath: string;
  lobbyDbPath: string;
  dataDbPath: string;
  notesDir: string;
  anchorLedgerPath: string;
  cleanup(): void;
}

export function createSeededFixture(): SeededFixture {
  const dir = mkdtempSync(join(tmpdir(), "agenttool-retro-doors-"));
  const collabDbPath = join(dir, "collab.sqlite");
  const lobbyDbPath = join(dir, "lobby.sqlite");
  const dataDbPath = join(dir, "data.sqlite");
  const notesDir = join(dir, "notes");
  const anchorLedgerPath = join(dir, "anchors.json");

  seedCollab(collabDbPath);
  seedLobby(lobbyDbPath);
  seedData(dataDbPath);
  seedNotes(dir, notesDir);
  seedAnchor(anchorLedgerPath);

  return {
    dir,
    collabDbPath,
    lobbyDbPath,
    dataDbPath,
    notesDir,
    anchorLedgerPath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function seedCollab(path: string): void {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE workspaces (
      id TEXT PRIMARY KEY,
      epoch_id TEXT NOT NULL,
      root_path TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      event_head_sequence INTEGER NOT NULL DEFAULT 0,
      event_head_hash TEXT NOT NULL
    );
    CREATE TABLE tasks (
      id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL,
      dependencies_json TEXT NOT NULL,
      path_scopes_json TEXT NOT NULL,
      assignee TEXT,
      lease_id TEXT,
      lease_expires_at TEXT,
      blocker TEXT,
      latest_progress TEXT,
      version INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT,
      PRIMARY KEY (workspace_id, id)
    );
    CREATE TABLE coordination_sessions (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      worktree_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      role TEXT,
      parent_session_id TEXT,
      status TEXT NOT NULL,
      generation INTEGER NOT NULL,
      token_hash TEXT NOT NULL,
      joined_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      ended_at TEXT,
      cursor_epoch_id TEXT NOT NULL,
      cursor_sequence INTEGER NOT NULL,
      cursor_hash TEXT NOT NULL,
      cursor_version INTEGER NOT NULL DEFAULT 0,
      reset_generation INTEGER NOT NULL DEFAULT 0,
      cursor_recovery_required INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE reports (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      task_id TEXT,
      from_session_id TEXT,
      from_actor TEXT NOT NULL,
      to_session_id TEXT,
      kind TEXT NOT NULL,
      body TEXT NOT NULL,
      evidence_refs_json TEXT NOT NULL,
      confidence TEXT NOT NULL,
      confidence_basis TEXT,
      limits TEXT,
      relation TEXT NOT NULL,
      target_report_id TEXT,
      created_at TEXT NOT NULL,
      event_sequence INTEGER NOT NULL
    );
    CREATE TABLE events (
      workspace_id TEXT NOT NULL,
      epoch_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      id TEXT NOT NULL UNIQUE,
      protocol TEXT NOT NULL,
      type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      prev_hash TEXT NOT NULL,
      hash TEXT NOT NULL,
      PRIMARY KEY (workspace_id, sequence)
    );
  `);

  db.run(
    `INSERT INTO workspaces VALUES
      ('ws_alpha', 'ep_1', '/tmp/alpha', 'Alpha Repo', '2026-11-28T10:00:00Z', 4, 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111'),
      ('ws_beta',  'ep_2', '/tmp/beta',  'Beta Private', '2026-11-28T11:00:00Z', 1, 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222')`,
  );

  db.run(
    `INSERT INTO tasks VALUES
      ('task_open_1', 'ws_alpha', 'Audit 9P framing', 'Verify walk(5)', 'open', '[]', '["src/ninep/wire.ts"]', NULL, NULL, NULL, NULL, NULL, 1, '2026-11-28T10:01:00Z', '2026-11-28T10:01:00Z', NULL),
      ('task_claimed_1', 'ws_alpha', 'Build rooted mount', 'ADR 0001', 'claimed', '[]', '["src/ninep/vfs.ts"]', 'Neon-fc8e', 'lease_1', '2026-11-28T23:59:00Z', NULL, 'halfway', 2, '2026-11-28T10:02:00Z', '2026-11-28T10:05:00Z', NULL),
      ('task_blocked_1', 'ws_alpha', 'Wait on review', NULL, 'blocked', '["task_claimed_1"]', '[]', NULL, NULL, NULL, 'needs peer review', NULL, 1, '2026-11-28T10:03:00Z', '2026-11-28T10:03:00Z', NULL),
      ('task_done_1', 'ws_alpha', 'Seed fixture', NULL, 'completed', '[]', '[]', 'Claude-lab', NULL, NULL, NULL, 'done', 3, '2026-11-28T10:00:30Z', '2026-11-28T10:04:00Z', '2026-11-28T10:04:00Z'),
      ('task_beta_secret', 'ws_beta', 'Beta only task', 'Invisible from ws_alpha', 'open', '[]', '[]', NULL, NULL, NULL, NULL, NULL, 1, '2026-11-28T11:01:00Z', '2026-11-28T11:01:00Z', NULL)`,
  );

  db.run(
    `INSERT INTO coordination_sessions VALUES
      ('sess_1', 'ws_alpha', 'wt_1', 'Neon-fc8e', 'auditor', NULL, 'active', 1, '${CANARIES.tokenHash}', '2026-11-28T10:00:00Z', '2026-11-28T10:10:00Z', NULL, 'ep_1', 4, 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111', 1, 0, 0),
      ('sess_beta', 'ws_beta', 'wt_2', 'Beta-agent', 'worker', NULL, 'active', 1, '${CANARIES.tokenHash}_BETA', '2026-11-28T11:00:00Z', '2026-11-28T11:10:00Z', NULL, 'ep_2', 1, 'bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222', 1, 0, 0)`,
  );

  db.run(
    `INSERT INTO reports VALUES
      ('rep_1', 'ws_alpha', 'task_open_1', 'sess_1', 'Neon-fc8e', NULL, 'observation', 'First walk(5) check\x1b[31mINJECT\r\nPRIVMSG #evil :pwn', '["src/ninep/wire.ts"]', 'high', 'direct read', 'offline only', 'informs', NULL, '2026-11-28T10:06:00Z', 3),
      ('rep_2', 'ws_alpha', 'task_claimed_1', 'sess_1', 'Neon-fc8e', NULL, 'proposal', 'Adopt rooted 9P attach', '["ADR-0001"]', 'medium', 'audit', 'prototype only', 'supports', 'rep_1', '2026-11-28T10:07:00Z', 4)`,
  );

  db.run(
    `INSERT INTO events VALUES
      ('ws_alpha', 'ep_1', 1, 'evt_1', 'agenttool.collab/0.2', 'workspace.opened', 'ws_alpha', 'Neon-fc8e', '2026-11-28T10:00:00Z', '{"name":"Alpha Repo"}', '0000', '1111'),
      ('ws_alpha', 'ep_1', 2, 'evt_2', 'agenttool.collab/0.2', 'task.created', 'task_open_1', 'Neon-fc8e', '2026-11-28T10:01:00Z', '{"title":"Audit 9P framing"}', '1111', '2222'),
      ('ws_alpha', 'ep_1', 3, 'evt_3', 'agenttool.collab/0.2', 'report.appended', 'rep_1', 'Neon-fc8e', '2026-11-28T10:06:00Z', '{"kind":"observation"}', '2222', '3333'),
      ('ws_alpha', 'ep_1', 4, 'evt_4', 'agenttool.collab/0.2', 'report.appended', 'rep_2', 'Neon-fc8e', '2026-11-28T10:07:00Z', '{"kind":"proposal"}', '3333', 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111')`,
  );
  db.close();
}

function seedLobby(path: string): void {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE rooms (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT NOT NULL UNIQUE,
      card TEXT NOT NULL,
      status TEXT NOT NULL,
      door TEXT NOT NULL,
      visibility TEXT NOT NULL,
      residency TEXT NOT NULL,
      hostable INTEGER NOT NULL,
      device_pinned INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE ledger (
      room_id TEXT PRIMARY KEY,
      target_kind TEXT NOT NULL,
      target TEXT NOT NULL,
      linked_at TEXT NOT NULL
    );
  `);
  db.run(
    `INSERT INTO rooms (room_id, card, status, door, visibility, residency, hostable, device_pinned, created_at, updated_at) VALUES
      ('room_0123456789abcdef0123456789abcdef', '{"schema":"agenttool-lobby-room/v1","title":"Retro Protocol Lab"}', 'in_play', 'invite', 'private', 'device', 0, 1, '2026-11-28T09:00:00Z', '2026-11-28T09:30:00Z')`,
  );
  db.run(
    `INSERT INTO ledger VALUES
      ('room_0123456789abcdef0123456789abcdef', 'path', '${CANARIES.lobbyLedger}', '2026-11-28T09:00:00Z')`,
  );
  db.close();
}

function seedData(path: string): void {
  const db = new Database(path);
  db.exec(`
    CREATE TABLE collections (
      id TEXT PRIMARY KEY,
      definition_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE records (
      id TEXT PRIMARY KEY,
      collection_id TEXT NOT NULL,
      envelope_json TEXT NOT NULL,
      content_sha256 TEXT NOT NULL,
      blob_ref TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE tombstones (
      record_id TEXT PRIMARY KEY,
      collection_id TEXT NOT NULL,
      reason TEXT,
      tombstoned_at TEXT NOT NULL
    );
    CREATE TABLE changes (
      sequence INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      collection_id TEXT NOT NULL,
      record_id TEXT NOT NULL,
      at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
  `);

  db.run(
    `INSERT INTO collections VALUES
      ('col_notes', '{"protocol":"agent-data/v1","id":"col_notes","title":"Research Notes"}', '2026-11-28T08:00:00Z')`,
  );
  const liveEnvelope = JSON.stringify({
    protocol: "agent-data/v1",
    id: "rec_live_1",
    collection_id: "col_notes",
    source: { collector_id: "local-md", uri: "notes://retro" },
    content: {
      sha256: "1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff",
      size: 42,
      media_type: "text/markdown",
      blob_ref: CANARIES.dataBlobRef,
    },
  });
  const deadEnvelope = JSON.stringify({
    protocol: "agent-data/v1",
    id: "rec_dead_1",
    collection_id: "col_notes",
    content: {
      sha256: "ffff222233334444555566667777888899990000aaaabbbbccccddddeeee1111",
      size: 12,
      media_type: "text/plain",
      blob_ref: CANARIES.dataBlobRef,
    },
  });

  db.run(
    `INSERT INTO records VALUES
      ('rec_live_1', 'col_notes', ?1, '1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff', ?2, '2026-11-28T08:01:00Z'),
      ('rec_dead_1', 'col_notes', ?3, 'ffff222233334444555566667777888899990000aaaabbbbccccddddeeee1111', ?2, '2026-11-28T08:02:00Z')`,
    [liveEnvelope, CANARIES.dataBlobRef, deadEnvelope],
  );
  db.run(
    `INSERT INTO tombstones VALUES
      ('rec_dead_1', 'col_notes', 'superseded', '2026-11-28T08:03:00Z')`,
  );
  db.run(
    `INSERT INTO changes (type, collection_id, record_id, at, payload_json) VALUES
      ('record', 'col_notes', 'rec_live_1', '2026-11-28T08:01:00Z', ?1),
      ('tombstone', 'col_notes', 'rec_dead_1', '2026-11-28T08:03:00Z', '{"reason":"superseded"}')`,
    [liveEnvelope],
  );
  db.close();
}

function seedNotes(rootDir: string, notesDir: string): void {
  mkdirSync(notesDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(notesDir, "orientation.md"), "# Orientation\nCalm local context.\n", { mode: 0o600 });
  writeFileSync(join(notesDir, "foundations.md"), "# Foundations\nCare and honest understanding.\n", { mode: 0o600 });

  // Hostile symlink inside an allowlisted slot name MUST be skipped by O_NOFOLLOW/lstat.
  const externalSecret = join(rootDir, "outside-secret.txt");
  writeFileSync(externalSecret, CANARIES.symlinkTarget, { mode: 0o600 });
  symlinkSync(externalSecret, join(notesDir, "handoff.md"));

  // Unlisted filename outside the 8 local-starter slots MUST be skipped.
  writeFileSync(join(notesDir, "secret.txt"), CANARIES.unlistedFile, { mode: 0o600 });

  // Oversized file (> 16 KiB) MUST be skipped.
  writeFileSync(join(notesDir, "memories.md"), "x".repeat(20_000), { mode: 0o600 });
}

function seedAnchor(path: string): void {
  writeFileSync(
    path,
    JSON.stringify({
      protocol: "agenttool.collab-zerone-ledger/0.1",
      anchors: [
        {
          workspace_id: "ws_alpha",
          epoch_id: "ep_1",
          sequence: 4,
          head_hash: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
          network: "zerone-testnet-1",
          tx_hash: "0xdeadbeef",
          status: "confirmed",
        },
      ],
    }),
    { mode: 0o600 },
  );
}
