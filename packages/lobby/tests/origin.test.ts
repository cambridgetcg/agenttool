/** The address as a pin (One private Lobby, decision 1, 2026-11-30): a home's
 * service origin is typed at the controlling terminal when the home is
 * created and nothing changes it afterwards. A home at a private origin sends
 * only there; packets, grants, join packets and charters naming another
 * origin are refused; a stored origin edited by hand is caught before any
 * request; a home at the hosted origin, and a directory made before the pin,
 * work as before. Fake service at synthetic origins, file-backed Keychain
 * stand-in, scripted terminals. */
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { DATABASE_FILE } from "../src/home.js";
import { DIRECTORY_PURPOSE, directoryDescriptor } from "../src/hub.js";
import { buildLobbyMcpServer } from "../src/mcp.js";
import { charterOrigin, homeOrigin, originProblem, originResource } from "../src/origin.js";
import { doorResource, JOIN_PACKET_FORMAT } from "../src/packets.js";
import { LobbyStore } from "../src/store.js";
import {
  INVITATION_TEMPLATE_FORMAT,
  MISSION_DESCRIPTOR_FORMAT,
  missionDigest,
  newUuid,
  privateKeyFromSeed,
  publicKeyBase64,
  publicKeyFingerprint,
  validateMissionDescriptor,
  wireCanonicalJson,
  type MissionDescriptor,
} from "../src/wire.js";
import { FAKE_BEARER, FAKE_PROJECT, HOSTED_ORIGIN, PRIVATE_ORIGIN } from "./fake-hosted.js";
import {
  bootstrapFleet,
  deskOf,
  enrollThroughHub,
  json,
  ok,
  relayArgs,
  seatedFleet,
  world,
  type Desk,
  type Fleet,
  type World,
} from "./fleet-helpers.js";
import { cleanupTempHomes } from "./helpers.js";

afterEach(cleanupTempHomes);

const BEARER_REF = { service: "agenttool-lobby.hub-bearer", account: "agenttool-lobby" };
const DOOR_REF = { service: "agenttool-lobby.door-key", account: "agenttool-lobby" };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

async function callTool(server: unknown, name: string, args: Record<string, unknown> = {}) {
  const registration = (server as { _registeredTools: Record<string, any> })._registeredTools[name];
  return await (registration.handler ?? registration.callback)(args, {});
}

function edit(desk: Desk, sql: string): void {
  const raw = new Database(join(desk.home, DATABASE_FILE));
  raw.exec(sql);
  raw.close();
}

function written(desk: Desk): string {
  return desk.terminal.written.join("");
}

/** A mission made straight at the fake with the bearer, as its holder could. */
async function createMission(w: World, descriptor: MissionDescriptor): Promise<{ mission_id: string; mission_digest: string; expires_at: string }> {
  const missionId = newUuid();
  const expiresAt = new Date(w.clock.now.getTime() + 20 * DAY).toISOString();
  const response = await w.hosted.fetch(`${w.origin}/v1/collaboration/missions`, {
    method: "POST",
    redirect: "error",
    headers: { Authorization: `Bearer ${FAKE_BEARER}`, "Content-Type": "application/json" },
    body: JSON.stringify({ mission_id: missionId, descriptor, expires_at: expiresAt }),
  });
  expect(response.status).toBe(201);
  return { mission_id: missionId, mission_digest: missionDigest(descriptor), expires_at: expiresAt };
}

/** Each confirmation prompt shown on a desk, from its act line to its bytes. */
function prompts(desk: Desk): string[] {
  return written(desk).split("agenttool-lobby: consequential act ").slice(1).map((block) => block.split("exact bytes (")[0]!);
}

describe("what may be typed as an origin", () => {
  test("only an https origin exactly as URL writes it: no path, query, user part or fragment", () => {
    for (const good of [PRIVATE_ORIGIN, HOSTED_ORIGIN, "https://kingdom.example-tailnet.ts.net:8443"]) expect(originProblem(good)).toBeNull();
    for (const [bad, why] of [
      [`${PRIVATE_ORIGIN}/`, "no path"],
      [`${PRIVATE_ORIGIN}/v1`, "no path"],
      [`${PRIVATE_ORIGIN}?`, "no query"],
      [`${PRIVATE_ORIGIN}?x=1`, "no query"],
      [`${PRIVATE_ORIGIN}#`, "no fragment"],
      [`${PRIVATE_ORIGIN}#top`, "no fragment"],
      ["https://someone@kingdom.example-tailnet.ts.net", "no user"],
      ["https://someone:secret@kingdom.example-tailnet.ts.net", "no user"],
      ["http://kingdom.example-tailnet.ts.net", "must use https:"],
      ["ftp://kingdom.example-tailnet.ts.net", "must use https:"],
      ["kingdom.example-tailnet.ts.net", "not an https://host origin"],
      ["https://Kingdom.Example-Tailnet.ts.net", `exactly as ${PRIVATE_ORIGIN}`],
      [`${PRIVATE_ORIGIN}:443`, `exactly as ${PRIVATE_ORIGIN}`],
      [` ${PRIVATE_ORIGIN}`, "printable ASCII"],
      ["", "https://host"],
    ] as const) {
      expect({ bad, problem: originProblem(bad)?.includes(why) }).toEqual({ bad, problem: true });
    }
  });

  test("a value refused at the typed prompt creates no desk, no key and no hub, and sends nothing", async () => {
    for (const bad of [`${PRIVATE_ORIGIN}/v1`, `${PRIVATE_ORIGIN}?x=1`, "https://someone@kingdom.example-tailnet.ts.net",
      `${PRIVATE_ORIGIN}#top`, "http://kingdom.example-tailnet.ts.net"]) {
      const w = world({ origin: PRIVATE_ORIGIN });
      const device = w.desk("device");
      device.typed.push(bad);
      const refused = await device.run("enroll-device", "--project", FAKE_PROJECT);
      expect({ bad, code: refused.code, refused: refused.stderr.includes("invalid_origin") }).toEqual({ bad, code: 1, refused: true });
      expect(existsSync(join(device.home, "secrets", "desk-key.pem"))).toBe(false);
      const store = LobbyStore.open(device.home);
      expect(store.fleet.desk()).toBeNull();
      expect(store.listAudit()).toEqual([]);
      store.close();

      const hub = w.desk("hub");
      await hub.keychain.add(BEARER_REF, FAKE_BEARER);
      hub.typed.push(bad);
      const init = await hub.run("hub", "init", "--project", FAKE_PROJECT);
      expect(init.code).toBe(1);
      expect(init.stderr).toContain("invalid_origin");
      expect(await hub.keychain.has(DOOR_REF)).toBe(false);
      const hubStore = LobbyStore.open(hub.home);
      expect(hubStore.fleet.hub()).toBeNull();
      hubStore.close();
      expect(w.hosted.origins).toEqual([]);
    }
    // Nothing typed is nothing pinned.
    const w = world();
    const device = w.desk("device");
    device.typed.push("");
    const empty = await device.run("enroll-device", "--project", FAKE_PROJECT);
    expect(empty.code).toBe(1);
    expect(empty.stderr).toContain("origin_not_typed");
  });

  test("no flag or environment variable sets or changes it", async () => {
    const w = world({ origin: PRIVATE_ORIGIN });
    const env = { AGENTTOOL_LOBBY_ORIGIN: HOSTED_ORIGIN, LOBBY_ORIGIN: HOSTED_ORIGIN, AGENTTOOL_ORIGIN: HOSTED_ORIGIN };
    const hub = w.desk("hub", { env });
    await hub.keychain.add(BEARER_REF, FAKE_BEARER);
    expect((await hub.run("hub", "init", "--project", FAKE_PROJECT, "--origin", HOSTED_ORIGIN)).code).toBe(2);
    const device = w.desk("device", { env });
    expect((await device.run("enroll-device", "--project", FAKE_PROJECT, "--origin", HOSTED_ORIGIN)).code).toBe(2);
    expect(hub.asked() + device.asked()).toBe(0);
    // With the variables set, the typed origin is the one pinned and the only one asked for.
    const init = await ok(hub.yes("hub", "init", "--project", FAKE_PROJECT));
    const door = /door fingerprint ([0-9a-f]{16})/.exec(init.stdout)![1]!;
    await enrollThroughHub(hub, hub, door);
    await enrollThroughHub(hub, device, door);
    await ok(device.run("fleet", "sync"));
    expect((await json(device.run("fleet", "status", "--json"))).desk.origin).toBe(PRIVATE_ORIGIN);
    expect(JSON.parse((await ok(device.run("enroll-device"))).stdout).origin).toBe(PRIVATE_ORIGIN);
    expect(new Set(w.hosted.origins)).toEqual(new Set([PRIVATE_ORIGIN]));
  });
});

describe("a home pinned to a private origin", () => {
  test("sends every request there, names it in every packet and charter, and shows it on every prompt", async () => {
    const fleet = await seatedFleet({ origin: PRIVATE_ORIGIN });
    const { hub, device, world: w } = fleet;
    // The origin was typed once per home: the hub at hub init, the device at its first enroll-device.
    expect(hub.asked()).toBe(1);
    expect(device.asked()).toBe(1);

    await ok(device.run("room", "sync", fleet.roomId));
    await ok(device.yes("room", "say", fleet.roomId, "--text", "hello over the private service"));
    const read = await json(hub.run("room", "read", fleet.roomId, "--json"));
    expect(read.messages.map((message: any) => [message.text, message.from.basis])).toEqual([["hello over the private service", "door_roster_pin"]]);
    expect(read.unverified).toEqual([]);
    const event = w.hosted.missions.get(fleet.seasonId)!.events.at(-1)!;
    expect((event.proof as { origin: string }).origin).toBe(PRIVATE_ORIGIN);
    // The read-only MCP view verifies the same proofs against the same pin.
    await ok(hub.yes("room", "say", fleet.roomId, "--text", "and back", "--in-reply-to", read.messages[0].event_id));
    await ok(device.run("room", "sync", fleet.roomId));
    const viewed = (await callTool(buildLobbyMcpServer({ home: device.home }), "room_read", { room_id: fleet.roomId })).structuredContent;
    expect(viewed.messages.map((message: any) => message.text)).toEqual(["hello over the private service", "and back"]);

    expect(w.hosted.origins.length).toBeGreaterThan(20);
    expect(new Set(w.hosted.origins)).toEqual(new Set([PRIVATE_ORIGIN]));
    // The directory charter names the origin, so the door the device typed vouches for it.
    const directory = w.hosted.missions.get(fleet.directoryId)!;
    expect(directory.descriptor.resources).toContainEqual(originResource(PRIVATE_ORIGIN));
    expect(charterOrigin(directory.descriptor, PRIVATE_ORIGIN)).toBe("named");
    expect(written(device)).toContain(`the charter names this home's service origin ${PRIVATE_ORIGIN}`);
    for (const desk of [hub, device]) {
      const store = LobbyStore.open(desk.home);
      expect(store.fleet.desk()).toMatchObject({ origin: PRIVATE_ORIGIN, directory_charter: wireCanonicalJson(directory.descriptor) });
      expect(homeOrigin({ hub: store.fleet.hub(), desk: store.fleet.desk() })).toBe(PRIVATE_ORIGIN);
      store.close();
      const shown = prompts(desk);
      expect(shown.length).toBeGreaterThan(2);
      for (const prompt of shown) expect(prompt).toContain(`service origin ${PRIVATE_ORIGIN}`);
    }
    expect(written(hub)).toContain(`service origin ${PRIVATE_ORIGIN} (typed at this terminal; pinned for this home, for good, when you confirm)`);
  });

  test("a desk pinned elsewhere is refused at relay, and a join packet naming another origin at join", async () => {
    const fleet = await bootstrapFleet({ origin: PRIVATE_ORIGIN });
    const { hub, world: w } = fleet;
    const elsewhere = w.desk("elsewhere");
    elsewhere.typed.push(HOSTED_ORIGIN);
    const enrolled = await ok(elsewhere.run("enroll-device", "--project", FAKE_PROJECT));
    expect(JSON.parse(enrolled.stdout).origin).toBe(HOSTED_ORIGIN);
    const sent = w.hosted.seen.length;
    const refused = await hub.yes(...relayArgs(elsewhere, enrolled));
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("invalid_packet: the packet names another service origin than this hub's");
    expect(w.hosted.seen.length).toBe(sent);

    const late = w.desk("late");
    const packet = await ok(late.run("enroll-device", "--project", FAKE_PROJECT));
    const relayed = await ok(hub.yes(...relayArgs(late, packet)));
    const join = JSON.parse(relayed.stdout);
    for (const forged of [{ ...join, origin: HOSTED_ORIGIN }, { ...join, invitation_template: { ...join.invitation_template, origin: HOSTED_ORIGIN } }]) {
      const before = w.hosted.seen.length;
      const opened = late.terminal.opened;
      const result = await late.yes("fleet", "join", "--packet-file", late.file(`join-${newUuid()}.json`, JSON.stringify(forged)),
        "--door-fingerprint", fleet.doorFingerprint);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("the join packet names another service origin than this desk's");
      expect(w.hosted.seen.length).toBe(before);
      expect(late.terminal.opened).toBe(opened);
    }
    late.answers.length = 0;
    const store = LobbyStore.open(late.home);
    expect(store.listPins()).toEqual([]);
    store.close();
  });

  test("a directory whose charter names another origin is refused at join and at adopt, nothing accepted or pinned", async () => {
    const fleet = await bootstrapFleet({ origin: PRIVATE_ORIGIN });
    const { hub, world: w } = fleet;
    const store = LobbyStore.open(hub.home);
    const row = store.fleet.hub()!;
    store.close();
    const door = { public_key: row.door_public_key, fingerprint: row.door_fingerprint };
    // Someone with the bearer makes a directory naming the real door and another origin.
    const other = await createMission(w, directoryDescriptor(door, HOSTED_ORIGIN));

    const late = w.desk("late");
    const first = await ok(late.run("enroll-device", "--project", FAKE_PROJECT));
    await ok(hub.yes(...relayArgs(late, first)));
    const again = JSON.parse((await ok(late.run("enroll-device"))).stdout);
    const grantId = newUuid();
    const expiresAt = new Date(w.clock.now.getTime() + 20 * HOUR).toISOString();
    const issued = await w.hosted.fetch(`${PRIVATE_ORIGIN}/v1/collaboration/missions/${other.mission_id}/grants`, {
      method: "POST", redirect: "error", headers: { Authorization: `Bearer ${FAKE_BEARER}`, "Content-Type": "application/json" },
      body: JSON.stringify({ grant_id: grantId, identity_id: again.identity_id, signing_key_id: again.signing_key_id,
        actions: ["mission.observe", "mission.read"], expires_at: expiresAt, token_sha256: again.directory_token_sha256 }),
    });
    expect(issued.status).toBe(201);
    const join = {
      format: JOIN_PACKET_FORMAT, origin: PRIVATE_ORIGIN, project_id: FAKE_PROJECT, door,
      directory: { mission_id: other.mission_id, mission_digest: other.mission_digest },
      invitation_template: { format: INVITATION_TEMPLATE_FORMAT, origin: PRIVATE_ORIGIN, mission_id: other.mission_id, grant_id: grantId,
        identity_id: again.identity_id, signing_key_id: again.signing_key_id, public_key: again.public_key, expires_at: expiresAt,
        token_sha256: again.directory_token_sha256 },
    };
    const opened = late.terminal.opened;
    const refused = await late.yes("fleet", "join", "--packet-file", late.file("other-join.json", JSON.stringify(join)), "--door-fingerprint", door.fingerprint);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("origin_not_in_charter");
    expect(late.terminal.opened).toBe(opened);
    expect(w.hosted.grants.get(grantId)!.accepted_at).toBeNull();
    const lateStore = LobbyStore.open(late.home);
    expect(lateStore.listPins()).toEqual([]);
    expect(lateStore.fleet.desk()!.joined_at).toBeNull();
    lateStore.close();

    // The same charter offered for adoption at a new hub pinned to the private origin.
    const adopter = w.desk("adopter");
    await adopter.keychain.add(BEARER_REF, FAKE_BEARER);
    await adopter.keychain.add(DOOR_REF, await hub.keychain.read(DOOR_REF));
    const adopt = await adopter.yes("hub", "init", "--project", FAKE_PROJECT, "--adopt-directory", other.mission_id, "--directory-digest", other.mission_digest);
    expect(adopt.code).toBe(1);
    expect(adopt.stderr).toContain("origin_not_in_charter");
    const adopterStore = LobbyStore.open(adopter.home);
    expect(adopterStore.fleet.hub()).toBeNull();
    adopterStore.close();
  });

  test("a stored origin or charter edited by hand is caught before any request, on the desk, the hub and the MCP view", async () => {
    const fleet = await bootstrapFleet({ origin: PRIVATE_ORIGIN });
    const { hub, device, world: w } = fleet;
    const sent = w.hosted.origins.length;
    edit(device, `UPDATE desk SET origin = '${HOSTED_ORIGIN}'`);
    for (const argv of [["fleet", "sync"], ["fleet", "status", "--json"], ["enroll-device"], ["fleet", "browse"]]) {
      const result = await device.run(...argv);
      expect({ argv, code: result.code, caught: result.stderr.includes("origin_not_in_charter") }).toEqual({ argv, code: 1, caught: true });
    }
    const browse = await callTool(buildLobbyMcpServer({ home: device.home }), "lobby_browse", { hall: "fleet" });
    expect(browse.isError).toBe(true);
    expect(browse.structuredContent.error).toBe("origin_not_in_charter");
    // An edited charter copy no longer matches the digest the desk accepted.
    edit(device, `UPDATE desk SET origin = '${PRIVATE_ORIGIN}', directory_charter = '{"format":"x"}'`);
    expect((await device.run("fleet", "sync")).stderr).toContain("charter_changed");
    // The hub keeps its charter too; its desk and hub rows must agree.
    edit(hub, `UPDATE hub SET origin = '${HOSTED_ORIGIN}'`);
    expect((await hub.run("fleet", "sync")).stderr).toContain("origin_not_in_charter");
    edit(hub, `UPDATE hub SET origin = '${PRIVATE_ORIGIN}'; UPDATE desk SET directory_charter = NULL, origin = '${HOSTED_ORIGIN}'`);
    expect((await hub.run("fleet", "sync")).stderr).toContain("origin_mismatch");
    expect(w.hosted.origins.length).toBe(sent);
    // Put back as it was, the home works again.
    edit(hub, `UPDATE desk SET origin = '${PRIVATE_ORIGIN}'`);
    await ok(hub.run("fleet", "sync"));
    expect(w.hosted.origins.length).toBeGreaterThan(sent);
  });
});

describe("homes at the hosted origin", () => {
  test("a directory made before the pin names no origin and still works; a home that exists is never asked again", async () => {
    const w = world();
    const hub = w.desk("hub");
    await hub.keychain.add(BEARER_REF, FAKE_BEARER);
    const seed = randomBytes(32).toString("base64url");
    await hub.keychain.add(DOOR_REF, seed);
    const doorPublic = publicKeyBase64(privateKeyFromSeed(Buffer.from(seed, "base64url")));
    const door = { public_key: doorPublic, fingerprint: publicKeyFingerprint(doorPublic) };
    // The charter every hub made before 2026-11-30: the door, no origin.
    const legacy = validateMissionDescriptor({
      format: MISSION_DESCRIPTOR_FORMAT, purpose: DIRECTORY_PURPOSE, resources: [doorResource(door)],
      acceptance_criteria: ["Only documents signed by the door key named in resources speak for the door."], principalities: [],
    });
    expect(charterOrigin(legacy, HOSTED_ORIGIN)).toBe("unnamed");
    const directory = await createMission(w, legacy);
    const init = await ok(hub.yes("hub", "init", "--project", FAKE_PROJECT, "--adopt-directory", directory.mission_id,
      "--directory-digest", directory.mission_digest));
    expect(init.stdout).toContain(`door fingerprint ${door.fingerprint}`);
    expect(written(hub)).toContain("the charter names no service origin (a directory made before the address became a pin)");
    await enrollThroughHub(hub, hub, door.fingerprint);
    const device = w.desk("device");
    await enrollThroughHub(hub, device, door.fingerprint);
    expect(written(device)).toContain("the charter names no service origin");
    await ok(device.run("fleet", "sync"));
    expect(hub.asked()).toBe(1);
    expect(device.asked()).toBe(1);
    const store = LobbyStore.open(device.home);
    expect(store.fleet.desk()).toMatchObject({ origin: HOSTED_ORIGIN, directory_charter: wireCanonicalJson(legacy) });
    store.close();

    // An existing home asks nothing and needs no terminal for what never needed one.
    const headless = w.desk("device, headless", { of: device, noTerminal: true });
    const renewal = await ok(headless.run("enroll-device"));
    expect(JSON.parse(renewal.stdout)).toMatchObject({ kind: "renew", origin: HOSTED_ORIGIN });
    expect((await json(headless.run("fleet", "status", "--json"))).desk.origin).toBe(HOSTED_ORIGIN);
    expect(headless.asked()).toBe(0);
    expect(new Set(w.hosted.origins)).toEqual(new Set([HOSTED_ORIGIN]));
  });

  test("a hosted-origin fleet made today keeps the hosted origin everywhere", async () => {
    const fleet: Fleet = await bootstrapFleet();
    expect(fleet.world.origin).toBe(HOSTED_ORIGIN);
    expect(deskOf(fleet.device).identity_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(charterOrigin(fleet.world.hosted.missions.get(fleet.directoryId)!.descriptor, HOSTED_ORIGIN)).toBe("named");
    expect(new Set(fleet.world.hosted.origins)).toEqual(new Set([HOSTED_ORIGIN]));
  });
});
