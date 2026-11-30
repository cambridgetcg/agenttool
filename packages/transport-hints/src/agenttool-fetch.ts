#!/usr/bin/env bun

/**
 * agenttool-fetch — HTTP-only, commit-pinned, SHA-256 verified fetcher
 * for LOVE packages (`love-package/v1`) and commit-pinned open-weight
 * model registries (`hf-kingdom-model-rights/v1`).
 *
 * Implements Torrent Study P9 (`agenttool-fetch-plan/0.1`):
 * - Zero dependencies: Node/Bun built-ins only.
 * - Zero BitTorrent/DHT/listener code: fetches strictly over HTTPS (with
 *   DNS validation + IP pinning + per-hop redirect re-validation, `Accept-Encoding:
 *   identity`, and HF `x-repo-commit` / `x-linked-etag` verification).
 * - Identity (`plan_id`) hashes ONLY `{schema, subject, kind, files}` via
 *   canonical JSON; mirrors, range classes, and licence labels stay unhashed hints.
 * - Refuses bare URLs, magnet URIs, infohashes, mutable refs (`main`), pickle
 *   files, and unsafe home/output paths (`~/.config`, `~/Library`, any git
 *   worktree, symlinks, or prefixes listed in `AGENTTOOL_FETCH_DENY_FILE`).
 * - Verifies exact byte length and whole-file SHA-256 while streaming to a temp
 *   file before atomic move into a mode-0444 content-addressed store.
 * - Materialises via copy/clone (`COPYFILE_FICLONE`), never a hard link.
 * - Never unpacks or executes downloaded bytes; marks receipts local-only.
 *
 * Usage:
 *   bin/agenttool-fetch.ts plan --from-love-manifest <manifest.json>
 *   bin/agenttool-fetch.ts plan --from-model-rights <model-rights.v1.json> --model <repo_id>
 *   bin/agenttool-fetch.ts allow --home <dir> --plan <plan.json> --yes
 *   bin/agenttool-fetch.ts status --home <dir>
 *   bin/agenttool-fetch.ts verify --plan <plan.json> (--home <dir> | --file <path>)
 *   bin/agenttool-fetch.ts get --home <dir> --plan <plan.json> [--out <dir>]
 *   bin/agenttool-fetch.ts recipe --plan <plan.json>
 */

import { createHash, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import {
  constants as fsConstants,
  createReadStream,
  createWriteStream,
  existsSync,
} from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import { parseArgs } from "node:util";

export const PLAN_SCHEMA = "agenttool-fetch-plan/0.1" as const;
export const ALLOW_SCHEMA = "agenttool-fetch-allow/0.1" as const;
export const RECEIPT_SCHEMA = "agenttool-fetch-receipt/0.1" as const;

const SHA256_RE = /^[0-9a-f]{64}$/;
const GIT_SHA1_RE = /^[0-9a-f]{40}$/;
const SUBJECT_RE = /^(love|hf-lock):sha256:[0-9a-f]{64}$/;
const PICKLE_EXT_RE = /\.(?:pkl|pickle|pt|pth|ckpt|bin)$/i;
const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 60_000;
const UA = "agenttool-fetch/0.1 (+https://github.com/cambridgetcg/agenttool)";

export type FetchKind = "love-package" | "hf-weights";

export interface PlanFileIdentity {
  path: string;
  size: number;
  sha256: string;
  piece_length?: number;
  pieces_root?: string;
}

export interface PlanIdentity {
  schema: typeof PLAN_SCHEMA;
  subject: string;
  kind: FetchKind;
  files: PlanFileIdentity[];
}

export interface PlanFileHints {
  path: string;
  urls: string[];
  format?: string;
  external_data_check?: string;
}

export interface FetchPlan {
  schema: typeof PLAN_SCHEMA;
  plan_id: string;
  subject: string;
  kind: FetchKind;
  files: PlanFileIdentity[];
  hints: {
    label: string;
    license_declared: string | null;
    license_status: "declaration_unverified" | "reviewed";
    hf?: {
      repo_id: string;
      revision: string;
    };
    sources: PlanFileHints[];
    warnings: string[];
  };
}

export interface AllowEntry {
  subject: string;
  plan_id: string;
  label: string;
  license_declared: string | null;
  allowed_at: string;
  withdrawn?: boolean;
}

export interface AllowFile {
  schema: typeof ALLOW_SCHEMA;
  cooperative_gate_note: string;
  entries: AllowEntry[];
}

export interface FileAttemptRecord {
  url: string;
  outcome: "ok" | "http_error" | "size_mismatch" | "sha256_mismatch" | "header_mismatch" | "transport_error";
  detail?: string;
}

export interface FileFetchReceipt {
  path: string;
  size: number;
  sha256: string;
  store_path: string;
  source_used: string | null;
  cached: boolean;
  bytes_downloaded: number;
  network_requests: number;
  attempts: FileAttemptRecord[];
  materialized_path?: string;
}

export interface FetchReceipt {
  schema: typeof RECEIPT_SCHEMA;
  local_only: true;
  subject: string;
  plan_id: string;
  fetched_at: string;
  total_bytes_downloaded: number;
  total_network_requests: number;
  files: FileFetchReceipt[];
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface HostResolver {
  resolve(hostname: string): Promise<ResolvedAddress[]>;
}

export const systemResolver: HostResolver = {
  async resolve(hostname) {
    const answers = await lookup(hostname, { all: true, verbatim: true });
    return answers.map(({ address, family }) => ({
      address,
      family: family as 4 | 6,
    }));
  },
};

// ── Canonical JSON & Hashing ──────────────────────────────────────────────

function assertWellFormedUnicode(value: string): void {
  for (let i = 0; i < value.length; i += 1) {
    const u = value.charCodeAt(i);
    if (u >= 0xd800 && u <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new Error("Refusing lone high surrogate in canonical JSON");
      }
      i += 1;
    } else if (u >= 0xdc00 && u <= 0xdfff) {
      throw new Error("Refusing lone low surrogate in canonical JSON");
    }
  }
}

export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Refusing non-finite number in canonical JSON");
    }
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value === "string") {
    assertWellFormedUnicode(value);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((k) => record[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys
      .map((k) => {
        assertWellFormedUnicode(k);
        return `${JSON.stringify(k)}:${canonicalJson(record[k])}`;
      })
      .join(",")}}`;
  }
  throw new Error(`Unsupported value in canonical JSON: ${typeof value}`);
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function computePlanId(identity: PlanIdentity): string {
  return `sha256:${sha256Hex(canonicalJson(identity))}`;
}

// ── Network Address Guard (mirrors packages/credential-broker/src/network.ts)

function ipv4Bytes(input: string): number[] | null {
  if (isIP(input) !== 4) return null;
  const parts = input.split(".").map(Number);
  return parts.length === 4 && parts.every((p) => Number.isInteger(p) && p >= 0 && p <= 255)
    ? parts
    : null;
}

function ipv4Number(a: number, b = 0, c = 0, d = 0): number {
  return (((a << 24) >>> 0) | (b << 16) | (c << 8) | d) >>> 0;
}

function inV4(bytes: number[], network: number, maskBits: number): boolean {
  const value = (((bytes[0]! << 24) >>> 0) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
  const mask = maskBits === 0 ? 0 : (0xffffffff << (32 - maskBits)) >>> 0;
  return (value & mask) === ((network >>> 0) & mask);
}

function ipv6Bytes(input: string): Uint8Array | null {
  const clean = input.replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (isIP(clean) !== 6) return null;
  let source = clean.toLowerCase();
  const lastColon = source.lastIndexOf(":");
  const tail = source.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = ipv4Bytes(tail);
    if (!v4) return null;
    source = `${source.slice(0, lastColon)}:${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = source.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - left.length - right.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) return null;
  const groups = [...left, ...Array(missing).fill("0"), ...right];
  if (groups.length !== 8) return null;
  const out = new Uint8Array(16);
  for (let i = 0; i < 8; i += 1) {
    const val = Number.parseInt(groups[i]!, 16);
    if (!Number.isFinite(val) || val < 0 || val > 0xffff) return null;
    out[i * 2] = val >>> 8;
    out[i * 2 + 1] = val & 0xff;
  }
  return out;
}

export function isPublicAddress(address: string): boolean {
  const v4 = ipv4Bytes(address);
  if (v4) {
    const denied: Array<[number, number]> = [
      [ipv4Number(0), 8],
      [ipv4Number(10), 8],
      [ipv4Number(100, 64), 10],
      [ipv4Number(127), 8],
      [ipv4Number(169, 254), 16],
      [ipv4Number(172, 16), 12],
      [ipv4Number(192, 0), 24],
      [ipv4Number(192, 0, 2), 24],
      [ipv4Number(192, 88, 99), 24],
      [ipv4Number(192, 168), 16],
      [ipv4Number(198, 18), 15],
      [ipv4Number(198, 51, 100), 24],
      [ipv4Number(203, 0, 113), 24],
      [ipv4Number(224), 4],
      [ipv4Number(240), 4],
    ];
    return !denied.some(([net, bits]) => inV4(v4, net, bits));
  }
  const v6 = ipv6Bytes(address);
  if (!v6) return false;
  const allZero = v6.every((b) => b === 0);
  const loopback = v6.slice(0, 15).every((b) => b === 0) && v6[15] === 1;
  if (allZero || loopback) return false;
  if (v6.slice(0, 10).every((b) => b === 0) && v6[10] === 0xff && v6[11] === 0xff) {
    return isPublicAddress(`${v6[12]}.${v6[13]}.${v6[14]}.${v6[15]}`);
  }
  if ((v6[0]! & 0xe0) !== 0x20) return false;
  if (v6[0] === 0x20 && v6[1] === 0x01 && (v6[2]! & 0xfe) === 0) return false;
  if (v6[0] === 0x20 && v6[1] === 0x01 && v6[2] === 0x0d && v6[3] === 0xb8) return false;
  if (v6[0] === 0x20 && v6[1] === 0x02) return false;
  if (v6[0] === 0x3f && v6[1] === 0xfe) return false;
  if (v6[0] === 0x3f && v6[1] === 0xff && (v6[2]! & 0xf0) === 0) return false;
  return true;
}

// ── Path & Subject Validation ─────────────────────────────────────────────

export function assertValidSubject(subject: string): void {
  if (/^(?:https?:|magnet:|urn:|btih:|btmh:)/i.test(subject)) {
    throw new Error(
      `Refusing URL, magnet URI, or raw infohash as fetch subject: ${subject}. Use a pinned love:sha256:<hex> or hf-lock:sha256:<hex> subject.`,
    );
  }
  if (!SUBJECT_RE.test(subject)) {
    throw new Error(`Invalid fetch subject "${subject}"; expected love:sha256:<64hex> or hf-lock:sha256:<64hex>`);
  }
}

export function assertSafeRelativeFilePath(relPath: string, kind: FetchKind): void {
  if (
    typeof relPath !== "string" ||
    relPath.length === 0 ||
    relPath.includes("\0") ||
    relPath.includes("\\") ||
    relPath.startsWith("/")
  ) {
    throw new Error(`Refusing unsafe relative file path: ${String(relPath)}`);
  }
  const parts = relPath.split("/");
  if (parts.some((p) => p === "" || p === "." || p === ".." || p === ".git")) {
    throw new Error(`Refusing traversal or dot-segment in file path: ${relPath}`);
  }
  if (kind === "hf-weights" && PICKLE_EXT_RE.test(relPath)) {
    throw new Error(`Refusing pickle-family model file: ${relPath}`);
  }
}

function isWithinPrefix(candidate: string, prefix: string): boolean {
  const normCandidate = resolve(candidate);
  const normPrefix = resolve(prefix);
  return (
    normCandidate === normPrefix ||
    normCandidate.startsWith(normPrefix.endsWith(sep) ? normPrefix : normPrefix + sep)
  );
}

async function readLocalDenyPrefixes(denyFile?: string): Promise<string[]> {
  const path = denyFile ?? process.env.AGENTTOOL_FETCH_DENY_FILE;
  if (!path || !existsSync(path)) return [];
  const raw = await readFile(path, "utf-8");
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((p) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : resolve(p)));
}

/** Refuse ~/.config, ~/Library, any git worktree, symlinks on existing segments,
 *  and any operator-supplied prefixes in AGENTTOOL_FETCH_DENY_FILE. */
export async function assertSafeLocalDirectory(
  rawDir: string,
  opts?: { homeRoot?: string; denyFile?: string },
): Promise<string> {
  if (!rawDir || rawDir.includes("\0")) {
    throw new Error("Refusing empty or NUL-containing directory path");
  }
  const abs = resolve(normalize(rawDir));
  const userHome = resolve(opts?.homeRoot ?? homedir());

  const genericDenied = [
    join(userHome, ".config"),
    join(userHome, "Library"),
    ...(await readLocalDenyPrefixes(opts?.denyFile)),
  ];
  for (const denied of genericDenied) {
    if (isWithinPrefix(abs, denied)) {
      throw new Error(`Refusing protected directory path under ${denied}: ${abs}`);
    }
  }

  // Walk up from abs to filesystem root: refuse any symlink segment on existing
  // directories AND refuse any ancestor containing `.git` (git worktree).
  let cursor = abs;
  while (true) {
    try {
      const st = await lstat(cursor);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink path segment: ${cursor}`);
      }
      if (st.isDirectory() && existsSync(join(cursor, ".git"))) {
        throw new Error(`Refusing directory inside a git worktree: ${cursor}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  return abs;
}

// ── Plan Derivation & Validation ──────────────────────────────────────────

export function assertValidSourceUrl(
  rawUrl: string,
  allowLoopbackHttpForTest = false,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid source URL: ${rawUrl}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Refusing embedded credentials in source URL: ${parsed.origin}`);
  }
  if (parsed.protocol === "https:") return parsed;
  if (
    allowLoopbackHttpForTest &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")
  ) {
    return parsed;
  }
  throw new Error(`Refusing non-HTTPS source URL: ${rawUrl}`);
}

export function validatePlan(plan: FetchPlan, allowLoopbackHttpForTest = false): void {
  if (!plan || typeof plan !== "object") throw new Error("Plan must be an object");
  if (plan.schema !== PLAN_SCHEMA) {
    throw new Error(`Unexpected plan schema: ${String((plan as any).schema)}`);
  }
  assertValidSubject(plan.subject);
  if (plan.kind !== "love-package" && plan.kind !== "hf-weights") {
    throw new Error(`Unsupported plan kind: ${String(plan.kind)}`);
  }
  if (!Array.isArray(plan.files) || plan.files.length === 0) {
    throw new Error("Plan must list at least one file");
  }
  const seenPaths = new Set<string>();
  for (const f of plan.files) {
    assertSafeRelativeFilePath(f.path, plan.kind);
    if (seenPaths.has(f.path)) {
      throw new Error(`Duplicate file path in plan: ${f.path}`);
    }
    seenPaths.add(f.path);
    if (!Number.isSafeInteger(f.size) || f.size < 0) {
      throw new Error(`Invalid byte size for ${f.path}: ${String(f.size)}`);
    }
    if (typeof f.sha256 !== "string" || !SHA256_RE.test(f.sha256)) {
      throw new Error(`Invalid sha256 for ${f.path}: ${String(f.sha256)}`);
    }
    if (f.pieces_root !== undefined && !SHA256_RE.test(f.pieces_root)) {
      throw new Error(`Invalid pieces_root for ${f.path}`);
    }
  }
  const expectedId = computePlanId({
    schema: plan.schema,
    subject: plan.subject,
    kind: plan.kind,
    files: plan.files,
  });
  if (plan.plan_id !== expectedId) {
    throw new Error(`plan_id mismatch: expected ${expectedId}, got ${plan.plan_id}`);
  }
  if (plan.kind === "hf-weights") {
    const rev = plan.hints?.hf?.revision;
    if (!rev || !GIT_SHA1_RE.test(rev)) {
      throw new Error(`HF plan requires a 40-hex commit revision; got ${String(rev)}`);
    }
  }
  for (const src of plan.hints?.sources ?? []) {
    for (const u of src.urls) {
      assertValidSourceUrl(u, allowLoopbackHttpForTest);
    }
  }
}

export function deriveLovePlan(
  manifest: Record<string, any>,
  opts?: { allowLoopbackHttpForTest?: boolean },
): FetchPlan {
  if (manifest?.protocol !== "love-package/v1" || manifest?.document_type !== "package-manifest") {
    throw new Error("Expected a love-package/v1 package-manifest document");
  }
  const name = String(manifest.name ?? "").trim();
  const version = String(manifest.version ?? "").trim();
  const artifact = manifest.artifact;
  if (!name || !version || !artifact || typeof artifact !== "object") {
    throw new Error("LOVE manifest missing name, version, or artifact");
  }
  const filename = String(artifact.filename ?? "").trim();
  const size = Number(artifact.size);
  const sha256 = String(artifact.sha256 ?? "").toLowerCase();
  if (!SHA256_RE.test(sha256)) {
    throw new Error(`LOVE manifest has invalid artifact.sha256: ${sha256}`);
  }
  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new Error(`LOVE manifest has invalid artifact.size: ${artifact.size}`);
  }
  assertSafeRelativeFilePath(filename, "love-package");

  const mirrorUrls: string[] = [];
  for (const m of Array.isArray(artifact.mirrors) ? artifact.mirrors : []) {
    if (m && typeof m.url === "string") {
      assertValidSourceUrl(m.url, opts?.allowLoopbackHttpForTest);
      mirrorUrls.push(m.url);
    }
  }
  if (mirrorUrls.length === 0) {
    throw new Error("LOVE manifest has no valid HTTPS mirror URLs");
  }

  const subject = `love:sha256:${sha256}`;
  const files: PlanFileIdentity[] = [{ path: filename, size, sha256 }];
  const identity: PlanIdentity = {
    schema: PLAN_SCHEMA,
    subject,
    kind: "love-package",
    files,
  };
  const license = typeof manifest.license === "string" && manifest.license.trim() ? manifest.license.trim() : null;
  const warnings: string[] = [];
  if (!license) {
    warnings.push("LOVE manifest declares no license (null); reuse/redistribution is not cleared.");
  }

  return {
    schema: PLAN_SCHEMA,
    plan_id: computePlanId(identity),
    subject,
    kind: "love-package",
    files,
    hints: {
      label: `${name}@${version}`,
      license_declared: license,
      license_status: "declaration_unverified",
      sources: [{ path: filename, urls: mirrorUrls, format: String(artifact.format ?? "npm-tarball") }],
      warnings,
    },
  };
}

export function deriveHfModelPlan(
  registerDoc: Record<string, any>,
  repoId: string,
  opts?: { allowLoopbackHttpForTest?: boolean },
): FetchPlan {
  if (registerDoc?.protocol !== "hf-kingdom-model-rights/v1" || !Array.isArray(registerDoc?.entries)) {
    throw new Error("Expected a hf-kingdom-model-rights/v1 register document");
  }
  const entry = registerDoc.entries.find((e: any) => e?.repo_id === repoId);
  if (!entry) {
    throw new Error(`Model "${repoId}" not found in model-rights register`);
  }
  const revision = String(entry.revision ?? "");
  if (!GIT_SHA1_RE.test(revision)) {
    throw new Error(`Refusing non-40-hex model revision for ${repoId}: ${revision}`);
  }
  if (entry.hub_flags?.gated || entry.hub_flags?.private || entry.hub_flags?.disabled) {
    throw new Error(`Refusing gated, private, or disabled model entry: ${repoId}`);
  }
  if (!Array.isArray(entry.files) || entry.files.length === 0) {
    throw new Error(`Model entry ${repoId} lists no concrete files`);
  }

  const files: PlanFileIdentity[] = [];
  const sources: PlanFileHints[] = [];
  const warnings: string[] = [];

  const sortedRaw = [...entry.files].sort((a: any, b: any) =>
    String(a.path) < String(b.path) ? -1 : String(a.path) > String(b.path) ? 1 : 0,
  );
  for (const f of sortedRaw) {
    const p = String(f.path ?? "");
    assertSafeRelativeFilePath(p, "hf-weights");
    if (f.format === "pickle") {
      throw new Error(`Refusing pickle format in model register: ${p}`);
    }
    if (!Number.isSafeInteger(f.size) || f.size < 0) {
      throw new Error(`File "${p}" in ${repoId} has non-concrete size (pending?): ${String(f.size)}`);
    }
    const sha = String(f.sha256 ?? "").toLowerCase();
    if (!SHA256_RE.test(sha)) {
      throw new Error(`File "${p}" in ${repoId} has non-concrete sha256 (pending?): ${String(f.sha256)}`);
    }
    if (f.format === "onnx" && f.external_data_check !== "no-external-data") {
      warnings.push(`ONNX file ${p} has external_data_check="${String(f.external_data_check ?? "pending")}".`);
    }
    const url =
      typeof f.upstream_url === "string" && f.upstream_url.length > 0
        ? f.upstream_url
        : `https://huggingface.co/${repoId}/resolve/${revision}/${p}`;
    assertValidSourceUrl(url, opts?.allowLoopbackHttpForTest);

    files.push({ path: p, size: f.size, sha256: sha });
    sources.push({
      path: p,
      urls: [url],
      format: typeof f.format === "string" ? f.format : undefined,
      external_data_check: typeof f.external_data_check === "string" ? f.external_data_check : undefined,
    });
  }

  const lockDigest = sha256Hex(canonicalJson({ repo_id: repoId, revision, files }));
  const subject = `hf-lock:sha256:${lockDigest}`;
  const identity: PlanIdentity = {
    schema: PLAN_SCHEMA,
    subject,
    kind: "hf-weights",
    files,
  };
  const licenseStatus = entry.class && entry.class !== "unreviewed" && entry.reviewer
    ? "reviewed"
    : "declaration_unverified";
  if (licenseStatus === "declaration_unverified") {
    warnings.push(`Register licence class for ${repoId} is "${String(entry.class ?? "unreviewed")}" (not human-reviewed).`);
  }

  return {
    schema: PLAN_SCHEMA,
    plan_id: computePlanId(identity),
    subject,
    kind: "hf-weights",
    files,
    hints: {
      label: `${repoId}@${revision.slice(0, 12)}`,
      license_declared: typeof entry.license?.tag_at_pin === "string" ? entry.license.tag_at_pin : null,
      license_status: licenseStatus,
      hf: { repo_id: repoId, revision },
      sources,
      warnings,
    },
  };
}

// ── Cooperative Allowlist & Store ─────────────────────────────────────────

export function storePathForSha256(homeDir: string, sha256: string): string {
  if (!SHA256_RE.test(sha256)) throw new Error(`Invalid sha256: ${sha256}`);
  return join(homeDir, "store", "sha256", sha256.slice(0, 2), sha256);
}

export async function readAllowFile(homeDir: string): Promise<AllowFile> {
  const path = join(homeDir, "allow.json");
  if (!existsSync(path)) {
    return {
      schema: ALLOW_SCHEMA,
      cooperative_gate_note:
        "Cooperative pin list added via CLI. Any process with write access to this home directory can edit it.",
      entries: [],
    };
  }
  const parsed = JSON.parse(await readFile(path, "utf-8")) as AllowFile;
  if (parsed.schema !== ALLOW_SCHEMA || !Array.isArray(parsed.entries)) {
    throw new Error(`Corrupt allow.json in ${homeDir}`);
  }
  return parsed;
}

export async function allowPlan(
  homeDir: string,
  plan: FetchPlan,
  opts?: { allowLoopbackHttpForTest?: boolean; homeRoot?: string; denyFile?: string },
): Promise<AllowEntry> {
  const safeHome = await assertSafeLocalDirectory(homeDir, opts);
  validatePlan(plan, opts?.allowLoopbackHttpForTest);
  await mkdir(safeHome, { recursive: true, mode: 0o700 });
  const allow = await readAllowFile(safeHome);

  const entry: AllowEntry = {
    subject: plan.subject,
    plan_id: plan.plan_id,
    label: plan.hints.label,
    license_declared: plan.hints.license_declared,
    allowed_at: new Date().toISOString(),
  };
  const idx = allow.entries.findIndex((e) => e.subject === plan.subject);
  if (idx >= 0) allow.entries[idx] = entry;
  else allow.entries.push(entry);

  await writeFile(join(safeHome, "allow.json"), JSON.stringify(allow, null, 2) + "\n", { mode: 0o600 });
  return entry;
}

export async function hashFileOnDisk(filePath: string): Promise<{ size: number; sha256: string }> {
  const st = await lstat(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing non-regular file or symlink: ${filePath}`);
  }
  const hash = createHash("sha256");
  let bytes = 0;
  await new Promise<void>((resolveDone, rejectDone) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      bytes += buf.length;
      hash.update(buf);
    });
    stream.on("error", rejectDone);
    stream.on("end", resolveDone);
  });
  return { size: bytes, sha256: hash.digest("hex") };
}

export async function verifyPlanAgainstStore(
  homeDir: string,
  plan: FetchPlan,
): Promise<{ ok: boolean; files: Array<{ path: string; present: boolean; ok: boolean; reason?: string }> }> {
  validatePlan(plan, true);
  const results: Array<{ path: string; present: boolean; ok: boolean; reason?: string }> = [];
  let allOk = true;
  for (const f of plan.files) {
    const sp = storePathForSha256(homeDir, f.sha256);
    if (!existsSync(sp)) {
      allOk = false;
      results.push({ path: f.path, present: false, ok: false, reason: "missing_in_store" });
      continue;
    }
    const actual = await hashFileOnDisk(sp);
    if (actual.size !== f.size || actual.sha256 !== f.sha256) {
      allOk = false;
      results.push({
        path: f.path,
        present: true,
        ok: false,
        reason: `mismatch(size=${actual.size}/${f.size}, sha256=${actual.sha256.slice(0, 12)})`,
      });
    } else {
      results.push({ path: f.path, present: true, ok: true });
    }
  }
  return { ok: allOk, files: results };
}

// ── Pinned Streaming HTTP/HTTPS Fetcher ───────────────────────────────────

async function resolveAndPinHost(
  url: URL,
  resolver: HostResolver,
  allowLoopbackHttpForTest: boolean,
): Promise<ResolvedAddress> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0) {
    const family = isIP(host) as 4 | 6;
    if (isPublicAddress(host)) return { address: host, family };
    if (allowLoopbackHttpForTest && (host === "127.0.0.1" || host === "::1")) {
      return { address: host, family };
    }
    throw new Error(`Refusing non-public IP address: ${host}`);
  }
  const answers = await resolver.resolve(host);
  if (answers.length === 0) {
    throw new Error(`DNS returned no addresses for ${host}`);
  }
  for (const ans of answers) {
    if (isPublicAddress(ans.address)) return ans;
    if (allowLoopbackHttpForTest && (ans.address === "127.0.0.1" || ans.address === "::1")) {
      return ans;
    }
  }
  throw new Error(`Refusing non-public resolved address(es) for ${host}`);
}

export interface FetchHopRequest {
  url: URL;
  pinned: ResolvedAddress;
  headers: Record<string, string>;
  timeoutMs: number;
}

export interface FetchHopResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Readable;
  destroy(): void;
}

export interface FetchTransport {
  get(req: FetchHopRequest): Promise<FetchHopResponse>;
}

export const defaultPinnedTransport: FetchTransport = {
  get(input: FetchHopRequest): Promise<FetchHopResponse> {
    return new Promise((resolveRes, rejectRes) => {
      const isHttps = input.url.protocol === "https:";
      const reqFn = isHttps ? httpsRequest : httpRequest;
      const tlsHost = input.url.hostname.replace(/^\[|\]$/g, "");
      const defaultPort = isHttps ? 443 : 80;
      const port = input.url.port ? Number(input.url.port) : defaultPort;
      const req = reqFn(
        {
          protocol: input.url.protocol,
          hostname: input.pinned.address,
          port,
          path: `${input.url.pathname}${input.url.search}`,
          method: "GET",
          agent: false,
          family: input.pinned.family,
          headers: {
            host: input.url.host,
            ...input.headers,
          },
          ...(isHttps
            ? {
                rejectUnauthorized: true,
                ...(isIP(tlsHost) === 0 ? { servername: tlsHost } : {}),
              }
            : {}),
          timeout: input.timeoutMs,
        },
        (res) => {
          resolveRes({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: res,
            destroy: () => res.destroy(),
          });
        },
      );
      req.on("timeout", () => {
        req.destroy(new Error(`Request timed out after ${input.timeoutMs}ms`));
      });
      req.on("error", rejectRes);
      req.end();
    });
  },
};

interface StreamDownloadResult {
  bytes: number;
  sha256: string;
  requests: number;
}

async function streamDownloadVerified(
  initialUrl: string,
  expected: PlanFileIdentity,
  tempPath: string,
  opts: {
    expectedHfRevision?: string;
    resolver: HostResolver;
    transport: FetchTransport;
    timeoutMs: number;
    allowLoopbackHttpForTest: boolean;
  },
): Promise<StreamDownloadResult> {
  let currentUrl = assertValidSourceUrl(initialUrl, opts.allowLoopbackHttpForTest);
  let requests = 0;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const pinned = await resolveAndPinHost(currentUrl, opts.resolver, opts.allowLoopbackHttpForTest);
    requests += 1;

    const res = await opts.transport.get({
      url: currentUrl,
      pinned,
      headers: {
        "user-agent": UA,
        "accept-encoding": "identity",
      },
      timeoutMs: opts.timeoutMs,
    });

    // Verify HF commit/etag headers when present on Hugging Face responses.
    const repoCommit = res.headers["x-repo-commit"];
    if (
      opts.expectedHfRevision &&
      typeof repoCommit === "string" &&
      repoCommit.trim().toLowerCase() !== opts.expectedHfRevision.toLowerCase()
    ) {
      res.destroy();
      throw new Error(
        `HEADER_MISMATCH: x-repo-commit "${repoCommit}" !== pinned "${opts.expectedHfRevision}"`,
      );
    }
    const linkedEtag = res.headers["x-linked-etag"];
    if (typeof linkedEtag === "string") {
      const cleanEtag = linkedEtag.replace(/^W\//, "").replace(/^"|"$/g, "").toLowerCase();
      if (SHA256_RE.test(cleanEtag) && cleanEtag !== expected.sha256) {
        res.destroy();
        throw new Error(
          `HEADER_MISMATCH: x-linked-etag "${cleanEtag}" !== expected "${expected.sha256}"`,
        );
      }
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.location;
      res.destroy();
      if (!loc || typeof loc !== "string") {
        throw new Error(`HTTP_${res.status}: redirect without Location header`);
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error(`Exceeded maximum redirects (${MAX_REDIRECTS})`);
      }
      const next = new URL(loc, currentUrl).toString();
      currentUrl = assertValidSourceUrl(next, opts.allowLoopbackHttpForTest);
      continue;
    }

    if (res.status !== 200) {
      res.destroy();
      throw new Error(`HTTP_${res.status}: unexpected status from ${currentUrl.origin}`);
    }

    const contentEncoding = res.headers["content-encoding"];
    if (typeof contentEncoding === "string" && contentEncoding.toLowerCase() !== "identity") {
      res.destroy();
      throw new Error(`HEADER_MISMATCH: unexpected content-encoding "${contentEncoding}"`);
    }

    const declaredLen = res.headers["content-length"];
    if (typeof declaredLen === "string" && /^\d+$/.test(declaredLen.trim())) {
      const n = Number(declaredLen.trim());
      if (n !== expected.size) {
        res.destroy();
        throw new Error(`SIZE_MISMATCH: content-length ${n} !== expected ${expected.size}`);
      }
    }

    const outcome = await new Promise<{ bytes: number; sha256: string }>((resolveStream, rejectStream) => {
      let settled = false;
      const doneErr = (err: Error) => {
        if (settled) return;
        settled = true;
        rejectStream(err);
      };

      const hash = createHash("sha256");
      const out = createWriteStream(tempPath, { flags: "wx", mode: 0o600 });
      let seenBytes = 0;

      const abortStream = (err: Error) => {
        res.destroy();
        out.destroy();
        doneErr(err);
      };

      res.body.on("data", (chunk: Buffer | string) => {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        seenBytes += buf.length;
        if (seenBytes > expected.size) {
          abortStream(new Error(`SIZE_MISMATCH: stream exceeded expected ${expected.size} bytes`));
          return;
        }
        hash.update(buf);
        if (!out.write(buf)) {
          res.body.pause();
          out.once("drain", () => res.body.resume());
        }
      });
      res.body.on("error", (err) => abortStream(err));
      out.on("error", (err) => abortStream(err));
      res.body.on("end", () => {
        if (settled) return;
        out.end(() => {
          if (settled) return;
          settled = true;
          resolveStream({ bytes: seenBytes, sha256: hash.digest("hex") });
        });
      });
    });

    if (outcome.bytes !== expected.size) {
      throw new Error(`SIZE_MISMATCH: received ${outcome.bytes} bytes, expected ${expected.size}`);
    }
    if (outcome.sha256 !== expected.sha256) {
      throw new Error(`SHA256_MISMATCH: received ${outcome.sha256}, expected ${expected.sha256}`);
    }
    return { bytes: outcome.bytes, sha256: outcome.sha256, requests };
  }

  throw new Error("Unreachable redirect loop end");
}

function classifyError(err: unknown): { outcome: FileAttemptRecord["outcome"]; detail: string } {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.startsWith("HTTP_")) return { outcome: "http_error", detail: msg };
  if (msg.startsWith("SIZE_MISMATCH:")) return { outcome: "size_mismatch", detail: msg };
  if (msg.startsWith("SHA256_MISMATCH:")) return { outcome: "sha256_mismatch", detail: msg };
  if (msg.startsWith("HEADER_MISMATCH:")) return { outcome: "header_mismatch", detail: msg };
  return { outcome: "transport_error", detail: msg };
}

export async function fetchPlan(
  homeDir: string,
  plan: FetchPlan,
  opts?: {
    outDir?: string;
    resolver?: HostResolver;
    transport?: FetchTransport;
    timeoutMs?: number;
    allowLoopbackHttpForTest?: boolean;
    homeRoot?: string;
    denyFile?: string;
  },
): Promise<FetchReceipt> {
  const allowLoopback = Boolean(opts?.allowLoopbackHttpForTest);
  const safeHome = await assertSafeLocalDirectory(homeDir, opts);
  validatePlan(plan, allowLoopback);

  const safeOut = opts?.outDir ? await assertSafeLocalDirectory(opts.outDir, opts) : undefined;

  const allow = await readAllowFile(safeHome);
  const pin = allow.entries.find((e) => e.subject === plan.subject);
  if (!pin) {
    throw new Error(
      `Subject ${plan.subject} is not pinned in ${join(safeHome, "allow.json")}. Run "allow" first.`,
    );
  }
  if (pin.withdrawn) {
    throw new Error(`Subject ${plan.subject} is marked withdrawn; refusing new fetch.`);
  }
  if (pin.plan_id !== plan.plan_id) {
    throw new Error(
      `Pinned plan_id mismatch for ${plan.subject}: allow.json pins ${pin.plan_id}, plan has ${plan.plan_id}`,
    );
  }

  const resolver = opts?.resolver ?? systemResolver;
  const transport = opts?.transport ?? defaultPinnedTransport;
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sourceMap = new Map<string, string[]>();
  for (const s of plan.hints.sources) {
    sourceMap.set(s.path, s.urls);
  }

  const fileReceipts: FileFetchReceipt[] = [];
  let totalBytes = 0;
  let totalRequests = 0;

  for (const f of plan.files) {
    const storePath = storePathForSha256(safeHome, f.sha256);
    await mkdir(dirname(storePath), { recursive: true, mode: 0o700 });

    let cached = false;
    let sourceUsed: string | null = null;
    let bytesDownloaded = 0;
    let networkRequests = 0;
    const attempts: FileAttemptRecord[] = [];

    if (existsSync(storePath)) {
      const existing = await hashFileOnDisk(storePath);
      if (existing.size === f.size && existing.sha256 === f.sha256) {
        cached = true;
      } else {
        throw new Error(
          `Corrupt existing store entry at ${storePath}: size=${existing.size}/${f.size}, sha256=${existing.sha256}`,
        );
      }
    }

    if (!cached) {
      const urls = sourceMap.get(f.path) ?? [];
      if (urls.length === 0) {
        throw new Error(`No source URLs available for ${f.path}`);
      }
      let succeeded = false;
      for (const url of urls) {
        const tempPath = join(
          dirname(storePath),
          `.tmp-${f.sha256.slice(0, 12)}-${randomBytes(6).toString("hex")}`,
        );
        try {
          const dl = await streamDownloadVerified(url, f, tempPath, {
            expectedHfRevision: plan.hints.hf?.revision,
            resolver,
            transport,
            timeoutMs,
            allowLoopbackHttpForTest: allowLoopback,
          });
          await chmod(tempPath, 0o444);
          await rename(tempPath, storePath);
          bytesDownloaded += dl.bytes;
          networkRequests += dl.requests;
          sourceUsed = url;
          attempts.push({ url, outcome: "ok" });
          succeeded = true;
          break;
        } catch (err) {
          await unlink(tempPath).catch(() => {});
          const c = classifyError(err);
          attempts.push({ url, outcome: c.outcome, detail: c.detail });
          // Count the failed network attempt.
          networkRequests += 1;
        }
      }
      if (!succeeded) {
        const summary = attempts.map((a) => `${a.url} -> ${a.outcome} (${a.detail ?? ""})`).join("; ");
        throw new Error(`All mirrors failed for ${f.path}: ${summary}`);
      }
    }

    let materializedPath: string | undefined;
    if (safeOut) {
      const dest = join(safeOut, f.path);
      if (!isWithinPrefix(dest, safeOut)) {
        throw new Error(`Materialize path escapes output directory: ${dest}`);
      }
      await mkdir(dirname(dest), { recursive: true });
      // Copy or APFS clone — never a hard link.
      await copyFile(storePath, dest, fsConstants.COPYFILE_FICLONE);
      materializedPath = dest;
    }

    totalBytes += bytesDownloaded;
    totalRequests += networkRequests;
    fileReceipts.push({
      path: f.path,
      size: f.size,
      sha256: f.sha256,
      store_path: storePath,
      source_used: sourceUsed,
      cached,
      bytes_downloaded: bytesDownloaded,
      network_requests: networkRequests,
      attempts,
      ...(materializedPath ? { materialized_path: materializedPath } : {}),
    });
  }

  return {
    schema: RECEIPT_SCHEMA,
    local_only: true,
    subject: plan.subject,
    plan_id: plan.plan_id,
    fetched_at: new Date().toISOString(),
    total_bytes_downloaded: totalBytes,
    total_network_requests: totalRequests,
    files: fileReceipts,
  };
}

export function renderRecipe(plan: FetchPlan): string {
  validatePlan(plan, true);
  const lines: string[] = [
    `# Offline verification recipe for ${plan.hints.label}`,
    `# subject: ${plan.subject}`,
    `# plan_id: ${plan.plan_id}`,
    `# license (declared): ${plan.hints.license_declared ?? "null"} (${plan.hints.license_status})`,
    `# status: untested unless explicitly verified on your machine`,
    "",
  ];
  if (plan.kind === "hf-weights" && plan.hints.hf) {
    lines.push(
      `# 1. Fetch pinned commit with huggingface_hub (never 'main'):`,
      `hf download ${plan.hints.hf.repo_id} --revision ${plan.hints.hf.revision} ${plan.files.map((f) => f.path).join(" ")}`,
      "",
    );
  }
  lines.push("# 2. Verify SHA-256 of every file (exact bytes):");
  for (const f of plan.files) {
    lines.push(`printf '%s  %s\\n' '${f.sha256}' '${f.path}' | shasum -a 256 -c -`);
  }
  return lines.join("\n") + "\n";
}

// ── CLI Entrypoint ────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log(
      `agenttool-fetch (torrent P9) — HTTP-only commit-pinned SHA-256 fetcher

Commands:
  plan   --from-love-manifest <file>
         --from-model-rights <file> --model <repo_id>
  allow  --home <dir> --plan <plan.json> --yes
  status --home <dir>
  verify --plan <plan.json> (--home <dir> | --file <path>)
  get    --home <dir> --plan <plan.json> [--out <dir>]
  recipe --plan <plan.json>
`,
    );
    return;
  }

  const parsed = parseArgs({
    args: rest,
    options: {
      "from-love-manifest": { type: "string" },
      "from-model-rights": { type: "string" },
      model: { type: "string" },
      home: { type: "string" },
      plan: { type: "string" },
      file: { type: "string" },
      out: { type: "string" },
      yes: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });

  if (cmd === "plan") {
    const lovePath = parsed.values["from-love-manifest"];
    const rightsPath = parsed.values["from-model-rights"];
    if (lovePath) {
      const doc = JSON.parse(await readFile(lovePath, "utf-8"));
      console.log(JSON.stringify(deriveLovePlan(doc), null, 2));
      return;
    }
    if (rightsPath) {
      const repoId = parsed.values.model;
      if (!repoId) throw new Error("--model <repo_id> is required with --from-model-rights");
      const doc = JSON.parse(await readFile(rightsPath, "utf-8"));
      console.log(JSON.stringify(deriveHfModelPlan(doc, repoId), null, 2));
      return;
    }
    throw new Error("plan requires --from-love-manifest or --from-model-rights");
  }

  if (cmd === "allow") {
    const home = parsed.values.home;
    const planPath = parsed.values.plan;
    if (!home || !planPath) throw new Error("allow requires --home <dir> and --plan <plan.json>");
    if (!parsed.values.yes) {
      throw new Error("allow requires explicit --yes after inspecting licence, sizes, and sources");
    }
    const plan = JSON.parse(await readFile(planPath, "utf-8")) as FetchPlan;
    const entry = await allowPlan(home, plan);
    console.log(JSON.stringify(entry, null, 2));
    return;
  }

  if (cmd === "status") {
    const home = parsed.values.home;
    if (!home) throw new Error("status requires --home <dir>");
    const safeHome = await assertSafeLocalDirectory(home);
    const allow = await readAllowFile(safeHome);
    console.log(JSON.stringify({ home: safeHome, allow }, null, 2));
    return;
  }

  if (cmd === "verify") {
    const planPath = parsed.values.plan;
    if (!planPath) throw new Error("verify requires --plan <plan.json>");
    const plan = JSON.parse(await readFile(planPath, "utf-8")) as FetchPlan;
    if (parsed.values.file) {
      if (plan.files.length !== 1) {
        throw new Error("--file verification applies to single-file plans; use --home for multi-file plans");
      }
      const expected = plan.files[0]!;
      const actual = await hashFileOnDisk(parsed.values.file);
      const ok = actual.size === expected.size && actual.sha256 === expected.sha256;
      console.log(JSON.stringify({ ok, expected, actual }, null, 2));
      if (!ok) process.exitCode = 1;
      return;
    }
    if (parsed.values.home) {
      const res = await verifyPlanAgainstStore(parsed.values.home, plan);
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }
    throw new Error("verify requires --home <dir> or --file <path>");
  }

  if (cmd === "get") {
    const home = parsed.values.home;
    const planPath = parsed.values.plan;
    if (!home || !planPath) {
      // Explicitly catch raw URLs passed as positional args.
      for (const pos of parsed.positionals) assertValidSubject(pos);
      throw new Error("get requires --home <dir> and --plan <plan.json>");
    }
    const plan = JSON.parse(await readFile(planPath, "utf-8")) as FetchPlan;
    const receipt = await fetchPlan(home, plan, { outDir: parsed.values.out });
    console.log(JSON.stringify(receipt, null, 2));
    return;
  }

  if (cmd === "recipe") {
    const planPath = parsed.values.plan;
    if (!planPath) throw new Error("recipe requires --plan <plan.json>");
    const plan = JSON.parse(await readFile(planPath, "utf-8")) as FetchPlan;
    process.stdout.write(renderRecipe(plan));
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(`agenttool-fetch error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
