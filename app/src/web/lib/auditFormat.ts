// Display helpers for audit-log and session rows: IP masking and User-Agent
// parsing.
//
// IPs are already redacted server-side, and `maskIp` applies the same
// idempotent rule on the client so every IP renders consistently everywhere.

import { redactIp } from "../../shared/ip";

/** Mask an IP for display: IPv4 keeps the first two octets, IPv6 the first
 *  two groups. Returns "—" for empty input. */
export function maskIp(ip: string | null | undefined): string {
  return redactIp(ip) ?? "—";
}

/** Parse a coarse client label out of a User-Agent string. */
export function parseClient(ua: string | null | undefined): string {
  if (!ua) return "—";
  const s = ua.toLowerCase();
  if (s.includes("prism")) return "Prism";
  if (s.startsWith("curl/")) return "curl";
  if (s.startsWith("wget/")) return "wget";
  if (s.includes("python-requests")) return "python-requests";
  if (s.includes("okhttp")) return "OkHttp";
  if (s.includes("postman")) return "Postman";
  if (s.includes("edg/") || s.includes("edge")) return "Edge";
  if (s.includes("opr/") || s.includes("opera")) return "Opera";
  if (s.includes("firefox")) return "Firefox";
  if (s.includes("chrome") && !s.includes("chromium")) return "Chrome";
  if (s.includes("chromium")) return "Chromium";
  if (s.includes("safari")) return "Safari";
  if (s.includes("bot") || s.includes("crawler") || s.includes("spider"))
    return "Bot";
  return "Other";
}
