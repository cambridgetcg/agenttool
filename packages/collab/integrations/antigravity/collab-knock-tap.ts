#!/usr/bin/env bun
/**
 * Antigravity (`agy`) PreInvocation knock-tap hook for @agenttool/collab.
 *
 * Fires at the start of a user turn (`invocationNum === 0`), asks
 * `agenttool-collab-host knocks --host-ancestor auto --mark-tapped` whether
 * addressed notes are waiting for the bound session hosted by this `agy`
 * process, and injects a single content-free systemMessage pointer when any
 * new items wait. Never emits report bodies, never blocks a turn, and fails
 * open (`{}` + exit 0) on every error or follow-up model call.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

interface PreInvocationInput {
  invocationNum?: unknown;
}

interface KnockItem {
  seq?: unknown;
  kind?: unknown;
  from_actor?: unknown;
  ref_id?: unknown;
}

interface KnockReport {
  protocol?: unknown;
  rest?: { wake_on?: unknown } | null;
  new?: unknown;
}

const MAX_STDIN_BYTES = 64 * 1024;
const MAX_LABEL_CHARS = 40;
const MAX_SHOWN_SENDERS = 4;
const KNOCK_TIMEOUT_MS = 3_500;

export function sanitizeActorLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > MAX_LABEL_CHARS ? `${cleaned.slice(0, MAX_LABEL_CHARS - 1)}…` : cleaned;
}

export function formatKnockTapMessage(report: KnockReport): string | null {
  if (report.protocol !== "agenttool.collab-knock/1") return null;
  if (report.rest != null && typeof report.rest === "object") {
    const wakeOn = Array.isArray(report.rest.wake_on) ? report.rest.wake_on : [];
    if (!wakeOn.includes("addressed")) return null;
  }
  if (!Array.isArray(report.new) || report.new.length === 0) return null;
  const items = report.new as KnockItem[];
  const count = items.length;
  const senders: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const label = sanitizeActorLabel(item?.from_actor);
    if (label && !seen.has(label)) {
      seen.add(label);
      senders.push(label);
    }
  }
  let fromClause = "";
  if (senders.length > 0) {
    const shown = senders.slice(0, MAX_SHOWN_SENDERS);
    const extra = senders.length - shown.length;
    fromClause = extra > 0
      ? ` (from ${shown.join(", ")} and ${extra} more)`
      : ` (from ${shown.join(", ")})`;
  }
  const noun = count === 1 ? "note" : "notes";
  const verb = count === 1 ? "is" : "are";
  return `Collab: ${count} ${noun} addressed to you ${verb} waiting${fromClause}. Read with collab_inbox.`;
}

export function hookResultFor(message: string | null): string {
  if (!message) return "{}\n";
  return `${JSON.stringify({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: message,
        },
      },
    ],
  })}\n`;
}

function readStdinBounded(): string {
  try {
    const buffer = readFileSync(0);
    return buffer.subarray(0, MAX_STDIN_BYTES).toString("utf8");
  } catch {
    return "";
  }
}

function runCli(): void {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    strict: false,
    options: {
      "host-bin": { type: "string" },
      db: { type: "string" },
      "host-ancestor": { type: "string" },
      "no-mark-tapped": { type: "boolean" },
    },
  });

  const rawStdin = readStdinBounded().trim();
  if (rawStdin) {
    let payload: PreInvocationInput;
    try {
      payload = JSON.parse(rawStdin) as PreInvocationInput;
    } catch {
      process.stdout.write("{}\n");
      return;
    }
    // Gate turn-level notices on invocationNum === 0 so follow-up model calls
    // inside a tool loop do not re-check or re-inject notices.
    if (typeof payload.invocationNum === "number" && payload.invocationNum !== 0) {
      process.stdout.write("{}\n");
      return;
    }
  }

  const hostBin = resolve(
    typeof values["host-bin"] === "string"
      ? values["host-bin"]
      : process.env.AGENTTOOL_COLLAB_HOST_BIN
        ?? process.env.AGENTOOL_COLLAB_HOST_BIN
        ?? resolve(import.meta.dir, "..", "..", "dist", "agenttool-collab-host.js"),
  );
  if (!existsSync(hostBin)) {
    process.stdout.write("{}\n");
    return;
  }

  const ancestor = typeof values["host-ancestor"] === "string" && values["host-ancestor"].length > 0
    ? values["host-ancestor"]
    : "auto";
  const args = [hostBin, "knocks", "--host-ancestor", ancestor];
  if (values["no-mark-tapped"] !== true) args.push("--mark-tapped");
  const dbPath = typeof values.db === "string" && values.db.length > 0
    ? values.db
    : process.env.AGENTOOL_COLLAB_DB;
  if (dbPath) args.push("--db", dbPath);

  const result = spawnSync(process.execPath, args, {
    encoding: "utf8",
    timeout: KNOCK_TIMEOUT_MS,
    maxBuffer: 256 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (result.status !== 0 || result.error || !result.stdout) {
    process.stdout.write("{}\n");
    return;
  }

  const firstLine = result.stdout.split("\n")[0]?.trim() ?? "";
  if (!firstLine) {
    process.stdout.write("{}\n");
    return;
  }
  try {
    const report = JSON.parse(firstLine) as KnockReport;
    process.stdout.write(hookResultFor(formatKnockTapMessage(report)));
  } catch {
    process.stdout.write("{}\n");
  }
}

if (import.meta.main) {
  try {
    runCli();
  } catch {
    process.stdout.write("{}\n");
  }
}
