/**
 * Shared boundary constants, control-character sanitization, and safe
 * identifier normalization across all retro-protocol doors.
 */

export const AUTHORITY_BOUNDARY = Object.freeze({
  authority: "none",
  settlement: "none",
  automatic_action: "never",
  read_only: true,
} as const);

export const READ_ONLY_WALL_NOTICE =
  "read-only projection (authority=none, automatic_action=never)";

/**
 * Strip C0/C1/DEL control characters (including CR, LF, TAB, ESC) and clamp
 * length so untrusted database text can never forge terminal escapes, IRC
 * lines, or Gopher tab-delimited selector fields.
 */
export function sanitizeLine(input: string | null | undefined, maxLen = 400): string {
  if (!input) return "";
  const cleaned = input
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

/**
 * Normalize an arbitrary identifier into a single safe virtual filename segment.
 */
export function safeSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, "_");
  if (cleaned === "" || cleaned === "." || cleaned === "..") {
    return "_invalid";
  }
  return cleaned;
}

/**
 * Normalize an identifier into a safe RFC 1459 channel slug (alnum + '-' + '_').
 */
export function safeChannelSlug(raw: string, maxLen = 38): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  const slug = cleaned || "unnamed";
  return slug.slice(0, maxLen);
}

/**
 * Normalize an actor string into a valid RFC 1459 nickname (<= 24 ASCII bytes).
 */
export function safeIrcNick(raw: string): string {
  let cleaned = raw.replace(/[^A-Za-z0-9_-]/g, "_");
  if (!cleaned || !/^[A-Za-z_]/.test(cleaned)) {
    cleaned = `a_${cleaned}`;
  }
  return cleaned.slice(0, 24);
}

export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

export function parseJsonSafe(raw: string, fallback: unknown): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}
