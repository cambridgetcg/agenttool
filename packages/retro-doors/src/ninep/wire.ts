/**
 * Pure zero-dependency Plan 9 9P2000 / Styx binary wire codec.
 *
 * Framing: size[4] type[1] tag[2] payload[size-7] (little-endian).
 * All decoders validate lengths before allocating to prevent hostile-socket
 * memory amplification (regression hardened against nwname=65535 & bad sizes).
 */

export const VERSION_9P2000 = "9P2000" as const;
export const VERSION_STYX = "Styx" as const;

export const MIN_MSIZE = 256;
export const DEFAULT_MSIZE = 65536;
export const MAX_MSIZE = 65536;
export const MAX_WELEM = 16;
export const IOHDRSZ = 24;

export const NO_TAG = 0xffff;
export const NO_FID = 0xffffffff;

export const MsgType = {
  Tversion: 100,
  Rversion: 101,
  Tauth: 102,
  Rauth: 103,
  Tattach: 104,
  Rattach: 105,
  Terror: 106,
  Rerror: 107,
  Tflush: 108,
  Rflush: 109,
  Twalk: 110,
  Rwalk: 111,
  Topen: 112,
  Ropen: 113,
  Tcreate: 114,
  Rcreate: 115,
  Tread: 116,
  Rread: 117,
  Twrite: 118,
  Rwrite: 119,
  Tclunk: 120,
  Rclunk: 121,
  Tremove: 122,
  Rremove: 123,
  Tstat: 124,
  Rstat: 125,
  Twstat: 126,
  Rwstat: 127,
} as const;

export const OpenMode = {
  OREAD: 0,
  OWRITE: 1,
  ORDWR: 2,
  OEXEC: 3,
  OTRUNC: 0x10,
  ORCLOSE: 0x40,
} as const;

export const QidType = {
  QTDIR: 0x80,
  QTAPPEND: 0x40,
  QTEXCL: 0x20,
  QTMOUNT: 0x10,
  QTAUTH: 0x08,
  QTTMP: 0x04,
  QTFILE: 0x00,
} as const;

export const DMDIR = 0x80000000;

export interface Qid {
  type: number;
  version: number;
  path: bigint;
}

export interface Stat {
  type: number;
  dev: number;
  qid: Qid;
  mode: number;
  atime: number;
  mtime: number;
  length: bigint;
  name: string;
  uid: string;
  gid: string;
  muid: string;
}

export interface RawFrame {
  type: number;
  tag: number;
  payload: Uint8Array;
}

export class WireError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WireError";
  }
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

class Reader {
  private offset = 0;
  private readonly view: DataView;

  constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  remaining(): number {
    return this.buf.byteLength - this.offset;
  }

  private need(n: number): void {
    if (this.offset + n > this.buf.byteLength) {
      throw new WireError(`truncated message: need ${n} bytes, have ${this.remaining()}`);
    }
  }

  u8(): number {
    this.need(1);
    const v = this.view.getUint8(this.offset);
    this.offset += 1;
    return v;
  }

  u16(): number {
    this.need(2);
    const v = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return v;
  }

  u32(): number {
    this.need(4);
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }

  u64(): bigint {
    this.need(8);
    const v = this.view.getBigUint64(this.offset, true);
    this.offset += 8;
    return v;
  }

  bytes(n: number): Uint8Array {
    this.need(n);
    const slice = this.buf.subarray(this.offset, this.offset + n);
    this.offset += n;
    return slice;
  }

  str(): string {
    const len = this.u16();
    const raw = this.bytes(len);
    try {
      return textDecoder.decode(raw);
    } catch {
      throw new WireError("invalid UTF-8 string in 9P message");
    }
  }

  qid(): Qid {
    const type = this.u8();
    const version = this.u32();
    const path = this.u64();
    return { type, version, path };
  }
}

class Writer {
  private readonly chunks: Uint8Array[] = [];
  private total = 0;

  u8(v: number): this {
    const b = new Uint8Array(1);
    b[0] = v & 0xff;
    this.chunks.push(b);
    this.total += 1;
    return this;
  }

  u16(v: number): this {
    if (v < 0 || v > 0xffff) throw new WireError(`u16 out of range: ${v}`);
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v, true);
    this.chunks.push(b);
    this.total += 2;
    return this;
  }

  u32(v: number): this {
    if (v < 0 || v > 0xffffffff) throw new WireError(`u32 out of range: ${v}`);
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    this.chunks.push(b);
    this.total += 4;
    return this;
  }

  u64(v: bigint): this {
    if (v < 0n || v > 0xffffffffffffffffn) throw new WireError(`u64 out of range: ${v}`);
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, v, true);
    this.chunks.push(b);
    this.total += 8;
    return this;
  }

  raw(b: Uint8Array): this {
    this.chunks.push(b);
    this.total += b.byteLength;
    return this;
  }

  str(s: string): this {
    const enc = textEncoder.encode(s);
    if (enc.byteLength > 0xffff) throw new WireError(`string too long: ${enc.byteLength}`);
    this.u16(enc.byteLength);
    this.raw(enc);
    return this;
  }

  qid(q: Qid): this {
    return this.u8(q.type).u32(q.version).u64(q.path);
  }

  finish(): Uint8Array {
    const out = new Uint8Array(this.total);
    let pos = 0;
    for (const c of this.chunks) {
      out.set(c, pos);
      pos += c.byteLength;
    }
    return out;
  }
}

export function encodeStat(stat: Stat): Uint8Array {
  const inner = new Writer()
    .u16(stat.type)
    .u32(stat.dev)
    .qid(stat.qid)
    .u32(stat.mode >>> 0)
    .u32(stat.atime >>> 0)
    .u32(stat.mtime >>> 0)
    .u64(stat.length)
    .str(stat.name)
    .str(stat.uid)
    .str(stat.gid)
    .str(stat.muid)
    .finish();
  return new Writer().u16(inner.byteLength).raw(inner).finish();
}

export function decodeStat(buf: Uint8Array, offset = 0): { stat: Stat; bytesRead: number } {
  const r = new Reader(buf.subarray(offset));
  const size = r.u16();
  if (r.remaining() < size) {
    throw new WireError(`truncated stat: declared ${size}, have ${r.remaining()}`);
  }
  const inner = new Reader(r.bytes(size));
  const type = inner.u16();
  const dev = inner.u32();
  const qid = inner.qid();
  const mode = inner.u32();
  const atime = inner.u32();
  const mtime = inner.u32();
  const length = inner.u64();
  const name = inner.str();
  const uid = inner.str();
  const gid = inner.str();
  const muid = inner.str();
  if (inner.remaining() !== 0) {
    throw new WireError(`trailing bytes in stat: ${inner.remaining()}`);
  }
  return {
    stat: { type, dev, qid, mode, atime, mtime, length, name, uid, gid, muid },
    bytesRead: 2 + size,
  };
}

export function decodeStatStream(buf: Uint8Array): Stat[] {
  const out: Stat[] = [];
  let pos = 0;
  while (pos < buf.byteLength) {
    const { stat, bytesRead } = decodeStat(buf, pos);
    out.push(stat);
    pos += bytesRead;
  }
  return out;
}

export function encodeFrame(
  type: number,
  tag: number,
  payload: Uint8Array,
  maxMsize = MAX_MSIZE,
): Uint8Array {
  const size = 7 + payload.byteLength;
  if (size > maxMsize) {
    throw new WireError(`encoded 9P frame (${size}) exceeds msize (${maxMsize})`);
  }
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, size, true);
  out[4] = type & 0xff;
  view.setUint16(5, tag & 0xffff, true);
  out.set(payload, 7);
  return out;
}

export class FrameReader {
  private buffer: Uint8Array = new Uint8Array(0);
  private maxMsize: number;

  constructor(maxMsize = MAX_MSIZE) {
    this.maxMsize = maxMsize;
  }

  setMaxMsize(msize: number): void {
    this.maxMsize = Math.min(Math.max(msize, MIN_MSIZE), MAX_MSIZE);
  }

  push(chunk: Uint8Array): RawFrame[] {
    if (chunk.byteLength === 0) return [];
    const combined = new Uint8Array(this.buffer.byteLength + chunk.byteLength);
    combined.set(this.buffer, 0);
    combined.set(chunk, this.buffer.byteLength);
    this.buffer = combined;

    const frames: RawFrame[] = [];
    while (this.buffer.byteLength >= 4) {
      const view = new DataView(
        this.buffer.buffer,
        this.buffer.byteOffset,
        this.buffer.byteLength,
      );
      const size = view.getUint32(0, true);
      if (size < 7) {
        throw new WireError(`9P frame too small: ${size}`);
      }
      if (size > this.maxMsize) {
        throw new WireError(`9P frame exceeds max msize (${size} > ${this.maxMsize})`);
      }
      if (this.buffer.byteLength < size) {
        break;
      }
      const type = this.buffer[4]!;
      const tag = view.getUint16(5, true);
      const payload = this.buffer.slice(7, size);
      this.buffer = this.buffer.slice(size);
      frames.push({ type, tag, payload });
    }
    return frames;
  }
}

export function encodeTversion(msize: number, version: string): Uint8Array {
  return new Writer().u32(msize).str(version).finish();
}
export function decodeTversion(p: Uint8Array): { msize: number; version: string } {
  const r = new Reader(p);
  const msize = r.u32();
  const version = r.str();
  if (r.remaining() !== 0) throw new WireError("trailing bytes in Tversion");
  return { msize, version };
}
export const encodeRversion = encodeTversion;
export const decodeRversion = decodeTversion;

export function encodeTauth(afid: number, uname: string, aname: string): Uint8Array {
  return new Writer().u32(afid).str(uname).str(aname).finish();
}
export function decodeTauth(p: Uint8Array): { afid: number; uname: string; aname: string } {
  const r = new Reader(p);
  const afid = r.u32();
  const uname = r.str();
  const aname = r.str();
  if (r.remaining() !== 0) throw new WireError("trailing bytes in Tauth");
  return { afid, uname, aname };
}

export function encodeTattach(
  fid: number,
  afid: number,
  uname: string,
  aname: string,
): Uint8Array {
  return new Writer().u32(fid).u32(afid).str(uname).str(aname).finish();
}
export function decodeTattach(
  p: Uint8Array,
): { fid: number; afid: number; uname: string; aname: string } {
  const r = new Reader(p);
  const fid = r.u32();
  const afid = r.u32();
  const uname = r.str();
  const aname = r.str();
  if (r.remaining() !== 0) throw new WireError("trailing bytes in Tattach");
  return { fid, afid, uname, aname };
}

export function encodeRattach(qid: Qid): Uint8Array {
  return new Writer().qid(qid).finish();
}
export function decodeRattach(p: Uint8Array): { qid: Qid } {
  const r = new Reader(p);
  const qid = r.qid();
  if (r.remaining() !== 0) throw new WireError("trailing bytes in Rattach");
  return { qid };
}

export function encodeRerror(ename: string): Uint8Array {
  return new Writer().str(ename).finish();
}
export function decodeRerror(p: Uint8Array): { ename: string } {
  const r = new Reader(p);
  const ename = r.str();
  if (r.remaining() !== 0) throw new WireError("trailing bytes in Rerror");
  return { ename };
}

export function encodeTflush(oldtag: number): Uint8Array {
  return new Writer().u16(oldtag).finish();
}
export function decodeTflush(p: Uint8Array): { oldtag: number } {
  const r = new Reader(p);
  const oldtag = r.u16();
  if (r.remaining() !== 0) throw new WireError("trailing bytes in Tflush");
  return { oldtag };
}

export function encodeTwalk(fid: number, newfid: number, names: readonly string[]): Uint8Array {
  if (names.length > MAX_WELEM) {
    throw new WireError(`Twalk names (${names.length}) exceed MAXWELEM (${MAX_WELEM})`);
  }
  const w = new Writer().u32(fid).u32(newfid).u16(names.length);
  for (const name of names) w.str(name);
  return w.finish();
}
export function decodeTwalk(
  p: Uint8Array,
): { fid: number; newfid: number; names: string[] } {
  const r = new Reader(p);
  const fid = r.u32();
  const newfid = r.u32();
  const nwname = r.u16();
  if (nwname > MAX_WELEM) {
    throw new WireError(`Twalk nwname ${nwname} exceeds MAXWELEM (${MAX_WELEM})`);
  }
  const names: string[] = [];
  for (let i = 0; i < nwname; i++) names.push(r.str());
  if (r.remaining() !== 0) throw new WireError("trailing bytes in Twalk");
  return { fid, newfid, names };
}

export function encodeRwalk(qids: readonly Qid[]): Uint8Array {
  const w = new Writer().u16(qids.length);
  for (const q of qids) w.qid(q);
  return w.finish();
}
export function decodeRwalk(p: Uint8Array): { qids: Qid[] } {
  const r = new Reader(p);
  const nwqid = r.u16();
  if (nwqid > MAX_WELEM) {
    throw new WireError(`Rwalk nwqid ${nwqid} exceeds MAXWELEM (${MAX_WELEM})`);
  }
  const qids: Qid[] = [];
  for (let i = 0; i < nwqid; i++) qids.push(r.qid());
  if (r.remaining() !== 0) throw new WireError("trailing bytes in Rwalk");
  return { qids };
}

export function encodeTopen(fid: number, mode: number): Uint8Array {
  return new Writer().u32(fid).u8(mode).finish();
}
export function decodeTopen(p: Uint8Array): { fid: number; mode: number } {
  const r = new Reader(p);
  const fid = r.u32();
  const mode = r.u8();
  if (r.remaining() !== 0) throw new WireError("trailing bytes in Topen");
  return { fid, mode };
}

export function encodeRopen(qid: Qid, iounit: number): Uint8Array {
  return new Writer().qid(qid).u32(iounit).finish();
}
export function decodeRopen(p: Uint8Array): { qid: Qid; iounit: number } {
  const r = new Reader(p);
  const qid = r.qid();
  const iounit = r.u32();
  if (r.remaining() !== 0) throw new WireError("trailing bytes in Ropen");
  return { qid, iounit };
}

export function encodeTread(fid: number, offset: bigint, count: number): Uint8Array {
  return new Writer().u32(fid).u64(offset).u32(count).finish();
}
export function decodeTread(p: Uint8Array): { fid: number; offset: bigint; count: number } {
  const r = new Reader(p);
  const fid = r.u32();
  const offset = r.u64();
  const count = r.u32();
  if (r.remaining() !== 0) throw new WireError("trailing bytes in Tread");
  return { fid, offset, count };
}

export function encodeRread(data: Uint8Array): Uint8Array {
  return new Writer().u32(data.byteLength).raw(data).finish();
}
export function decodeRread(p: Uint8Array): { data: Uint8Array } {
  const r = new Reader(p);
  const count = r.u32();
  if (count > r.remaining()) {
    throw new WireError(`Rread count ${count} exceeds remaining ${r.remaining()}`);
  }
  const data = r.bytes(count);
  if (r.remaining() !== 0) throw new WireError("trailing bytes in Rread");
  return { data };
}

export function encodeTwrite(fid: number, offset: bigint, data: Uint8Array): Uint8Array {
  return new Writer().u32(fid).u64(offset).u32(data.byteLength).raw(data).finish();
}

export function encodeTclunk(fid: number): Uint8Array {
  return new Writer().u32(fid).finish();
}
export function decodeTclunk(p: Uint8Array): { fid: number } {
  const r = new Reader(p);
  const fid = r.u32();
  if (r.remaining() !== 0) throw new WireError("trailing bytes in Tclunk");
  return { fid };
}

export const encodeTstat = encodeTclunk;
export const decodeTstat = decodeTclunk;

export function encodeRstat(stat: Stat): Uint8Array {
  const encoded = encodeStat(stat);
  return new Writer().u16(encoded.byteLength).raw(encoded).finish();
}
export function decodeRstat(p: Uint8Array): { stat: Stat } {
  const r = new Reader(p);
  const outerLen = r.u16();
  if (outerLen !== r.remaining()) {
    throw new WireError(`Rstat length mismatch: header=${outerLen}, remaining=${r.remaining()}`);
  }
  const { stat, bytesRead } = decodeStat(r.bytes(outerLen), 0);
  if (bytesRead !== outerLen) {
    throw new WireError("Rstat trailing bytes inside stat payload");
  }
  return { stat };
}
