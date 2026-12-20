// Public SEO endpoints: /robots.txt, /sitemap.xml (plus paginated
// /sitemap-<n>.xml when over 50,000 URLs), and /favicon.ico.

import { Hono } from "hono";
import { getConfig, getConfigValue } from "../lib/config";
import { proxyImageUrl } from "../lib/proxyImage";
import { readWithFallback } from "../lib/schema";
import {
  buildRobotsTxt,
  buildSitemapIndexXml,
  buildSitemapXml,
  canonicalOrigin,
  isEffectiveNoIndex,
  isNoIndex,
  type SitemapEntry,
} from "../lib/seo";
import type { SiteConfig, Variables } from "../types";

// Standard sitemaps.org single-file cap.
const DEFAULT_MAX_SITEMAP_URLS = 50_000;

interface SitemapContext {
  origin: string;
  config: SiteConfig;
  baseEntries: SitemapEntry[];
  userCount: number;
  teamCount: number;
  total: number;
}

async function loadSitemapContext(
  db: D1Database,
  origin: string,
): Promise<SitemapContext> {
  const config = await getConfig(db);
  const baseEntries: SitemapEntry[] = [];

  if (!config.initialized || !origin || config.disable_search_indexing) {
    return {
      origin,
      config,
      baseEntries,
      userCount: 0,
      teamCount: 0,
      total: 0,
    };
  }

  baseEntries.push({ loc: `${origin}/login` });
  if (config.allow_registration && !config.invite_only) {
    baseEntries.push({ loc: `${origin}/register` });
  }

  const legalDocs = await readWithFallback(async () => {
    const { results } = await db
      .prepare(
        "SELECT slug, content, updated_at FROM legal_documents WHERE content != '' ORDER BY slug ASC",
      )
      .all<{ slug: string; content: string; updated_at: number }>();
    return results;
  }, []);
  for (const doc of legalDocs) {
    if (
      (doc.slug === "privacy" || doc.slug === "terms") &&
      doc.content.trim().length > 0
    ) {
      baseEntries.push({
        loc: `${origin}/${doc.slug}`,
        lastmod: doc.updated_at,
      });
    }
  }

  if (!config.enable_public_profiles) {
    return {
      origin,
      config,
      baseEntries,
      userCount: 0,
      teamCount: 0,
      total: baseEntries.length,
    };
  }

  const [userCountRow, teamCountRow] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) AS n
           FROM users
          WHERE is_active = 1 AND kind = 'user' AND profile_is_public = 1`,
      )
      .first<{ n: number }>(),
    db
      .prepare(
        `SELECT COUNT(*) AS n
           FROM teams
          WHERE profile_is_public = 1 AND dissolving_at IS NULL`,
      )
      .first<{ n: number }>(),
  ]);

  const userCount = userCountRow?.n ?? 0;
  const teamCount = teamCountRow?.n ?? 0;

  return {
    origin,
    config,
    baseEntries,
    userCount,
    teamCount,
    total: baseEntries.length + userCount + teamCount,
  };
}

/** Load the `[offset, offset + limit)` slice across `[baseEntries, users, teams]`. */
async function loadSitemapSlice(
  db: D1Database,
  ctx: SitemapContext,
  offset: number,
  limit: number,
): Promise<SitemapEntry[]> {
  const entries: SitemapEntry[] = [];
  const end = offset + limit;
  const baseCount = ctx.baseEntries.length;

  // 1. Static + legal entries [0, baseCount)
  if (offset < baseCount) {
    entries.push(...ctx.baseEntries.slice(offset, Math.min(end, baseCount)));
  }

  if (!ctx.config.enable_public_profiles) return entries;

  // 2. Public user profiles [baseCount, baseCount + userCount)
  const userEnd = baseCount + ctx.userCount;
  const userSliceStart = Math.max(offset, baseCount);
  const userSliceEnd = Math.min(end, userEnd);
  if (userSliceStart < userSliceEnd) {
    const userOffset = userSliceStart - baseCount;
    const userLimit = userSliceEnd - userSliceStart;
    const { results: users } = await db
      .prepare(
        `SELECT username, updated_at, profile_readme_updated_at
           FROM users
          WHERE is_active = 1 AND kind = 'user' AND profile_is_public = 1
          ORDER BY username ASC
          LIMIT ? OFFSET ?`,
      )
      .bind(userLimit, userOffset)
      .all<{
        username: string;
        updated_at: number;
        profile_readme_updated_at: number | null;
      }>();
    for (const u of users) {
      entries.push({
        loc: `${ctx.origin}/u/${encodeURIComponent(u.username)}`,
        lastmod: Math.max(u.updated_at, u.profile_readme_updated_at ?? 0),
      });
    }
  }

  // 3. Public team profiles [userEnd, userEnd + teamCount)
  const teamSliceStart = Math.max(offset, userEnd);
  const teamSliceEnd = Math.min(end, userEnd + ctx.teamCount);
  if (teamSliceStart < teamSliceEnd) {
    const teamOffset = teamSliceStart - userEnd;
    const teamLimit = teamSliceEnd - teamSliceStart;
    const { results: teams } = await db
      .prepare(
        `SELECT id, updated_at
           FROM teams
          WHERE profile_is_public = 1 AND dissolving_at IS NULL
          ORDER BY id ASC
          LIMIT ? OFFSET ?`,
      )
      .bind(teamLimit, teamOffset)
      .all<{ id: string; updated_at: number }>();
    for (const t of teams) {
      entries.push({
        loc: `${ctx.origin}/t/${encodeURIComponent(t.id)}`,
        lastmod: t.updated_at,
      });
    }
  }

  return entries;
}

function xmlResponse(body: string): Response {
  return new Response(body, {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
}

function notFoundText(noIndex = false): Response {
  return new Response("Not found\n", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      ...(noIndex ? { "X-Robots-Tag": "noindex" } : {}),
    },
  });
}

export function createSeoRoutes(
  opts: { maxSitemapUrls?: number } = {},
): Hono<{ Bindings: Env; Variables: Variables }> {
  const maxSitemapUrls = Math.max(
    1,
    opts.maxSitemapUrls ?? DEFAULT_MAX_SITEMAP_URLS,
  );
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();

  app.get("/robots.txt", async (c) => {
    const origin = canonicalOrigin(c.env.APP_URL, c.req.url);
    const noIndex = await isEffectiveNoIndex(c.env);
    const body = buildRobotsTxt({ origin, noIndex });
    return new Response(body, {
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        ...(noIndex ? { "X-Robots-Tag": "noindex" } : {}),
      },
    });
  });

  app.get("/sitemap.xml", async (c) => {
    if (isNoIndex(c.env)) return notFoundText(true);

    const origin = canonicalOrigin(c.env.APP_URL, c.req.url);
    const ctx = await loadSitemapContext(c.env.DB, origin);
    if (ctx.config.disable_search_indexing) return notFoundText(true);
    if (ctx.total === 0) return xmlResponse(buildSitemapXml([]));

    if (ctx.total <= maxSitemapUrls) {
      const entries = await loadSitemapSlice(c.env.DB, ctx, 0, maxSitemapUrls);
      return xmlResponse(buildSitemapXml(entries));
    }

    const pageCount = Math.ceil(ctx.total / maxSitemapUrls);
    const locs = Array.from(
      { length: pageCount },
      (_, i) => `${origin}/sitemap-${i + 1}.xml`,
    );
    return xmlResponse(buildSitemapIndexXml(locs));
  });

  app.get("/:file{sitemap-[1-9][0-9]*\\.xml}", async (c) => {
    if (isNoIndex(c.env)) return notFoundText(true);

    const file = c.req.param("file");
    const match = /^sitemap-([1-9][0-9]*)\.xml$/.exec(file);
    const page = match ? Number(match[1]) : NaN;
    if (!Number.isSafeInteger(page) || page < 1) return notFoundText();

    const origin = canonicalOrigin(c.env.APP_URL, c.req.url);
    const ctx = await loadSitemapContext(c.env.DB, origin);
    if (ctx.config.disable_search_indexing) return notFoundText(true);
    const pageCount = Math.ceil(ctx.total / maxSitemapUrls);
    if (ctx.total === 0 || page > pageCount) return notFoundText();

    const offset = (page - 1) * maxSitemapUrls;
    const entries = await loadSitemapSlice(
      c.env.DB,
      ctx,
      offset,
      maxSitemapUrls,
    );
    return xmlResponse(buildSitemapXml(entries));
  });

  // Avoid falling through to the full React SSR 404 handler when browsers or
  // crawlers probe /favicon.ico directly.
  app.get("/favicon.ico", async (c) => {
    const origin = canonicalOrigin(c.env.APP_URL, c.req.url);
    const [iconUrl, noIndex] = await Promise.all([
      readWithFallback(() => getConfigValue(c.env.DB, "site_icon_url"), null),
      isEffectiveNoIndex(c.env),
    ]);
    const resolved = iconUrl
      ? await readWithFallback(
          () => proxyImageUrl(origin, c.env.DB, iconUrl),
          null,
        )
      : null;
    const location = resolved ?? "/ic_fluent_lock_shield_48_color.svg";
    return new Response(null, {
      status: 302,
      headers: {
        Location: location,
        "Cache-Control": resolved
          ? "public, max-age=3600"
          : "public, max-age=86400",
        ...(noIndex ? { "X-Robots-Tag": "noindex" } : {}),
      },
    });
  });

  return app;
}

export default createSeoRoutes();
