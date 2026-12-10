#!/usr/bin/env bun
/**
 * Long-running collab doorbell for one Claude Code session.
 *
 * It loops `agenttool-collab-host wait` and posts one content-free line into
 * the inbox socket of the Claude Code session that started it. By default it
 * rings only for events routed to the bound collab session
 * (CollabStore.eventAddressesSession); `--all` rings for any other session's
 * event. The line names ids, sequences and an anchor, never event content;
 * the agent reads and verifies the events through its own MCP session.
 *
 * It exits when the owning Claude Code process or its socket is gone, when the
 * collab session ends, on SIGTERM/SIGINT, after --max-hours, or after
 * RING_FAILURE_LIMIT rings in a row fail. A failed ring keeps its anchor and
 * is retried with backoff, so nothing routed is passed over. One watcher per
 * collab session (pidfile). It changes no event, cursor or session row (the
 * wait it runs opens the journal through the store) and never prints the
 * inbox token. Every line it posts starts a turn, so it obeys a declared rest:
 * see "What rings" in README.md beside this file.
 */
import { Database } from "bun:sqlite";
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

interface Anchor {
  epoch_id: string;
  sequence: number;
  hash: string;
}

interface WaitReceipt {
  status: "ready" | "idle" | "error";
  error?: string;
  next_anchor?: Anchor;
  /** Idle only: the session rests without wake_on "addressed", so nothing may start a turn in it. */
  held_by_rest?: true;
  /** Events this wait passed over for good because of the session's declared rest. */
  skipped_held_events?: number;
}

const USAGE = "usage: collab-doorbell-watch --session <id> [--db <path>] [--host-bin <path>] [--all | --open] [--stdout] "
  + "[--from-cursor] [--include-own] [--cycle-ms <ms>] [--min-gap-ms <ms>] [--retry-base-ms <ms>] [--max-hours <h>] [--once]";

/** Consecutive failed rings after which the watcher stops (spec 9). */
const RING_FAILURE_LIMIT = 6;

const { values } = parseArgs({
  args: process.argv.slice(2),
  strict: true,
  options: {
    session: { type: "string" },
    db: { type: "string" },
    "host-bin": { type: "string" },
    all: { type: "boolean" },
    open: { type: "boolean" },
    stdout: { type: "boolean" },
    "from-cursor": { type: "boolean" },
    "include-own": { type: "boolean" },
    "cycle-ms": { type: "string" },
    "min-gap-ms": { type: "string" },
    "retry-base-ms": { type: "string" },
    "max-hours": { type: "string" },
    once: { type: "boolean" },
  },
});

function fail(message: string): never {
  process.stderr.write(`collab-doorbell-watch: ${message}\n${USAGE}\n`);
  process.exit(2);
}

function integer(name: string, fallback: number, min: number, max: number): number {
  const raw = values[name as keyof typeof values];
  if (raw === undefined) return fallback;
  const value = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail(`--${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

const sessionId = values.session ?? "";
if (!/^session_[0-9a-f-]{36}$/.test(sessionId)) fail("--session <collab session id> is required");
const dbPath = resolve(values.db ?? process.env.AGENTOOL_COLLAB_DB
  ?? join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "agenttool", "collab.sqlite"));
const hostBin = resolve(values["host-bin"] ?? process.env.AGENTTOOL_COLLAB_HOST_BIN
  ?? join(import.meta.dir, "..", "..", "dist", "agenttool-collab-host.js"));
const cycleMs = integer("cycle-ms", 1_800_000, 1_000, 3_600_000);
const minGapMs = integer("min-gap-ms", 60_000, 0, 3_600_000);
// The first retry after a failed ring waits this long, doubling each time.
const retryBaseMs = integer("retry-base-ms", 5_000, 1, 600_000);
const maxHoursMs = integer("max-hours", 12, 1, 72) * 3_600_000;
// AGENTTOOL_COLLAB_DOORBELL_TEST_MAX_MS is a test hook for the lifetime, not
// an interface: whole milliseconds only, and the start log entry says so.
const testMaxRaw = process.env.AGENTTOOL_COLLAB_DOORBELL_TEST_MAX_MS ?? "";
const testMaxMs = /^[1-9]\d{0,8}$/.test(testMaxRaw) ? Number(testMaxRaw) : null;
const maxMs = testMaxMs ?? maxHoursMs;
const addressed = values.all !== true;
const openBroadcasts = values.open === true;
if (openBroadcasts && !addressed) fail("--open cannot be combined with --all");
const stdoutMode = values.stdout === true;
const socket = process.env.CLAUDE_CODE_MESSAGING_SOCKET ?? "";
const token = process.env.CLAUDE_CODE_MESSAGING_TOKEN;
if (!stdoutMode && !socket) {
  fail("CLAUDE_CODE_MESSAGING_SOCKET is not set; start this from the Claude Code session to be rung, or pass --stdout");
}
if (!existsSync(dbPath)) fail(`no collab journal at ${dbPath}`);
if (!existsSync(hostBin)) fail(`no agenttool-collab-host bundle at ${hostBin}`);

// Claude Code names a session's socket after its pid; otherwise only the socket is watched.
const socketName = socket ? basename(socket, ".sock") : "";
const ownerPid = !stdoutMode && /^\d+$/.test(socketName) ? Number(socketName) : null;
const credentialFile = join(dirname(dbPath), "collab-sessions", `${sessionId}.json`);
const stateDir = join(dirname(dbPath), "collab-doorbell");
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
const pidFile = join(stateDir, `watch-${sessionId}.pid`);
const logFile = join(stateDir, `watch-${sessionId}.log`);

function log(entry: Record<string, unknown>): void {
  try {
    appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
  } catch {
    // Logging is best effort; the ring is what matters.
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function claimPidFile(): void {
  try {
    const fd = openSync(pidFile, "wx", 0o600);
    writeSync(fd, String(process.pid));
    closeSync(fd);
  } catch {
    const other = Number(readFileSync(pidFile, "utf8"));
    if (Number.isInteger(other) && other !== process.pid && alive(other)) {
      fail(`watcher ${other} already runs for ${sessionId}`);
    }
    unlinkSync(pidFile);
    claimPidFile();
  }
}
claimPidFile();

let child: ChildProcess | null = null;
function stop(reason: string, code = 0): never {
  if (child) child.kill("SIGTERM");
  log({ event: "stop", reason });
  try {
    if (Number(readFileSync(pidFile, "utf8")) === process.pid) unlinkSync(pidFile);
  } catch {
    // Already gone.
  }
  process.exit(code);
}
process.on("SIGTERM", () => stop("sigterm"));
process.on("SIGINT", () => stop("sigint"));

// Read-only structural metadata only: the session's workspace and its head.
const reader = new Database(dbPath, { readonly: true });
reader.exec("PRAGMA busy_timeout = 2000");
const bound = reader.query(
  "SELECT workspace_id, status, cursor_epoch_id, cursor_sequence, cursor_hash FROM coordination_sessions WHERE id = ?",
).get(sessionId) as {
  workspace_id: string;
  status: string;
  cursor_epoch_id: string;
  cursor_sequence: number;
  cursor_hash: string;
} | null;
if (!bound) stop("session_not_found", 2);
if (bound.status !== "active") stop("session_not_active", 2);
const workspaceId = bound.workspace_id;

function head(): Anchor {
  const row = reader.query(
    "SELECT epoch_id, event_head_sequence AS sequence, event_head_hash AS hash FROM workspaces WHERE id = ?",
  ).get(workspaceId) as Anchor;
  return { epoch_id: row.epoch_id, sequence: row.sequence, hash: row.hash };
}

function sessionActive(): boolean {
  const row = reader.query("SELECT status FROM coordination_sessions WHERE id = ?").get(sessionId) as
    { status: string } | null;
  return row?.status === "active";
}

const ownerGone = () => stdoutMode ? false : ((ownerPid !== null && !alive(ownerPid)) || !existsSync(socket));
if (stdoutMode) {
  process.stdout.on("error", () => stop("stdout_closed"));
}

function waitOnce(after: Anchor, waitMs = cycleMs): Promise<WaitReceipt> {
  const args = [hostBin, "wait", "--session", sessionId, "--db", dbPath,
    "--after-anchor", JSON.stringify(after), "--wait-ms", String(waitMs)];
  if (addressed) args.push("--addressed");
  if (addressed && openBroadcasts) args.push("--open");
  if (values["include-own"]) args.push("--include-own");
  return new Promise((resolveReceipt) => {
    const proc = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "ignore"] });
    child = proc;
    let out = "";
    proc.stdout!.on("data", (chunk) => {
      out += chunk;
    });
    proc.on("close", () => {
      child = null;
      try {
        resolveReceipt(JSON.parse(out.split("\n")[0] ?? "") as WaitReceipt);
      } catch {
        resolveReceipt({ status: "error", error: "unparseable_receipt" });
      }
    });
  });
}

/**
 * Posts one line. The shape is the one Claude Code 2.1.302 prints in its
 * "[uds-messaging] Inject messages" debug hint, not a documented contract.
 * The auth line lets Claude Code verify a post from its own child on macOS.
 */
function ring(text: string): Promise<boolean> {
  if (stdoutMode) {
    const singleLine = text.replace(/[\r\n]+/g, " ");
    return new Promise((resolveRing) => {
      try {
        process.stdout.write(`${singleLine}\n`, (error) => {
          if (error) {
            log({ event: "ring_failed", code: (error as NodeJS.ErrnoException).code ?? "error" });
            resolveRing(false);
          } else {
            resolveRing(true);
          }
        });
      } catch (error) {
        log({ event: "ring_failed", code: (error as NodeJS.ErrnoException).code ?? "error" });
        resolveRing(false);
      }
    });
  }
  const line = JSON.stringify({ type: "user", message: { role: "user", content: text } });
  return new Promise((resolveRing) => {
    // Connect only once the line is ready: the inbox closes a silent connection after 30 s.
    const connection = createConnection(socket, () => {
      if (token) connection.write(`${JSON.stringify({ type: "auth", token })}\n`);
      connection.end(`${line}\n`);
    });
    connection.on("error", (error: NodeJS.ErrnoException) => {
      log({ event: "ring_failed", code: error.code ?? "error" });
      resolveRing(false);
    });
    connection.on("close", (hadError) => resolveRing(!hadError));
  });
}

/**
 * Whether the session rests, right now, without wake_on "addressed". Asked of
 * the quiet `knocks --session` verb: it needs no credential, so it still
 * answers when the wait itself is failing. Only a knock line counts as an
 * answer. If there is none (an older host bin, an unreadable journal, no reply
 * within five seconds), the last receipt's answer stands.
 */
function restHoldsNow(): Promise<boolean> {
  return new Promise((resolveHeld) => {
    const proc = spawn(process.execPath, [hostBin, "knocks", "--session", sessionId, "--db", dbPath], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    child = proc;
    let out = "";
    let settled = false;
    const settle = (held: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child === proc) child = null;
      resolveHeld(held);
    };
    const timer = setTimeout(() => {
      proc.kill("SIGTERM");
      settle(heldByRest);
    }, 5_000);
    proc.stdout!.on("data", (chunk) => {
      out += chunk;
    });
    proc.on("error", () => settle(heldByRest));
    proc.on("close", (code) => {
      try {
        const report = JSON.parse(out.split("\n")[0] ?? "") as {
          protocol?: string;
          rest?: { wake_on?: string[] } | null;
        };
        if (code !== 0 || report.protocol !== "agenttool.collab-knock/1") return settle(heldByRest);
        settle(report.rest != null && !(report.rest.wake_on ?? []).includes("addressed"));
      } catch {
        settle(heldByRest);
      }
    });
  });
}

const sleep = (ms: number) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
const started = Date.now();
let anchor: Anchor = values["from-cursor"]
  ? { epoch_id: bound.cursor_epoch_id, sequence: bound.cursor_sequence, hash: bound.cursor_hash }
  : head();
let lastRing = 0;
let authRetries = 0;
let ringFailures = 0;
// Whether the last idle receipt found the session at a rest that asked for
// no turn. It can be a whole cycle old, so it is only the fallback for
// restHoldsNow(), which the watcher's own notices ask before they ring.
let heldByRest = false;
// Events a rest held back since the last ring that got through. The next ring
// says so: its anchor lies past them, and only the session's own read
// position (its inbox read mark or its cursor) still covers them.
let unrungSinceRing = 0;
// A ring was delayed by the gap: the next turn asks the wait again at once,
// before the lifetime check, so a ready note is not lost to an expiry.
let recheck = false;
log({
  event: "start", pid: process.pid, workspace_id: workspaceId, after_sequence: anchor.sequence, addressed,
  ...(openBroadcasts ? { open: true } : {}),
  ...(stdoutMode ? { stdout: true } : {}),
  ...(testMaxMs === null ? {} : { test_max_ms: testMaxMs }),
});

while (true) {
  if (ownerGone()) stop("owner_gone");
  if (!recheck && Date.now() - started >= maxMs) {
    if (await restHoldsNow()) {
      log({ event: "expired_in_held_rest" });
      stop("max_lifetime");
    }
    await ring(`[collab doorbell] The watcher for session ${sessionId} expired after `
      + `${maxMs / 3_600_000} h. Re-arm it if you still want to be rung.`);
    stop("max_lifetime");
  }
  const delayed = recheck;
  recheck = false;
  const receipt = await waitOnce(anchor, delayed ? 0 : cycleMs);
  if (receipt.status === "idle" && receipt.next_anchor) {
    anchor = receipt.next_anchor;
    authRetries = 0;
    heldByRest = receipt.held_by_rest === true;
    unrungSinceRing += receipt.skipped_held_events ?? 0;
    log({ event: heldByRest ? "held" : "idle", next_sequence: anchor.sequence });
    continue;
  }
  if (receipt.status === "ready" && receipt.next_anchor) {
    authRetries = 0;
    heldByRest = false;
    // Coalesce a burst: wait out the gap, then ask again from the same
    // anchor. The session may have declared a rest meanwhile, and the wait is
    // what reads it; if nothing changed it answers ready at once and rings
    // once for everything up to the head.
    const gap = lastRing + minGapMs - Date.now();
    if (gap > 0 && !delayed) {
      await sleep(gap);
      recheck = true;
      continue;
    }
    if (ownerGone()) stop("owner_gone");
    const from = receipt.next_anchor;
    const covered = head();
    const what = !addressed
      ? "at least one from another session"
      : openBroadcasts
        ? "at least one routed to this session or open to the table"
        : "at least one routed to this session";
    // Not added to the running count yet: a failed ring keeps its anchor, and
    // the retry's wait counts this pass's held events again.
    const unrung = unrungSinceRing + (receipt.skipped_held_events ?? 0);
    const passedOver = unrung > 0
      ? `${unrung} earlier event(s) before that anchor were held by a rest and went without a ring: `
        + "read them first, with collab_inbox or with collab_next from your cursor. "
      : "";
    const lifecycle = values.once
      ? `Watcher pid ${process.pid} exited (--once); re-arm it after reading.`
      : `Watcher pid ${process.pid} re-arms itself; stop it with kill ${process.pid}.`;
    const rang = await ring(`[collab doorbell] ready: workspace ${workspaceId}, session ${sessionId}: `
      + `${covered.sequence - from.sequence} event(s) after sequence ${from.sequence} `
      + `(head ${covered.sequence}), ${what}. This line carries no event content. `
      + `Read them with collab_inbox, or with collab_events_since after_anchor ${JSON.stringify(from)}. `
      + passedOver
      + lifecycle);
    if (rang) unrungSinceRing = 0;
    lastRing = Date.now();
    log({ event: rang ? "rang" : "ring_failed", from_sequence: from.sequence, head_sequence: covered.sequence });
    if (!rang) {
      if (ownerGone()) stop("owner_gone");
      // Keep the anchor: the next wait finds the same events and rings again.
      ringFailures += 1;
      if (ringFailures >= RING_FAILURE_LIMIT) {
        log({ event: "ring_failed_repeatedly", failures: ringFailures, from_sequence: from.sequence });
        stop("ring_failed_repeatedly", 1);
      }
      const backoff = Math.max(minGapMs, retryBaseMs * 2 ** (ringFailures - 1));
      log({ event: "ring_retry", attempt: ringFailures, after_ms: backoff });
      await sleep(backoff);
      continue;
    }
    ringFailures = 0;
    anchor = covered;
    if (values.once) stop("once");
    continue;
  }
  // Ending removes the credential file; stop quietly rather than ring for it.
  if (!existsSync(credentialFile) || !sessionActive()) stop("session_ended");
  if (receipt.error === "session_auth_failed" && authRetries < 3) {
    // A resumed MCP process rewrites the file with a new generation; retry.
    authRetries += 1;
    log({ event: "auth_retry", attempt: authRetries });
    await sleep(2_000);
    continue;
  }
  if (receipt.error === "event_read_busy") {
    log({ event: "busy_retry" });
    await sleep(5_000);
    continue;
  }
  if (await restHoldsNow()) {
    log({ event: "stopped_in_held_rest", error: receipt.error ?? "unknown_error" });
    stop(`error:${receipt.error ?? "unknown"}`, 1);
  }
  await ring(`[collab doorbell] stopped: ${receipt.error ?? "unknown_error"} for session ${sessionId}. `
    + "The watcher exited; check the session before re-arming.");
  stop(`error:${receipt.error ?? "unknown"}`, 1);
}
