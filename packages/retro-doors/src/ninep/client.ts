/**
 * Zero-dependency 9P2000 / Styx binary client supporting InProcess,
 * Socket (TCP/Unix), and classic Plan 9 stdio pipe transports.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import net from "node:net";
import type { ConnectionSession } from "./server.js";
import {
  DEFAULT_MSIZE,
  FrameReader,
  MsgType,
  NO_FID,
  NO_TAG,
  OpenMode,
  VERSION_9P2000,
  decodeRattach,
  decodeRerror,
  decodeRopen,
  decodeRread,
  decodeRstat,
  decodeRversion,
  decodeRwalk,
  decodeStatStream,
  encodeFrame,
  encodeTattach,
  encodeTauth,
  encodeTclunk,
  encodeTflush,
  encodeTopen,
  encodeTread,
  encodeTstat,
  encodeTversion,
  encodeTwalk,
  encodeTwrite,
  type Qid,
  type RawFrame,
  type Stat,
} from "./wire.js";

export class NinePError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NinePError";
  }
}

export interface NinePTransport {
  rpc(frameBytes: Uint8Array): Promise<RawFrame>;
  close(): Promise<void>;
}

export class InProcessTransport implements NinePTransport {
  private readonly replyReader = new FrameReader();

  constructor(private readonly session: ConnectionSession) {}

  async rpc(frameBytes: Uint8Array): Promise<RawFrame> {
    const replies = this.session.feed(frameBytes);
    if (replies.length !== 1) {
      throw new NinePError(`expected 1 reply frame, got ${replies.length}`);
    }
    const decoded = this.replyReader.push(replies[0]!);
    if (decoded.length !== 1) {
      throw new NinePError(`expected 1 decoded reply frame, got ${decoded.length}`);
    }
    return decoded[0]!;
  }

  async close(): Promise<void> {}
}

export class SocketTransport implements NinePTransport {
  private readonly reader = new FrameReader();
  private pending: { resolve: (f: RawFrame) => void; reject: (e: Error) => void } | null = null;
  private readonly queued: RawFrame[] = [];

  private constructor(private readonly socket: net.Socket) {
    socket.on("data", (buf: Buffer) => {
      try {
        const frames = this.reader.push(
          new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        );
        for (const f of frames) {
          if (this.pending) {
            const p = this.pending;
            this.pending = null;
            p.resolve(f);
          } else {
            this.queued.push(f);
          }
        }
      } catch (err) {
        if (this.pending) {
          const p = this.pending;
          this.pending = null;
          p.reject(err instanceof Error ? err : new Error(String(err)));
        }
        socket.destroy();
      }
    });
    socket.on("error", (err) => {
      if (this.pending) {
        const p = this.pending;
        this.pending = null;
        p.reject(err);
      }
    });
    socket.on("close", () => {
      if (this.pending) {
        const p = this.pending;
        this.pending = null;
        p.reject(new NinePError("9P connection closed"));
      }
    });
  }

  static connectTcp(host: string, port: number): Promise<SocketTransport> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ host, port }, () => {
        sock.off("error", reject);
        resolve(new SocketTransport(sock));
      });
      sock.once("error", reject);
    });
  }

  static connectUnix(socketPath: string): Promise<SocketTransport> {
    return new Promise((resolve, reject) => {
      const sock = net.createConnection({ path: socketPath }, () => {
        sock.off("error", reject);
        resolve(new SocketTransport(sock));
      });
      sock.once("error", reject);
    });
  }

  rpc(frameBytes: Uint8Array): Promise<RawFrame> {
    return new Promise((resolve, reject) => {
      if (this.pending) {
        reject(new NinePError("concurrent RPC not supported on sequential client"));
        return;
      }
      if (this.queued.length > 0) {
        resolve(this.queued.shift()!);
        return;
      }
      this.pending = { resolve, reject };
      this.socket.write(frameBytes);
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.socket.destroyed) {
        resolve();
        return;
      }
      this.socket.once("close", () => resolve());
      this.socket.end();
    });
  }
}

export class StdioSubprocessTransport implements NinePTransport {
  private readonly reader = new FrameReader();
  private pending: { resolve: (f: RawFrame) => void; reject: (e: Error) => void } | null = null;
  private readonly queued: RawFrame[] = [];
  private readonly child: ChildProcessWithoutNullStreams;

  constructor(command: string, args: readonly string[]) {
    this.child = spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout.on("data", (buf: Buffer) => {
      try {
        const frames = this.reader.push(
          new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        );
        for (const f of frames) {
          if (this.pending) {
            const p = this.pending;
            this.pending = null;
            p.resolve(f);
          } else {
            this.queued.push(f);
          }
        }
      } catch (err) {
        if (this.pending) {
          const p = this.pending;
          this.pending = null;
          p.reject(err instanceof Error ? err : new Error(String(err)));
        }
        this.child.kill();
      }
    });
    this.child.once("error", (err) => {
      if (this.pending) {
        const p = this.pending;
        this.pending = null;
        p.reject(err);
      }
    });
    this.child.once("close", (code) => {
      if (this.pending) {
        const p = this.pending;
        this.pending = null;
        p.reject(new NinePError(`9P stdio subprocess exited (code=${code})`));
      }
    });
  }

  rpc(frameBytes: Uint8Array): Promise<RawFrame> {
    return new Promise((resolve, reject) => {
      if (this.pending) {
        reject(new NinePError("concurrent RPC not supported on sequential stdio client"));
        return;
      }
      if (this.queued.length > 0) {
        resolve(this.queued.shift()!);
        return;
      }
      this.pending = { resolve, reject };
      this.child.stdin.write(frameBytes);
    });
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.child.exitCode !== null || this.child.killed) {
        resolve();
        return;
      }
      this.child.once("close", () => resolve());
      this.child.stdin.end();
    });
  }
}

export class NinePClient {
  private nextTag = 1;
  private nextFid = 1;
  private msize = DEFAULT_MSIZE;
  private rootFid: number | null = null;

  constructor(private readonly transport: NinePTransport) {}

  private allocTag(): number {
    const t = this.nextTag;
    this.nextTag = (this.nextTag % 0xfffe) + 1;
    return t;
  }

  allocFid(): number {
    return this.nextFid++;
  }

  async rawRpc(type: number, tag: number, payload: Uint8Array): Promise<RawFrame> {
    return this.transport.rpc(encodeFrame(type, tag, payload, this.msize));
  }

  private expectType(reply: RawFrame, expectedType: number): Uint8Array {
    if (reply.type === MsgType.Rerror) {
      throw new NinePError(decodeRerror(reply.payload).ename);
    }
    if (reply.type !== expectedType) {
      throw new NinePError(`unexpected 9P reply type ${reply.type}, expected ${expectedType}`);
    }
    return reply.payload;
  }

  async version(
    msize = DEFAULT_MSIZE,
    version: string = VERSION_9P2000,
  ): Promise<{ msize: number; version: string }> {
    const reply = await this.rawRpc(MsgType.Tversion, NO_TAG, encodeTversion(msize, version));
    const parsed = decodeRversion(this.expectType(reply, MsgType.Rversion));
    this.msize = parsed.msize;
    return parsed;
  }

  async auth(uname = "agent", aname = ""): Promise<RawFrame> {
    return this.rawRpc(MsgType.Tauth, this.allocTag(), encodeTauth(this.allocFid(), uname, aname));
  }

  async attach(aname = "", uname = "agent"): Promise<{ fid: number; qid: Qid }> {
    const fid = this.allocFid();
    const reply = await this.rawRpc(
      MsgType.Tattach,
      this.allocTag(),
      encodeTattach(fid, NO_FID, uname, aname),
    );
    const { qid } = decodeRattach(this.expectType(reply, MsgType.Rattach));
    this.rootFid = fid;
    return { fid, qid };
  }

  async flush(oldtag: number): Promise<void> {
    const reply = await this.rawRpc(MsgType.Tflush, this.allocTag(), encodeTflush(oldtag));
    this.expectType(reply, MsgType.Rflush);
  }

  async walk(
    fromFid: number,
    names: readonly string[],
  ): Promise<{ fid: number; qids: Qid[]; partial: boolean }> {
    const newfid = this.allocFid();
    const reply = await this.rawRpc(
      MsgType.Twalk,
      this.allocTag(),
      encodeTwalk(fromFid, newfid, names),
    );
    const { qids } = decodeRwalk(this.expectType(reply, MsgType.Rwalk));
    return { fid: newfid, qids, partial: qids.length < names.length };
  }

  async open(fid: number, mode: number = OpenMode.OREAD): Promise<{ qid: Qid; iounit: number }> {
    const reply = await this.rawRpc(MsgType.Topen, this.allocTag(), encodeTopen(fid, mode));
    return decodeRopen(this.expectType(reply, MsgType.Ropen));
  }

  async read(fid: number, offset: bigint, count: number): Promise<Uint8Array> {
    const reply = await this.rawRpc(MsgType.Tread, this.allocTag(), encodeTread(fid, offset, count));
    return decodeRread(this.expectType(reply, MsgType.Rread)).data;
  }

  async tryWrite(fid: number, offset: bigint, data: Uint8Array): Promise<RawFrame> {
    return this.rawRpc(MsgType.Twrite, this.allocTag(), encodeTwrite(fid, offset, data));
  }

  async stat(fid: number): Promise<Stat> {
    const reply = await this.rawRpc(MsgType.Tstat, this.allocTag(), encodeTstat(fid));
    return decodeRstat(this.expectType(reply, MsgType.Rstat)).stat;
  }

  async clunk(fid: number): Promise<void> {
    const reply = await this.rawRpc(MsgType.Tclunk, this.allocTag(), encodeTclunk(fid));
    this.expectType(reply, MsgType.Rclunk);
  }

  private splitPath(path: string): string[] {
    const trimmed = path.replace(/^\/+/, "").replace(/\/+$/, "");
    return trimmed === "" ? [] : trimmed.split("/");
  }

  async walkPath(path: string): Promise<number> {
    if (this.rootFid === null) throw new NinePError("client not attached");
    const names = this.splitPath(path);
    const { fid, partial } = await this.walk(this.rootFid, names);
    if (partial) throw new NinePError(`path not found: ${path}`);
    return fid;
  }

  async readFile(path: string): Promise<Uint8Array> {
    const fid = await this.walkPath(path);
    try {
      const { iounit } = await this.open(fid, OpenMode.OREAD);
      const chunks: Uint8Array[] = [];
      let total = 0;
      let offset = 0n;
      const chunkSize = Math.max(1, iounit);
      while (true) {
        const part = await this.read(fid, offset, chunkSize);
        if (part.byteLength === 0) break;
        chunks.push(part);
        total += part.byteLength;
        offset += BigInt(part.byteLength);
      }
      const out = new Uint8Array(total);
      let pos = 0;
      for (const c of chunks) {
        out.set(c, pos);
        pos += c.byteLength;
      }
      return out;
    } finally {
      await this.clunk(fid).catch(() => {});
    }
  }

  async readText(path: string): Promise<string> {
    return new TextDecoder().decode(await this.readFile(path));
  }

  async readdir(path = "/"): Promise<Stat[]> {
    const fid = await this.walkPath(path);
    try {
      const { iounit } = await this.open(fid, OpenMode.OREAD);
      const stats: Stat[] = [];
      let offset = 0n;
      const chunkSize = Math.max(1, iounit);
      while (true) {
        const part = await this.read(fid, offset, chunkSize);
        if (part.byteLength === 0) break;
        stats.push(...decodeStatStream(part));
        offset += BigInt(part.byteLength);
      }
      return stats;
    } finally {
      await this.clunk(fid).catch(() => {});
    }
  }

  async statPath(path = "/"): Promise<Stat> {
    const fid = await this.walkPath(path);
    try {
      return await this.stat(fid);
    } finally {
      await this.clunk(fid).catch(() => {});
    }
  }

  async close(): Promise<void> {
    if (this.rootFid !== null) {
      await this.clunk(this.rootFid).catch(() => {});
      this.rootFid = null;
    }
    await this.transport.close();
  }
}
