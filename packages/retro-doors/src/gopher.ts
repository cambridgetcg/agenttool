/**
 * 1991 Gopher (RFC 1436) read-only menu & selector projection over local
 * AgentTool state.
 *
 * Used both as `/discovery/gophermap` inside the 9P2000 door and as a
 * standalone read-only RFC 1436 Gopher selector server (stdio or loopback TCP).
 */

import net from "node:net";
import type { AgentToolProjection } from "./projection.js";
import { isLoopbackHost, safeSegment, sanitizeLine } from "./sanitize.js";

const MAX_SELECTOR_BYTES = 255;

export interface GopherHostInfo {
  host?: string;
  port?: number;
}

function gopherItem(
  type: "i" | "0" | "1" | "3",
  display: string,
  selector: string,
  host: string,
  port: number,
): string {
  const safeDisplay = sanitizeLine(display, 120).replace(/\t/g, " ");
  const safeSel = selector.replace(/[\r\n\t\u0000]/g, "");
  return `${type}${safeDisplay}\t${safeSel}\t${host}\t${port}\r\n`;
}

function infoLine(text: string): string {
  return gopherItem("i", text, "fake", "error.host", 1);
}

export function renderRootGophermap(
  projection: AgentToolProjection,
  info: GopherHostInfo = {},
): string {
  const host = info.host ?? "127.0.0.1";
  const port = info.port ?? 7070;
  const workspaces = projection.listWorkspaces();
  const rooms = projection.listLobbyRooms();
  const collections = projection.listDataCollections();
  const notes = projection.listLocalNotes();

  const lines: string[] = [
    infoLine("AgentTool Retro Doors — RFC 1436 Gopher Discovery (1991)"),
    infoLine("authority=none | settlement=none | automatic_action=never | read_only=true"),
    infoLine("--------------------------------------------------------------------------"),
    gopherItem("0", "Boundary notice (/README)", "/README", host, port),
    gopherItem("0", "Discovery compass (/discovery/compass.json)", "/discovery/compass.json", host, port),
    infoLine(""),
    infoLine(`Collab Workspaces (${workspaces.length}):`),
  ];

  for (const ws of workspaces) {
    const seg = safeSegment(ws.id);
    lines.push(
      gopherItem(
        "1",
        `[collab] ${ws.name} (${ws.id}) seq=${ws.event_head_sequence}`,
        `/collab/${seg}`,
        host,
        port,
      ),
    );
    lines.push(gopherItem("0", `  status.txt (${ws.id})`, `/collab/${seg}/status.txt`, host, port));
    lines.push(gopherItem("0", `  reports/latest.txt (${ws.id})`, `/collab/${seg}/reports/latest.txt`, host, port));
  }

  lines.push(infoLine(""));
  lines.push(infoLine(`Lobby Rooms (${rooms.length}):`));
  for (const room of rooms) {
    const seg = safeSegment(room.room_id);
    lines.push(
      gopherItem(
        "0",
        `[lobby] ${room.room_id} [${room.residency}/${room.status}]`,
        `/lobby/${seg}/summary.txt`,
        host,
        port,
      ),
    );
  }

  lines.push(infoLine(""));
  lines.push(infoLine(`Local Data Collections (${collections.length}):`));
  for (const col of collections) {
    const seg = safeSegment(col.id);
    lines.push(gopherItem("1", `[data] ${col.id}`, `/data/${seg}`, host, port));
  }

  lines.push(infoLine(""));
  lines.push(infoLine(`Local Starter Notes (${notes.length}):`));
  for (const note of notes) {
    lines.push(gopherItem("0", `[notes] ${note.name} (${note.bytes} B)`, `/notes/${note.name}`, host, port));
  }

  lines.push(".\r\n");
  return lines.join("");
}

/**
 * Resolve one RFC 1436 Gopher selector into a strictly read-only response.
 */
export function resolveGopherSelector(
  projection: AgentToolProjection,
  rawSelector: string,
  info: GopherHostInfo = {},
): string {
  const host = info.host ?? "127.0.0.1";
  const port = info.port ?? 7070;

  if (Buffer.byteLength(rawSelector, "utf8") > MAX_SELECTOR_BYTES) {
    return `${gopherItem("3", "selector too long", "error", "error.host", 1)}.\r\n`;
  }
  const selector = rawSelector.replace(/\r?\n$/, "").split("\t")[0] ?? "";
  if (selector.includes("..") || selector.includes("\0") || selector.includes("\\")) {
    return `${gopherItem("3", "forbidden selector (authority=none)", "error", "error.host", 1)}.\r\n`;
  }

  if (selector === "" || selector === "/" || selector === "/discovery/gophermap") {
    return renderRootGophermap(projection, { host, port });
  }

  if (selector === "/README") {
    return [
      "AgentTool Retro Doors — Read-Only Gopher Door (RFC 1436)",
      "authority=none",
      "settlement=none",
      "automatic_action=never",
      "read_only=true",
      "",
    ].join("\r\n");
  }

  if (selector === "/discovery/compass.json") {
    return (
      JSON.stringify(
        {
          protocol: "agenttool-retro-doors/v0.1",
          authority: "none",
          settlement: "none",
          automatic_action: "never",
          read_only: true,
          workspaces: projection.listWorkspaces().map((w) => w.id),
          lobby_rooms: projection.listLobbyRooms().map((r) => r.room_id),
          data_collections: projection.listDataCollections().map((c) => c.id),
          local_notes: projection.listLocalNotes().map((n) => n.name),
        },
        null,
        2,
      ) + "\n"
    );
  }

  const parts = selector.replace(/^\/+/, "").split("/");
  if (parts[0] === "collab" && parts[1]) {
    const ws = projection.getWorkspace(parts[1]);
    if (!ws) return `${gopherItem("3", `workspace not found: ${parts[1]}`, "error", "error.host", 1)}.\r\n`;
    if (parts.length === 2) {
      const seg = safeSegment(ws.id);
      return [
        infoLine(`Workspace ${ws.id} (${ws.name}) — authority=none, read_only=true`),
        gopherItem("0", "status.txt", `/collab/${seg}/status.txt`, host, port),
        gopherItem("0", "reports/latest.txt", `/collab/${seg}/reports/latest.txt`, host, port),
        gopherItem("0", "anchor.json", `/collab/${seg}/anchor.json`, host, port),
        gopherItem("1", "Back to root", "/", host, port),
        ".\r\n",
      ].join("");
    }
    if (parts.length === 3 && parts[2] === "status.txt") {
      return projection.formatWorkspaceStatusText(ws);
    }
    if (parts.length === 3 && parts[2] === "anchor.json") {
      return `${JSON.stringify(projection.computeAnchorSummary(ws), null, 2)}\n`;
    }
    if (parts.length === 4 && parts[2] === "reports" && parts[3] === "latest.txt") {
      return projection.formatLatestReportsText(ws);
    }
  }

  if (parts[0] === "lobby" && parts[1] && parts[2] === "summary.txt" && parts.length === 3) {
    const room = projection.getLobbyRoom(parts[1]);
    if (!room) return `${gopherItem("3", `room not found: ${parts[1]}`, "error", "error.host", 1)}.\r\n`;
    return [
      `room: ${sanitizeLine(room.room_id, 64)}`,
      `status=${room.status} door=${room.door} visibility=${room.visibility} residency=${room.residency} device_pinned=${room.device_pinned === 1}`,
      `boundary: authority=none automatic_action=never read_only=true`,
      "",
    ].join("\n");
  }

  if (parts[0] === "data" && parts[1] && parts.length === 2) {
    const col = projection.getDataCollection(parts[1]);
    if (!col) return `${gopherItem("3", `collection not found: ${parts[1]}`, "error", "error.host", 1)}.\r\n`;
    const records = projection.listLiveDataRecords(col.id);
    const tombstones = projection.listDataTombstones(col.id);
    return [
      infoLine(`agent-data/v1 collection: ${col.id} (live=${records.length}, tombstones=${tombstones.length})`),
      infoLine("authority=none | read_only=true | raw blob execution forbidden"),
      ...records.map((r) =>
        infoLine(`rec ${r.id} sha256=${r.content_sha256.slice(0, 16)}… created=${r.created_at}`),
      ),
      gopherItem("1", "Back to root", "/", host, port),
      ".\r\n",
    ].join("");
  }

  if (parts[0] === "notes" && parts[1] && parts.length === 2) {
    const note = projection.listLocalNotes().find((n) => n.name === parts[1]);
    if (!note) return `${gopherItem("3", `note not found: ${parts[1]}`, "error", "error.host", 1)}.\r\n`;
    return note.content;
  }

  return `${gopherItem("3", `selector not found: ${sanitizeLine(selector, 80)}`, "error", "error.host", 1)}.\r\n`;
}

export async function startLoopbackGopherServer(
  projection: AgentToolProjection,
  options: { host?: string; port?: number } = {},
): Promise<{ address: string; port: number; close(): Promise<void> }> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  if (!isLoopbackHost(host)) {
    throw new Error(`Refusing non-loopback Gopher bind host ${JSON.stringify(host)}`);
  }

  const server = net.createServer((socket) => {
    let raw = "";
    let handled = false;
    const respond = () => {
      if (handled) return;
      handled = true;
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      const body = resolveGopherSelector(projection, raw, { host, port: actualPort });
      if (!socket.destroyed) socket.end(body);
    };
    socket.setTimeout(5000, () => socket.destroy());
    socket.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
      if (raw.includes("\n") || Buffer.byteLength(raw, "utf8") > MAX_SELECTOR_BYTES + 2) {
        respond();
      }
    });
    socket.once("end", respond);
    socket.on("error", () => socket.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    address: `${host}:${actualPort}`,
    port: actualPort,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
