/**
 * Strictly read-only IRCv3 live watch server projecting local AgentTool state.
 *
 * Channels:
 *   #discovery             — orientation, boundary notice, and available channels
 *   #collab-<ws_slug>      — live Collab workspace (reports as PRIVMSG, events as NOTICE)
 *   #lobby-<room_slug>     — read-only Lobby room card & status
 *
 * Negotiated IRCv3 capabilities (CAP LS 302):
 *   message-tags, server-time, batch, draft/chathistory
 *
 * Security invariants:
 * - Zero mutations: PRIVMSG, NOTICE, TAGMSG, TOPIC writes, MODE writes, KICK,
 *   INVITE, and OPER all fail closed with 404/482/481 citing authority=none.
 * - Never exposes coordination_sessions credentials or lobby private mappings.
 * - Loopback TCP (127.0.0.1 / ::1 / localhost), fresh Unix socket, or stdio pipe only.
 */

import net from "node:net";
import { existsSync } from "node:fs";
import type {
  AgentToolProjection,
  EventRecord,
  LobbyRoomRecord,
  ReportRecord,
  WorkspaceRecord,
} from "../projection.js";
import {
  READ_ONLY_WALL_NOTICE,
  isLoopbackHost,
  parseJsonSafe,
  safeChannelSlug,
  safeIrcNick,
  sanitizeLine,
} from "../sanitize.js";
import {
  IrcLineReader,
  IrcWireError,
  encodeIrcMessage,
  foldIrc,
  isValidIrcNick,
  parseIrcMessage,
  type IrcMessage,
} from "./wire.js";

export const IRC_SERVER_NAME = "agenttool.local";
export const SUPPORTED_CAPS = [
  "message-tags",
  "server-time",
  "batch",
  "draft/chathistory",
] as const;

type SupportedCap = (typeof SUPPORTED_CAPS)[number];

interface ChannelDescriptor {
  readonly name: string;
  readonly kind: "discovery" | "collab" | "lobby";
  readonly workspace?: WorkspaceRecord;
  readonly room?: LobbyRoomRecord;
}

interface HistoryEntry {
  readonly seq: number;
  readonly msgid: string;
  readonly timeIso: string;
  readonly command: "PRIVMSG" | "NOTICE";
  readonly prefix: string;
  readonly text: string;
  readonly extraTags: Record<string, string>;
}

export class IrcWatchSession {
  private nick: string | null = null;
  private user: string | null = null;
  private registered = false;
  private capNegotiating = false;
  private readonly caps = new Set<SupportedCap>();
  private readonly joined = new Map<string, ChannelDescriptor>();
  /** Per-workspace last streamed sequence number for live delta tailing. */
  private readonly workspaceCursor = new Map<string, number>();
  private readonly lineReader = new IrcLineReader();
  private batchCounter = 0;

  constructor(private readonly projection: AgentToolProjection) {}

  get isClosed(): boolean {
    return this.closed;
  }
  private closed = false;

  /**
   * Feed raw UTF-8 text from client and receive outgoing RFC 1459 / IRCv3 lines.
   */
  feed(chunk: string): string[] {
    if (this.closed) return [];
    const lines = this.lineReader.push(chunk);
    const out: string[] = [];
    for (const line of lines) {
      let msg: IrcMessage;
      try {
        msg = parseIrcMessage(line);
      } catch (e) {
        const detail = e instanceof IrcWireError ? e.message : "malformed IRC frame";
        out.push(this.serverMsg("NOTICE", [this.nick ?? "*", `Protocol error: ${detail}`]));
        continue;
      }
      this.handleMessage(msg, out);
      if (this.closed) break;
    }
    return out;
  }

  /**
   * Poll read-only SQLite for new Collab reports/events on every joined
   * workspace channel and emit live IRCv3 PRIVMSG/NOTICE updates.
   */
  pollOnce(): string[] {
    if (!this.registered || this.closed) return [];
    const out: string[] = [];

    for (const chan of this.joined.values()) {
      if (chan.kind !== "collab" || !chan.workspace) continue;
      const wsId = chan.workspace.id;
      const afterSeq = this.workspaceCursor.get(wsId) ?? 0;
      const events = this.projection.listEventsSince(wsId, afterSeq, 100);
      if (events.length === 0) continue;

      const reportsBySeq = new Map<number, ReportRecord>();
      for (const r of this.projection.listReportsSince(wsId, afterSeq, 100)) {
        reportsBySeq.set(r.event_sequence, r);
      }

      let maxSeq = afterSeq;
      for (const evt of events) {
        if (evt.sequence > maxSeq) maxSeq = evt.sequence;
        const entry = this.formatEventOrReport(evt, reportsBySeq.get(evt.sequence));
        out.push(this.renderHistoryEntry(chan.name, entry));
      }
      this.workspaceCursor.set(wsId, maxSeq);
    }
    return out;
  }

  private buildChannels(): Map<string, ChannelDescriptor> {
    const map = new Map<string, ChannelDescriptor>();
    map.set("#discovery", { name: "#discovery", kind: "discovery" });

    const usedNames = new Set<string>(["#discovery"]);
    for (const ws of this.projection.listWorkspaces()) {
      let name = `#collab-${safeChannelSlug(ws.id)}`;
      if (usedNames.has(foldIrc(name))) {
        name = `#collab-${safeChannelSlug(ws.id, 30)}-${usedNames.size}`;
      }
      usedNames.add(foldIrc(name));
      map.set(foldIrc(name), { name, kind: "collab", workspace: ws });
    }

    for (const room of this.projection.listLobbyRooms()) {
      const shortId = room.room_id.startsWith("room_")
        ? room.room_id.slice(5, 17)
        : room.room_id.slice(0, 16);
      let name = `#lobby-${safeChannelSlug(shortId)}`;
      if (usedNames.has(foldIrc(name))) {
        name = `#lobby-${safeChannelSlug(shortId, 28)}-${usedNames.size}`;
      }
      usedNames.add(foldIrc(name));
      map.set(foldIrc(name), { name, kind: "lobby", room });
    }
    return map;
  }

  private serverMsg(command: string, params: string[], tags?: Record<string, string>): string {
    return encodeIrcMessage({
      prefix: IRC_SERVER_NAME,
      command,
      params,
      tags: this.filterTags(tags),
    });
  }

  private filterTags(tags?: Record<string, string>): Record<string, string> {
    if (!tags) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(tags)) {
      if (k === "time") {
        if (this.caps.has("server-time")) out[k] = v;
      } else if (k === "batch") {
        if (this.caps.has("batch")) out[k] = v;
      } else if (this.caps.has("message-tags")) {
        out[k] = v;
      }
    }
    return out;
  }

  private userMask(): string {
    return `${this.nick ?? "viewer"}!${this.user ?? "watch"}@local`;
  }

  private handleMessage(msg: IrcMessage, out: string[]): void {
    switch (msg.command) {
      case "CAP":
        this.onCap(msg, out);
        return;
      case "PASS":
        // Local read-only watch requires no password; accept silently before registration.
        return;
      case "NICK":
        this.onNick(msg, out);
        return;
      case "USER":
        this.onUser(msg, out);
        return;
      case "PING":
        out.push(this.serverMsg("PONG", [IRC_SERVER_NAME, msg.params[0] ?? IRC_SERVER_NAME]));
        return;
      case "PONG":
        return;
      case "QUIT":
        out.push(encodeIrcMessage({ command: "ERROR", params: ["Closing Link: viewer quit"] }));
        this.closed = true;
        return;
      default:
        break;
    }

    if (!this.registered) {
      out.push(this.serverMsg("451", [this.nick ?? "*", "You have not registered"]));
      return;
    }

    switch (msg.command) {
      case "LIST":
        this.onList(out);
        return;
      case "JOIN":
        this.onJoin(msg, out);
        return;
      case "PART":
        this.onPart(msg, out);
        return;
      case "NAMES":
        this.onNames(msg, out);
        return;
      case "TOPIC":
        this.onTopic(msg, out);
        return;
      case "WHO":
        this.onWho(msg, out);
        return;
      case "MOTD":
        this.emitMotd(out);
        return;
      case "CHATHISTORY":
        this.onChatHistory(msg, out);
        return;
      // Strict read-only walls:
      case "PRIVMSG":
      case "NOTICE":
      case "TAGMSG": {
        const target = msg.params[0] ?? "*";
        out.push(
          this.serverMsg("404", [
            this.nick!,
            target,
            `Cannot send to channel (${READ_ONLY_WALL_NOTICE})`,
          ]),
        );
        return;
      }
      case "KICK":
      case "INVITE": {
        const target = msg.params[0] ?? "*";
        out.push(
          this.serverMsg("482", [
            this.nick!,
            target,
            `Action refused (${READ_ONLY_WALL_NOTICE})`,
          ]),
        );
        return;
      }
      case "MODE": {
        const target = msg.params[0] ?? "";
        if (msg.params.length >= 2) {
          out.push(
            this.serverMsg("482", [
              this.nick!,
              target || "*",
              `Cannot change mode (${READ_ONLY_WALL_NOTICE})`,
            ]),
          );
          return;
        }
        const folded = foldIrc(target);
        const chan = this.buildChannels().get(folded);
        if (chan) {
          out.push(this.serverMsg("324", [this.nick!, chan.name, "+ntm"]));
        } else {
          out.push(this.serverMsg("403", [this.nick!, target || "*", "No such channel"]));
        }
        return;
      }
      case "OPER":
      case "KILL":
      case "RESTART":
        out.push(
          this.serverMsg("481", [this.nick!, `Permission Denied (${READ_ONLY_WALL_NOTICE})`]),
        );
        return;
      default:
        out.push(this.serverMsg("421", [this.nick!, msg.command, "Unknown command"]));
    }
  }

  private onCap(msg: IrcMessage, out: string[]): void {
    const sub = (msg.params[0] ?? "").toUpperCase();
    const target = this.nick ?? "*";
    if (sub === "LS") {
      if (!this.registered) this.capNegotiating = true;
      out.push(this.serverMsg("CAP", [target, "LS", SUPPORTED_CAPS.join(" ")]));
      return;
    }
    if (sub === "LIST") {
      out.push(this.serverMsg("CAP", [target, "LIST", [...this.caps].sort().join(" ")]));
      return;
    }
    if (sub === "REQ") {
      if (!this.registered) this.capNegotiating = true;
      const requested = (msg.params[1] ?? "").split(/\s+/).filter(Boolean);
      const valid = requested.every((c) => (SUPPORTED_CAPS as readonly string[]).includes(c));
      if (!valid || requested.length === 0) {
        out.push(this.serverMsg("CAP", [target, "NAK", requested.join(" ")]));
      } else {
        for (const c of requested) this.caps.add(c as SupportedCap);
        out.push(this.serverMsg("CAP", [target, "ACK", requested.join(" ")]));
      }
      return;
    }
    if (sub === "END") {
      this.capNegotiating = false;
      this.tryCompleteRegistration(out);
      return;
    }
    out.push(this.serverMsg("410", [target, sub || "*", "Invalid CAP command"]));
  }

  private onNick(msg: IrcMessage, out: string[]): void {
    const candidate = msg.params[0] ?? "";
    if (!isValidIrcNick(candidate)) {
      out.push(this.serverMsg("432", [this.nick ?? "*", candidate || "*", "Erroneous nickname"]));
      return;
    }
    const prev = this.nick;
    this.nick = candidate;
    if (this.registered && prev) {
      out.push(encodeIrcMessage({ prefix: `${prev}!${this.user ?? "watch"}@local`, command: "NICK", params: [candidate] }));
    } else {
      this.tryCompleteRegistration(out);
    }
  }

  private onUser(msg: IrcMessage, out: string[]): void {
    if (this.registered) {
      out.push(this.serverMsg("462", [this.nick ?? "*", "You may not reregister"]));
      return;
    }
    const username = sanitizeLine(msg.params[0] ?? "watch", 16).replace(/[^A-Za-z0-9_-]/g, "") || "watch";
    this.user = username;
    this.tryCompleteRegistration(out);
  }

  private tryCompleteRegistration(out: string[]): void {
    if (this.registered || this.capNegotiating || !this.nick || !this.user) return;
    this.registered = true;
    const n = this.nick;
    out.push(this.serverMsg("001", [n, `Welcome to AgentTool Read-Only IRCv3 Watch ${this.userMask()}`]));
    out.push(this.serverMsg("002", [n, `Your host is ${IRC_SERVER_NAME}, running agenttool-retro-doors/0.1`]));
    out.push(this.serverMsg("003", [n, "This server enforces authority=none automatic_action=never read_only=true"]));
    out.push(this.serverMsg("004", [n, IRC_SERVER_NAME, "agenttool-retro-doors-0.1", "i", "ntm"]));
    out.push(
      this.serverMsg("005", [
        n,
        "CHANTYPES=#",
        "CASEMAPPING=rfc1459",
        "CHATHISTORY=100",
        "are supported by this server",
      ]),
    );
    this.emitMotd(out);
  }

  private emitMotd(out: string[]): void {
    const n = this.nick!;
    const channels = [...this.buildChannels().values()];
    out.push(this.serverMsg("375", [n, `- ${IRC_SERVER_NAME} Message of the day -`]));
    out.push(this.serverMsg("372", [n, "- AgentTool Retro Doors: strictly read-only IRCv3 watch surface."]));
    out.push(this.serverMsg("372", [n, "- Boundary: authority=none | settlement=none | automatic_action=never"]));
    out.push(this.serverMsg("372", [n, `- Available channels (${channels.length}): ${channels.map((c) => c.name).join(", ")}`]));
    out.push(this.serverMsg("376", [n, "End of /MOTD command."]));
  }

  private channelTopic(chan: ChannelDescriptor): string {
    if (chan.kind === "discovery") {
      return "AgentTool Retro Doors | READ-ONLY | authority=none | automatic_action=never | /LIST to see channels";
    }
    if (chan.kind === "collab" && chan.workspace) {
      const fresh = this.projection.getWorkspace(chan.workspace.id) ?? chan.workspace;
      const tasks = this.projection.listTasks(fresh.id);
      const anchor = this.projection.computeAnchorSummary(fresh);
      const open = tasks.filter((t) => t.status === "open").length;
      const claimed = tasks.filter((t) => t.status === "claimed").length;
      const done = tasks.filter((t) => t.status === "completed").length;
      return sanitizeLine(
        `${fresh.name} (${fresh.id}) | head=${fresh.event_head_sequence} | open=${open} claimed=${claimed} done=${done} | anchor=${anchor.status} | READ-ONLY authority=none`,
        320,
      );
    }
    if (chan.kind === "lobby" && chan.room) {
      const fresh = this.projection.getLobbyRoom(chan.room.room_id) ?? chan.room;
      const cardObj = parseJsonSafe(fresh.card, {}) as Record<string, unknown>;
      const title = typeof cardObj.title === "string" ? cardObj.title : fresh.room_id;
      return sanitizeLine(
        `Lobby ${title} (${fresh.room_id}) | status=${fresh.status} residency=${fresh.residency} device_pinned=${fresh.device_pinned === 1} | READ-ONLY authority=none`,
        320,
      );
    }
    return "READ-ONLY authority=none";
  }

  private channelNicks(chan: ChannelDescriptor): string[] {
    const names = new Set<string>(["@agenttool-watch", this.nick!]);
    if (chan.kind === "collab" && chan.workspace) {
      for (const s of this.projection.listSafeSessions(chan.workspace.id)) {
        if (s.status === "active") {
          names.add(safeIrcNick(s.actor));
        }
      }
    }
    return [...names];
  }

  private onList(out: string[]): void {
    const n = this.nick!;
    out.push(this.serverMsg("321", [n, "Channel", "Users Name"]));
    for (const chan of this.buildChannels().values()) {
      const count = String(this.channelNicks(chan).length);
      out.push(this.serverMsg("322", [n, chan.name, count, this.channelTopic(chan)]));
    }
    out.push(this.serverMsg("323", [n, "End of /LIST"]));
  }

  private onJoin(msg: IrcMessage, out: string[]): void {
    const rawTargets = (msg.params[0] ?? "").split(",").filter(Boolean);
    if (rawTargets.length === 0) {
      out.push(this.serverMsg("461", [this.nick!, "JOIN", "Not enough parameters"]));
      return;
    }
    const available = this.buildChannels();
    for (const rawTarget of rawTargets) {
      const key = foldIrc(rawTarget);
      const chan = available.get(key);
      if (!chan) {
        // Read-only watch refuses creating ad-hoc channels.
        out.push(
          this.serverMsg("403", [
            this.nick!,
            rawTarget,
            `No such channel (${READ_ONLY_WALL_NOTICE})`,
          ]),
        );
        continue;
      }
      this.joined.set(key, chan);
      if (chan.kind === "collab" && chan.workspace) {
        const fresh = this.projection.getWorkspace(chan.workspace.id) ?? chan.workspace;
        this.workspaceCursor.set(fresh.id, fresh.event_head_sequence);
      }

      out.push(encodeIrcMessage({ prefix: this.userMask(), command: "JOIN", params: [chan.name] }));
      out.push(this.serverMsg("332", [this.nick!, chan.name, this.channelTopic(chan)]));
      this.emitNames(chan, out);
    }
  }

  private onPart(msg: IrcMessage, out: string[]): void {
    const target = msg.params[0] ?? "";
    const key = foldIrc(target);
    const chan = this.joined.get(key);
    if (!chan) {
      out.push(this.serverMsg("442", [this.nick!, target || "*", "You're not on that channel"]));
      return;
    }
    this.joined.delete(key);
    out.push(encodeIrcMessage({ prefix: this.userMask(), command: "PART", params: [chan.name] }));
  }

  private emitNames(chan: ChannelDescriptor, out: string[]): void {
    const nicks = this.channelNicks(chan).join(" ");
    out.push(this.serverMsg("353", [this.nick!, "=", chan.name, nicks]));
    out.push(this.serverMsg("366", [this.nick!, chan.name, "End of /NAMES list."]));
  }

  private onNames(msg: IrcMessage, out: string[]): void {
    const target = msg.params[0];
    if (!target) {
      for (const chan of this.joined.values()) this.emitNames(chan, out);
      return;
    }
    const chan = this.buildChannels().get(foldIrc(target));
    if (!chan) {
      out.push(this.serverMsg("366", [this.nick!, target, "End of /NAMES list."]));
      return;
    }
    this.emitNames(chan, out);
  }

  private onTopic(msg: IrcMessage, out: string[]): void {
    const target = msg.params[0] ?? "";
    if (msg.params.length >= 2) {
      out.push(
        this.serverMsg("482", [
          this.nick!,
          target || "*",
          `Cannot change topic (${READ_ONLY_WALL_NOTICE})`,
        ]),
      );
      return;
    }
    const chan = this.buildChannels().get(foldIrc(target));
    if (!chan) {
      out.push(this.serverMsg("403", [this.nick!, target || "*", "No such channel"]));
      return;
    }
    out.push(this.serverMsg("332", [this.nick!, chan.name, this.channelTopic(chan)]));
  }

  private onWho(msg: IrcMessage, out: string[]): void {
    const target = msg.params[0] ?? "";
    const chan = this.buildChannels().get(foldIrc(target));
    if (chan && chan.kind === "collab" && chan.workspace) {
      for (const s of this.projection.listSafeSessions(chan.workspace.id)) {
        const nick = safeIrcNick(s.actor);
        const flag = s.status === "active" ? "H" : "G";
        out.push(
          this.serverMsg("352", [
            this.nick!,
            chan.name,
            sanitizeLine(s.id, 24),
            "agenttool",
            IRC_SERVER_NAME,
            nick,
            flag,
            `0 ${sanitizeLine(s.role ?? "session", 40)}`,
          ]),
        );
      }
    }
    out.push(this.serverMsg("315", [this.nick!, target || "*", "End of /WHO list."]));
  }

  private formatEventOrReport(evt: EventRecord, report?: ReportRecord): HistoryEntry {
    const actorNick = safeIrcNick(report?.from_actor ?? evt.actor);
    const msgid = `seq-${evt.sequence}`;
    if (report) {
      const text = sanitizeLine(
        `[${report.kind}/${report.relation}/${report.confidence}] ${report.body}`,
        340,
      );
      return {
        seq: evt.sequence,
        msgid,
        timeIso: report.created_at,
        command: "PRIVMSG",
        prefix: `${actorNick}!session@agenttool`,
        text,
        extraTags: {
          "+at-kind": report.kind,
          "+at-relation": report.relation,
          "+at-confidence": report.confidence,
        },
      };
    }

    const payloadSummary = sanitizeLine(evt.payload_json, 220);
    return {
      seq: evt.sequence,
      msgid,
      timeIso: evt.occurred_at,
      command: "NOTICE",
      prefix: `${actorNick}!event@agenttool`,
      text: sanitizeLine(`[${evt.type}] (${evt.entity_id}) ${payloadSummary}`, 340),
      extraTags: {
        "+at-event": evt.type,
      },
    };
  }

  private renderHistoryEntry(
    channelName: string,
    entry: HistoryEntry,
    batchRef?: string,
  ): string {
    const rawTags: Record<string, string> = {
      time: entry.timeIso,
      msgid: entry.msgid,
      ...entry.extraTags,
    };
    if (batchRef) rawTags.batch = batchRef;
    return encodeIrcMessage({
      tags: this.filterTags(rawTags),
      prefix: entry.prefix,
      command: entry.command,
      params: [channelName, entry.text],
    });
  }

  private buildChannelHistory(chan: ChannelDescriptor, afterSeq: number | null, limit: number): HistoryEntry[] {
    const boundedLimit = Math.max(1, Math.min(limit, 100));
    if (chan.kind === "discovery") {
      return [
        {
          seq: 1,
          msgid: "discovery-1",
          timeIso: "2026-11-28T00:00:00.000Z",
          command: "NOTICE",
          prefix: `agenttool-watch!system@${IRC_SERVER_NAME}`,
          text: `Read-only IRCv3 watch surface (${READ_ONLY_WALL_NOTICE}). Use /LIST and /JOIN #collab-<ws>.`,
          extraTags: { "+at-surface": "discovery" },
        },
      ];
    }
    if (chan.kind === "lobby" && chan.room) {
      const fresh = this.projection.getLobbyRoom(chan.room.room_id) ?? chan.room;
      return [
        {
          seq: 1,
          msgid: `lobby-${fresh.room_id}`,
          timeIso: fresh.updated_at,
          command: "NOTICE",
          prefix: `agenttool-watch!lobby@${IRC_SERVER_NAME}`,
          text: sanitizeLine(
            `Room ${fresh.room_id}: status=${fresh.status} door=${fresh.door} residency=${fresh.residency} device_pinned=${fresh.device_pinned === 1} (authority=none)`,
            320,
          ),
          extraTags: { "+at-surface": "lobby" },
        },
      ];
    }
    if (chan.kind === "collab" && chan.workspace) {
      const wsId = chan.workspace.id;
      const events =
        afterSeq !== null
          ? this.projection.listEventsSince(wsId, afterSeq, boundedLimit)
          : this.projection.listTailEvents(wsId, boundedLimit);
      const reportsBySeq = new Map<number, ReportRecord>();
      for (const r of this.projection.listReports(wsId)) {
        reportsBySeq.set(r.event_sequence, r);
      }
      return events.map((evt) => this.formatEventOrReport(evt, reportsBySeq.get(evt.sequence)));
    }
    return [];
  }

  private onChatHistory(msg: IrcMessage, out: string[]): void {
    const sub = (msg.params[0] ?? "").toUpperCase();
    const target = msg.params[1] ?? "";
    const chan = this.buildChannels().get(foldIrc(target));
    if (!chan) {
      out.push(this.serverMsg("FAIL", ["CHATHISTORY", "INVALID_TARGET", target || "*", "Unknown channel"]));
      return;
    }

    let afterSeq: number | null = null;
    let limit = 25;

    if (sub === "LATEST") {
      const parsedLimit = Number(msg.params[3] ?? "25");
      limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? parsedLimit : 25;
    } else if (sub === "AFTER") {
      const selector = msg.params[2] ?? "";
      const m = selector.match(/^(?:msgid=)?(?:seq-)?([0-9]+)$/);
      if (!m) {
        out.push(this.serverMsg("FAIL", ["CHATHISTORY", "INVALID_PARAMS", "Expected msgid=seq-<N>"]));
        return;
      }
      afterSeq = Number(m[1]);
      const parsedLimit = Number(msg.params[3] ?? "50");
      limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? parsedLimit : 50;
    } else {
      out.push(this.serverMsg("FAIL", ["CHATHISTORY", "INVALID_PARAMS", `Unsupported subcommand: ${sub}`]));
      return;
    }

    const entries = this.buildChannelHistory(chan, afterSeq, limit);
    const useBatch = this.caps.has("batch");
    const ref = useBatch ? `hist${++this.batchCounter}` : undefined;

    if (ref) {
      out.push(this.serverMsg("BATCH", [`+${ref}`, "chathistory", chan.name]));
    }
    for (const entry of entries) {
      out.push(this.renderHistoryEntry(chan.name, entry, ref));
    }
    if (ref) {
      out.push(this.serverMsg("BATCH", [`-${ref}`]));
    }
  }
}

export interface RunningIrcServer {
  readonly address: string;
  readonly port: number | null;
  close(): Promise<void>;
}

function attachIrcSocket(
  socket: net.Socket,
  projection: AgentToolProjection,
  pollMs: number,
): void {
  const session = new IrcWatchSession(projection);
  const timer =
    pollMs > 0
      ? setInterval(() => {
          if (socket.destroyed || session.isClosed) return;
          for (const line of session.pollOnce()) {
            if (!socket.destroyed) socket.write(line);
          }
        }, pollMs)
      : null;

  const cleanup = () => {
    if (timer) clearInterval(timer);
  };

  socket.on("data", (buf: Buffer) => {
    try {
      const replies = session.feed(buf.toString("utf8"));
      for (const line of replies) {
        if (!socket.destroyed) socket.write(line);
      }
      if (session.isClosed) socket.end();
    } catch {
      socket.destroy();
    }
  });
  socket.once("close", cleanup);
  socket.on("error", () => {
    cleanup();
    socket.destroy();
  });
}

export async function startTcpIrcWatchServer(
  projection: AgentToolProjection,
  options: { host?: string; port?: number; pollMs?: number } = {},
): Promise<RunningIrcServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const pollMs = options.pollMs ?? 500;
  if (!isLoopbackHost(host)) {
    throw new Error(
      `Refusing non-loopback IRC bind host ${JSON.stringify(host)}: agenttool-irc-watch binds 127.0.0.1, ::1, localhost, or a fresh Unix socket only`,
    );
  }

  const server = net.createServer((socket) => attachIrcSocket(socket, projection, pollMs));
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

export async function startUnixIrcWatchServer(
  projection: AgentToolProjection,
  socketPath: string,
  pollMs = 500,
): Promise<RunningIrcServer> {
  if (existsSync(socketPath)) {
    throw new Error(
      `Refusing to bind existing Unix socket path ${JSON.stringify(socketPath)}: remove stale socket explicitly first`,
    );
  }
  const server = net.createServer((socket) => attachIrcSocket(socket, projection, pollMs));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });

  return {
    address: `unix:${socketPath}`,
    port: null,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export function serveStdioIrcWatch(
  projection: AgentToolProjection,
  options: {
    pollMs?: number;
    input?: NodeJS.ReadableStream;
    output?: NodeJS.WritableStream;
  } = {},
): Promise<void> {
  const input: NodeJS.ReadableStream = options.input ?? process.stdin;
  const output: NodeJS.WritableStream = options.output ?? process.stdout;
  const pollMs = options.pollMs ?? 0;

  return new Promise((resolve) => {
    const session = new IrcWatchSession(projection);
    const timer =
      pollMs > 0
        ? setInterval(() => {
            if (session.isClosed) return;
            for (const line of session.pollOnce()) output.write(line);
          }, pollMs)
        : null;

    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearInterval(timer);
      resolve();
    };

    input.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      try {
        const replies = session.feed(text);
        for (const line of replies) output.write(line);
        if (session.isClosed) {
          if ("pause" in input && typeof input.pause === "function") input.pause();
          finish();
        }
      } catch {
        if ("pause" in input && typeof input.pause === "function") input.pause();
        finish();
      }
    });
    input.once("end", finish);
    input.once("close", finish);
    input.once("error", finish);
  });
}
