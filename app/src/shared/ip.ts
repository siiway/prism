// Consistent IP redaction shared between the worker and the web UI.
//
// IPv4 keeps the first two octets (`203.0.*`); IPv6 keeps the first two
// groups (`2001:db8:*`). Raw IPs are only used transiently at request time for
// rate limiting, notification rule matching, and edge geolocation; every
// persisted record, API response, export, webhook, notification, D1 console
// view, and UI surface uses only the redacted form.

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::\d+)?$/;
const IPV4_MAPPED_RE =
  /^((?:0{1,4}:){0,5}:?ffff:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i;

const IP_METADATA_KEYS = new Set(["ip", "ip_address", "operator_ip"]);

function stripBracketsAndZone(raw: string): string {
  let s = raw.trim();
  if (!s) return "";

  // Bracketed IPv6, with or without `:port` (e.g. `[2001:db8::1]:443`).
  const bracketed = s.match(/^\[([^\]]+)\](?::\d*)?$/);
  if (bracketed) s = bracketed[1];

  // Strip IPv6 zone ID (e.g. `%eth0`, `%eth0.10`) before any `.` or `:` checks.
  // Every valid IPv6 address contains at least two colons, so requiring two
  // colons avoids misinterpreting a literal `%` in a short prefix search.
  if (s.indexOf(":") !== s.lastIndexOf(":")) {
    const pct = s.indexOf("%");
    if (pct !== -1) s = s.slice(0, pct);
  }

  return s;
}

function redactSingleIp(raw: string): string {
  const s = stripBracketsAndZone(raw);
  if (!s) return "";

  // IPv4-mapped IPv6 (e.g. `::ffff:203.0.113.7` -> `::ffff:203.0.*`).
  const mapped = s.match(IPV4_MAPPED_RE);
  if (mapped) return `${mapped[1]}${mapped[2]}.${mapped[3]}.*`;

  // Plain IPv4 (with optional `:port`).
  const v4 = s.match(IPV4_RE);
  if (v4) return `${v4[1]}.${v4[2]}.*`;

  // IPv6 (contains `:` and no `.`).
  if (s.includes(":") && !s.includes(".")) {
    const groups = s.split(":");
    const head = groups.slice(0, 2).join(":");
    return `${head}:*`;
  }

  // Fallback for other dotted four-part addresses (e.g. NAT64 `64:ff9b::203.0.113.7`).
  if (s.includes(".")) {
    const octets = s.split(".");
    if (octets.length === 4) return `${octets[0]}.${octets[1]}.*`;
  }

  return s;
}

/**
 * Redact an IP address (or comma-separated `X-Forwarded-For` list) to its
 * non-identifying prefix: IPv4 keeps the first two octets (`203.0.*`), IPv6
 * keeps the first two groups (`2001:db8:*`). Idempotent on already-redacted
 * values. Returns `null` for empty/nullish input.
 */
export function redactIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  const trimmed = ip.trim();
  if (!trimmed) return null;
  if (trimmed.includes(",")) {
    const parts = trimmed
      .split(",")
      .map((part) => redactSingleIp(part))
      .filter(Boolean);
    return parts.length ? parts.join(", ") : null;
  }
  return redactSingleIp(trimmed) || null;
}

/**
 * Clamp an IP prefix search query to the visible unredacted prefix so callers
 * can filter by a redacted IP (e.g. `203.0.*` or `2001:db8:*`) without using
 * the filter as an oracle to probe hidden octets or groups.
 */
export function ipFilterPrefix(query: string): string {
  let s = stripBracketsAndZone(query);
  if (!s) return "";

  s = s.replace(/\*+$/, "");
  if (!s) return "";

  // Only treat `::ffff:...` as IPv4-mapped when the tail is dotted IPv4; pure
  // hex IPv6 forms like `::ffff:cb00:7107` fall through to the IPv6 clamp.
  const mapped = s.match(/^((?:0{1,4}:){0,5}:?ffff:)([^:]*\.[^:]*)$/i);
  if (mapped) {
    const v4Parts = mapped[2].split(".");
    if (v4Parts.length > 2) return `${mapped[1]}${v4Parts[0]}.${v4Parts[1]}.`;
    return s;
  }

  if (s.includes(":") && !s.includes(".")) {
    const groups = s.split(":");
    if (groups.length > 2) return `${groups[0]}:${groups[1]}:`;
    return s;
  }

  if (s.includes(".")) {
    const octets = s.split(".");
    if (octets.length > 2) return `${octets[0]}.${octets[1]}.`;
  }

  return s;
}

/** Recursively redact string values under IP keys in a metadata object. */
export function redactMetadataIps<T>(value: T): T {
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const redacted = redactMetadataIps(item);
      if (redacted !== item) changed = true;
      return redacted;
    });
    return (changed ? next : value) as T;
  }
  if (value !== null && typeof value === "object") {
    let changed = false;
    const obj = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (IP_METADATA_KEYS.has(k) && typeof v === "string") {
        const redacted = redactIp(v) ?? "";
        out[k] = redacted;
        if (redacted !== v) changed = true;
      } else {
        const redacted = redactMetadataIps(v);
        out[k] = redacted;
        if (redacted !== v) changed = true;
      }
    }
    return (changed ? out : value) as T;
  }
  return value;
}

/** Redact IP fields inside a JSON-serialized metadata blob. */
export function redactMetadataJson(raw: string): string {
  if (
    !raw.includes('"ip"') &&
    !raw.includes('"ip_address"') &&
    !raw.includes('"operator_ip"')
  ) {
    return raw;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const redacted = redactMetadataIps(parsed);
    return redacted === parsed ? raw : JSON.stringify(redacted);
  } catch {
    return raw;
  }
}
