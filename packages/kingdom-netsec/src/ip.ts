/**
 * Pure IPv4 / IPv6 address & CIDR mathematics and hostname scope matching.
 *
 * Security invariants:
 * - Normalizes IPv4-mapped IPv6 addresses (::ffff:a.b.c.d / ::ffff:xxxx:yyyy) to their
 *   canonical IPv4 value when classifying private/loopback/reserved ranges so callers
 *   cannot smuggle loopback or RFC1918 targets through IPv6 literals.
 * - Rejects octal/hex IPv4 shorthand (e.g., 0177.0.0.1, 2130706433) and zone IDs (%en0).
 * - Provides exact mathematical CIDR containment (isIpInCidr, isCidrSubset) for
 *   monotonic offline warrant attenuation.
 */
import { ValidationError } from "./canonical.ts";

export type IpFamily = 4 | 6;

export interface ParsedIp {
  readonly family: IpFamily;
  readonly value: bigint;
  readonly canonical: string;
  readonly mappedFromIpv6?: boolean;
}

export interface ParsedCidr {
  readonly family: IpFamily;
  readonly network: bigint;
  readonly prefix: number;
  readonly canonical: string;
}

export type IpScopeClass =
  | "loopback"
  | "private_rfc1918"
  | "cgnat"
  | "link_local"
  | "ula_ipv6"
  | "multicast"
  | "unspecified"
  | "documentation_or_reserved"
  | "public";

const IPV4_STRICT_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/u;
const IPV4_MAX = (1n << 32n) - 1n;
const IPV6_MAX = (1n << 128n) - 1n;
const IPV4_MAPPED_PREFIX = 0xffffn << 32n;

function parseIpv4Strict(input: string): bigint | null {
  const m = IPV4_STRICT_RE.exec(input);
  if (!m) return null;
  let acc = 0n;
  for (let i = 1; i <= 4; i += 1) {
    const octet = Number(m[i]);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    acc = (acc << 8n) | BigInt(octet);
  }
  return acc;
}

export function formatIpv4(value: bigint): string {
  if (value < 0n || value > IPV4_MAX) {
    throw new ValidationError("invalid_ip", "IPv4 integer out of range");
  }
  return [
    Number((value >> 24n) & 0xffn),
    Number((value >> 16n) & 0xffn),
    Number((value >> 8n) & 0xffn),
    Number(value & 0xffn),
  ].join(".");
}

export function formatIpv6Expanded(value: bigint): string {
  if (value < 0n || value > IPV6_MAX) {
    throw new ValidationError("invalid_ip", "IPv6 integer out of range");
  }
  const groups: string[] = [];
  for (let shift = 112n; shift >= 0n; shift -= 16n) {
    groups.push(Number((value >> shift) & 0xffffn).toString(16));
  }
  // RFC 5952 longest run of >=2 zero groups compression
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < groups.length; i += 1) {
    if (groups[i] === "0") {
      if (curStart === -1) curStart = i;
      curLen += 1;
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen >= 2) {
    const left = groups.slice(0, bestStart).join(":");
    const right = groups.slice(bestStart + bestLen).join(":");
    return `${left}::${right}`;
  }
  return groups.join(":");
}

function parseIpv6Strict(input: string): bigint | null {
  if (!input.includes(":") || input.includes("%") || input.length > 45) return null;
  const lower = input.toLowerCase();
  const doubleColonParts = lower.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string, allowIpv4Tail: boolean): number[] | null => {
    if (side === "") return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok === "") return null;
      if (allowIpv4Tail && i === tokens.length - 1 && tok.includes(".")) {
        const v4 = parseIpv4Strict(tok);
        if (v4 === null) return null;
        out.push(Number((v4 >> 16n) & 0xffffn), Number(v4 & 0xffffn));
      } else {
        if (!/^[0-9a-f]{1,4}$/u.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  let groups: number[];
  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0]!, false);
    const right = parseSide(doubleColonParts[1]!, true);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const all = parseSide(lower, true);
    if (!all || all.length !== 8) return null;
    groups = all;
  }

  let acc = 0n;
  for (const g of groups) {
    acc = (acc << 16n) | BigInt(g);
  }
  return acc;
}

/**
 * Parses an IPv4 or IPv6 literal strictly.
 * IPv4-mapped IPv6 addresses (::ffff:0:0/96) are normalized to IPv4 with
 * `mappedFromIpv6: true` unless `preserveMappedIpv6: true` is passed.
 */
export function parseIp(input: string, opts: { preserveMappedIpv6?: boolean } = {}): ParsedIp {
  const trimmed = input.trim();
  const v4 = parseIpv4Strict(trimmed);
  if (v4 !== null) {
    return { family: 4, value: v4, canonical: formatIpv4(v4) };
  }
  const v6 = parseIpv6Strict(trimmed);
  if (v6 !== null) {
    if (!opts.preserveMappedIpv6 && (v6 >> 32n) === 0xffffn) {
      const innerV4 = v6 & IPV4_MAX;
      return {
        family: 4,
        value: innerV4,
        canonical: formatIpv4(innerV4),
        mappedFromIpv6: true,
      };
    }
    return { family: 6, value: v6, canonical: formatIpv6Expanded(v6) };
  }
  throw new ValidationError("invalid_ip", `Invalid IP literal: ${input}`);
}

function maskForPrefix(family: IpFamily, prefix: number): bigint {
  const bits = family === 4 ? 32n : 128n;
  const max = family === 4 ? IPV4_MAX : IPV6_MAX;
  if (prefix === 0) return 0n;
  return (max << (bits - BigInt(prefix))) & max;
}

export function parseCidr(input: string): ParsedCidr {
  const trimmed = input.trim();
  const parts = trimmed.split("/");
  if (parts.length !== 2) {
    throw new ValidationError("invalid_cidr", `CIDR must have exactly one "/": ${input}`);
  }
  const [addrPart, prefixPart] = parts;
  if (!addrPart || !prefixPart || !/^(0|[1-9]\d{0,2})$/u.test(prefixPart)) {
    throw new ValidationError("invalid_cidr", `Invalid CIDR prefix: ${input}`);
  }
  const parsed = parseIp(addrPart, { preserveMappedIpv6: true });
  const prefix = Number(prefixPart);
  const maxPrefix = parsed.family === 4 ? 32 : 128;
  if (prefix < 0 || prefix > maxPrefix) {
    throw new ValidationError("invalid_cidr", `CIDR prefix /${prefix} out of range 0..${maxPrefix}`);
  }

  // Reject ::ffff:0:0/96+ IPv6 CIDRs unless normalized explicitly; force explicit IPv4 CIDR
  // to avoid split-brain IPv4 vs mapped-IPv6 allowlists.
  if (parsed.family === 6 && prefix >= 96 && (parsed.value >> 32n) === 0xffffn) {
    const innerNet = (parsed.value & IPV4_MAX) & maskForPrefix(4, prefix - 96);
    const v4Prefix = prefix - 96;
    return {
      family: 4,
      network: innerNet,
      prefix: v4Prefix,
      canonical: `${formatIpv4(innerNet)}/${v4Prefix}`,
    };
  }

  const mask = maskForPrefix(parsed.family, prefix);
  const network = parsed.value & mask;
  const canonicalAddr = parsed.family === 4 ? formatIpv4(network) : formatIpv6Expanded(network);
  return {
    family: parsed.family,
    network,
    prefix,
    canonical: `${canonicalAddr}/${prefix}`,
  };
}

export function isIpInCidr(ip: ParsedIp, cidr: ParsedCidr): boolean {
  if (ip.family !== cidr.family) return false;
  const mask = maskForPrefix(cidr.family, cidr.prefix);
  return (ip.value & mask) === cidr.network;
}

/**
 * True iff every address in `child` is also contained in `parent`.
 * Used to enforce monotonic attenuation on `allowedCidrs`.
 */
export function isCidrSubset(child: ParsedCidr, parent: ParsedCidr): boolean {
  if (child.family !== parent.family) return false;
  if (child.prefix < parent.prefix) return false;
  const parentMask = maskForPrefix(parent.family, parent.prefix);
  return (child.network & parentMask) === parent.network;
}

const IPV4_CLASS_RULES: ReadonlyArray<readonly [ParsedCidr, IpScopeClass]> = [
  [parseCidr("0.0.0.0/8"), "unspecified"],
  [parseCidr("10.0.0.0/8"), "private_rfc1918"],
  [parseCidr("100.64.0.0/10"), "cgnat"],
  [parseCidr("127.0.0.0/8"), "loopback"],
  [parseCidr("169.254.0.0/16"), "link_local"],
  [parseCidr("172.16.0.0/12"), "private_rfc1918"],
  [parseCidr("192.0.0.0/24"), "documentation_or_reserved"],
  [parseCidr("192.0.2.0/24"), "documentation_or_reserved"],
  [parseCidr("192.168.0.0/16"), "private_rfc1918"],
  [parseCidr("198.18.0.0/15"), "documentation_or_reserved"],
  [parseCidr("198.51.100.0/24"), "documentation_or_reserved"],
  [parseCidr("203.0.113.0/24"), "documentation_or_reserved"],
  [parseCidr("224.0.0.0/4"), "multicast"],
  [parseCidr("240.0.0.0/4"), "documentation_or_reserved"],
];

const IPV6_CLASS_RULES: ReadonlyArray<readonly [ParsedCidr, IpScopeClass]> = [
  [parseCidr("::/128"), "unspecified"],
  [parseCidr("::1/128"), "loopback"],
  [parseCidr("fc00::/7"), "ula_ipv6"],
  [parseCidr("fe80::/10"), "link_local"],
  [parseCidr("ff00::/8"), "multicast"],
  [parseCidr("2001:db8::/32"), "documentation_or_reserved"],
  [parseCidr("64:ff9b::/96"), "documentation_or_reserved"],
  [parseCidr("100::/64"), "documentation_or_reserved"],
];

export function classifyIp(ipOrString: string | ParsedIp): IpScopeClass {
  const ip = typeof ipOrString === "string" ? parseIp(ipOrString) : ipOrString;
  const rules = ip.family === 4 ? IPV4_CLASS_RULES : IPV6_CLASS_RULES;
  for (const [cidr, cls] of rules) {
    if (isIpInCidr(ip, cidr)) return cls;
  }
  return "public";
}

export function isNonPublicIp(ipOrString: string | ParsedIp): boolean {
  return classifyIp(ipOrString) !== "public";
}

/**
 * Checks whether a CIDR covers ANY non-public address space (for example 0.0.0.0/0,
 * 192.168.50.0/24, 127.0.0.0/8, fc00::/7, ::/0).
 */
export function cidrTouchesNonPublic(cidr: ParsedCidr): boolean {
  if (cidr.prefix === 0) return true;
  const rules = cidr.family === 4 ? IPV4_CLASS_RULES : IPV6_CLASS_RULES;
  for (const [reserved] of rules) {
    if (isCidrSubset(cidr, reserved) || isCidrSubset(reserved, cidr)) {
      return true;
    }
  }
  // Check IPv4-mapped IPv6 overlap (::ffff:0:0/96)
  if (cidr.family === 6) {
    const mappedRange: ParsedCidr = {
      family: 6,
      network: IPV4_MAPPED_PREFIX,
      prefix: 96,
      canonical: "::ffff:0:0/96",
    };
    if (isCidrSubset(cidr, mappedRange) || isCidrSubset(mappedRange, cidr)) {
      return true;
    }
  }
  return false;
}

const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

/**
 * Normalizes a DNS hostname or bounded suffix pattern (`*.example.com` or `example.com`).
 * Bare `*` or single-label wildcards (`*.com`) are rejected fail-closed.
 */
export function normalizeHostPattern(raw: string): string {
  const s = raw.trim().toLowerCase().replace(/\.$/u, "");
  if (s.length === 0 || s.length > 253) {
    throw new ValidationError("invalid_host", `Invalid host pattern: ${raw}`);
  }
  if (s === "localhost") return "localhost";
  const isWildcard = s.startsWith("*.");
  const base = isWildcard ? s.slice(2) : s;
  const labels = base.split(".");
  if (labels.length < 2) {
    throw new ValidationError("invalid_host", `Host pattern must have at least two DNS labels (or localhost): ${raw}`);
  }
  for (const label of labels) {
    if (!HOST_LABEL_RE.test(label)) {
      throw new ValidationError("invalid_host", `Invalid DNS label "${label}" in host pattern: ${raw}`);
    }
  }
  return isWildcard ? `*.${base}` : base;
}

export function normalizeConcreteHost(raw: string): string {
  const pattern = normalizeHostPattern(raw);
  if (pattern.startsWith("*.")) {
    throw new ValidationError("invalid_host", `Concrete host must not contain wildcard: ${raw}`);
  }
  return pattern;
}

export function hostMatchesPattern(concreteHost: string, pattern: string): boolean {
  const host = normalizeConcreteHost(concreteHost);
  const pat = normalizeHostPattern(pattern);
  if (!pat.startsWith("*.")) {
    return host === pat;
  }
  const suffix = pat.slice(1); // ".example.com"
  return host.endsWith(suffix) && host.length > suffix.length;
}

/**
 * True iff every concrete hostname matched by `childPattern` is also matched by `parentPattern`.
 */
export function isHostPatternSubset(childPattern: string, parentPattern: string): boolean {
  const child = normalizeHostPattern(childPattern);
  const parent = normalizeHostPattern(parentPattern);
  if (child === parent) return true;
  if (!parent.startsWith("*.")) return false;
  const parentSuffix = parent.slice(1); // ".example.com"
  if (child.startsWith("*.")) {
    const childBase = child.slice(2);
    return childBase.endsWith(parentSuffix);
  }
  return child.endsWith(parentSuffix) && child.length > parentSuffix.length;
}
