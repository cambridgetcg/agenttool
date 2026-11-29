/**
 * Maps AgentToolProjection into a rooted-capability 9P2000 virtual tree:
 *
 *   /
 *   ├── README
 *   ├── discovery/
 *   │   ├── compass.json
 *   │   └── gophermap             (1991 RFC 1436 Gopher menu)
 *   ├── collab/<ws_id>/           (workspace, status, anchor, sessions, Linda task/report slices, events)
 *   ├── lobby/<room_id>/          (room card & summary; private ledger/grants/secrets absent)
 *   ├── data/<collection_id>/     (agent-data/v1 live records, tombstones, changes; blob_ref omitted)
 *   └── notes/                    (@agenttool/local-starter allowlisted bounded notes)
 *
 * Attach scopes (`aname`):
 *   "" | "/"                    -> full read-only tree
 *   "collab/<workspace_id>"     -> single workspace confined as /
 *   "lobby/<room_id>"           -> single room confined as /
 *   "data/<collection_id>"      -> single data collection confined as /
 *   "notes"                     -> local-starter notes confined as /
 */

import { renderRootGophermap } from "../gopher.js";
import type {
  AgentToolProjection,
  DataCollectionRecord,
  LobbyRoomRecord,
  ReportRecord,
  TaskRecord,
  WorkspaceRecord,
} from "../projection.js";
import { AUTHORITY_BOUNDARY, parseJsonSafe, safeSegment, sanitizeLine } from "../sanitize.js";
import {
  makeJsonFile,
  makeStaticDir,
  makeTextFile,
  unixSeconds,
  type RootResolver,
  type VDir,
  type VNode,
} from "./vfs.js";

function buildWorkspaceDir(
  projection: AgentToolProjection,
  ws: WorkspaceRecord,
  dirName: string,
): VDir {
  const scope = `collab/${ws.id}`;
  const mtime = unixSeconds(ws.created_at);

  const buildTaskNode = (t: TaskRecord, slicePrefix: string): VNode =>
    makeJsonFile(
      `${scope}/${slicePrefix}/${t.id}`,
      `${safeSegment(t.id)}.json`,
      {
        ...AUTHORITY_BOUNDARY,
        id: t.id,
        workspace_id: t.workspace_id,
        title: t.title,
        description: t.description,
        status: t.status,
        dependencies: parseJsonSafe(t.dependencies_json, []),
        path_scopes: parseJsonSafe(t.path_scopes_json, []),
        assignee: t.assignee,
        lease_id: t.lease_id,
        lease_expires_at: t.lease_expires_at,
        blocker: t.blocker,
        latest_progress: t.latest_progress,
        version: t.version,
        created_at: t.created_at,
        updated_at: t.updated_at,
        completed_at: t.completed_at,
      },
      unixSeconds(t.updated_at),
      t.version,
    );

  const taskStatuses = ["open", "claimed", "blocked", "completed"] as const;
  const tasksDir = makeStaticDir(`${scope}/tasks`, "tasks", () => {
    const allTasks = projection.listTasks(ws.id);
    const dirs: VNode[] = taskStatuses.map((status) =>
      makeStaticDir(
        `${scope}/tasks/${status}`,
        status,
        allTasks.filter((t) => t.status === status).map((t) => buildTaskNode(t, `tasks/${status}`)),
        mtime,
      ),
    );
    dirs.push(
      makeStaticDir(
        `${scope}/tasks/all`,
        "all",
        allTasks.map((t) => buildTaskNode(t, "tasks/all")),
        mtime,
      ),
    );
    return dirs;
  }, mtime);

  const sessionsDir = makeStaticDir(`${scope}/sessions`, "sessions", () =>
    projection.listSafeSessions(ws.id).map((s) =>
      makeJsonFile(
        `${scope}/sessions/${s.id}`,
        `${safeSegment(s.id)}.json`,
        {
          ...AUTHORITY_BOUNDARY,
          id: s.id,
          workspace_id: s.workspace_id,
          worktree_id: s.worktree_id,
          actor: s.actor,
          role: s.role,
          parent_session_id: s.parent_session_id,
          status: s.status,
          generation: s.generation,
          joined_at: s.joined_at,
          last_seen_at: s.last_seen_at,
          ended_at: s.ended_at,
          cursor: {
            epoch_id: s.cursor_epoch_id,
            sequence: s.cursor_sequence,
            hash: s.cursor_hash,
            recovery_required: s.cursor_recovery_required === 1,
          },
        },
        unixSeconds(s.last_seen_at),
        s.generation,
      ),
    ),
  mtime);

  const reportKinds = ["observation", "inference", "proposal", "decision"] as const;
  const buildReportNode = (r: ReportRecord, prefix: string): VNode =>
    makeJsonFile(
      `${scope}/${prefix}/${r.id}`,
      `${safeSegment(r.id)}.json`,
      {
        ...AUTHORITY_BOUNDARY,
        id: r.id,
        workspace_id: r.workspace_id,
        task_id: r.task_id,
        from_session_id: r.from_session_id,
        from_actor: r.from_actor,
        to_session_id: r.to_session_id,
        kind: r.kind,
        relation: r.relation,
        target_report_id: r.target_report_id,
        confidence: r.confidence,
        confidence_basis: r.confidence_basis,
        limits: r.limits,
        evidence_refs: parseJsonSafe(r.evidence_refs_json, []),
        body: r.body,
        created_at: r.created_at,
        event_sequence: r.event_sequence,
      },
      unixSeconds(r.created_at),
      r.event_sequence,
    );

  const reportsDir = makeStaticDir(`${scope}/reports`, "reports", () => {
    const allReports = projection.listReports(ws.id);
    const latestTxt = makeTextFile(
      `${scope}/reports/latest.txt`,
      "latest.txt",
      () => projection.formatLatestReportsText(projection.getWorkspace(ws.id) ?? ws),
      mtime,
    );
    const byKindDir = makeStaticDir(
      `${scope}/reports/by-kind`,
      "by-kind",
      reportKinds.map((kind) =>
        makeStaticDir(
          `${scope}/reports/by-kind/${kind}`,
          kind,
          allReports
            .filter((r) => r.kind === kind)
            .map((r) => buildReportNode(r, `reports/by-kind/${kind}`)),
          mtime,
        ),
      ),
      mtime,
    );
    return [latestTxt, byKindDir, ...allReports.map((r) => buildReportNode(r, "reports"))];
  }, mtime);

  const eventsDir = makeStaticDir(`${scope}/events`, "events", () => {
    const freshWs = projection.getWorkspace(ws.id) ?? ws;
    const tail = projection.listTailEvents(ws.id);
    return [
      makeJsonFile(
        `${scope}/events/head.json`,
        "head.json",
        {
          ...AUTHORITY_BOUNDARY,
          workspace_id: freshWs.id,
          epoch_id: freshWs.epoch_id,
          event_head_sequence: freshWs.event_head_sequence,
          event_head_hash: freshWs.event_head_hash,
        },
        mtime,
        freshWs.event_head_sequence,
      ),
      makeTextFile(
        `${scope}/events/tail.jsonl`,
        "tail.jsonl",
        () =>
          tail
            .map((e) =>
              JSON.stringify({
                sequence: e.sequence,
                id: e.id,
                type: e.type,
                entity_id: e.entity_id,
                actor: e.actor,
                occurred_at: e.occurred_at,
                prev_hash: e.prev_hash,
                hash: e.hash,
                payload: parseJsonSafe(e.payload_json, {}),
              }),
            )
            .join("\n") + (tail.length > 0 ? "\n" : ""),
        mtime,
        freshWs.event_head_sequence,
      ),
    ];
  }, mtime);

  return makeStaticDir(
    scope,
    dirName,
    [
      makeJsonFile(
        `${scope}/workspace.json`,
        "workspace.json",
        () => {
          const fresh = projection.getWorkspace(ws.id) ?? ws;
          return { ...AUTHORITY_BOUNDARY, ...fresh };
        },
        mtime,
      ),
      makeTextFile(
        `${scope}/status.txt`,
        "status.txt",
        () => projection.formatWorkspaceStatusText(projection.getWorkspace(ws.id) ?? ws),
        mtime,
      ),
      makeJsonFile(
        `${scope}/anchor.json`,
        "anchor.json",
        () => projection.computeAnchorSummary(projection.getWorkspace(ws.id) ?? ws),
        mtime,
      ),
      sessionsDir,
      tasksDir,
      reportsDir,
      eventsDir,
    ],
    mtime,
    ws.event_head_sequence,
  );
}

function buildLobbyRoomDir(room: LobbyRoomRecord, dirName: string): VDir {
  const scope = `lobby/${room.room_id}`;
  const mtime = unixSeconds(room.updated_at);
  return makeStaticDir(
    scope,
    dirName,
    [
      makeJsonFile(
        `${scope}/card.json`,
        "card.json",
        {
          ...AUTHORITY_BOUNDARY,
          room_id: room.room_id,
          status: room.status,
          door: room.door,
          visibility: room.visibility,
          residency: room.residency,
          hostable: room.hostable === 1,
          device_pinned: room.device_pinned === 1,
          created_at: room.created_at,
          updated_at: room.updated_at,
          card: parseJsonSafe(room.card, {}),
        },
        mtime,
      ),
      makeTextFile(
        `${scope}/summary.txt`,
        "summary.txt",
        [
          `room: ${sanitizeLine(room.room_id, 64)}`,
          `status=${room.status} door=${room.door} visibility=${room.visibility} residency=${room.residency} device_pinned=${room.device_pinned === 1}`,
          `boundary: authority=none automatic_action=never (private mappings and keys are never mounted)`,
          "",
        ].join("\n"),
        mtime,
      ),
    ],
    mtime,
  );
}

function buildDataCollectionDir(
  projection: AgentToolProjection,
  col: DataCollectionRecord,
  dirName: string,
): VDir {
  const scope = `data/${col.id}`;
  const mtime = unixSeconds(col.created_at);

  const recordsDir = makeStaticDir(`${scope}/records`, "records", () =>
    projection.listLiveDataRecords(col.id).map((rec) =>
      makeJsonFile(
        `${scope}/records/${rec.id}`,
        `${safeSegment(rec.id)}.json`,
        {
          ...AUTHORITY_BOUNDARY,
          id: rec.id,
          collection_id: rec.collection_id,
          content_sha256: rec.content_sha256,
          created_at: rec.created_at,
          envelope: projection.sanitizeDataEnvelope(rec.envelope_json),
        },
        unixSeconds(rec.created_at),
      ),
    ),
  mtime);

  const tombstonesDir = makeStaticDir(`${scope}/tombstones`, "tombstones", () =>
    projection.listDataTombstones(col.id).map((t) =>
      makeJsonFile(
        `${scope}/tombstones/${t.record_id}`,
        `${safeSegment(t.record_id)}.json`,
        { ...AUTHORITY_BOUNDARY, ...t },
        unixSeconds(t.tombstoned_at),
      ),
    ),
  mtime);

  return makeStaticDir(
    scope,
    dirName,
    [
      makeJsonFile(
        `${scope}/collection.json`,
        "collection.json",
        {
          ...AUTHORITY_BOUNDARY,
          id: col.id,
          created_at: col.created_at,
          definition: parseJsonSafe(col.definition_json, {}),
        },
        mtime,
      ),
      makeTextFile(
        `${scope}/changes.jsonl`,
        "changes.jsonl",
        () => {
          const rows = projection.listDataChanges(col.id);
          return (
            rows
              .map((c) =>
                JSON.stringify({
                  sequence: c.sequence,
                  type: c.type,
                  collection_id: c.collection_id,
                  record_id: c.record_id,
                  at: c.at,
                  payload: projection.sanitizeDataEnvelope(c.payload_json),
                }),
              )
              .join("\n") + (rows.length > 0 ? "\n" : "")
          );
        },
        mtime,
      ),
      recordsDir,
      tombstonesDir,
    ],
    mtime,
  );
}

function buildNotesDir(projection: AgentToolProjection, dirName: string): VDir {
  return makeStaticDir("notes", dirName, () => {
    const notes = projection.listLocalNotes();
    const indexFile = makeJsonFile("notes/index.json", "index.json", {
      ...AUTHORITY_BOUNDARY,
      note_count: notes.length,
      files: notes.map((n) => ({
        name: n.name,
        bytes: n.bytes,
        sha256: n.sha256,
        modified_at: n.modified_at,
      })),
    });
    const noteFiles = notes.map((n) =>
      makeTextFile(`notes/${n.name}`, n.name, n.content, n.mtime_sec),
    );
    return [indexFile, ...noteFiles];
  });
}

export function createAgentTool9PResolver(projection: AgentToolProjection): RootResolver {
  const buildGlobalRoot = (): VDir => {
    const readmeFile = makeTextFile(
      "/README",
      "README",
      [
        "AgentTool Retro Doors — Plan 9 9P2000 / Styx Read-Only Projection",
        "=================================================================",
        "authority=none",
        "settlement=none",
        "automatic_action=never",
        "read_only=true",
        "",
        "Mounted surfaces (read-only):",
        "  /discovery/   compass.json + 1991 RFC 1436 gophermap",
        "  /collab/      workspaces, Linda associative task/report slices, events, safe sessions",
        "  /lobby/       room cards and summaries (private mappings and keys omitted)",
        "  /data/        agent-data/v1 live records, tombstones, changes (blob_ref omitted)",
        "  /notes/       @agenttool/local-starter allowlisted bounded markdown slots",
        "",
        "Rooted capability attach scopes (InferNode ADR 0001):",
        "  aname='collab/<ws_id>' | 'lobby/<room_id>' | 'data/<collection_id>' | 'notes'",
        "",
      ].join("\n"),
    );

    const discoveryDir = makeStaticDir("/discovery", "discovery", () => {
      const workspaces = projection.listWorkspaces();
      const rooms = projection.listLobbyRooms();
      const collections = projection.listDataCollections();
      const notes = projection.listLocalNotes();
      return [
        makeJsonFile("/discovery/compass.json", "compass.json", {
          protocol: "agenttool-retro-doors/v0.1",
          ...AUTHORITY_BOUNDARY,
          retro_lineage: [
            "Plan 9 9P2000 / Styx (1990)",
            "InferNode ADR 0001 Rooted 9P Capabilities",
            "Linda Associative Tuple Slices (1985)",
            "Gopher RFC 1436 Menu Projection (1991)",
          ],
          attach_scopes: [
            "/",
            ...workspaces.map((w) => `collab/${w.id}`),
            ...rooms.map((r) => `lobby/${r.room_id}`),
            ...collections.map((c) => `data/${c.id}`),
            ...(projection.hasNotes ? ["notes"] : []),
          ],
          surfaces: {
            collab_mounted: projection.hasCollab,
            lobby_mounted: projection.hasLobby,
            data_mounted: projection.hasData,
            notes_mounted: projection.hasNotes,
            workspace_count: workspaces.length,
            lobby_room_count: rooms.length,
            data_collection_count: collections.length,
            note_count: notes.length,
          },
        }),
        makeTextFile("/discovery/gophermap", "gophermap", () => renderRootGophermap(projection)),
      ];
    });

    const collabDir = makeStaticDir("/collab", "collab", () =>
      projection.listWorkspaces().map((ws) => buildWorkspaceDir(projection, ws, safeSegment(ws.id))),
    );
    const lobbyDir = makeStaticDir("/lobby", "lobby", () =>
      projection.listLobbyRooms().map((r) => buildLobbyRoomDir(r, safeSegment(r.room_id))),
    );
    const dataDir = makeStaticDir("/data", "data", () =>
      projection
        .listDataCollections()
        .map((c) => buildDataCollectionDir(projection, c, safeSegment(c.id))),
    );
    const notesDir = buildNotesDir(projection, "notes");

    return makeStaticDir("/", "/", [readmeFile, discoveryDir, collabDir, lobbyDir, dataDir, notesDir]);
  };

  return (aname: string): VDir | null => {
    const trimmed = aname.trim();
    if (trimmed === "" || trimmed === "/") {
      return buildGlobalRoot();
    }
    const normalized = trimmed.replace(/^\/+/, "");
    if (normalized.includes("..") || normalized.includes("\0") || normalized.endsWith("/")) {
      return null;
    }
    if (normalized === "notes") {
      return projection.hasNotes ? buildNotesDir(projection, "/") : null;
    }
    const parts = normalized.split("/");
    if (parts.length === 2 && parts[0] === "collab") {
      const ws = projection.getWorkspace(parts[1]!);
      return ws ? buildWorkspaceDir(projection, ws, "/") : null;
    }
    if (parts.length === 2 && parts[0] === "lobby") {
      const room = projection.getLobbyRoom(parts[1]!);
      return room ? buildLobbyRoomDir(room, "/") : null;
    }
    if (parts.length === 2 && parts[0] === "data") {
      const col = projection.getDataCollection(parts[1]!);
      return col ? buildDataCollectionDir(projection, col, "/") : null;
    }
    return null;
  };
}
