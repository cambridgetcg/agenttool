/**
 * Hardened read-only 9P2000 / Styx server engine for AgentTool.
 *
 * - Strictly read-only: Twrite, Tcreate, Tremove, Twstat, and mutating Topen
 *   all fail closed with READ_ONLY_WALL_NOTICE.
 * - Supports classic Plan 9 stdio mode (zero listening sockets; composes cleanly
 *   over SSH), loopback TCP (127.0.0.1 / ::1 / localhost only), and Unix sockets
 *   (refuses existing paths rather than unlinking arbitrary user files).
 */

import net from "node:net";
import { existsSync } from "node:fs";
import { READ_ONLY_WALL_NOTICE, isLoopbackHost } from "../sanitize.js";
import { RootedHandle, nodeQid, nodeStat, type RootResolver } from "./vfs.js";
import {
  DEFAULT_MSIZE,
  FrameReader,
  IOHDRSZ,
  MAX_MSIZE,
  MIN_MSIZE,
  MsgType,
  NO_FID,
  OpenMode,
  VERSION_9P2000,
  VERSION_STYX,
  WireError,
  decodeTattach,
  decodeTauth,
  decodeTclunk,
  decodeTflush,
  decodeTopen,
  decodeTread,
  decodeTstat,
  decodeTversion,
  decodeTwalk,
  encodeFrame,
  encodeRattach,
  encodeRerror,
  encodeRopen,
  encodeRread,
  encodeRstat,
  encodeRversion,
  encodeRwalk,
  encodeStat,
  type RawFrame,
} from "./wire.js";

export const READ_ONLY_ERROR = READ_ONLY_WALL_NOTICE;
export const MAX_FIDS_PER_CONN = 1024;

interface OpenFidState {
  handle: RootedHandle;
  opened: boolean;
  fileSnapshot?: Uint8Array;
  dirStatChunks?: Uint8Array[];
  dirByteCursor?: number;
  dirEntryIndex?: number;
}

export class ConnectionSession {
  private msize = DEFAULT_MSIZE;
  private versioned = false;
  private readonly fids = new Map<number, OpenFidState>();
  private readonly reader = new FrameReader(MAX_MSIZE);

  constructor(private readonly resolveRoot: RootResolver) {}

  feed(chunk: Uint8Array): Uint8Array[] {
    const frames = this.reader.push(chunk);
    const out: Uint8Array[] = [];
    for (const frame of frames) {
      out.push(this.handleFrame(frame));
    }
    return out;
  }

  private err(tag: number, message: string): Uint8Array {
    return encodeFrame(MsgType.Rerror, tag, encodeRerror(message), this.msize);
  }

  private handleFrame(frame: RawFrame): Uint8Array {
    try {
      switch (frame.type) {
        case MsgType.Tversion:
          return this.onVersion(frame);
        case MsgType.Tauth:
          return this.onAuth(frame);
        case MsgType.Tattach:
          return this.onAttach(frame);
        case MsgType.Tflush:
          return this.onFlush(frame);
        case MsgType.Twalk:
          return this.onWalk(frame);
        case MsgType.Topen:
          return this.onOpen(frame);
        case MsgType.Tread:
          return this.onRead(frame);
        case MsgType.Tclunk:
          return this.onClunk(frame);
        case MsgType.Tstat:
          return this.onStat(frame);
        case MsgType.Twrite:
        case MsgType.Tcreate:
        case MsgType.Tremove:
        case MsgType.Twstat:
          return this.err(frame.tag, READ_ONLY_ERROR);
        default:
          return this.err(frame.tag, `unsupported 9P message type: ${frame.type}`);
      }
    } catch (e) {
      if (e instanceof WireError) {
        return this.err(frame.tag, `malformed 9P message: ${e.message}`);
      }
      return this.err(frame.tag, "internal 9P server error");
    }
  }

  private onVersion(frame: RawFrame): Uint8Array {
    const { msize, version } = decodeTversion(frame.payload);
    if (msize < MIN_MSIZE) {
      return this.err(frame.tag, `msize too small: ${msize} < ${MIN_MSIZE}`);
    }
    this.fids.clear();
    const negotiatedMsize = Math.min(msize, MAX_MSIZE);
    this.msize = negotiatedMsize;
    this.reader.setMaxMsize(negotiatedMsize);

    const acceptedVersion =
      version === VERSION_9P2000 || version === VERSION_STYX ? version : "unknown";
    this.versioned = acceptedVersion !== "unknown";

    return encodeFrame(
      MsgType.Rversion,
      frame.tag,
      encodeRversion(negotiatedMsize, acceptedVersion),
      negotiatedMsize,
    );
  }

  private onAuth(frame: RawFrame): Uint8Array {
    decodeTauth(frame.payload);
    return this.err(frame.tag, "authentication not required for local read-only projection");
  }

  private onAttach(frame: RawFrame): Uint8Array {
    if (!this.versioned) {
      return this.err(frame.tag, "must negotiate Tversion before Tattach");
    }
    const { fid, afid, aname } = decodeTattach(frame.payload);
    if (fid === NO_FID) return this.err(frame.tag, "invalid fid");
    if (afid !== NO_FID) {
      return this.err(frame.tag, "afid not supported; use NOFID for local read-only projection");
    }
    if (this.fids.has(fid)) return this.err(frame.tag, "fid already in use");
    if (this.fids.size >= MAX_FIDS_PER_CONN) {
      return this.err(frame.tag, `fid table limit reached (${MAX_FIDS_PER_CONN})`);
    }

    const rootDir = this.resolveRoot(aname);
    if (!rootDir) {
      return this.err(frame.tag, `unknown or forbidden attach root: ${JSON.stringify(aname)}`);
    }

    const handle = new RootedHandle(rootDir);
    this.fids.set(fid, { handle, opened: false });
    return encodeFrame(MsgType.Rattach, frame.tag, encodeRattach(nodeQid(rootDir)), this.msize);
  }

  private onFlush(frame: RawFrame): Uint8Array {
    decodeTflush(frame.payload);
    return encodeFrame(MsgType.Rflush, frame.tag, new Uint8Array(0), this.msize);
  }

  private onWalk(frame: RawFrame): Uint8Array {
    const { fid, newfid, names } = decodeTwalk(frame.payload);
    const src = this.fids.get(fid);
    if (!src) return this.err(frame.tag, "unknown fid");
    if (src.opened) return this.err(frame.tag, "cannot walk an opened fid");
    if (newfid === NO_FID) return this.err(frame.tag, "invalid newfid");
    if (newfid !== fid) {
      if (this.fids.has(newfid)) return this.err(frame.tag, "newfid already in use");
      if (this.fids.size >= MAX_FIDS_PER_CONN) {
        return this.err(frame.tag, `fid table limit reached (${MAX_FIDS_PER_CONN})`);
      }
    }

    const result = src.handle.walk(names);
    if (!result.ok) return this.err(frame.tag, result.error);
    if (!result.partial) {
      this.fids.set(newfid, { handle: result.handle, opened: false });
    }
    return encodeFrame(MsgType.Rwalk, frame.tag, encodeRwalk(result.qids), this.msize);
  }

  private onOpen(frame: RawFrame): Uint8Array {
    const { fid, mode } = decodeTopen(frame.payload);
    const entry = this.fids.get(fid);
    if (!entry) return this.err(frame.tag, "unknown fid");
    if (entry.opened) return this.err(frame.tag, "fid already open");

    const accessMode = mode & 0x03;
    const hasMutatingFlag = (mode & (OpenMode.OTRUNC | OpenMode.ORCLOSE)) !== 0;
    if (accessMode !== OpenMode.OREAD || hasMutatingFlag) {
      return this.err(frame.tag, READ_ONLY_ERROR);
    }

    const node = entry.handle.current;
    entry.opened = true;
    if (node.kind === "file") {
      entry.fileSnapshot = node.readBytes();
    } else {
      entry.dirStatChunks = node.entries().map((child) => encodeStat(nodeStat(child)));
      entry.dirByteCursor = 0;
      entry.dirEntryIndex = 0;
    }

    const iounit = Math.max(1, this.msize - IOHDRSZ);
    return encodeFrame(MsgType.Ropen, frame.tag, encodeRopen(nodeQid(node), iounit), this.msize);
  }

  private onRead(frame: RawFrame): Uint8Array {
    const { fid, offset, count } = decodeTread(frame.payload);
    const entry = this.fids.get(fid);
    if (!entry) return this.err(frame.tag, "unknown fid");
    if (!entry.opened) return this.err(frame.tag, "fid not open");

    const maxData = Math.max(0, this.msize - 11);
    const limit = Math.min(count, maxData);
    const node = entry.handle.current;

    if (node.kind === "file") {
      const snap = entry.fileSnapshot ?? new Uint8Array(0);
      if (offset >= BigInt(snap.byteLength)) {
        return encodeFrame(MsgType.Rread, frame.tag, encodeRread(new Uint8Array(0)), this.msize);
      }
      const start = Number(offset);
      const slice = snap.subarray(start, Math.min(snap.byteLength, start + limit));
      return encodeFrame(MsgType.Rread, frame.tag, encodeRread(slice), this.msize);
    }

    const chunks = entry.dirStatChunks ?? [];
    if (offset === 0n) {
      entry.dirByteCursor = 0;
      entry.dirEntryIndex = 0;
    } else if (offset !== BigInt(entry.dirByteCursor ?? 0)) {
      return this.err(frame.tag, "invalid directory read offset");
    }

    const packed: Uint8Array[] = [];
    let packedBytes = 0;
    let idx = entry.dirEntryIndex ?? 0;

    while (idx < chunks.length) {
      const next = chunks[idx]!;
      if (packedBytes + next.byteLength > limit) {
        if (packedBytes === 0 && next.byteLength > limit) {
          return this.err(frame.tag, "directory entry exceeds read count");
        }
        break;
      }
      packed.push(next);
      packedBytes += next.byteLength;
      idx += 1;
    }

    entry.dirEntryIndex = idx;
    entry.dirByteCursor = (entry.dirByteCursor ?? 0) + packedBytes;

    const out = new Uint8Array(packedBytes);
    let pos = 0;
    for (const part of packed) {
      out.set(part, pos);
      pos += part.byteLength;
    }
    return encodeFrame(MsgType.Rread, frame.tag, encodeRread(out), this.msize);
  }

  private onClunk(frame: RawFrame): Uint8Array {
    const { fid } = decodeTclunk(frame.payload);
    if (!this.fids.delete(fid)) return this.err(frame.tag, "unknown fid");
    return encodeFrame(MsgType.Rclunk, frame.tag, new Uint8Array(0), this.msize);
  }

  private onStat(frame: RawFrame): Uint8Array {
    const { fid } = decodeTstat(frame.payload);
    const entry = this.fids.get(fid);
    if (!entry) return this.err(frame.tag, "unknown fid");
    const displayName = entry.handle.isAtRoot ? "/" : entry.handle.current.name;
    const stat = nodeStat(entry.handle.current, displayName);
    return encodeFrame(MsgType.Rstat, frame.tag, encodeRstat(stat), this.msize);
  }
}

export interface Running9PServer {
  readonly address: string;
  readonly port: number | null;
  close(): Promise<void>;
}

function attachSocket(socket: net.Socket, resolveRoot: RootResolver): void {
  const session = new ConnectionSession(resolveRoot);
  socket.on("data", (buf: Buffer) => {
    try {
      const replies = session.feed(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      for (const reply of replies) {
        if (!socket.destroyed) socket.write(reply);
      }
    } catch {
      socket.destroy();
    }
  });
  socket.on("error", () => socket.destroy());
}

export async function startTcp9PServer(
  resolveRoot: RootResolver,
  options: { host?: string; port?: number } = {},
): Promise<Running9PServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  if (!isLoopbackHost(host)) {
    throw new Error(
      `Refusing non-loopback bind host ${JSON.stringify(host)}: agenttool-9p binds 127.0.0.1, ::1, localhost, or a fresh Unix socket only`,
    );
  }

  const server = net.createServer((socket) => attachSocket(socket, resolveRoot));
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

export async function startUnix9PServer(
  resolveRoot: RootResolver,
  socketPath: string,
): Promise<Running9PServer> {
  if (existsSync(socketPath)) {
    throw new Error(
      `Refusing to bind existing Unix socket path ${JSON.stringify(socketPath)}: remove stale socket explicitly first`,
    );
  }
  const server = net.createServer((socket) => attachSocket(socket, resolveRoot));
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

export function serveStdio9P(
  resolveRoot: RootResolver,
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  return new Promise((resolve) => {
    const session = new ConnectionSession(resolveRoot);
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    input.on("data", (chunk: Buffer | string) => {
      const bytes =
        typeof chunk === "string"
          ? new TextEncoder().encode(chunk)
          : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      try {
        const replies = session.feed(bytes);
        for (const reply of replies) output.write(reply);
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
