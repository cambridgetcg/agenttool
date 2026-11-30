#!/usr/bin/env bun

/**
 * Public hosted-job HALT check (D17), GitHub immutable-releases preflight,
 * ranged byte-0 availability probe, and withdrawal 404/410 proof script for
 * transport-hints/v1 rehearsal (P5) and P3 withdrawal drills.
 *
 * Zero external dependencies: node: built-ins only. All core functions take a
 * fetch implementation as a parameter and never open network sockets on their
 * own. The CLI refuses to perform live network requests unless `--live` is
 * passed explicitly.
 *
 * Usage:
 *   bun --no-env-file bin/check-withdrawn.ts check-halt --live \
 *     [--repo cambridgetcg/KINGDOM-OS] [--branch main] [--path HALT] [--out <file.json>]
 *   bun --no-env-file bin/check-withdrawn.ts check-immutable-releases --live \
 *     --repo cambridgetcg/agenttool [--out <file.json>]
 *   bun --no-env-file bin/check-withdrawn.ts probe-206 --live \
 *     [--out <file.json>] <url> [<url>...]
 *   bun --no-env-file bin/check-withdrawn.ts check-withdrawn --live \
 *     [--requested-at <ISO-8601>] [--out <file.json>] <url> [<url>...]
 */

import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

export const DEFAULT_HALT_REPO = "cambridgetcg/KINGDOM-OS" as const;
export const DEFAULT_HALT_BRANCH = "main" as const;
export const DEFAULT_HALT_PATH = "HALT" as const;
export const DEFAULT_GITHUB_API_BASE = "https://api.github.com" as const;
export const REHEARSAL_RELEASE_TAG_PATTERN = /^transport-rehearsal-[1-9][0-9]*$/;
export const DEFAULT_MAX_REDIRECTS = 1;
export const DEFAULT_USER_AGENT = "agenttool-transport-rehearsal/1";

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const ROOT_FILENAME_RE = /^[A-Za-z0-9._-]+$/;
const SHA40_RE = /^[0-9a-f]{40}$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const CONTENT_RANGE_ZERO_RE = /^bytes 0-0\/([1-9][0-9]*)$/i;
const URL_IN_TEXT_RE = /https?:\/\/[^\s"'<>]+/gi;

export interface MinimalHeaders {
  get(name: string): string | null;
}

export interface MinimalResponse {
  readonly status: number;
  readonly headers: MinimalHeaders;
  readonly body?: {
    getReader?: () => {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel(): Promise<void>;
    };
    cancel?: () => Promise<void>;
  } | null;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface MinimalRequestInit {
  readonly method: "GET";
  readonly headers: Readonly<Record<string, string>>;
  readonly redirect: "manual";
}

export type CheckFetch = (url: string, init: MinimalRequestInit) => Promise<MinimalResponse>;

export type PublicHaltState = "clear" | "raised" | "unreadable";

export interface PublicHaltOptions {
  readonly fetch: CheckFetch;
  readonly repo?: string;
  readonly branch?: string;
  readonly path?: string;
  readonly apiBase?: string;
  readonly token?: string;
  readonly now?: () => Date;
}

export interface PublicHaltResult {
  readonly ok: boolean;
  readonly state: PublicHaltState;
  readonly repo: string;
  readonly branch: string;
  readonly path: string;
  readonly ref_sha: string | null;
  readonly ref_status: number | null;
  readonly halt_status: number | null;
  readonly checked_at: string;
  readonly reason: string;
}

export type ImmutableReleasesState = "disabled" | "enabled" | "unreadable";

export interface ImmutableReleasesOptions {
  readonly fetch: CheckFetch;
  readonly repo: string;
  readonly apiBase?: string;
  readonly token?: string;
  readonly now?: () => Date;
}

export interface ImmutableReleasesResult {
  readonly ok: boolean;
  readonly state: ImmutableReleasesState;
  readonly repo: string;
  readonly status: number | null;
  readonly enabled: boolean | null;
  readonly enforced_by_owner: boolean | null;
  readonly checked_at: string;
  readonly reason: string;
}

export type ReleaseMutableState = "mutable" | "immutable" | "unreadable";

export interface ReleaseMutableOptions {
  readonly fetch: CheckFetch;
  readonly repo: string;
  readonly tag: string;
  readonly apiBase?: string;
  readonly token?: string;
  readonly now?: () => Date;
}

export interface ReleaseMutableResult {
  readonly ok: boolean;
  readonly state: ReleaseMutableState;
  readonly repo: string;
  readonly tag: string;
  readonly status: number | null;
  readonly immutable: boolean | null;
  readonly draft: boolean | null;
  readonly prerelease: boolean | null;
  readonly checked_at: string;
  readonly reason: string;
}

export interface UrlCheckEntry {
  readonly url: string;
  readonly final_url: string;
  readonly redirects: number;
  readonly status: number | null;
  readonly content_range: string | null;
  readonly content_encoding: string | null;
  readonly body_bytes: number | null;
  readonly ok: boolean;
  readonly error: string | null;
}

export interface CheckWithdrawnOptions {
  readonly urls: readonly string[];
  readonly fetch: CheckFetch;
  readonly maxRedirects?: number;
  readonly allowUrl?: (url: URL) => boolean;
  readonly requestedAt?: string;
  readonly now?: () => Date;
}

export interface WithdrawalCheckResult {
  readonly ok: boolean;
  readonly checked_at: string;
  readonly requested_at: string | null;
  readonly elapsed_seconds: number | null;
  readonly elapsed_minutes: number | null;
  readonly results: readonly UrlCheckEntry[];
  readonly reason: string;
}

export interface Probe206Options {
  readonly urls: readonly string[];
  readonly fetch: CheckFetch;
  readonly maxRedirects?: number;
  readonly allowUrl?: (url: URL) => boolean;
  readonly now?: () => Date;
}

export interface Probe206Result {
  readonly ok: boolean;
  readonly checked_at: string;
  readonly results: readonly UrlCheckEntry[];
  readonly reason: string;
}

export function sanitizeHttpUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return "[non-http-url]";
    }
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return "[invalid-url]";
  }
}

export function sanitizeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return raw.replace(URL_IN_TEXT_RE, (match) => sanitizeHttpUrl(match));
}

function validateRepo(repo: string): string | null {
  if (!REPO_RE.test(repo)) return `invalid GitHub repository slug: ${repo}`;
  return null;
}

function validateBranch(branch: string): string | null {
  if (
    !BRANCH_RE.test(branch) ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.includes("..")
  ) {
    return `invalid branch name: ${branch}`;
  }
  return null;
}

function validateRootPath(path: string): string | null {
  if (!ROOT_FILENAME_RE.test(path) || path === "." || path === "..") {
    return `invalid root HALT path: ${path}`;
  }
  return null;
}

function validateHttpsBase(apiBase: string): { base: string; error: string | null } {
  try {
    const parsed = new URL(apiBase);
    if (parsed.protocol !== "https:") {
      return { base: "", error: "GitHub API base URL must use https:" };
    }
    if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
      return { base: "", error: "GitHub API base URL must not carry credentials, query, or fragment" };
    }
    return { base: parsed.toString().replace(/\/+$/, ""), error: null };
  } catch {
    return { base: "", error: "GitHub API base URL is invalid" };
  }
}

function githubApiHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": DEFAULT_USER_AGENT,
  };
  if (token && token.trim() !== "") {
    headers.Authorization = `Bearer ${token.trim()}`;
  }
  return headers;
}

async function cancelBody(response: MinimalResponse): Promise<void> {
  try {
    if (response.body && typeof response.body.cancel === "function") {
      await response.body.cancel();
    }
  } catch {
    // Ignore teardown failures after status inspection.
  }
}

async function readBodyCapped(response: MinimalResponse, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;
    try {
      while (true) {
        const step = await reader.read();
        if (step.done) break;
        const chunk = step.value ?? new Uint8Array(0);
        if (total + chunk.length > maxBytes) {
          const keep = Math.max(0, maxBytes - total);
          if (keep > 0) chunks.push(chunk.subarray(0, keep));
          total = maxBytes;
          truncated = true;
          await reader.cancel();
          break;
        }
        chunks.push(chunk);
        total += chunk.length;
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // Ignore teardown failures.
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return { bytes: merged, truncated };
  }
  const full = new Uint8Array(await response.arrayBuffer());
  if (full.length > maxBytes) {
    return { bytes: full.subarray(0, maxBytes), truncated: true };
  }
  return { bytes: full, truncated: false };
}

/**
 * D17 hosted-job HALT check (fail closed).
 *
 * 1. Resolve `heads/<branch>` -> require HTTP 200 and a 40-hex commit SHA.
 * 2. Check `contents/<path>?ref=<sha>`:
 *    - HTTP 404 -> clear (ok: true)
 *    - HTTP 200 -> raised (ok: false)
 *    - anything else or any error -> unreadable (ok: false, fail closed)
 */
export async function checkPublicHalt(options: PublicHaltOptions): Promise<PublicHaltResult> {
  const repo = options.repo ?? DEFAULT_HALT_REPO;
  const branch = options.branch ?? DEFAULT_HALT_BRANCH;
  const path = options.path ?? DEFAULT_HALT_PATH;
  const checkedAt = (options.now ?? (() => new Date()))().toISOString();

  const repoErr = validateRepo(repo);
  if (repoErr) {
    return {
      ok: false,
      state: "unreadable",
      repo,
      branch,
      path,
      ref_sha: null,
      ref_status: null,
      halt_status: null,
      checked_at: checkedAt,
      reason: repoErr,
    };
  }
  const branchErr = validateBranch(branch);
  if (branchErr) {
    return {
      ok: false,
      state: "unreadable",
      repo,
      branch,
      path,
      ref_sha: null,
      ref_status: null,
      halt_status: null,
      checked_at: checkedAt,
      reason: branchErr,
    };
  }
  const pathErr = validateRootPath(path);
  if (pathErr) {
    return {
      ok: false,
      state: "unreadable",
      repo,
      branch,
      path,
      ref_sha: null,
      ref_status: null,
      halt_status: null,
      checked_at: checkedAt,
      reason: pathErr,
    };
  }
  const api = validateHttpsBase(options.apiBase ?? DEFAULT_GITHUB_API_BASE);
  if (api.error) {
    return {
      ok: false,
      state: "unreadable",
      repo,
      branch,
      path,
      ref_sha: null,
      ref_status: null,
      halt_status: null,
      checked_at: checkedAt,
      reason: api.error,
    };
  }

  const headers = githubApiHeaders(options.token);
  const encodedBranch = branch.split("/").map(encodeURIComponent).join("/");
  const refUrl = `${api.base}/repos/${repo}/git/ref/heads/${encodedBranch}`;

  let refResponse: MinimalResponse;
  try {
    refResponse = await options.fetch(refUrl, { method: "GET", headers, redirect: "manual" });
  } catch (error) {
    return {
      ok: false,
      state: "unreadable",
      repo,
      branch,
      path,
      ref_sha: null,
      ref_status: null,
      halt_status: null,
      checked_at: checkedAt,
      reason: `failed to read default-branch ref: ${sanitizeErrorMessage(error)}`,
    };
  }

  if (refResponse.status !== 200) {
    await cancelBody(refResponse);
    return {
      ok: false,
      state: "unreadable",
      repo,
      branch,
      path,
      ref_sha: null,
      ref_status: refResponse.status,
      halt_status: null,
      checked_at: checkedAt,
      reason: `default-branch ref returned HTTP ${refResponse.status} (expected 200); failing closed`,
    };
  }

  let refSha: string | null = null;
  try {
    const refBody = await refResponse.text();
    const parsed = JSON.parse(refBody) as { object?: { sha?: unknown } };
    const candidate = parsed?.object?.sha;
    if (typeof candidate === "string" && SHA40_RE.test(candidate)) {
      refSha = candidate;
    }
  } catch (error) {
    return {
      ok: false,
      state: "unreadable",
      repo,
      branch,
      path,
      ref_sha: null,
      ref_status: refResponse.status,
      halt_status: null,
      checked_at: checkedAt,
      reason: `failed to parse default-branch ref JSON: ${sanitizeErrorMessage(error)}`,
    };
  }

  if (!refSha) {
    return {
      ok: false,
      state: "unreadable",
      repo,
      branch,
      path,
      ref_sha: null,
      ref_status: refResponse.status,
      halt_status: null,
      checked_at: checkedAt,
      reason: "default-branch ref response did not contain a valid 40-hex commit SHA; failing closed",
    };
  }

  const haltUrl = `${api.base}/repos/${repo}/contents/${encodeURIComponent(path)}?ref=${refSha}`;
  let haltResponse: MinimalResponse;
  try {
    haltResponse = await options.fetch(haltUrl, { method: "GET", headers, redirect: "manual" });
  } catch (error) {
    return {
      ok: false,
      state: "unreadable",
      repo,
      branch,
      path,
      ref_sha: refSha,
      ref_status: 200,
      halt_status: null,
      checked_at: checkedAt,
      reason: `failed to read HALT path at ${refSha}: ${sanitizeErrorMessage(error)}`,
    };
  }

  await cancelBody(haltResponse);

  if (haltResponse.status === 404) {
    return {
      ok: true,
      state: "clear",
      repo,
      branch,
      path,
      ref_sha: refSha,
      ref_status: 200,
      halt_status: 404,
      checked_at: checkedAt,
      reason: "HALT file is absent at resolved default-branch head",
    };
  }

  if (haltResponse.status === 200) {
    return {
      ok: false,
      state: "raised",
      repo,
      branch,
      path,
      ref_sha: refSha,
      ref_status: 200,
      halt_status: 200,
      checked_at: checkedAt,
      reason: "HALT file is present at resolved default-branch head; stop immediately",
    };
  }

  return {
    ok: false,
    state: "unreadable",
    repo,
    branch,
    path,
    ref_sha: refSha,
    ref_status: 200,
    halt_status: haltResponse.status,
    checked_at: checkedAt,
    reason: `HALT check returned unexpected HTTP ${haltResponse.status} (expected 404 for clear or 200 for raised); failing closed`,
  };
}

/**
 * Preflight check that GitHub's immutable-releases setting is disabled for a
 * target repository before staging rehearsal or withdrawable release assets.
 */
export async function checkImmutableReleasesOff(
  options: ImmutableReleasesOptions,
): Promise<ImmutableReleasesResult> {
  const checkedAt = (options.now ?? (() => new Date()))().toISOString();
  const repoErr = validateRepo(options.repo);
  if (repoErr) {
    return {
      ok: false,
      state: "unreadable",
      repo: options.repo,
      status: null,
      enabled: null,
      enforced_by_owner: null,
      checked_at: checkedAt,
      reason: repoErr,
    };
  }
  const api = validateHttpsBase(options.apiBase ?? DEFAULT_GITHUB_API_BASE);
  if (api.error) {
    return {
      ok: false,
      state: "unreadable",
      repo: options.repo,
      status: null,
      enabled: null,
      enforced_by_owner: null,
      checked_at: checkedAt,
      reason: api.error,
    };
  }

  const url = `${api.base}/repos/${options.repo}/immutable-releases`;
  let response: MinimalResponse;
  try {
    response = await options.fetch(url, {
      method: "GET",
      headers: githubApiHeaders(options.token),
      redirect: "manual",
    });
  } catch (error) {
    return {
      ok: false,
      state: "unreadable",
      repo: options.repo,
      status: null,
      enabled: null,
      enforced_by_owner: null,
      checked_at: checkedAt,
      reason: `failed to query immutable-releases: ${sanitizeErrorMessage(error)}`,
    };
  }

  if (response.status !== 200) {
    await cancelBody(response);
    return {
      ok: false,
      state: "unreadable",
      repo: options.repo,
      status: response.status,
      enabled: null,
      enforced_by_owner: null,
      checked_at: checkedAt,
      reason: `immutable-releases endpoint returned HTTP ${response.status} (expected 200); failing closed`,
    };
  }

  try {
    const parsed = JSON.parse(await response.text()) as {
      enabled?: unknown;
      enforced_by_owner?: unknown;
    };
    if (typeof parsed.enabled !== "boolean" || typeof parsed.enforced_by_owner !== "boolean") {
      return {
        ok: false,
        state: "unreadable",
        repo: options.repo,
        status: 200,
        enabled: null,
        enforced_by_owner: null,
        checked_at: checkedAt,
        reason: "immutable-releases payload missing boolean enabled/enforced_by_owner fields; failing closed",
      };
    }
    if (parsed.enabled === false && parsed.enforced_by_owner === false) {
      return {
        ok: true,
        state: "disabled",
        repo: options.repo,
        status: 200,
        enabled: false,
        enforced_by_owner: false,
        checked_at: checkedAt,
        reason: "immutable-releases is disabled and not enforced by owner",
      };
    }
    return {
      ok: false,
      state: "enabled",
      repo: options.repo,
      status: 200,
      enabled: parsed.enabled,
      enforced_by_owner: parsed.enforced_by_owner,
      checked_at: checkedAt,
      reason: "immutable-releases is enabled or enforced by owner; refusing to stage assets",
    };
  } catch (error) {
    return {
      ok: false,
      state: "unreadable",
      repo: options.repo,
      status: 200,
      enabled: null,
      enforced_by_owner: null,
      checked_at: checkedAt,
      reason: `failed to parse immutable-releases JSON: ${sanitizeErrorMessage(error)}`,
    };
  }
}

/**
 * Verifies a specific GitHub release (accessible via Actions GITHUB_TOKEN with
 * `contents: read/write`, unlike `/immutable-releases` which requires
 * repository `Administration: read` and returns HTTP 403 to GITHUB_TOKEN)
 * carries `immutable: false` before any dummy assets are uploaded to it.
 */
export async function checkReleaseMutable(
  options: ReleaseMutableOptions,
): Promise<ReleaseMutableResult> {
  const checkedAt = (options.now ?? (() => new Date()))().toISOString();
  const repoErr = validateRepo(options.repo);
  if (repoErr) {
    return {
      ok: false,
      state: "unreadable",
      repo: options.repo,
      tag: options.tag,
      status: null,
      immutable: null,
      draft: null,
      prerelease: null,
      checked_at: checkedAt,
      reason: repoErr,
    };
  }
  if (!/^[A-Za-z0-9._-]+$/.test(options.tag) || options.tag === "." || options.tag === "..") {
    return {
      ok: false,
      state: "unreadable",
      repo: options.repo,
      tag: options.tag,
      status: null,
      immutable: null,
      draft: null,
      prerelease: null,
      checked_at: checkedAt,
      reason: `invalid release tag: ${options.tag}`,
    };
  }
  const api = validateHttpsBase(options.apiBase ?? DEFAULT_GITHUB_API_BASE);
  if (api.error) {
    return {
      ok: false,
      state: "unreadable",
      repo: options.repo,
      tag: options.tag,
      status: null,
      immutable: null,
      draft: null,
      prerelease: null,
      checked_at: checkedAt,
      reason: api.error,
    };
  }

  const url = `${api.base}/repos/${options.repo}/releases/tags/${encodeURIComponent(options.tag)}`;
  let response: MinimalResponse;
  try {
    response = await options.fetch(url, {
      method: "GET",
      headers: githubApiHeaders(options.token),
      redirect: "manual",
    });
  } catch (error) {
    return {
      ok: false,
      state: "unreadable",
      repo: options.repo,
      tag: options.tag,
      status: null,
      immutable: null,
      draft: null,
      prerelease: null,
      checked_at: checkedAt,
      reason: `failed to query release tag: ${sanitizeErrorMessage(error)}`,
    };
  }

  if (response.status !== 200) {
    await cancelBody(response);
    return {
      ok: false,
      state: "unreadable",
      repo: options.repo,
      tag: options.tag,
      status: response.status,
      immutable: null,
      draft: null,
      prerelease: null,
      checked_at: checkedAt,
      reason: `release tag endpoint returned HTTP ${response.status} (expected 200); failing closed`,
    };
  }

  try {
    const parsed = JSON.parse(await response.text()) as {
      immutable?: unknown;
      draft?: unknown;
      prerelease?: unknown;
    };
    if (typeof parsed.immutable !== "boolean") {
      return {
        ok: false,
        state: "unreadable",
        repo: options.repo,
        tag: options.tag,
        status: 200,
        immutable: null,
        draft: typeof parsed.draft === "boolean" ? parsed.draft : null,
        prerelease: typeof parsed.prerelease === "boolean" ? parsed.prerelease : null,
        checked_at: checkedAt,
        reason: "release payload missing boolean immutable field; failing closed",
      };
    }
    const draft = typeof parsed.draft === "boolean" ? parsed.draft : null;
    const prerelease = typeof parsed.prerelease === "boolean" ? parsed.prerelease : null;
    if (parsed.immutable === false) {
      return {
        ok: true,
        state: "mutable",
        repo: options.repo,
        tag: options.tag,
        status: 200,
        immutable: false,
        draft,
        prerelease,
        checked_at: checkedAt,
        reason: "release reports immutable=false; safe to upload temporary assets",
      };
    }
    return {
      ok: false,
      state: "immutable",
      repo: options.repo,
      tag: options.tag,
      status: 200,
      immutable: true,
      draft,
      prerelease,
      checked_at: checkedAt,
      reason: "release reports immutable=true; refusing to upload assets",
    };
  } catch (error) {
    return {
      ok: false,
      state: "unreadable",
      repo: options.repo,
      tag: options.tag,
      status: 200,
      immutable: null,
      draft: null,
      prerelease: null,
      checked_at: checkedAt,
      reason: `failed to parse release JSON: ${sanitizeErrorMessage(error)}`,
    };
  }
}

interface RangeZeroOutcome {
  readonly sanitizedInitialUrl: string;
  readonly sanitizedFinalUrl: string;
  readonly redirects: number;
  readonly status: number | null;
  readonly contentRange: string | null;
  readonly contentEncoding: string | null;
  readonly bodyBytes: number | null;
  readonly bodyTruncated: boolean;
  readonly error: string | null;
}

async function requestRangeZero(
  rawUrl: string,
  fetchFn: CheckFetch,
  maxRedirects: number,
  allowUrl?: (url: URL) => boolean,
  readSmallBody = false,
): Promise<RangeZeroOutcome> {
  const sanitizedInitial = sanitizeHttpUrl(rawUrl);
  let current: URL;
  try {
    current = new URL(rawUrl);
  } catch {
    return {
      sanitizedInitialUrl: sanitizedInitial,
      sanitizedFinalUrl: sanitizedInitial,
      redirects: 0,
      status: null,
      contentRange: null,
      contentEncoding: null,
      bodyBytes: null,
      bodyTruncated: false,
      error: "invalid URL",
    };
  }

  if (current.protocol !== "https:") {
    return {
      sanitizedInitialUrl: sanitizedInitial,
      sanitizedFinalUrl: sanitizedInitial,
      redirects: 0,
      status: null,
      contentRange: null,
      contentEncoding: null,
      bodyBytes: null,
      bodyTruncated: false,
      error: "URL must use https:",
    };
  }
  if (current.username !== "" || current.password !== "") {
    return {
      sanitizedInitialUrl: sanitizedInitial,
      sanitizedFinalUrl: sanitizedInitial,
      redirects: 0,
      status: null,
      contentRange: null,
      contentEncoding: null,
      bodyBytes: null,
      bodyTruncated: false,
      error: "URL must not carry userinfo credentials",
    };
  }
  if (allowUrl && !allowUrl(current)) {
    return {
      sanitizedInitialUrl: sanitizedInitial,
      sanitizedFinalUrl: sanitizeHttpUrl(current.toString()),
      redirects: 0,
      status: null,
      contentRange: null,
      contentEncoding: null,
      bodyBytes: null,
      bodyTruncated: false,
      error: "URL refused by egress policy",
    };
  }

  let redirects = 0;
  while (true) {
    let response: MinimalResponse;
    try {
      response = await fetchFn(current.toString(), {
        method: "GET",
        headers: {
          Range: "bytes=0-0",
          "Accept-Encoding": "identity",
          "Cache-Control": "no-cache",
          "User-Agent": DEFAULT_USER_AGENT,
        },
        redirect: "manual",
      });
    } catch (error) {
      return {
        sanitizedInitialUrl: sanitizedInitial,
        sanitizedFinalUrl: sanitizeHttpUrl(current.toString()),
        redirects,
        status: null,
        contentRange: null,
        contentEncoding: null,
        bodyBytes: null,
        bodyTruncated: false,
        error: sanitizeErrorMessage(error),
      };
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      await cancelBody(response);
      if (!location) {
        return {
          sanitizedInitialUrl: sanitizedInitial,
          sanitizedFinalUrl: sanitizeHttpUrl(current.toString()),
          redirects,
          status: response.status,
          contentRange: null,
          contentEncoding: null,
          bodyBytes: null,
          bodyTruncated: false,
          error: `HTTP ${response.status} redirect missing Location header`,
        };
      }
      if (redirects >= maxRedirects) {
        return {
          sanitizedInitialUrl: sanitizedInitial,
          sanitizedFinalUrl: sanitizeHttpUrl(current.toString()),
          redirects,
          status: response.status,
          contentRange: null,
          contentEncoding: null,
          bodyBytes: null,
          bodyTruncated: false,
          error: `redirect count exceeded limit (${maxRedirects})`,
        };
      }
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, current);
      } catch {
        return {
          sanitizedInitialUrl: sanitizedInitial,
          sanitizedFinalUrl: sanitizeHttpUrl(current.toString()),
          redirects,
          status: response.status,
          contentRange: null,
          contentEncoding: null,
          bodyBytes: null,
          bodyTruncated: false,
          error: "redirect Location is not a valid URL",
        };
      }
      if (nextUrl.protocol !== "https:") {
        return {
          sanitizedInitialUrl: sanitizedInitial,
          sanitizedFinalUrl: sanitizeHttpUrl(nextUrl.toString()),
          redirects: redirects + 1,
          status: response.status,
          contentRange: null,
          contentEncoding: null,
          bodyBytes: null,
          bodyTruncated: false,
          error: "redirect target must use https:",
        };
      }
      if (nextUrl.username !== "" || nextUrl.password !== "") {
        return {
          sanitizedInitialUrl: sanitizedInitial,
          sanitizedFinalUrl: sanitizeHttpUrl(nextUrl.toString()),
          redirects: redirects + 1,
          status: response.status,
          contentRange: null,
          contentEncoding: null,
          bodyBytes: null,
          bodyTruncated: false,
          error: "redirect target must not carry userinfo credentials",
        };
      }
      if (allowUrl && !allowUrl(nextUrl)) {
        return {
          sanitizedInitialUrl: sanitizedInitial,
          sanitizedFinalUrl: sanitizeHttpUrl(nextUrl.toString()),
          redirects: redirects + 1,
          status: response.status,
          contentRange: null,
          contentEncoding: null,
          bodyBytes: null,
          bodyTruncated: false,
          error: "redirect target refused by egress policy",
        };
      }
      current = nextUrl;
      redirects += 1;
      continue;
    }

    const contentRange = response.headers.get("content-range");
    const contentEncoding = response.headers.get("content-encoding");
    let bodyBytes: number | null = null;
    let bodyTruncated = false;

    if (readSmallBody) {
      try {
        const body = await readBodyCapped(response, 2);
        bodyBytes = body.bytes.length;
        bodyTruncated = body.truncated;
      } catch (error) {
        return {
          sanitizedInitialUrl: sanitizedInitial,
          sanitizedFinalUrl: sanitizeHttpUrl(current.toString()),
          redirects,
          status: response.status,
          contentRange,
          contentEncoding,
          bodyBytes: null,
          bodyTruncated: false,
          error: `body read error: ${sanitizeErrorMessage(error)}`,
        };
      }
    } else {
      await cancelBody(response);
    }

    return {
      sanitizedInitialUrl: sanitizedInitial,
      sanitizedFinalUrl: sanitizeHttpUrl(current.toString()),
      redirects,
      status: response.status,
      contentRange,
      contentEncoding,
      bodyBytes,
      bodyTruncated,
      error: null,
    };
  }
}

/**
 * Verifies every given URL is withdrawn (returns HTTP 404 or 410 to a ranged
 * GET with Accept-Encoding: identity) and records elapsed time since
 * `requestedAt` if supplied.
 */
export async function checkWithdrawn(options: CheckWithdrawnOptions): Promise<WithdrawalCheckResult> {
  const checkedDate = (options.now ?? (() => new Date()))();
  const checkedAt = checkedDate.toISOString();
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  let requestedAt: string | null = null;
  let elapsedSeconds: number | null = null;
  let elapsedMinutes: number | null = null;

  if (options.requestedAt !== undefined) {
    const parsedMs = Date.parse(options.requestedAt);
    if (!Number.isFinite(parsedMs)) {
      return {
        ok: false,
        checked_at: checkedAt,
        requested_at: options.requestedAt,
        elapsed_seconds: null,
        elapsed_minutes: null,
        results: [],
        reason: `invalid requested_at timestamp: ${options.requestedAt}`,
      };
    }
    const diffMs = checkedDate.getTime() - parsedMs;
    if (diffMs < 0) {
      return {
        ok: false,
        checked_at: checkedAt,
        requested_at: new Date(parsedMs).toISOString(),
        elapsed_seconds: null,
        elapsed_minutes: null,
        results: [],
        reason: "requested_at is in the future relative to checked_at",
      };
    }
    requestedAt = new Date(parsedMs).toISOString();
    elapsedSeconds = Math.round((diffMs / 1000) * 100) / 100;
    elapsedMinutes = Math.round((diffMs / 60_000) * 100) / 100;
  }

  if (options.urls.length === 0) {
    return {
      ok: false,
      checked_at: checkedAt,
      requested_at: requestedAt,
      elapsed_seconds: elapsedSeconds,
      elapsed_minutes: elapsedMinutes,
      results: [],
      reason: "at least one URL is required",
    };
  }

  const results: UrlCheckEntry[] = [];
  for (const rawUrl of options.urls) {
    const outcome = await requestRangeZero(rawUrl, options.fetch, maxRedirects, options.allowUrl, false);
    const withdrawn = outcome.error === null && (outcome.status === 404 || outcome.status === 410);
    const error =
      outcome.error ??
      (withdrawn ? null : `expected HTTP 404 or 410 for withdrawn URL, observed HTTP ${outcome.status}`);
    results.push({
      url: outcome.sanitizedInitialUrl,
      final_url: outcome.sanitizedFinalUrl,
      redirects: outcome.redirects,
      status: outcome.status,
      content_range: outcome.contentRange,
      content_encoding: outcome.contentEncoding,
      body_bytes: outcome.bodyBytes,
      ok: withdrawn,
      error,
    });
  }

  const allWithdrawn = results.every((entry) => entry.ok);
  return {
    ok: allWithdrawn,
    checked_at: checkedAt,
    requested_at: requestedAt,
    elapsed_seconds: elapsedSeconds,
    elapsed_minutes: elapsedMinutes,
    results,
    reason: allWithdrawn
      ? `all ${results.length} URL(s) returned 404/410`
      : `${results.filter((entry) => !entry.ok).length} of ${results.length} URL(s) did not return 404/410`,
  };
}

/**
 * Verifies every given URL answers `Range: bytes=0-0` + `Accept-Encoding: identity`
 * with HTTP 206, `Content-Range: bytes 0-0/<size>`, no non-identity Content-Encoding,
 * and a 1-byte body ("before" check for the P5 withdrawal drill).
 */
export async function probeByteZero206(options: Probe206Options): Promise<Probe206Result> {
  const checkedAt = (options.now ?? (() => new Date()))().toISOString();
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  if (options.urls.length === 0) {
    return {
      ok: false,
      checked_at: checkedAt,
      results: [],
      reason: "at least one URL is required",
    };
  }

  const results: UrlCheckEntry[] = [];
  for (const rawUrl of options.urls) {
    const outcome = await requestRangeZero(rawUrl, options.fetch, maxRedirects, options.allowUrl, true);
    let error = outcome.error;
    if (!error) {
      const encoding = outcome.contentEncoding?.trim().toLowerCase() ?? "";
      if (outcome.status !== 206) {
        error = `expected HTTP 206 Partial Content, observed HTTP ${outcome.status}`;
      } else if (!outcome.contentRange || !CONTENT_RANGE_ZERO_RE.test(outcome.contentRange.trim())) {
        error = `expected Content-Range bytes 0-0/<size>, observed ${outcome.contentRange ?? "(missing)"}`;
      } else if (encoding !== "" && encoding !== "identity") {
        error = `unexpected Content-Encoding: ${outcome.contentEncoding}`;
      } else if (outcome.bodyTruncated || outcome.bodyBytes !== 1) {
        error = `expected 1-byte body for Range bytes=0-0, observed ${outcome.bodyTruncated ? ">2" : String(outcome.bodyBytes)}`;
      }
    }
    results.push({
      url: outcome.sanitizedInitialUrl,
      final_url: outcome.sanitizedFinalUrl,
      redirects: outcome.redirects,
      status: outcome.status,
      content_range: outcome.contentRange,
      content_encoding: outcome.contentEncoding,
      body_bytes: outcome.bodyBytes,
      ok: error === null,
      error,
    });
  }

  const allOk = results.every((entry) => entry.ok);
  return {
    ok: allOk,
    checked_at: checkedAt,
    results,
    reason: allOk
      ? `all ${results.length} URL(s) answered HTTP 206 to bytes=0-0`
      : `${results.filter((entry) => !entry.ok).length} of ${results.length} URL(s) failed byte-0 206 check`,
  };
}

function createLiveFetch(): CheckFetch {
  return async (url: string, init: MinimalRequestInit): Promise<MinimalResponse> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("request timeout after 20s")), 20_000);
    try {
      const response = await globalThis.fetch(url, {
        method: init.method,
        headers: { ...init.headers },
        redirect: init.redirect,
        signal: controller.signal,
      });
      return response as unknown as MinimalResponse;
    } finally {
      clearTimeout(timer);
    }
  };
}

async function emitOutput(payload: unknown, outPath?: string): Promise<void> {
  const json = `${JSON.stringify(payload, null, 2)}\n`;
  if (outPath) {
    await writeFile(outPath, json, { mode: 0o644 });
  }
  process.stdout.write(json);
}

async function main(argv: readonly string[]): Promise<number> {
  const [subcommand, ...rest] = argv;
  if (!subcommand || subcommand === "--help" || subcommand === "-h") {
    console.error(
      "usage: bin/check-withdrawn.ts <check-halt|check-immutable-releases|check-release-mutable|probe-206|check-withdrawn> --live [options] [urls...]",
    );
    return 2;
  }

  const parsed = parseArgs({
    args: [...rest],
    allowPositionals: true,
    options: {
      live: { type: "boolean", default: false },
      repo: { type: "string" },
      tag: { type: "string" },
      branch: { type: "string" },
      path: { type: "string" },
      "requested-at": { type: "string" },
      "max-redirects": { type: "string" },
      out: { type: "string" },
    },
  });

  if (!parsed.values.live) {
    console.error("refused: pass --live explicitly to allow network requests");
    return 2;
  }

  const liveFetch = createLiveFetch();
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || undefined;

  if (subcommand === "check-halt") {
    const result = await checkPublicHalt({
      fetch: liveFetch,
      repo: parsed.values.repo ?? DEFAULT_HALT_REPO,
      branch: parsed.values.branch ?? DEFAULT_HALT_BRANCH,
      path: parsed.values.path ?? DEFAULT_HALT_PATH,
      token,
    });
    await emitOutput(result, parsed.values.out);
    if (result.state === "clear") return 0;
    if (result.state === "raised") return 2;
    return 1;
  }

  if (subcommand === "check-immutable-releases") {
    if (!parsed.values.repo) {
      console.error("check-immutable-releases requires --repo <owner/repo>");
      return 2;
    }
    const result = await checkImmutableReleasesOff({
      fetch: liveFetch,
      repo: parsed.values.repo,
      token,
    });
    await emitOutput(result, parsed.values.out);
    return result.ok ? 0 : 1;
  }

  if (subcommand === "check-release-mutable") {
    if (!parsed.values.repo || !parsed.values.tag) {
      console.error("check-release-mutable requires --repo <owner/repo> --tag <tag>");
      return 2;
    }
    const result = await checkReleaseMutable({
      fetch: liveFetch,
      repo: parsed.values.repo,
      tag: parsed.values.tag,
      token,
    });
    await emitOutput(result, parsed.values.out);
    return result.ok ? 0 : 1;
  }

  const maxRedirects =
    parsed.values["max-redirects"] !== undefined ? Number(parsed.values["max-redirects"]) : DEFAULT_MAX_REDIRECTS;
  if (!Number.isInteger(maxRedirects) || maxRedirects < 0 || maxRedirects > 5) {
    console.error("--max-redirects must be an integer between 0 and 5");
    return 2;
  }

  if (subcommand === "probe-206") {
    const result = await probeByteZero206({
      urls: parsed.positionals,
      fetch: liveFetch,
      maxRedirects,
    });
    await emitOutput(result, parsed.values.out);
    return result.ok ? 0 : 1;
  }

  if (subcommand === "check-withdrawn") {
    const result = await checkWithdrawn({
      urls: parsed.positionals,
      fetch: liveFetch,
      maxRedirects,
      ...(parsed.values["requested-at"] ? { requestedAt: parsed.values["requested-at"] } : {}),
    });
    await emitOutput(result, parsed.values.out);
    return result.ok ? 0 : 1;
  }

  console.error(`unknown subcommand: ${subcommand}`);
  return 2;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(`check-withdrawn: ${sanitizeErrorMessage(error)}`);
      process.exit(1);
    },
  );
}
