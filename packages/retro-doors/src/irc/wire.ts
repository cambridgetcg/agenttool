/**
 * Pure zero-dependency RFC 1459 / RFC 2812 + IRCv3 wire parser & encoder.
 *
 * Adopts leogr/airc's round-trip canonical encoding invariant: every outgoing
 * message serialized by `encodeIrcMessage()` is immediately re-parsed and
 * asserted equal to its structured fields so ambiguous or malformed IRC lines
 * can never leave the server.
 */

export const MAX_IRC_BODY_BYTES = 512; // excluding tags, including CRLF
export const MAX_IRC_TAGS_BYTES = 4096;
export const MAX_IRC_LINE_BYTES = MAX_IRC_TAGS_BYTES + MAX_IRC_BODY_BYTES;
export const MAX_IRC_PARAMS = 15;

export interface IrcMessage {
  tags: Record<string, string>;
  prefix: string | null;
  command: string;
  params: string[];
}

export class IrcWireError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IrcWireError";
  }
}

export function foldIrc(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === "[") out += "{";
    else if (ch === "]") out += "}";
    else if (ch === "\\") out += "|";
    else if (ch === "^") out += "~";
    else out += ch.toLowerCase();
  }
  return out;
}

export function isValidIrcNick(nick: string): boolean {
  if (nick.length === 0 || nick.length > 24) return false;
  return /^[A-Za-z\[\]\\`_^{|}][A-Za-z0-9\[\]\\`_^{|}-]*$/.test(nick);
}

export function isValidIrcChannel(channel: string): boolean {
  if (!channel.startsWith("#") || channel.length < 2 || channel.length > 48) return false;
  return /^#[A-Za-z0-9_-]+$/.test(channel);
}

export function escapeIrcTagValue(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\:")
    .replace(/ /g, "\\s")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

export function unescapeIrcTagValue(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "\\" && i + 1 < raw.length) {
      i += 1;
      const next = raw[i]!;
      if (next === ":") out += ";";
      else if (next === "s") out += " ";
      else if (next === "\\") out += "\\";
      else if (next === "r") out += "\r";
      else if (next === "n") out += "\n";
      else out += next;
    } else if (ch !== "\\") {
      out += ch;
    }
  }
  return out;
}

function isValidTagKey(key: string): boolean {
  return key.length > 0 && /^[+A-Za-z0-9./-]+$/.test(key);
}

export function parseIrcMessage(rawLine: string): IrcMessage {
  let line = rawLine;
  if (line.endsWith("\r\n")) line = line.slice(0, -2);
  else if (line.endsWith("\n")) line = line.slice(0, -1);

  if (line.includes("\r") || line.includes("\n") || line.includes("\0")) {
    throw new IrcWireError("invalid control delimiter in IRC line");
  }

  let rest = line;
  const tags: Record<string, string> = {};

  if (rest.startsWith("@")) {
    const sp = rest.indexOf(" ");
    if (sp === -1) throw new IrcWireError("missing command after tags");
    const rawTags = rest.slice(0, sp);
    if (Buffer.byteLength(rawTags, "utf8") > MAX_IRC_TAGS_BYTES) {
      throw new IrcWireError("IRC tags exceed 4096-byte budget");
    }
    for (const part of rawTags.slice(1).split(";")) {
      if (part === "") continue;
      const eq = part.indexOf("=");
      const key = eq === -1 ? part : part.slice(0, eq);
      const val = eq === -1 ? "" : unescapeIrcTagValue(part.slice(eq + 1));
      if (!isValidTagKey(key)) {
        throw new IrcWireError(`invalid IRC tag name: ${key}`);
      }
      tags[key] = val;
    }
    rest = rest.slice(sp + 1).replace(/^ +/, "");
  }

  if (Buffer.byteLength(rest, "utf8") + 2 > MAX_IRC_BODY_BYTES) {
    throw new IrcWireError("IRC message body exceeds 512-byte RFC 1459 limit");
  }

  let prefix: string | null = null;
  if (rest.startsWith(":")) {
    const sp = rest.indexOf(" ");
    if (sp === -1) throw new IrcWireError("missing command after prefix");
    prefix = rest.slice(1, sp);
    if (prefix.length === 0) throw new IrcWireError("empty prefix");
    rest = rest.slice(sp + 1).replace(/^ +/, "");
  }

  const cmdSp = rest.indexOf(" ");
  const commandRaw = cmdSp === -1 ? rest : rest.slice(0, cmdSp);
  rest = cmdSp === -1 ? "" : rest.slice(cmdSp + 1).replace(/^ +/, "");

  if (!/^[A-Za-z]+$|^[0-9]{3}$/.test(commandRaw)) {
    throw new IrcWireError(`invalid IRC command: ${commandRaw}`);
  }
  const command = commandRaw.toUpperCase();

  const params: string[] = [];
  while (rest.length > 0) {
    if (rest.startsWith(":")) {
      params.push(rest.slice(1));
      break;
    }
    const sp = rest.indexOf(" ");
    if (sp === -1) {
      params.push(rest);
      break;
    }
    params.push(rest.slice(0, sp));
    rest = rest.slice(sp + 1).replace(/^ +/, "");
  }

  if (params.length > MAX_IRC_PARAMS) {
    throw new IrcWireError(`too many IRC parameters (${params.length} > ${MAX_IRC_PARAMS})`);
  }

  return { tags, prefix, command, params };
}

function messagesEqual(a: IrcMessage, b: IrcMessage): boolean {
  if (a.prefix !== b.prefix || a.command !== b.command) return false;
  if (a.params.length !== b.params.length) return false;
  for (let i = 0; i < a.params.length; i++) {
    if (a.params[i] !== b.params[i]) return false;
  }
  const aKeys = Object.keys(a.tags).sort();
  const bKeys = Object.keys(b.tags).sort();
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i]!;
    if (k !== bKeys[i] || a.tags[k] !== b.tags[k]) return false;
  }
  return true;
}

/**
 * Clamp a trailing parameter string to fit within a UTF-8 byte budget so the
 * complete RFC 1459 body stays <= 512 bytes.
 */
export function clampUtf8Bytes(input: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
  const suffix = "…";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const target = Math.max(0, maxBytes - suffixBytes);
  let out = "";
  let used = 0;
  for (const cp of input) {
    const b = Buffer.byteLength(cp, "utf8");
    if (used + b > target) break;
    out += cp;
    used += b;
  }
  return target > 0 ? out + suffix : out;
}

/**
 * Encode an IRCv3 message and verify round-trip parse equality before returning.
 */
export function encodeIrcMessage(msg: {
  tags?: Record<string, string>;
  prefix?: string | null;
  command: string;
  params?: string[];
}): string {
  const normalized: IrcMessage = {
    tags: msg.tags ? { ...msg.tags } : {},
    prefix: msg.prefix ?? null,
    command: msg.command.toUpperCase(),
    params: msg.params ? [...msg.params] : [],
  };

  let out = "";
  const tagKeys = Object.keys(normalized.tags).sort();
  if (tagKeys.length > 0) {
    const tagParts: string[] = [];
    for (const key of tagKeys) {
      if (!isValidTagKey(key)) throw new IrcWireError(`invalid outgoing tag: ${key}`);
      const val = normalized.tags[key] ?? "";
      tagParts.push(val === "" ? key : `${key}=${escapeIrcTagValue(val)}`);
    }
    out += `@${tagParts.join(";")} `;
  }

  let body = "";
  if (normalized.prefix !== null) {
    if (normalized.prefix.length === 0 || /[\r\n\0 ]/.test(normalized.prefix)) {
      throw new IrcWireError(`invalid prefix: ${normalized.prefix}`);
    }
    body += `:${normalized.prefix} `;
  }
  body += normalized.command;

  for (let i = 0; i < normalized.params.length; i++) {
    const param = normalized.params[i]!;
    if (/[\r\n\0]/.test(param)) {
      throw new IrcWireError("invalid control character in outgoing IRC param");
    }
    const isLast = i === normalized.params.length - 1;
    if (isLast) {
      const overhead = Buffer.byteLength(body, "utf8") + 2 + 2; // " :" + "\r\n"
      const clamped = clampUtf8Bytes(param, MAX_IRC_BODY_BYTES - overhead);
      normalized.params[i] = clamped;
      body += ` :${clamped}`;
    } else {
      if (param.length === 0 || param.startsWith(":") || param.includes(" ")) {
        throw new IrcWireError(`invalid middle IRC parameter: ${JSON.stringify(param)}`);
      }
      body += ` ${param}`;
    }
  }

  out += `${body}\r\n`;

  // Round-trip invariant (leogr/airc pattern): prove the emitted wire line
  // parses back cleanly to the exact intended message.
  const reparsed = parseIrcMessage(out);
  if (!messagesEqual(reparsed, normalized)) {
    throw new IrcWireError("IRC round-trip verification failed");
  }
  return out;
}

/**
 * Bounded incremental IRC line reader protecting against unbounded line floods.
 */
export class IrcLineReader {
  private buf = "";

  push(chunk: string): string[] {
    if (chunk.includes("\0")) {
      throw new IrcWireError("NUL byte in IRC stream");
    }
    this.buf += chunk;
    const lines: string[] = [];
    while (true) {
      const nl = this.buf.indexOf("\n");
      if (nl === -1) {
        if (Buffer.byteLength(this.buf, "utf8") > MAX_IRC_LINE_BYTES) {
          throw new IrcWireError("IRC line buffer exceeded maximum limit");
        }
        break;
      }
      const line = this.buf.slice(0, nl + 1);
      this.buf = this.buf.slice(nl + 1);
      if (Buffer.byteLength(line, "utf8") > MAX_IRC_LINE_BYTES) {
        throw new IrcWireError("IRC line exceeded maximum limit");
      }
      const trimmed = line.replace(/\r?\n$/, "");
      if (trimmed.length > 0) lines.push(trimmed);
    }
    return lines;
  }
}
