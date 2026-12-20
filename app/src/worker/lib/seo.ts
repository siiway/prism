// Shared SEO helpers for worker routes and SSR.

import { getConfigValue } from "./config";
import { readWithFallback } from "./schema";

export interface SitemapEntry {
  loc: string;
  /** Unix timestamp in seconds, if known. */
  lastmod?: number | null;
}

/** True when the deployment has opted out of search indexing via `NOINDEX`. */
export function isNoIndex(env: Pick<Env, "NOINDEX">): boolean {
  const v = env.NOINDEX?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/** True when search indexing is disabled either by the deploy-time `NOINDEX`
 *  env var or the runtime `disable_search_indexing` site setting. */
export async function isEffectiveNoIndex(
  env: Pick<Env, "NOINDEX" | "DB">,
): Promise<boolean> {
  if (isNoIndex(env)) return true;
  return readWithFallback(
    () => getConfigValue(env.DB, "disable_search_indexing"),
    false,
  );
}

/** True when a non-HTML protocol/API path should carry `X-Robots-Tag: noindex`
 *  even on indexable deployments. Keeps public image endpoints crawlable. */
export function shouldNoIndexPath(pathname: string): boolean {
  if (
    pathname.startsWith("/api/proxy/image/") ||
    pathname.startsWith("/api/assets/")
  ) {
    return false;
  }
  return (
    pathname.startsWith("/api/") ||
    pathname.startsWith("/.well-known/") ||
    pathname.startsWith("/saml/")
  );
}

/** Canonical origin without a trailing slash, preferring `APP_URL`. */
export function canonicalOrigin(
  appUrl: string | undefined,
  fallbackUrl?: string,
): string {
  for (const candidate of [appUrl, fallbackUrl]) {
    if (!candidate) continue;
    try {
      const parsed = new URL(candidate);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        return parsed.origin;
      }
    } catch {
      // try next candidate
    }
  }
  return "";
}

/**
 * Generate `robots.txt`.
 *
 * Under `NOINDEX`, disallow everything and omit the sitemap. Otherwise allow
 * public pages (login, register, legal pages, public user/team profiles) and
 * the media endpoints that serve avatars and site icons, while blocking API,
 * protocol, invite, and authenticated app routes.
 */
export function buildRobotsTxt(opts: {
  origin: string;
  noIndex: boolean;
}): string {
  if (opts.noIndex) {
    return "User-agent: *\nDisallow: /\n";
  }

  const lines = [
    "User-agent: *",
    "Allow: /",
    // Public avatars and custom site icons are served through these paths;
    // keep them crawlable for Open Graph, Twitter Card, and image fetchers
    // while disallowing the rest of /api/.
    "Allow: /api/proxy/image/",
    "Allow: /api/assets/",
    "Disallow: /api/",
    "Disallow: /admin",
    "Disallow: /apps",
    "Disallow: /audit-log",
    "Disallow: /auth/",
    "Disallow: /connected-apps",
    "Disallow: /connections",
    "Disallow: /device",
    "Disallow: /domains",
    "Disallow: /init",
    "Disallow: /join/",
    "Disallow: /logged-out",
    "Disallow: /logout",
    "Disallow: /notifications",
    "Disallow: /oauth/",
    "Disallow: /profile",
    "Disallow: /saml/",
    "Disallow: /saml-profiles",
    "Disallow: /security",
    "Disallow: /social-2fa",
    "Disallow: /social-confirm",
    "Disallow: /social-select",
    "Disallow: /teams",
    "Disallow: /tokens",
    "Disallow: /unauthorized",
    "Disallow: /verify-choose",
    "Disallow: /verify-email",
  ];

  if (opts.origin) {
    lines.push("", `Sitemap: ${opts.origin}/sitemap.xml`);
  }

  return `${lines.join("\n")}\n`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function formatLastmod(unixSeconds: number | null | undefined): string | null {
  if (
    typeof unixSeconds !== "number" ||
    !Number.isFinite(unixSeconds) ||
    unixSeconds <= 0
  ) {
    return null;
  }
  const date = new Date(unixSeconds * 1000);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

/** Render a standard sitemaps.org XML document. */
export function buildSitemapXml(entries: readonly SitemapEntry[]): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ];

  for (const entry of entries) {
    lines.push("  <url>");
    lines.push(`    <loc>${escapeXml(entry.loc)}</loc>`);
    const lastmod = formatLastmod(entry.lastmod);
    if (lastmod) {
      lines.push(`    <lastmod>${lastmod}</lastmod>`);
    }
    lines.push("  </url>");
  }

  lines.push("</urlset>");
  return `${lines.join("\n")}\n`;
}

/** Render a standard sitemaps.org sitemap index pointing to paginated files. */
export function buildSitemapIndexXml(locs: readonly string[]): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  ];

  for (const loc of locs) {
    lines.push("  <sitemap>");
    lines.push(`    <loc>${escapeXml(loc)}</loc>`);
    lines.push("  </sitemap>");
  }

  lines.push("</sitemapindex>");
  return `${lines.join("\n")}\n`;
}
