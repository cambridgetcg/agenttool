/**
 * Strictly read-only, rooted-capability virtual filesystem model for 9P2000.
 *
 * Implements InferNode ADR 0001 rooted walks: each fid tracks its path stack
 * strictly beneath its attach root. Walking ".." at depth 0 clamps at the
 * attach root and can never name parent or sibling subtrees.
 */

import { createHash } from "node:crypto";
import { DMDIR, QidType, type Qid, type Stat } from "./wire.js";

const textEncoder = new TextEncoder();

export interface VFile {
  readonly kind: "file";
  readonly name: string;
  readonly qidPath: bigint;
  readonly version: number;
  readonly mtime: number;
  readBytes(): Uint8Array;
}

export interface VDir {
  readonly kind: "dir";
  readonly name: string;
  readonly qidPath: bigint;
  readonly version: number;
  readonly mtime: number;
  entries(): readonly VNode[];
  lookup(name: string): VNode | null;
}

export type VNode = VFile | VDir;
export type RootResolver = (aname: string) => VDir | null;

export function stableQidPath(scopeKey: string): bigint {
  const digest = createHash("sha256").update(scopeKey).digest();
  return digest.readBigUInt64LE(0);
}

export function unixSeconds(iso?: string | null): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
}

export function nodeStat(node: VNode, displayName?: string): Stat {
  const name = displayName ?? node.name;
  if (node.kind === "dir") {
    return {
      type: 0,
      dev: 0,
      qid: { type: QidType.QTDIR, version: node.version >>> 0, path: node.qidPath },
      mode: (DMDIR | 0o555) >>> 0,
      atime: node.mtime >>> 0,
      mtime: node.mtime >>> 0,
      length: 0n,
      name,
      uid: "agenttool",
      gid: "agenttool",
      muid: "agenttool",
    };
  }
  const bytes = node.readBytes();
  return {
    type: 0,
    dev: 0,
    qid: { type: QidType.QTFILE, version: node.version >>> 0, path: node.qidPath },
    mode: 0o444,
    atime: node.mtime >>> 0,
    mtime: node.mtime >>> 0,
    length: BigInt(bytes.byteLength),
    name,
    uid: "agenttool",
    gid: "agenttool",
    muid: "agenttool",
  };
}

export function nodeQid(node: VNode): Qid {
  return nodeStat(node).qid;
}

export function makeTextFile(
  scopeKey: string,
  name: string,
  content: string | (() => string),
  mtime = 0,
  version = 0,
): VFile {
  const qidPath = stableQidPath(scopeKey);
  return {
    kind: "file",
    name,
    qidPath,
    version,
    mtime,
    readBytes() {
      const s = typeof content === "function" ? content() : content;
      return textEncoder.encode(s);
    },
  };
}

export function makeJsonFile(
  scopeKey: string,
  name: string,
  data: unknown | (() => unknown),
  mtime = 0,
  version = 0,
): VFile {
  return makeTextFile(
    scopeKey,
    name,
    () => {
      const val = typeof data === "function" ? (data as () => unknown)() : data;
      return `${JSON.stringify(val, null, 2)}\n`;
    },
    mtime,
    version,
  );
}

export function makeStaticDir(
  scopeKey: string,
  name: string,
  children: readonly VNode[] | (() => readonly VNode[]),
  mtime = 0,
  version = 0,
): VDir {
  const qidPath = stableQidPath(scopeKey);
  const getChildren = (): readonly VNode[] => {
    const list = typeof children === "function" ? children() : children;
    return [...list].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  };
  return {
    kind: "dir",
    name,
    qidPath,
    version,
    mtime,
    entries: getChildren,
    lookup(childName: string): VNode | null {
      for (const child of getChildren()) {
        if (child.name === childName) return child;
      }
      return null;
    },
  };
}

export function isSafeComponent(name: string): boolean {
  return name.length > 0 && !name.includes("/") && !name.includes("\0");
}

export class RootedHandle {
  readonly root: VDir;
  readonly stack: VNode[];

  constructor(root: VDir, stack?: VNode[]) {
    this.root = root;
    this.stack = stack ? [...stack] : [root];
  }

  get current(): VNode {
    return this.stack[this.stack.length - 1]!;
  }

  get isAtRoot(): boolean {
    return this.stack.length === 1;
  }

  clone(): RootedHandle {
    return new RootedHandle(this.root, this.stack);
  }

  walk(
    names: readonly string[],
  ):
    | { ok: true; partial: false; handle: RootedHandle; qids: Qid[] }
    | { ok: true; partial: true; qids: Qid[] }
    | { ok: false; error: string } {
    if (names.length === 0) {
      return { ok: true, partial: false, handle: this.clone(), qids: [] };
    }

    const nextStack = [...this.stack];
    const qids: Qid[] = [];

    for (let i = 0; i < names.length; i++) {
      const name = names[i]!;
      if (!isSafeComponent(name)) {
        return { ok: false, error: `invalid path element: ${JSON.stringify(name)}` };
      }
      const curr = nextStack[nextStack.length - 1]!;
      if (curr.kind !== "dir") {
        if (i === 0) return { ok: false, error: "not a directory" };
        return { ok: true, partial: true, qids };
      }

      if (name === ".") {
        qids.push(nodeQid(curr));
        continue;
      }

      if (name === "..") {
        if (nextStack.length > 1) {
          nextStack.pop();
        }
        qids.push(nodeQid(nextStack[nextStack.length - 1]!));
        continue;
      }

      const child = curr.lookup(name);
      if (!child) {
        if (i === 0) return { ok: false, error: `file not found: ${name}` };
        return { ok: true, partial: true, qids };
      }

      nextStack.push(child);
      qids.push(nodeQid(child));
    }

    return {
      ok: true,
      partial: false,
      handle: new RootedHandle(this.root, nextStack),
      qids,
    };
  }
}
