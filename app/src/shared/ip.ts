// Consistent IP redaction shared between the worker and the web UI.
//
// IPv4 keeps the first two octets (`203.0.*`); IPv6 keeps the first two
// canonical groups (`2001:db8:*`); IPv4-mapped IPv6 keeps `::ffff:a.b.*`.
// Raw IPs are only used transiently at request time for rate limiting,
// notification rule matching, and edge geolocation; every persisted record,
// API response, export, webhook, notification, D1 console view, and UI surface
// uses only the redacted form.

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::\d+)?$/;
const IPV4_MAPPED_RE =
  /^(?:(?:0{1,4}:){1,5}:?|::)ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i;
const IPV4_MAPPED_REDACTED_RE =
  /^(?:(?:0{1,4}:){1,5}:?|::)ffff:(\d{1,3})\.(\d{1,3})\.\*$/i;
const IPV4_MAPPED_FILTER_RE = /^(?:(?:0{1,4}:){1,5}:?|::)ffff:([^:]*\.[^:]*)$/i;
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/i;

const IP_METADATA_KEYS = new Set(["ip", "ip_address", "operator_ip"]);

const MALFORMED_JSON_IP_FIELD_RE =
  /("(?:ip|ip_address|operator_ip)"\s*:\s*")([^"\\,}\r\n]+)/gi;
const BARE_IPV4_RE = /\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g;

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

function canonicalHexGroup(group: string): string {
  if (!HEX_GROUP_RE.test(group)) return group.toLowerCase();
  const stripped = group.toLowerCase().replace(/^0+/, "");
  return stripped || "0";
}

function ipv6FirstTwoGroups(addr: string): [string, string] {
  const doubleColon = addr.indexOf("::");
  if (doubleColon === 0) return ["0", "0"];
  const left = (doubleColon === -1 ? addr : addr.slice(0, doubleColon)).split(
    ":",
  );
  if (left.length === 1) return [canonicalHexGroup(left[0]), "0"];
  return [canonicalHexGroup(left[0]), canonicalHexGroup(left[1])];
}

function redactSingleIp(raw: string): string {
  const s = stripBracketsAndZone(raw);
  if (!s) return "";

  // IPv4-mapped IPv6 (e.g. `::ffff:203.0.113.7` or `0:0:0:0:0:ffff:203.0.113.7`).
  const mapped = s.match(IPV4_MAPPED_RE);
  if (mapped) return `::ffff:${mapped[1]}.${mapped[2]}.*`;
  const mappedRedacted = s.match(IPV4_MAPPED_REDACTED_RE);
  if (mappedRedacted)
    return `::ffff:${mappedRedacted[1]}.${mappedRedacted[2]}.*`;

  // Plain IPv4 (with optional `:port`).
  const v4 = s.match(IPV4_RE);
  if (v4) return `${v4[1]}.${v4[2]}.*`;

  // Any other IPv6 address (including non-mapped embedded-IPv4 tails like
  // NAT64 `64:ff9b::203.0.113.7` or `2001:db8:1:2:3:4:203.0.113.7`).
  if (s.includes(":")) {
    const [g1, g2] = ipv6FirstTwoGroups(s);
    return `${g1}:${g2}:*`;
  }

  return s;
}

/**
 * Redact an IP address (or comma-separated `X-Forwarded-For` list) to its
 * canonical non-identifying prefix: IPv4 keeps the first two octets (`203.0.*`),
 * IPv6 keeps the first two canonical groups (`2001:db8:*`), and IPv4-mapped IPv6
 * keeps `::ffff:203.0.*`. Idempotent on already-redacted values. Returns `null`
 * for empty/nullish input.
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

  // IPv4-mapped IPv6 with dotted IPv4 tail; pure hex forms like
  // `::ffff:cb00:7107` fall through to the standard two-group IPv6 clamp.
  const mapped = s.match(IPV4_MAPPED_FILTER_RE);
  if (mapped) {
    const v4Parts = mapped[1].split(".");
    if (v4Parts.length > 2) return `::ffff:${v4Parts[0]}.${v4Parts[1]}.`;
    return `::ffff:${mapped[1]}`;
  }

  if (s.includes(":")) {
    const hasTrailingColon = s.endsWith(":");
    const doubleColon = s.indexOf("::");
    if (doubleColon !== -1 || s.split(":").length > 2) {
      const [g1, g2] = ipv6FirstTwoGroups(s);
      return `${g1}:${g2}:`;
    }
    const groups = s.split(":");
    if (groups.length === 2 && !hasTrailingColon) {
      return `${canonicalHexGroup(groups[0])}:${HEX_GROUP_RE.test(groups[1]) ? canonicalHexGroup(groups[1]) : groups[1]}`;
    }
    if (groups.length === 2 && hasTrailingColon) {
      return `${canonicalHexGroup(groups[0])}:`;
    }
    return s;
  }

  if (s.includes(".")) {
    const octets = s.split(".");
    if (octets.length > 2) return `${octets[0]}.${octets[1]}.`;
  }

  return s;
}

const IPV4_QUERY_RE = /^\d{1,3}(?:\.\d{1,3}){0,3}\.?(?::\d*)?$/;

function isIpShapedQuery(query: string): boolean {
  let s = stripBracketsAndZone(query);
  if (!s) return false;
  s = s.replace(/\*+$/, "");
  if (!s) return false;

  if (IPV4_MAPPED_FILTER_RE.test(s)) {
    const tail = s.match(IPV4_MAPPED_FILTER_RE)![1];
    return tail.split(".").every((p) => p === "" || /^\d{1,3}$/.test(p));
  }

  if (s.includes(":")) {
    // Allow optional trailing IPv4 tail on full IPv6 addresses
    const lastColon = s.lastIndexOf(":");
    const tail = s.slice(lastColon + 1);
    const head = tail.includes(".") ? s.slice(0, lastColon + 1) : s;
    if (tail.includes(".") && !IPV4_QUERY_RE.test(tail)) return false;
    const parts = head.split(":");
    // Must have at least 2 parts and every non-empty part must be 1-4 hex digits
    if (parts.length < 2) return false;
    return parts.every((p) => p === "" || HEX_GROUP_RE.test(p));
  }

  if (s.includes(".")) {
    const parts = s.split(".");
    if (parts.length < 2 || parts.length > 4) return false;
    const lastIdx = parts.length - 1;
    return parts.every((p, idx) => {
      if (idx === lastIdx && p === "") return true;
      if (!/^\d{1,3}$/.test(p)) return false;
      return Number(p) <= 255;
    });
  }

  return false;
}

/**
 * Return the clamped IP prefix when `query` is genuinely IP-shaped (IPv4,
 * IPv6, or IPv4-mapped IPv6 address/prefix), or `null` for normal free-text
 * queries such as domains, emails, URLs, or dot-separated action names.
 */
export function ipQueryPrefix(query: string): string | null {
  if (!isIpShapedQuery(query)) return null;
  const prefix = ipFilterPrefix(query);
  return prefix || null;
}

function hasIpMetadataKey(raw: string): boolean {
  return (
    raw.includes('"ip"') ||
    raw.includes('"ip_address"') ||
    raw.includes('"operator_ip"')
  );
}

function redactIpsInText(raw: string): string {
  return raw
    .replace(
      MALFORMED_JSON_IP_FIELD_RE,
      (_m, pre: string, val: string) => `${pre}${redactIp(val) ?? ""}`,
    )
    .replace(BARE_IPV4_RE, "$1.$2.*");
}

/** Recursively redact string values under IP keys in a metadata object. */
export function redactMetadataIps<T>(value: T): T {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("{") || trimmed.startsWith("[")) &&
      hasIpMetadataKey(trimmed)
    ) {
      return redactMetadataJson(value) as T;
    }
    return value;
  }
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

/**
 * Redact IP fields inside a JSON-serialized metadata blob. Falls back to
 * text-level IP redaction when the stored JSON is malformed so raw IPs are
 * never returned.
 */
export function redactMetadataJson(raw: string): string {
  if (!hasIpMetadataKey(raw)) return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    const redacted = redactMetadataIps(parsed);
    return redacted === parsed ? raw : JSON.stringify(redacted);
  } catch {
    return redactIpsInText(raw);
  }
}
