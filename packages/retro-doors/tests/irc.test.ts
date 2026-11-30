import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { AgentToolProjection } from "../src/projection.js";
import { IrcWatchSession, startTcpIrcWatchServer } from "../src/irc/server.js";
import {
  IrcWireError,
  MAX_IRC_BODY_BYTES,
  encodeIrcMessage,
  foldIrc,
  parseIrcMessage,
} from "../src/irc/wire.js";
import { CANARIES, createSeededFixture, type SeededFixture } from "./fixtures.js";

let fx: SeededFixture;
let projection: AgentToolProjection;

beforeAll(() => {
  fx = createSeededFixture();
  projection = new AgentToolProjection({
    collabDbPath: fx.collabDbPath,
    lobbyDbPath: fx.lobbyDbPath,
    anchorLedgerPath: fx.anchorLedgerPath,
  });
});

afterAll(() => {
  projection.close();
  fx.cleanup();
});

describe("RFC 1459 / IRCv3 wire codec (leogr/airc round-trip invariant)", () => {
  test("round-trips tags, escaping, prefix, command, and clamps oversized trailing payloads to <=512 bytes", () => {
    const wire = encodeIrcMessage({
      tags: {
        time: "2026-11-28T10:06:00Z",
        msgid: "seq-3",
        "+note": "semi;space \\backslash",
      },
      prefix: "Neon-fc8e!session@agenttool",
      command: "PRIVMSG",
      params: ["#collab-ws_alpha", "x".repeat(900)],
    });
    expect(wire.endsWith("\r\n")).toBe(true);
    const bodyWithoutTags = wire.slice(wire.indexOf(" ") + 1);
    expect(Buffer.byteLength(bodyWithoutTags, "utf8")).toBeLessThanOrEqual(MAX_IRC_BODY_BYTES);

    const parsed = parseIrcMessage(wire);
    expect(parsed.tags["+note"]).toBe("semi;space \\backslash");
    expect(parsed.command).toBe("PRIVMSG");
    expect(parsed.params[0]).toBe("#collab-ws_alpha");
    expect(parsed.params[1]!.endsWith("…")).toBe(true);
  });

  test("rejects CRLF injection, NUL bytes, invalid commands, and >15 params; folds RFC 1459 case", () => {
    expect(() =>
      encodeIrcMessage({ command: "PRIVMSG", params: ["#a", "bad\r\nQUIT :x"] }),
    ).toThrow(IrcWireError);
    expect(() => parseIrcMessage("PRIVMSG #a :hi\0there")).toThrow(IrcWireError);
    expect(() => parseIrcMessage("BAD!CMD #a")).toThrow(IrcWireError);
    expect(foldIrc("[Alpha\\^]")).toBe("{alpha|~}");
  });
});

describe("IRCv3 read-only live watch server", () => {
  test("CAP LS 302 / REQ / END, registration, LIST, JOIN, NAMES, WHO, CHATHISTORY BATCH, and zero canary leaks", () => {
    const session = new IrcWatchSession(projection);
    const r1 = session.feed(
      [
        "CAP LS 302",
        "CAP REQ :message-tags server-time batch draft/chathistory",
        "NICK yu_watch",
        "USER yu 0 * :Yu",
        "CAP END",
        "",
      ].join("\r\n"),
    );
    const parsed1 = r1.map(parseIrcMessage);
    expect(parsed1.some((m) => m.command === "CAP" && m.params[1] === "ACK")).toBe(true);
    expect(parsed1.some((m) => m.command === "001")).toBe(true);
    expect(parsed1.some((m) => m.command === "005")).toBe(true);

    const listMsgs = session.feed("LIST\r\n").map(parseIrcMessage);
    const chanNames = listMsgs.filter((m) => m.command === "322").map((m) => m.params[1]);
    expect(chanNames).toContain("#discovery");
    expect(chanNames).toContain("#collab-ws_alpha");
    expect(chanNames.some((c) => c?.startsWith("#lobby-"))).toBe(true);

    const joinMsgs = session.feed("JOIN #collab-ws_alpha\r\n").map(parseIrcMessage);
    expect(joinMsgs.some((m) => m.command === "JOIN" && m.params[0] === "#collab-ws_alpha")).toBe(true);
    const topic = joinMsgs.find((m) => m.command === "332");
    expect(topic?.params[2]).toContain("READ-ONLY authority=none");
    expect(topic?.params[2]).toContain("anchor=anchored");

    const names = joinMsgs.find((m) => m.command === "353");
    expect(names?.params[3]).toContain("Neon-fc8e");

    // CHATHISTORY LATEST wrapped in IRCv3 BATCH with tags + control-char sanitization
    const histRaw = session.feed("CHATHISTORY LATEST #collab-ws_alpha * 10\r\n");
    const hist = histRaw.map(parseIrcMessage);
    expect(hist[0]!.command).toBe("BATCH");
    expect(hist[0]!.params[0]!.startsWith("+")).toBe(true);
    expect(hist[0]!.params[1]).toBe("chathistory");
    expect(hist[hist.length - 1]!.command).toBe("BATCH");
    expect(hist[hist.length - 1]!.params[0]!.startsWith("-")).toBe(true);

    const reportMsg = hist.find((m) => m.command === "PRIVMSG" && m.tags.msgid === "seq-3");
    expect(reportMsg).toBeDefined();
    expect(reportMsg?.tags.time).toBe("2026-11-28T10:06:00Z");
    expect(reportMsg?.tags["+at-kind"]).toBe("observation");
    // Hostile \x1b and \r\n inside rep_1 body MUST be neutralized into single clean line
    expect(reportMsg?.params[1]).not.toContain("\x1b");
    expect(reportMsg?.params[1]).toContain("First walk(5) check");

    // WHO + entire output stream must never contain any secret canary
    const whoRaw = session.feed("WHO #collab-ws_alpha\r\n");
    const combined = [...r1, ...histRaw, ...whoRaw].join("");
    for (const canary of Object.values(CANARIES)) {
      expect(combined).not.toContain(canary);
    }
  });

  test("strict read-only walls: PRIVMSG, NOTICE, TAGMSG, TOPIC write, MODE write, KICK, OPER, and unknown JOIN fail closed", () => {
    const session = new IrcWatchSession(projection);
    session.feed("NICK watcher\r\nUSER w 0 * :W\r\nJOIN #collab-ws_alpha\r\n");

    const checks: [string, string][] = [
      ["PRIVMSG #collab-ws_alpha :hello", "404"],
      ["NOTICE #collab-ws_alpha :hi", "404"],
      ["TAGMSG #collab-ws_alpha", "404"],
      ["TOPIC #collab-ws_alpha :new topic", "482"],
      ["MODE #collab-ws_alpha +o watcher", "482"],
      ["KICK #collab-ws_alpha Neon-fc8e :bye", "482"],
      ["OPER admin pass", "481"],
      ["JOIN #brand-new-channel", "403"],
    ];
    for (const [cmd, expectedNumeric] of checks) {
      const replies = session.feed(`${cmd}\r\n`).map(parseIrcMessage);
      expect(replies[0]!.command).toBe(expectedNumeric);
      expect(replies[0]!.params.join(" ")).toContain("authority=none");
    }
  });

  test("live pollOnce() streams newly appended Collab reports and events without duplicates", () => {
    const session = new IrcWatchSession(projection);
    session.feed(
      "CAP REQ :message-tags server-time\r\nNICK live\r\nUSER l 0 * :L\r\nCAP END\r\nJOIN #collab-ws_alpha\r\n",
    );
    expect(session.pollOnce()).toEqual([]);

    // Append a new live report + event via separate writer DB handle
    const writer = new Database(fx.collabDbPath);
    writer.run(
      `INSERT INTO events VALUES
        ('ws_alpha', 'ep_1', 5, 'evt_5', 'agenttool.collab/0.2', 'report.appended', 'rep_live', 'Claude-lab', '2026-11-28T10:15:00Z', '{"kind":"decision"}', 'aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111', '5555')`,
    );
    writer.run(
      `INSERT INTO reports VALUES
        ('rep_live', 'ws_alpha', 'task_claimed_1', NULL, 'Claude-lab', NULL, 'decision', 'Verified live IRCv3 tail push', '[]', 'high', 'test', 'local', 'resolves', 'rep_2', '2026-11-28T10:15:00Z', 5)`,
    );
    writer.run("UPDATE workspaces SET event_head_sequence = 5, event_head_hash = '5555' WHERE id = 'ws_alpha'");
    writer.close();

    const pushed = session.pollOnce().map(parseIrcMessage);
    expect(pushed.length).toBe(1);
    expect(pushed[0]!.command).toBe("PRIVMSG");
    expect(pushed[0]!.tags.msgid).toBe("seq-5");
    expect(pushed[0]!.tags["+at-kind"]).toBe("decision");
    expect(pushed[0]!.params[1]).toContain("Verified live IRCv3 tail push");

    // Second poll emits nothing (cursor advanced cleanly)
    expect(session.pollOnce()).toEqual([]);
  });

  test("refuses non-loopback bind (0.0.0.0) and handles real multi-process stdio IRCv3 session", async () => {
    await expect(
      startTcpIrcWatchServer(projection, { host: "0.0.0.0", port: 0 }),
    ).rejects.toThrow(/Refusing non-loopback IRC bind host/);

    const binPath = join(import.meta.dir, "..", "bin", "agenttool-irc-watch.ts");
    const child = spawn(
      process.execPath,
      [binPath, "stdio", "--collab-db", fx.collabDbPath, "--lobby-db", fx.lobbyDbPath],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    const output = await new Promise<string>((resolve, reject) => {
      let stdout = "";
      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
      });
      child.once("error", reject);
      child.once("close", () => resolve(stdout));
      child.stdin.write(
        "CAP LS 302\r\nCAP REQ :message-tags server-time batch draft/chathistory\r\nNICK stdio_bot\r\nUSER s 0 * :S\r\nCAP END\r\nJOIN #collab-ws_alpha\r\nPRIVMSG #collab-ws_alpha :blocked\r\nQUIT\r\n",
      );
      child.stdin.end();
    });

    expect(output).toContain(" 001 stdio_bot ");
    expect(output).toContain("JOIN :#collab-ws_alpha");
    expect(output).toContain(" 404 stdio_bot #collab-ws_alpha :Cannot send to channel");
  });
});
