/** The service origin of one home: a pin.
 *
 * A home's origin is typed by a person at the controlling terminal when the
 * home is created (`hub init`, or the first `enroll-device`), stored in the
 * home's `desk` and `hub` rows, and never changed: no flag, environment
 * variable, file, packet or room content sets it. Every URL the transport
 * builds and every signed request names it, and a packet, grant or charter
 * naming another origin is refused. A different origin is a different home.
 * The owner's decision of 2026-11-30 (One private Lobby, decision 1).
 *
 * The directory charter names the origin by its SHA-256 (`originResource`),
 * so the door fingerprint a person types vouches for the address too, and no
 * host name enters a descriptor. `homeOrigin` checks a home's stored origin
 * against the charter it holds whenever the home is read.
 *
 * Pure: no I/O. The read-only MCP view reaches this module, so it imports
 * nothing but the wire formats. Contract: packages/lobby/README.md#fleet-hall.
 */
import { LobbyError } from "./errors.js";
import { missionDigest, sha256HexOf, validateMissionDescriptor, type MissionDescriptor, type MissionReference } from "./wire.js";

export const ORIGIN_RESOURCE_FORMAT = "agenttool-lobby-origin/v1";
export const ORIGIN_RESOURCE_URI = "urn:agenttool-lobby:origin";
const ORIGIN_MAX_LENGTH = 255;

/** Why `value` is not an origin a home may pin, or null when it is: an
 * `https:` origin written exactly as `URL#origin` writes it, with no user
 * part, path (not even a trailing slash), query or fragment. */
export function originProblem(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return "an origin is written as https://host or https://host:port";
  if (value.length > ORIGIN_MAX_LENGTH || /[^\x21-\x7e]/.test(value)) {
    return "an origin is at most 255 printable ASCII characters, with no spaces";
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "that is not an https://host origin";
  }
  if (url.protocol !== "https:") return "an origin must use https:";
  if (url.username !== "" || url.password !== "" || value.includes("@")) return "an origin has no user or password part";
  if (url.search !== "" || value.includes("?")) return "an origin has no query";
  if (url.hash !== "" || value.includes("#")) return "an origin has no fragment";
  if (url.pathname !== "/" || value.slice(url.protocol.length + 2).includes("/")) return "an origin has no path, not even a trailing /";
  if (url.origin !== value) return `write the origin exactly as ${url.origin}`;
  return null;
}

export function assertOrigin(value: unknown, what = "origin"): string {
  const problem = originProblem(value);
  if (problem !== null) throw new LobbyError("invalid_origin", `${what}: ${problem}`);
  return value as string;
}

/** The directory charter resource naming an origin: its SHA-256, so the
 * descriptor carries no host name for the egress gate to weigh. */
export function originResource(origin: string): MissionReference {
  return { uri: ORIGIN_RESOURCE_URI, format: ORIGIN_RESOURCE_FORMAT, digest: `sha256:${sha256HexOf(assertOrigin(origin))}` };
}

/** What a directory charter says about `origin`: `named` when it names
 * exactly that origin; `unnamed` when it names none, which only a directory
 * made before the address became a pin does. A charter naming another
 * origin, or more than one, is refused. */
export function charterOrigin(descriptor: MissionDescriptor, origin: string): "named" | "unnamed" {
  const named = descriptor.resources.filter((resource) => resource.format === ORIGIN_RESOURCE_FORMAT || resource.uri === ORIGIN_RESOURCE_URI);
  if (named.length === 0) return "unnamed";
  const expected = originResource(origin);
  if (named.length === 1 && named[0]!.uri === expected.uri && named[0]!.format === expected.format && named[0]!.digest === expected.digest) {
    return "named";
  }
  throw new LobbyError("origin_not_in_charter",
    `the directory charter names another service origin than this home's ${origin}; a different origin is a different home, and nothing was accepted or sent`);
}

/** The prompt line saying what a charter says about the origin. */
export function charterOriginLine(state: "named" | "unnamed", origin: string): string {
  return state === "named"
    ? `the charter names this home's service origin ${origin}`
    : "the charter names no service origin (a directory made before the address became a pin)";
}

/** A stored charter: its canonical JSON must still hash to the digest this
 * home accepted or created, and name this home's origin (or none). */
function checkStoredCharter(text: string, digest: string | null, origin: string, whose: string): void {
  let descriptor: MissionDescriptor;
  try {
    descriptor = validateMissionDescriptor(JSON.parse(text));
  } catch {
    throw new LobbyError("charter_changed", `${whose} stored directory charter is unreadable; nothing was sent`);
  }
  if (missionDigest(descriptor) !== digest) {
    throw new LobbyError("charter_changed", `${whose} stored directory charter no longer matches the digest it holds; nothing was sent`);
  }
  charterOrigin(descriptor, origin);
}

export interface OriginRows {
  hub: { origin: string; directory_descriptor: string; directory_digest: string } | null;
  desk: { origin: string; directory_digest: string | null; directory_charter?: string | null } | null;
}

/** This home's pinned origin, or null when the home has neither a desk nor
 * a hub yet (nothing is pinned until one is created). Checked every time:
 * each stored origin is still an origin, the hub and the desk of one home
 * name the same one, and the directory charter each keeps names it (or, for
 * a directory made before the address became a pin, none). */
export function homeOrigin(rows: OriginRows): string | null {
  const { hub, desk } = rows;
  if (hub !== null) {
    assertOrigin(hub.origin, "this hub's stored origin");
    checkStoredCharter(hub.directory_descriptor, hub.directory_digest, hub.origin, "this hub's");
  }
  if (desk !== null) {
    assertOrigin(desk.origin, "this desk's stored origin");
    if (desk.directory_charter != null) checkStoredCharter(desk.directory_charter, desk.directory_digest, desk.origin, "this desk's");
  }
  if (hub !== null && desk !== null && hub.origin !== desk.origin) {
    throw new LobbyError("origin_mismatch", "this home's hub and desk name different service origins; one home has one origin, so nothing was sent");
  }
  return hub?.origin ?? desk?.origin ?? null;
}
