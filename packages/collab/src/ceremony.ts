/**
 * The person desk's own WebAuthn pages: signing an act on a proposal, and
 * enrolling a passkey. Contract:
 * docs/superpowers/specs/2026-10-29-collab-yu-ai-consent-design.md section 5.1
 * in the AgentTool source repository.
 *
 * Why the desk serves them itself: the page that shows the bytes and calls
 * Touch ID decides what the person actually signs, and the operating
 * system's prompt names only "localhost". A page from an application that
 * agents routinely edit could show one proposal and sign another, or enrol a
 * key an agent holds. These pages come from the installed desk bundle, behind
 * a one-time path on a fixed loopback origin, with a per-ceremony nonce CSP.
 * That moves the trust to the desk's installed bytes; it does not make them
 * unwritable by a process running as the same user.
 *
 * `--via <ssh-destination>` signs for another device's table: the challenge
 * comes from, and the assertion goes to, that device's desk through its
 * `person-remote` forced command, which verifies it against its own enrolled
 * passkeys. The page and Touch ID stay on this device.
 *
 * consent/v2's set-aside signs the same way (`--act set-aside --challenge
 * <report id> --reason <text>`). Its page shows the objection in full, its
 * author's name marked self-declared, why it can be set aside and the
 * reason, all as text: agent-written challenge text and the person's typed
 * reason are data embedded as JSON and rendered with textContent, never as
 * markup.
 *
 * A person who starts a ceremony at the terminal has the page opened in the
 * browser for them (`--no-open` declines). A ceremony started by another
 * program has no terminal, and that program opens the page itself: YOUI
 * opens its window inside the click, and a second window would only confuse.
 *
 * An agent may start a signing ceremony (agree, reject, or a consent/v2
 * set-aside) and hand the person the URL from the first stdout line. Starting
 * it records nothing: only a user-verified passkey signature over the exact
 * act bytes does. The page shows the act, the proposal's digest and any
 * reason (labelled as given on the command line), but its guard claims no
 * more than a page can: Touch ID shows only "localhost", never what it signs,
 * and the challenge is the digest of the act bytes, so any local process
 * serving that origin could show one act and ask a signature over another.
 * What the page shows is what is signed only if the Collab desk served it.
 * So the guard asks him to close a page he did not expect, and to touch only
 * for a link he was expecting and an act he meant. Enrolment is not an
 * agent's to start: it needs /dev/tty and a typed yes, because a key an agent
 * held would sign every later act.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { challengeContentBytes, consentRuleFromEnvironment } from "./consent-v2.js";
import { remoteSoftSpots, softSpotDisplay, type SoftSpotsShown } from "./desk-soft-spots.js";
import { CollabError } from "./errors.js";
import { wallTimeWithUtc } from "./wall-time.js";
import { normalizePasskeyEnrollment } from "./passkey.js";
import {
  confirmEnrollment,
  deskSoftSpotsFor,
  errorPayload,
  openDeskStore,
  parseDeskAct,
  parseInteger,
  parsePersonArgs,
  PERSON_DESK_PROTOCOL,
  EXIT_NOT_CONFIRMED,
  type DeskAct,
  type PersonDeskDeps,
} from "./person-desk.js";
import type { CollabReport, ProposalStatus } from "./protocol.js";
import { DEFAULT_TOUCHID_PORT, formatTouchIdReason, readTouchIdStatus, signWithTouchId } from "./touchid.js";
import { openDevTty, terminalRendering } from "./tty.js";

export const DEFAULT_CEREMONY_PORT = DEFAULT_TOUCHID_PORT;
export const CEREMONY_TIMEOUT_MS = 180_000;
const MAX_POST_BYTES = 32 * 1024;
const SSH_DESTINATION = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,200}$/;

export interface CeremonyIo {
  /** Writes one line to stdout as soon as the page is ready. */
  out(line: string): void;
  /** Runs one person-desk verb on another device; tests replace it. */
  remote?: (destination: string, argv: string[], stdin?: string) => Promise<Record<string, unknown>>;
  /** Opens the page in the person's browser; false when it could not try. */
  open?: (url: string) => boolean;
  /** A line for the person reading the terminal (stderr), not the receipt. */
  note?: (line: string) => void;
}

/** macOS's `open`, by its fixed path and without a shell. */
export function openInBrowser(url: string): boolean {
  if (process.platform !== "darwin") return false;
  try {
    const child = spawn("/usr/bin/open", [url], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function atTerminal(deps: PersonDeskDeps): boolean {
  const tty = (deps.openTty ?? (() => openDevTty()))();
  if (tty === null) return false;
  tty.close();
  return true;
}

type Table = {
  /** `objection` names the challenge a set-aside acts on; null for agree and reject. */
  challenge(proposal: string, act: DeskAct, reason: string | undefined, objection: string | null): Promise<Challenge>;
  /** The status, and the soft spots read beside it (undefined when another device's desk sent none). */
  status(challenge: Challenge): Promise<{ status: ProposalStatus; soft_spots: SoftSpotsShown | undefined }>;
  record(proposal: string, act: DeskAct, reason: string | null, objection: string | null, assertion: unknown): Promise<ProposalStatus>;
  close(): void;
};

type Challenge = {
  workspace_id: string;
  proposal_report_id: string;
  proposal_sha256: string;
  act: "agree" | "reject" | "set_aside";
  reason: string | null;
  challenge_bytes: string;
  challenge: string;
  passkeys: Array<{ credential_id: string; origin: string; label: string | null; fingerprint: string }>;
  /** A set-aside's challenge, as the journal holds it, and why it can be set aside. */
  challenge_report_id?: string;
  objection?: CollabReport;
  challenger?: { voice_id: string | null; last_seen_at: string | null };
};

export async function runCeremonyCli(
  argv: string[],
  env: Record<string, string | undefined>,
  deps: PersonDeskDeps,
  io: CeremonyIo,
): Promise<{ exit_code: 0 | 1 | 3; line: string }> {
  const first = argv.find((arg) => !arg.startsWith("-")) ?? "";
  const command = `person ${first}`;
  const emit = (payload: Record<string, unknown>, exitCode: 0 | 1 | 3) => ({
    exit_code: exitCode,
    line: JSON.stringify({ protocol: PERSON_DESK_PROTOCOL, command, ...payload }),
  });
  try {
    // Refused at start, as every desk verb refuses it.
    consentRuleFromEnvironment(env);
    const { verb, values } = parsePersonArgs(argv);
    if (verb === "passkey-enroll" && values.ceremony) {
      return emit(await enrollCeremony(values, env, deps, io, command), 0);
    }
    if (verb !== "ceremony") throw new CollabError("usage_error", "Not a ceremony verb");
    return emit(await signCeremony(values, env, deps, io, command), 0);
  } catch (error) {
    if (error instanceof CollabError && error.code === "not_confirmed") {
      return emit({ status: "cancelled", message: "Not confirmed at the terminal; nothing was written" }, EXIT_NOT_CONFIRMED);
    }
    return emit(errorPayload(error), 1);
  }
}

async function signCeremony(
  values: ReturnType<typeof parsePersonArgs>["values"],
  env: Record<string, string | undefined>,
  deps: PersonDeskDeps,
  io: CeremonyIo,
  command: string,
): Promise<Record<string, unknown>> {
  const act = parseDeskAct(values);
  const objectionId = act === "set-aside" ? values.challenge! : null;
  const table = values.via ? remoteTable(values.via, io) : localTable(values, env, deps);
  try {
    const challenge = await table.challenge(values.proposal!, act, values.reason, objectionId);
    if (challenge.passkeys.length === 0) {
      throw new CollabError("passkey_not_enrolled", "No passkey is enrolled at this table; enrol one first");
    }
    const { status, soft_spots: softSpots } = await table.status(challenge);
    const touchId = readTouchIdStatus(env);
    const nativeMatch = touchId.available && touchId.hasKey && touchId.credentialId
      ? challenge.passkeys.find((key) => key.credential_id === touchId.credentialId)
      : undefined;
    // A passkey signs for the origin it was enrolled with, so serve there.
    // Prefer a local native Touch ID Secure Enclave key when enrolled.
    const origin = values.port
      ? `http://localhost:${parsePort(values.port)}`
      : (nativeMatch?.origin ?? challenge.passkeys[0]!.origin);
    const port = portOf(origin);
    const passkeys = challenge.passkeys.filter((key) => key.origin === origin);
    if (passkeys.length === 0) {
      throw new CollabError("passkey_origin_mismatch", "No enrolled passkey signs for this ceremony origin", { origin });
    }
    const nativeKey = nativeMatch && nativeMatch.origin === origin ? nativeMatch : undefined;
    const browserPasskeys = passkeys.filter((key) => key.credential_id !== nativeKey?.credential_id);
    const data = {
      kind: "sign",
      table: values.via ?? "this device",
      act,
      reason: challenge.reason,
      question: status.proposal.body,
      extent: status.terms.extent,
      criteria: status.terms.criteria,
      known_conflicts: status.terms.known_conflicts,
      position: status.ai.position,
      proposal_sha256: challenge.proposal_sha256,
      proposal_bytes: status.proposal_bytes,
      challenge_bytes: challenge.challenge_bytes,
      challenge: challenge.challenge,
      rp_id: "localhost",
      credentials: passkeys.map((key) => key.credential_id),
      native_touchid: Boolean(nativeKey),
      has_browser_passkey: browserPasskeys.length > 0,
      browser_credentials: browserPasskeys.map((key) => key.credential_id),
      // Shown above the bytes; Touch ID signs `challenge` alone, which these never enter.
      soft_spots: act === "set-aside"
        ? visibleSoftSpots(softSpotDisplay(softSpots, status, values.via ? "remote" : "local"))
        : softSpotDisplay(softSpots, status, values.via ? "remote" : "local"),
      ...(act === "set-aside" ? { objection: objectionShown(challenge) } : {}),
    };
    const browser = values["no-open"] !== true && atTerminal(deps);
    const result = await serveOnce(port, data, io, command, browser, async (body) => {
      const payload = (body !== null && typeof body === "object" ? body : {}) as { method?: unknown; assertion?: unknown };
      let assertion = payload.assertion;
      if (payload.method === "native_touchid") {
        if (!nativeKey) {
          throw new CollabError("touchid_unavailable", "No enrolled native Touch ID Secure Enclave key is active for this ceremony origin");
        }
        assertion = await signWithTouchId({
          env,
          challenge: challenge.challenge,
          rpId: "localhost",
          origin,
          credentialId: nativeKey.credential_id,
          reason: formatTouchIdReason({
            act,
            proposalSha256: challenge.proposal_sha256,
            question: status.proposal.body,
            reason: challenge.reason,
          }),
        });
      }
      const recorded = await table.record(
        challenge.proposal_report_id,
        act,
        challenge.reason,
        objectionId,
        assertion,
      );
      return {
        recorded: true,
        person_state: recorded.person.state,
        may_proceed: recorded.may_proceed,
        proposal_sha256: recorded.proposal_sha256,
        ...(act === "set-aside" ? { set_aside: objectionId, position: recorded.ai.position } : {}),
      };
    });
    return { status: "ok", ...result };
  } finally {
    table.close();
  }
}

async function enrollCeremony(
  values: ReturnType<typeof parsePersonArgs>["values"],
  env: Record<string, string | undefined>,
  deps: PersonDeskDeps,
  io: CeremonyIo,
  command: string,
): Promise<Record<string, unknown>> {
  // Enrolment is confirmed at the terminal, so refuse before serving anything without one.
  const probe = (deps.openTty ?? (() => openDevTty()))();
  if (probe === null) {
    throw new CollabError("tty_unavailable", "Enrolling a passkey needs a person at the controlling terminal (/dev/tty)");
  }
  probe.close();
  const port = values.port ? parsePort(values.port) : DEFAULT_CEREMONY_PORT;
  const origin = `http://localhost:${port}`;
  const store = openDeskStore(values, env, deps);
  try {
    const challenge = randomBytes(32).toString("base64url");
    const data = {
      kind: "enroll",
      table: "this device",
      challenge,
      user_id: randomBytes(16).toString("base64url"),
      rp_id: "localhost",
      label: values.label ?? "Touch ID",
    };
    const result = await serveOnce(port, data, io, command, values["no-open"] !== true, async (body) => {
      const input = body as Record<string, unknown>;
      checkCreateClientData(input.client_data_json, challenge, origin);
      const enrollment = normalizePasskeyEnrollment({
        credential_id: input.credential_id,
        public_key_spki: input.public_key_spki,
        algorithm: input.algorithm,
        rp_id: "localhost",
        origin,
        label: values.label ?? "Touch ID",
      });
      if (!confirmEnrollment(store, enrollment, deps)) {
        throw new CollabError("not_confirmed", "Not confirmed at the terminal; nothing was enrolled");
      }
      const passkey = store.enrollPersonPasskey(enrollment);
      return { enrolled: true, fingerprint: passkey.fingerprint, origin: passkey.origin };
    });
    return { status: "ok", ...result };
  } finally {
    store.close();
  }
}

/**
 * The objection as the signing page shows it (consent/v2 decision 11): the
 * challenge's author name, marked self-declared, when it was written, its
 * full text, why it can be set aside, and its canonical content, whose hash
 * the signed bytes name. Read from what the table returned, never rebuilt.
 */
/**
 * A set-aside page shows agent-written text as the terminal does: a format,
 * bidi or control character a page could hide or use to reorder what
 * follows (a name ending in U+202E, say) appears as a \u{…} escape, so
 * the self-declared mark and the time beside a name read as written.
 */
function visibleSoftSpots(display: ReturnType<typeof softSpotDisplay>): ReturnType<typeof softSpotDisplay> {
  return display ? { note: display.note, lines: display.lines.map(terminalRendering) } : null;
}

function objectionShown(challenge: Challenge): Record<string, unknown> {
  const objection = challenge.objection;
  if (!objection || objection.id !== challenge.challenge_report_id) {
    throw new CollabError("remote_desk_failed", "The desk did not return the challenge it would set aside");
  }
  const seen = challenge.challenger?.last_seen_at ?? null;
  return {
    id: objection.id,
    by: terminalRendering(objection.from_actor),
    by_basis: "self-declared",
    written_at: objection.created_at,
    text: terminalRendering(objection.body),
    why: "No session of its voice is live, so no session can lift it now"
      + (seen ? ` (last seen ${seen}).` : " (no session of it is recorded)."),
    content_bytes: terminalRendering(challengeContentBytes(objection)),
  };
}

function checkCreateClientData(value: unknown, challenge: string, origin: string): void {
  let clientData: Record<string, unknown> | null = null;
  try {
    if (typeof value === "string" && /^[A-Za-z0-9_-]{1,8192}$/.test(value)) {
      clientData = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    }
  } catch {
    clientData = null;
  }
  if (
    !clientData
    || clientData.type !== "webauthn.create"
    || clientData.challenge !== challenge
    || clientData.origin !== origin
    || clientData.crossOrigin === true
  ) {
    throw new CollabError("passkey_assertion_invalid", "The new passkey was not created by this enrolment page");
  }
}

function localTable(
  values: ReturnType<typeof parsePersonArgs>["values"],
  env: Record<string, string | undefined>,
  deps: PersonDeskDeps,
): Table {
  const store = openDeskStore(values, env, deps);
  return {
    async challenge(proposal, act, reason, objection) {
      return act === "set-aside"
        ? store.personSetAsideChallenge({ proposal_report_id: proposal, challenge_report_id: objection!, reason })
        : store.personActChallenge({ proposal_report_id: proposal, act, reason });
    },
    async status(challenge) {
      const status = store.proposalStatusById(challenge.proposal_report_id);
      return { status, soft_spots: deskSoftSpotsFor(store, status.proposal.workspace_id, [status])[status.proposal.id] };
    },
    async record(proposal, act, reason, objection, assertion) {
      return act === "set-aside"
        ? store.recordSetAsideWithPasskey({
          proposal_report_id: proposal,
          challenge_report_id: objection!,
          reason,
          assertion: assertion as never,
        })
        : store.recordPersonActWithPasskey({
          proposal_report_id: proposal,
          act,
          reason: reason ?? undefined,
          assertion: assertion as never,
        });
    },
    close: () => store.close(),
  };
}

function remoteTable(destination: string, io: CeremonyIo): Table {
  if (!SSH_DESTINATION.test(destination)) {
    throw new CollabError("usage_error", "--via must be an SSH host alias or user@host");
  }
  const call = io.remote ?? sshDesk;
  const receipt = async (argv: string[], stdin?: string) => {
    const result = await call(destination, argv, stdin);
    if (result.status !== "ok") {
      throw new CollabError(
        typeof result.error === "string" ? result.error : "remote_desk_failed",
        typeof result.message === "string" ? result.message : "The other device's desk refused the request",
        { via: destination },
      );
    }
    return result;
  };
  return {
    async challenge(proposal, act, reason, objection) {
      const argv = [
        "challenge",
        `--proposal=${proposal}`,
        `--act=${act}`,
        ...(objection ? [`--challenge=${objection}`] : []),
        ...(reason ? [`--reason=${reason}`] : []),
      ];
      return (await receipt(argv)).challenge as Challenge;
    },
    async status(challenge) {
      const argv = ["proposals", `--workspace=${challenge.workspace_id}`, `--proposal=${challenge.proposal_report_id}`];
      const read = await receipt(argv);
      return { status: read.proposal as ProposalStatus, soft_spots: remoteSoftSpots(read, challenge.proposal_report_id) };
    },
    async record(proposal, act, reason, objection, assertion) {
      const argv = [
        act === "agree" ? "consent" : act === "reject" ? "reject" : "set-aside",
        `--proposal=${proposal}`,
        ...(objection ? [`--challenge=${objection}`] : []),
        ...(reason ? [`--reason=${reason}`] : []),
        "--passkey-assertion=-",
      ];
      return (await receipt(argv, JSON.stringify(assertion ?? null))).proposal as ProposalStatus;
    },
    close: () => {},
  };
}

/** One person-desk verb on another device, through its `person-remote` forced command. */
async function sshDesk(destination: string, argv: string[], stdin?: string): Promise<Record<string, unknown>> {
  const child = Bun.spawn(
    ["/usr/bin/ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", destination, JSON.stringify(argv)],
    { stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "ignore" },
  );
  const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
  try {
    const text = await new Response(child.stdout).text();
    await child.exited;
    const line = text.trim().split("\n").at(-1) ?? "";
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch {
      throw new CollabError("remote_desk_unreadable", "The other device's desk returned no receipt", { via: destination });
    }
  } finally {
    clearTimeout(timer);
  }
}

function parsePort(value: string): number {
  const port = parseInteger(value, "port")!;
  if (port < 1024 || port > 65535) throw new CollabError("usage_error", "--port must be from 1024 to 65535");
  return port;
}

function portOf(origin: string): number {
  const url = new URL(origin);
  if (url.protocol !== "http:" || url.hostname !== "localhost" || !url.port) {
    throw new CollabError("passkey_origin_mismatch", "Ceremonies serve only from http://localhost:<port>", { origin });
  }
  return Number(url.port);
}

/**
 * Serve one page at a one-time path until it posts once or the ceremony times
 * out. The first stdout line names the page; the caller prints the last.
 */
async function serveOnce(
  port: number,
  data: Record<string, unknown>,
  io: CeremonyIo,
  command: string,
  browser: boolean,
  onPost: (body: unknown) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const token = randomBytes(24).toString("base64url");
  const nonce = randomBytes(16).toString("base64url");
  const origin = `http://localhost:${port}`;
  const path = `/c/${token}`;
  let settle!: (value: { ok: true; result: Record<string, unknown> } | { ok: false; error: unknown }) => void;
  const finished = new Promise<{ ok: true; result: Record<string, unknown> } | { ok: false; error: unknown }>((resolve) => {
    settle = resolve;
  });
  let used = false;
  let busy = false;
  const expiresAt = new Date(Date.now() + CEREMONY_TIMEOUT_MS).toISOString();
  const page = ceremonyPage({ ...data, expires_at: expiresAt }, nonce);
  const headers = {
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy":
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; `
      + "img-src 'none'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'",
  };
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port,
      async fetch(request) {
        const url = new URL(request.url);
        if (request.headers.get("host") !== `localhost:${port}`) {
          return new Response("Open this page at localhost", { status: 421, headers });
        }
        if (request.method === "GET" && url.pathname === path) {
          return new Response(page, { headers: { ...headers, "Content-Type": "text/html; charset=utf-8" } });
        }
        if (request.method === "POST" && url.pathname !== `${path}/done`) {
          // An older ceremony's page, still open, posting to the one listening now.
          return Response.json({
            ok: false,
            error: "ceremony_expired",
            message: "This page belongs to an earlier ceremony. Use the newest link your terminal printed.",
          }, { status: 410, headers });
        }
        if (request.method === "POST") {
          if (request.headers.get("origin") !== origin || used || busy) {
            return Response.json({
              ok: false,
              error: busy ? "ceremony_busy" : "ceremony_closed",
              message: busy
                ? "Touch ID is already waiting for your confirmation."
                : "This ceremony has already finished. Start a new one to try again.",
            }, { status: 409, headers });
          }
          busy = true;
          try {
            const text = await request.text();
            if (Buffer.byteLength(text) > MAX_POST_BYTES) throw new CollabError("input_too_large", "The page sent too much");
            const result = await onPost(JSON.parse(text));
            used = true;
            settle({ ok: true, result });
            return Response.json({ ok: true, ...result }, { headers });
          } catch (error) {
            // Cancelling macOS Touch ID leaves the ceremony open so the person can retry cleanly.
            if (error instanceof CollabError && error.code === "touchid_cancelled") {
              return Response.json({
                ok: false,
                cancelled: true,
                error: error.code,
                message: error.message,
              }, { status: 409, headers });
            }
            used = true;
            settle({ ok: false, error });
            const payload = errorPayload(error);
            return Response.json({ ok: false, error: payload.error, message: payload.message }, { status: 409, headers });
          } finally {
            busy = false;
          }
        }
        return new Response("Not found", { status: 404, headers });
      },
    });
  } catch {
    throw new CollabError("ceremony_port_busy", `Another program holds ${origin}; close it or finish its ceremony first`);
  }
  const pageUrl = `${origin}${path}`;
  io.out(JSON.stringify({ protocol: PERSON_DESK_PROTOCOL, command, status: "open", url: pageUrl, expires_at: expiresAt }));
  const closes = wallTimeWithUtc(expiresAt);
  io.note?.(browser && io.open?.(pageUrl)
    ? `Opened the page in your browser. If it did not appear, open ${pageUrl} before ${closes}.`
    : `Open ${pageUrl} in your browser before ${closes}.`);
  const timer = setTimeout(() => settle({ ok: false, error: new CollabError("ceremony_timeout", "The ceremony page was not used in time") }), CEREMONY_TIMEOUT_MS);
  try {
    const outcome = await finished;
    if (!outcome.ok) throw outcome.error;
    return outcome.result;
  } finally {
    clearTimeout(timer);
    // Let the page receive its answer before the listener goes away.
    setTimeout(() => server.stop(true), 250);
  }
}

/**
 * The signing page's guard. It claims no more than the page can show: Touch ID
 * cannot show what it signs, and a page served by anything but the desk could
 * show one act and sign another. So the anchor is that he expected this page.
 */
export const CEREMONY_SIGN_GUARD =
  "Touch ID names only \"localhost\" and cannot show you what it signs: what this page shows is what is signed only if " +
  "the Collab desk served it. If you did not expect this page, close it. Touch only for a link you were expecting, " +
  "opened by you or sent by an agent working with you, for an act you meant.";

/** Guard when macOS native Secure Enclave Touch ID is active (displays the act & proposal summary natively). */
export const CEREMONY_NATIVE_TOUCHID_GUARD =
  "This Mac's Secure Enclave signs only after you confirm macOS's native Touch ID dialog, which displays the act and " +
  "proposal summary above. If you did not expect this page, close it.";

/** The enrolment page's guard: enrolment is confirmed only by a yes typed at the person's own terminal. */
export const CEREMONY_ENROL_GUARD =
  "Touch ID names only \"localhost\". Nothing is enrolled until you compare the fingerprint and type yes at your own terminal.";

/** The page HTML. Data is embedded as JSON text and rendered with textContent only. */
export function ceremonyPage(data: Record<string, unknown>, nonce: string): string {
  const json = JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
  // Fixed text, never data. A signing page may have been opened by an agent for
  // the person; its guard asks him to touch only for a page he expected.
  const footer = data.kind === "sign"
    ? (data.native_touchid === true ? CEREMONY_NATIVE_TOUCHID_GUARD : CEREMONY_SIGN_GUARD)
    : CEREMONY_ENROL_GUARD;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Person desk</title>
<style nonce="${nonce}">
:root { color-scheme: light dark; --fg: #1d1d1f; --bg: #f6f5f2; --dim: #6b6b70; --card: #ffffff; --line: #dedcd6; --go: #1f7a4a; --stop: #a33a2c; }
@media (prefers-color-scheme: dark) { :root { --fg: #ecebe8; --bg: #141416; --dim: #9a9aa0; --card: #1d1d21; --line: #33333a; --go: #5cc08a; --stop: #ef7b6b; } }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
main { max-width: 680px; margin: 0 auto; padding: 32px 16px 48px; }
h1 { font-size: 1.15rem; margin: 0 0 4px; } .dim { color: var(--dim); font-size: .85rem; }
section { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 14px 16px; margin: 14px 0; }
.label { font-size: .72rem; letter-spacing: .06em; text-transform: uppercase; color: var(--dim); margin-top: 10px; }
.label .name { text-transform: none; letter-spacing: normal; color: var(--fg); }
.value { white-space: pre-wrap; overflow-wrap: anywhere; }
pre { white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.45 ui-monospace, Menlo, monospace; margin: 6px 0 0; }
button { font: inherit; padding: 10px 18px; border-radius: 8px; border: 1px solid currentColor; background: transparent; cursor: pointer; }
button.go { color: var(--go); } button.stop { color: var(--stop); } button[disabled] { opacity: .5; cursor: default; }
#result:empty { display: none; }
ul { margin: 6px 0 0; padding-left: 18px; } li { white-space: pre-wrap; overflow-wrap: anywhere; margin: 4px 0; }
</style></head><body><main>
<h1 id="title"></h1><div class="dim" id="sub"></div>
<section id="what"></section>
<section id="soft" hidden><div class="label" id="soft-note"></div><ul id="soft-lines"></ul></section>
<section><div class="label">Exact bytes you are signing</div><pre id="act"></pre>
<div id="objection-bytes" hidden><div class="label">The challenge they name</div><pre id="objection"></pre></div>
<div class="label">The proposal they name</div><pre id="proposal"></pre></section>
<button id="go"></button>
<section id="result"></section>
<p class="dim">Served by the Collab person desk on this device, for this ceremony only. ${footer}</p>
</main>
<script type="application/json" id="data">${json}</script>
<script nonce="${nonce}">
(() => {
  const data = JSON.parse(document.getElementById("data").textContent);
  const $ = (id) => document.getElementById(id);
  const dec = (v) => Uint8Array.from(atob(v.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((v.length + 3) % 4)), (c) => c.charCodeAt(0));
  const enc = (b) => { let s = ""; for (const x of new Uint8Array(b)) s += String.fromCharCode(x); return btoa(s).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, ""); };
  const field = (label, value) => { if (!value) return; const l = document.createElement("div"); l.className = "label"; l.textContent = label; const v = document.createElement("div"); v.className = "value"; v.textContent = value; $("what").append(l, v); };
  const say = (text) => { $("result").textContent = text; };
  const expired = "This page has expired. Start again from your terminal or YOUI, and use the newest link.";
  let posted = false;
  const post = async (body) => {
    let response;
    try {
      response = await fetch(location.pathname + "/done", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    } catch { return { ok: false, message: expired }; }
    posted = true;
    try { return await response.json(); } catch { return { ok: false, message: expired }; }
  };
  const left = Date.parse(data.expires_at) - Date.now();
  setTimeout(() => { if (!posted) { $("go").disabled = true; say(expired); } }, Math.max(0, left));
  if (data.kind === "sign") {
    const aside = data.act === "set-aside";
    $("title").textContent = data.act === "agree" ? "Agree to this proposal" : aside ? "Set aside a challenge to this proposal" : "Reject this proposal";
    $("sub").textContent = "Table: " + data.table + " · agents' position: " + data.position;
    // What Touch ID signs, first: the act and the proposal it names. Its exact bytes follow below.
    field("You are signing", (data.act === "agree" ? "Agree" : aside ? "Set aside a challenge" : "Reject")
      + " · proposal sha256 " + data.proposal_sha256);
    const reasonLabel = "Reason, as given on the command line that started this page (signed with the act; touch only if these are your words)";
    field("Question", data.question); field("Criteria", data.criteria);
    field("Extent — agreement authorises only this", data.extent); field("Known conflicts", data.known_conflicts);
    if (aside) {
      // The name is its own isolated element, shown as typed: its characters cannot reorder the mark and the time after it.
      const label = document.createElement("div"); label.className = "label";
      const who = document.createElement("bdi"); who.className = "name"; who.textContent = data.objection.by;
      const mark = document.createElement("span"); mark.textContent = " (name " + data.objection.by_basis + "), written " + data.objection.written_at;
      const said = document.createElement("div"); said.className = "value"; said.textContent = data.objection.text;
      label.append("The challenge, by ", who, mark); $("what").append(label, said);
      field("Why it can be set aside", data.objection.why);
      field(reasonLabel, data.reason);
      field("What setting it aside does", "It no longer blocks the agents' position. It stays on the record and in every view, and any voice may challenge again. It cannot be undone.");
      $("objection").textContent = data.objection.content_bytes; $("objection-bytes").hidden = false;
    }
    if (data.act === "reject") field(reasonLabel, data.reason);
    if (data.soft_spots) {
      $("soft-note").textContent = data.soft_spots.note;
      for (const line of data.soft_spots.lines) { const li = document.createElement("li"); li.textContent = line; $("soft-lines").append(li); }
      $("soft").hidden = false;
    }
    $("act").textContent = data.challenge_bytes; $("proposal").textContent = data.proposal_bytes;
    $("go").textContent = data.act === "agree" ? "Touch ID: agree" : aside ? "Touch ID: set aside" : "Touch ID: reject";
    $("go").className = data.act === "agree" ? "go" : "stop";
    const doneMessage = (r) => r.ok
      ? (data.act === "agree" ? "Recorded. Your agreement authorises only the extent above. You can close this page."
        : aside ? "Recorded. The challenge is set aside and stays on the record; agreeing is a separate act. You can close this page." : "Recorded. You can close this page.")
      : "The desk refused: " + (r.message || r.error);
    const signBrowserPasskey = async () => {
      const ids = Array.isArray(data.browser_credentials) && data.browser_credentials.length ? data.browser_credentials : data.credentials;
      const c = await navigator.credentials.get({ publicKey: { challenge: dec(data.challenge), rpId: data.rp_id,
        allowCredentials: ids.map((id) => ({ type: "public-key", id: dec(id), transports: ["internal"] })),
        hints: ["client-device"], userVerification: "required", timeout: 120000 } });
      const r = await post({ assertion: { credential_id: enc(c.rawId), authenticator_data: enc(c.response.authenticatorData),
        client_data_json: enc(c.response.clientDataJSON), signature: enc(c.response.signature),
        user_handle: c.response.userHandle ? enc(c.response.userHandle) : null } });
      say(doneMessage(r));
    };
    $("go").onclick = async () => {
      $("go").disabled = true;
      try {
        if (data.native_touchid) {
          say("Waiting for macOS Touch ID…");
          const r = await post({ method: "native_touchid" });
          if (r.cancelled) {
            posted = false;
            say("Nothing was signed: " + (r.message || "Touch ID was cancelled."));
            $("go").disabled = false;
            return;
          }
          say(doneMessage(r));
        } else {
          await signBrowserPasskey();
        }
      } catch (e) { say("Nothing was signed: " + e.message); $("go").disabled = false; }
    };
  } else {
    $("title").textContent = "Enrol a passkey for the person desk";
    $("sub").textContent = "Your terminal will show the new key's fingerprint and ask you to type yes.";
    field("Label", data.label);
    $("act").textContent = "A new ES256 passkey for relying party localhost, created by Touch ID on this device.";
    $("proposal").textContent = "(none)";
    $("go").textContent = "Create with Touch ID"; $("go").className = "go";
    $("go").onclick = async () => {
      $("go").disabled = true;
      try {
        const c = await navigator.credentials.create({ publicKey: { rp: { id: data.rp_id, name: "Collab person desk" },
          user: { id: dec(data.user_id), name: "person", displayName: "Person" }, challenge: dec(data.challenge),
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "discouraged" },
          hints: ["client-device"], attestation: "none", timeout: 120000 } });
        say("Now look at your terminal: compare the fingerprint and type yes.");
        const r = await post({ credential_id: enc(c.rawId), public_key_spki: enc(c.response.getPublicKey()),
          algorithm: c.response.getPublicKeyAlgorithm(), client_data_json: enc(c.response.clientDataJSON) });
        say(r.ok ? "Enrolled. Fingerprint " + r.fingerprint : "Not enrolled: " + (r.message || r.error));
      } catch (e) { say("No passkey was created: " + e.message); $("go").disabled = false; }
    };
  }
})();
</script></body></html>`;
}

