/**
 * Deterministic canonical JSON encoding, SHA-256 addressing, and safe-text guards.
 *
 * Mirrors Whitehack's exact-byte and control/bidirectional-character discipline so
 * signatures, digests, and projected math-evidence payloads never have two byte
 * identities or hidden terminal/bidi spoofing sequences.
 */
import { createHash } from "node:crypto";

export const SHA256_PREFIXED_RE = /^sha256:[0-9a-f]{64}$/u;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
export const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/u;

// Rejects C0/C1 control chars (except when explicitly allowed) and Unicode bidi overrides.
const UNSAFE_TEXT_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

export class ValidationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ValidationError";
  }
}

export function hasUnpairedSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function assertSafeText(
  value: unknown,
  label: string,
  opts: { minLength?: number; maxBytes?: number; allowEmpty?: boolean } = {},
): string {
  if (typeof value !== "string") {
    throw new ValidationError("invalid_text", `${label} must be a string`);
  }
  const minLength = opts.allowEmpty ? 0 : (opts.minLength ?? 1);
  if (value.length < minLength) {
    throw new ValidationError("invalid_text", `${label} must be at least ${minLength} character(s)`);
  }
  const maxBytes = opts.maxBytes ?? 2048;
  const byteLen = Buffer.byteLength(value, "utf8");
  if (byteLen > maxBytes) {
    throw new ValidationError("text_too_long", `${label} exceeds ${maxBytes} UTF-8 bytes`);
  }
  if (hasUnpairedSurrogate(value) || UNSAFE_TEXT_RE.test(value)) {
    throw new ValidationError("unsafe_text", `${label} contains disallowed control, bidi, or surrogate characters`);
  }
  return value;
}

export function assertSha256Prefixed(value: unknown, label: string): string {
  if (typeof value !== "string" || !SHA256_PREFIXED_RE.test(value)) {
    throw new ValidationError("invalid_digest", `${label} must match sha256:<64 lowercase hex>`);
  }
  return value;
}

export function assertIsoUtc(value: unknown, label: string): string {
  if (typeof value !== "string" || !ISO_UTC_RE.test(value)) {
    throw new ValidationError("invalid_timestamp", `${label} must be an ISO-8601 UTC timestamp ending in Z`);
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    throw new ValidationError("invalid_timestamp", `${label} is not a valid calendar timestamp`);
  }
  return value;
}

export function assertPlainObject(
  value: unknown,
  label: string,
  allowedKeys?: readonly string[],
): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError("invalid_object", `${label} must be a plain object`);
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new ValidationError("invalid_object", `${label} must be a plain object`);
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (keys.some((k) => typeof k !== "string")) {
    throw new ValidationError("invalid_object", `${label} must not contain symbol properties`);
  }
  const strKeys = keys as string[];
  for (const k of strKeys) {
    const d = descriptors[k];
    if (!d?.enumerable || !("value" in d)) {
      throw new ValidationError("accessor_disallowed", `${label}.${k} must be an enumerable data property`);
    }
  }
  if (allowedKeys) {
    const allowed = new Set(allowedKeys);
    for (const k of strKeys) {
      if (!allowed.has(k)) {
        throw new ValidationError("unknown_field", `${label} contains disallowed field "${k}"`);
      }
    }
  }
  return value as Record<string, unknown>;
}

export function assertPositiveInt(value: unknown, label: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new ValidationError("invalid_integer", `${label} must be an integer in 1..${max}`);
  }
  return value;
}

export function assertNonNegativeInt(value: unknown, label: string, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    throw new ValidationError("invalid_integer", `${label} must be an integer in 0..${max}`);
  }
  return value;
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ValidationError("non_finite_number", "Canonical JSON forbids NaN and Infinity");
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      out[k] = canonicalizeValue(v);
    }
    return out;
  }
  throw new ValidationError("unsupported_json_type", `Cannot canonicalize type ${typeof value}`);
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function sha256Prefixed(input: string | Uint8Array): string {
  return `sha256:${sha256Hex(input)}`;
}

export function canonicalDigest(value: unknown): string {
  return sha256Prefixed(Buffer.from(canonicalJson(value), "utf8"));
}
