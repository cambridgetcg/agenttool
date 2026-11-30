import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentToolProjection } from "../src/projection.js";
import {
  InProcessTransport,
  NinePClient,
  NinePError,
  StdioSubprocessTransport,
} from "../src/ninep/client.js";
import {
  ConnectionSession,
  MAX_FIDS_PER_CONN,
  READ_ONLY_ERROR,
  startTcp9PServer,
} from "../src/ninep/server.js";
import { createAgentTool9PResolver } from "../src/ninep/tree.js";
import {
  DMDIR,
  MIN_MSIZE,
  MsgType,
  NO_FID,
  NO_TAG,
  OpenMode,
  VERSION_9P2000,
  VERSION_STYX,
  WireError,
  decodeRerror,
  encodeFrame,
  encodeTattach,
  encodeTversion,
  encodeTwalk,
} from "../src/ninep/wire.js";
import { CANARIES, createSeededFixture, type SeededFixture } from "./fixtures.js";

let fx: SeededFixture;
let projection: AgentToolProjection;
let resolveRoot: ReturnType<typeof createAgentTool9PResolver>;

beforeAll(() => {
  fx = createSeededFixture();
  projection = new AgentToolProjection({
    collabDbPath: fx.collabDbPath,
    lobbyDbPath: fx.lobbyDbPath,
    dataDbPath: fx.dataDbPath,
    notesDir: fx.notesDir,
    anchorLedgerPath: fx.anchorLedgerPath,
  });
  resolveRoot = createAgentTool9PResolver(projection);
});

afterAll(() => {
  projection.close();
  fx.cleanup();
});

async function makeClient(
  aname = "",
  msize = 65536,
  ver: string = VERSION_9P2000,
): Promise<NinePClient> {
  const session = new ConnectionSession(resolveRoot);
  const client = new NinePClient(new InProcessTransport(session));
  const v = await client.version(msize, ver);
  expect(v.version).toBe(ver);
  await client.attach(aname);
  return client;
}

describe("9P2000 / Styx wire conformance", () => {
  test("negotiates 9P2000 and Inferno Styx, rejects unknown version and tiny msize", async () => {
    const c1 = new NinePClient(new InProcessTransport(new ConnectionSession(resolveRoot)));
    expect((await c1.version(8192, VERSION_STYX)).version).toBe(VERSION_STYX);

    const c2 = new NinePClient(new InProcessTransport(new ConnectionSession(resolveRoot)));
    expect((await c2.version(8192, "9P2000.L")).version).toBe("unknown");
    await expect(c2.attach("")).rejects.toThrow(/Tversion/);

    const c3 = new NinePClient(new InProcessTransport(new ConnectionSession(resolveRoot)));
    await expect(c3.version(MIN_MSIZE - 1, VERSION_9P2000)).rejects.toThrow(/msize too small/);
  });

  test("Tauth returns Plan 9 anonymous-ok Rerror; Tflush and Tversion fid-reset obey spec", async () => {
    const c = await makeClient("");
    const authReply = await c.auth("agent", "");
    expect(authReply.type).toBe(MsgType.Rerror);
    expect(decodeRerror(authReply.payload).ename).toContain("authentication not required");
    await c.flush(7);

    // Tversion resets all active fids per Plan 9 version(5)
    await c.version();
    await expect(c.stat(1)).rejects.toThrow(/unknown fid/);
  });

  test("walk(5) semantics: first-element miss returns Rerror; deeper miss returns partial Rwalk without binding newfid", async () => {
    const c = await makeClient("");
    await expect(c.walk(1, ["no-such-root"])).rejects.toThrow(/file not found/);

    const partial = await c.walk(1, ["collab", "no-such-ws"]);
    expect(partial.partial).toBe(true);
    expect(partial.qids.length).toBe(1);
    await expect(c.stat(partial.fid)).rejects.toThrow(/unknown fid/);
    await c.close();
  });

  test("chunked file and directory reads succeed across tiny msize=300", async () => {
    const c = await makeClient("", 300);
    const rootNames = (await c.readdir("/")).map((e) => e.name).sort();
    expect(rootNames).toEqual(["README", "collab", "data", "discovery", "lobby", "notes"]);

    const readme = await c.readText("/README");
    expect(readme).toContain("authority=none");
    expect(readme).toContain("automatic_action=never");
    await c.close();
  });
});

describe("InferNode ADR 0001 rooted 9P capabilities across all 4 AgentTool surfaces", () => {
  test("collab/<ws>, data/<col>, lobby/<room>, and notes scopes clamp '..' and hide siblings", async () => {
    // 1. Collab scope
    const cWs = await makeClient("collab/ws_alpha");
    const rootStat = await cWs.statPath("/");
    const up = await cWs.walk(1, ["..", "..", ".."]);
    expect(up.partial).toBe(false);
    expect((await cWs.stat(up.fid)).qid.path).toBe(rootStat.qid.path);
    await cWs.clunk(up.fid);
    expect(await cWs.readText("/status.txt")).toContain("workspace: ws_alpha");
    await expect(cWs.readdir("/../ws_beta")).rejects.toThrow(NinePError);
    await expect(cWs.readdir("/../data")).rejects.toThrow(NinePError);
    await cWs.close();

    // 2. Data scope
    const cData = await makeClient("data/col_notes");
    expect((await cData.readdir("/records")).map((e) => e.name)).toEqual(["rec_live_1.json"]);
    expect((await cData.readdir("/tombstones")).map((e) => e.name)).toEqual(["rec_dead_1.json"]);
    await expect(cData.readdir("/../collab")).rejects.toThrow(NinePError);
    await cData.close();

    // 3. Notes scope (allowlisted regular files only; symlink, unlisted, oversized skipped!)
    const cNotes = await makeClient("notes");
    const noteNames = (await cNotes.readdir("/")).map((e) => e.name).sort();
    expect(noteNames).toEqual(["foundations.md", "index.json", "orientation.md"]);
    expect(await cNotes.readText("/orientation.md")).toContain("Calm local context");
    await expect(cNotes.readText("/handoff.md")).rejects.toThrow(NinePError);
    await expect(cNotes.readText("/secret.txt")).rejects.toThrow(NinePError);
    await expect(cNotes.readText("/memories.md")).rejects.toThrow(NinePError);
    await cNotes.close();

    // 4. Invalid / traversal attach roots fail closed
    const bad = new NinePClient(new InProcessTransport(new ConnectionSession(resolveRoot)));
    await bad.version();
    for (const aname of ["../etc", "collab/missing", "data/missing", "lobby/missing", "collab/ws_alpha/"]) {
      await expect(bad.attach(aname)).rejects.toThrow(/forbidden attach root/);
    }
  });
});

describe("Security walls, Linda slices, Gopher projection, and stdio transport", () => {
  test("Twrite, Tcreate, Tremove, Twstat, and write-mode Topen fail closed with authority=none", async () => {
    const c = await makeClient("");
    const fid = await c.walkPath("/README");
    await expect(c.open(fid, OpenMode.OWRITE)).rejects.toThrow(READ_ONLY_ERROR);
    await expect(c.open(fid, OpenMode.ORDWR)).rejects.toThrow(READ_ONLY_ERROR);
    await expect(c.open(fid, OpenMode.OREAD | OpenMode.OTRUNC)).rejects.toThrow(READ_ONLY_ERROR);

    await c.open(fid, OpenMode.OREAD);
    expect(decodeRerror((await c.tryWrite(fid, 0n, new Uint8Array([1, 2]))).payload).ename).toBe(
      READ_ONLY_ERROR,
    );
    for (const op of [MsgType.Tcreate, MsgType.Tremove, MsgType.Twstat]) {
      const rep = await c.rawRpc(op, 55, new Uint8Array(4));
      expect(rep.type).toBe(MsgType.Rerror);
      expect(decodeRerror(rep.payload).ename).toBe(READ_ONLY_ERROR);
    }
    await c.clunk(fid);
    await c.close();
  });

  test("recursive tree sweep proves ZERO leakage of all 5 secret canaries across collab, lobby, data, and notes", async () => {
    const c = await makeClient("");
    const files: string[] = [];
    const sweep = async (path: string) => {
      for (const e of await c.readdir(path)) {
        const child = path === "/" ? `/${e.name}` : `${path}/${e.name}`;
        if ((e.mode & DMDIR) !== 0) {
          await sweep(child);
        } else {
          files.push(child);
          const content = await c.readText(child);
          for (const canary of Object.values(CANARIES)) {
            expect(content).not.toContain(canary);
          }
        }
      }
    };
    await sweep("/");
    expect(files.length).toBeGreaterThanOrEqual(20);

    // Verify Linda slices + RFC 1436 Gopher gophermap
    expect((await c.readdir("/collab/ws_alpha/tasks/open")).map((e) => e.name)).toEqual(["task_open_1.json"]);
    expect((await c.readdir("/collab/ws_alpha/reports/by-kind/proposal")).map((e) => e.name)).toEqual(["rep_2.json"]);
    const gophermap = await c.readText("/discovery/gophermap");
    expect(gophermap).toContain("authority=none");
    expect(gophermap).toContain("[data] col_notes");
    expect(gophermap).toContain("[notes] orientation.md");
    expect(gophermap.endsWith(".\r\n")).toBe(true);
    await c.close();
  });

  test("refuses non-loopback TCP bind (0.0.0.0)", async () => {
    await expect(startTcp9PServer(resolveRoot, { host: "0.0.0.0", port: 0 })).rejects.toThrow(
      /Refusing non-loopback bind host/,
    );
  });

  test("real multi-process Plan 9 stdio pipe session over bin/agenttool-9p.ts", async () => {
    const binPath = join(import.meta.dir, "..", "bin", "agenttool-9p.ts");
    const transport = new StdioSubprocessTransport(process.execPath, [
      binPath,
      "stdio",
      "--collab-db",
      fx.collabDbPath,
      "--lobby-db",
      fx.lobbyDbPath,
      "--data-db",
      fx.dataDbPath,
      "--notes-dir",
      fx.notesDir,
      "--anchor-ledger",
      fx.anchorLedgerPath,
    ]);
    const client = new NinePClient(transport);
    try {
      expect((await client.version(16384, VERSION_9P2000)).msize).toBe(16384);
      await client.attach("collab/ws_alpha");
      expect(await client.readText("/status.txt")).toContain("workspace: ws_alpha");
      await expect(client.readdir("/../ws_beta")).rejects.toThrow(NinePError);
    } finally {
      await client.close();
    }
  });
});

describe("Adversarial 9P framing & fuzz hardening", () => {
  test("rejects impossible sizes, nwname=65535, unknown opcodes, truncations, and fid exhaustion", () => {
    for (const badSize of [0, 6, 70000, 0xffffffff]) {
      const s = new ConnectionSession(resolveRoot);
      const buf = new Uint8Array(12);
      new DataView(buf.buffer).setUint32(0, badSize, true);
      expect(() => s.feed(buf)).toThrow(WireError);
    }

    const s2 = new ConnectionSession(resolveRoot);
    s2.feed(encodeFrame(MsgType.Tversion, NO_TAG, encodeTversion(65536, VERSION_9P2000)));
    s2.feed(encodeFrame(MsgType.Tattach, 1, encodeTattach(1, NO_FID, "u", "")));

    const hostileWalk = new Uint8Array(10);
    const dv = new DataView(hostileWalk.buffer);
    dv.setUint32(0, 1, true);
    dv.setUint32(4, 2, true);
    dv.setUint16(8, 65535, true);
    expect(s2.feed(encodeFrame(MsgType.Twalk, 2, hostileWalk))[0]![4]).toBe(MsgType.Rerror);
    expect(s2.feed(encodeFrame(200, 3, new Uint8Array([1, 2, 3])))[0]![4]).toBe(MsgType.Rerror);
    expect(s2.feed(encodeFrame(MsgType.Tstat, 4, new Uint8Array([1])))[0]![4]).toBe(MsgType.Rerror);

    let hitLimit = false;
    for (let f = 2; f <= MAX_FIDS_PER_CONN + 5; f++) {
      if (s2.feed(encodeFrame(MsgType.Twalk, f % 1000, encodeTwalk(1, f, [])))[0]![4] === MsgType.Rerror) {
        hitLimit = true;
        break;
      }
    }
    expect(hitLimit).toBe(true);
  });

  test("fails closed with clear guidance when given a non-SQLite collab.sqlite placeholder or corrupt DB", () => {
    const dir = mkdtempSync(join(tmpdir(), "retro-doors-placeholder-"));
    try {
      const placeholder = join(dir, "collab.sqlite");
      writeFileSync(placeholder, "deliberate non-database placeholder\n", "utf8");
      expect(() => new AgentToolProjection({ collabDbPath: placeholder })).toThrow(
        /non-SQLite placeholder file \(collab\.sqlite\).*collab-v3\.sqlite/,
      );

      const badLobby = join(dir, "lobby.sqlite");
      writeFileSync(badLobby, "not sqlite bytes\n", "utf8");
      expect(
        () => new AgentToolProjection({ collabDbPath: fx.collabDbPath, lobbyDbPath: badLobby }),
      ).toThrow(/lobby database path is not a readable SQLite database/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
