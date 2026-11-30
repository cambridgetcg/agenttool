import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolveGopherSelector, startLoopbackGopherServer } from "../src/gopher.js";
import { AgentToolProjection } from "../src/projection.js";
import { CANARIES, createSeededFixture, type SeededFixture } from "./fixtures.js";

let fx: SeededFixture;
let projection: AgentToolProjection;

beforeAll(() => {
  fx = createSeededFixture();
  projection = new AgentToolProjection({
    collabDbPath: fx.collabDbPath,
    lobbyDbPath: fx.lobbyDbPath,
    dataDbPath: fx.dataDbPath,
    notesDir: fx.notesDir,
    anchorLedgerPath: fx.anchorLedgerPath,
  });
});

afterAll(() => {
  projection.close();
  fx.cleanup();
});

describe("RFC 1436 Gopher read-only door (1991)", () => {
  test("renders valid CRLF-terminated gophermap and resolves workspace, data, lobby, and note selectors", () => {
    const root = resolveGopherSelector(projection, "/\r\n");
    expect(root).toContain("authority=none");
    expect(root).toContain("\t/collab/ws_alpha\t127.0.0.1\t7070\r\n");
    expect(root).toContain("\t/data/col_notes\t127.0.0.1\t7070\r\n");
    expect(root).toContain("\t/notes/orientation.md\t127.0.0.1\t7070\r\n");
    expect(root.endsWith(".\r\n")).toBe(true);

    const status = resolveGopherSelector(projection, "/collab/ws_alpha/status.txt\r\n");
    expect(status).toContain("workspace: ws_alpha");
    expect(status).toContain("anchor: anchored");

    const dataMenu = resolveGopherSelector(projection, "/data/col_notes\r\n");
    expect(dataMenu).toContain("rec_live_1");
    expect(dataMenu).not.toContain("rec_dead_1");

    const note = resolveGopherSelector(projection, "/notes/orientation.md\r\n");
    expect(note).toContain("Calm local context.");

    const combined = [
      root,
      status,
      dataMenu,
      note,
      resolveGopherSelector(projection, "/discovery/compass.json"),
      resolveGopherSelector(projection, "/lobby/room_0123456789abcdef0123456789abcdef/summary.txt"),
    ].join("\n");
    for (const canary of Object.values(CANARIES)) {
      expect(combined).not.toContain(canary);
    }
  });

  test("rejects traversal, symlink notes, oversized selectors, and non-loopback bind", async () => {
    expect(resolveGopherSelector(projection, "/../etc/passwd")).toStartWith("3forbidden selector");
    expect(resolveGopherSelector(projection, "/notes/handoff.md")).toStartWith("3note not found");
    expect(resolveGopherSelector(projection, `/${"a".repeat(300)}`)).toStartWith("3selector too long");
    await expect(
      startLoopbackGopherServer(projection, { host: "0.0.0.0", port: 0 }),
    ).rejects.toThrow(/Refusing non-loopback Gopher bind host/);
  });
});
