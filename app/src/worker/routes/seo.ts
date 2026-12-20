// Public SEO endpoints: /robots.txt, /sitemap.xml, and /favicon.ico.

import { Hono } from "hono";
import { getConfig, getConfigValue } from "../lib/config";
import { proxyImageUrl } from "../lib/proxyImage";
import { readWithFallback } from "../lib/schema";
import {
  buildRobotsTxt,
  buildSitemapXml,
  canonicalOrigin,
  isNoIndex,
  type SitemapEntry,
} from "../lib/seo";
import type { Variables } from "../types";

// Standard sitemaps.org single-file cap.
const MAX_SITEMAP_URLS = 50_000;

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

app.get("/robots.txt", (c) => {
  const origin = canonicalOrigin(c.env.APP_URL, c.req.url);
  const body = buildRobotsTxt({ origin, noIndex: isNoIndex(c.env) });
  return new Response(body, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
});

app.get("/sitemap.xml", async (c) => {
  if (isNoIndex(c.env)) {
    return new Response("Not found\n", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const origin = canonicalOrigin(c.env.APP_URL, c.req.url);
  const config = await getConfig(c.env.DB);
  const entries: SitemapEntry[] = [];

  if (config.initialized && origin) {
    entries.push({ loc: `${origin}/login` });
    if (config.allow_registration && !config.invite_only) {
      entries.push({ loc: `${origin}/register` });
    }

    const legalDocs = await readWithFallback(async () => {
      const { results } = await c.env.DB.prepare(
        "SELECT slug, content, updated_at FROM legal_documents WHERE content != '' ORDER BY slug ASC",
      ).all<{ slug: string; content: string; updated_at: number }>();
      return results;
    }, []);
    for (const doc of legalDocs) {
      if (
        (doc.slug === "privacy" || doc.slug === "terms") &&
        doc.content.trim().length > 0
      ) {
        entries.push({
          loc: `${origin}/${doc.slug}`,
          lastmod: doc.updated_at,
        });
      }
    }

    if (config.enable_public_profiles) {
      const userLimit = Math.max(0, MAX_SITEMAP_URLS - entries.length);
      if (userLimit > 0) {
        const { results: users } = await c.env.DB.prepare(
          `SELECT username, updated_at, profile_readme_updated_at
             FROM users
            WHERE is_active = 1 AND kind = 'user' AND profile_is_public = 1
            ORDER BY username ASC
            LIMIT ?`,
        )
          .bind(userLimit)
          .all<{
            username: string;
            updated_at: number;
            profile_readme_updated_at: number | null;
          }>();
        for (const u of users) {
          entries.push({
            loc: `${origin}/u/${encodeURIComponent(u.username)}`,
            lastmod: Math.max(u.updated_at, u.profile_readme_updated_at ?? 0),
          });
        }
      }

      const teamLimit = Math.max(0, MAX_SITEMAP_URLS - entries.length);
      if (teamLimit > 0) {
        const { results: teams } = await c.env.DB.prepare(
          `SELECT id, updated_at
             FROM teams
            WHERE profile_is_public = 1 AND dissolving_at IS NULL
            ORDER BY id ASC
            LIMIT ?`,
        )
          .bind(teamLimit)
          .all<{ id: string; updated_at: number }>();
        for (const t of teams) {
          entries.push({
            loc: `${origin}/t/${encodeURIComponent(t.id)}`,
            lastmod: t.updated_at,
          });
        }
      }
    }
  }

  return new Response(buildSitemapXml(entries), {
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
});

// Avoid falling through to the full React SSR 404 handler when browsers or
// crawlers probe /favicon.ico directly.
app.get("/favicon.ico", async (c) => {
  const origin = canonicalOrigin(c.env.APP_URL, c.req.url);
  const iconUrl = await readWithFallback(
    () => getConfigValue(c.env.DB, "site_icon_url"),
    null,
  );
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
    },
  });
});

export default app;
