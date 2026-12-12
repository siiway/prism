// Build URLs that route external images through the sanitizing reverse proxy.
//
// The proxy no longer accepts arbitrary URLs from the request — instead it
// looks up an opaque id in image_proxy_mappings (see migration 0043). This
// helper computes the deterministic id, registers the (id, url) pair on
// first use, and returns the public proxy URL the client can fetch.
//
// id = first 32 hex chars of sha256(url). Deterministic so repeat calls
// for the same URL return the same id; the insert is an upsert, so a write
// path can also fill in the attribution of a row a render created first.
//
// An isolate-level Map memoizes already-registered URLs so a single page
// render with several proxied images doesn't write the same row over and
// over.

import { sha256Hex } from "./crypto";
import { readWithFallback } from "./schema";
import { marked } from "marked";

const memoCache = new Map<string, string>();

export function forgetImageProxyMapping(url: string): void {
  memoCache.delete(url);
}

/** Deterministic id for a given URL (sha256 prefix). Pure function, no DB. */
async function imageProxyId(url: string): Promise<string> {
  return (await sha256Hex(url)).slice(0, 32);
}

/** Is this a URL the proxy would fetch, rather than a local asset it serves
 *  directly? Local upload paths ("/api/assets/…") never need a mapping. */
function isProxyableUrl(url: string): boolean {
  return /^https:\/\//i.test(url);
}

/**
 * Persist a (url -> id) mapping if missing and return the id.
 * Use this from write paths (avatar updates, OAuth app icon edits, social
 * login profile pulls, etc.) so that subsequent reads can resolve the id.
 *
 * createdBy is the user this mapping should be attributed to in the admin
 * panel. Pass null for system-driven server-side renders where no single
 * user owns the URL (the user/team/app row already attributes the data).
 *
 * A mapping usually first appears through a render or a form preview, which
 * have no user to name. A write path naming one therefore fills in the
 * attribution on a row that already exists and has none; whoever was
 * recorded first keeps it. Call it before the response reads the URL back,
 * because that read registers it without a user.
 *
 * created_at is refreshed on every call: a write that reuses a mapping also
 * makes it in use again, and the orphan sweep only spares rows newer than its
 * grace window — a stale created_at would let it delete a URL just written.
 */
export async function registerImageProxyMapping(
  db: D1Database,
  url: string,
  createdBy: string | null = null,
): Promise<string> {
  const id = await imageProxyId(url);
  if (!createdBy) {
    const cached = memoCache.get(url);
    if (cached) return cached;
  }
  await db
    .prepare(
      `INSERT INTO image_proxy_mappings (id, url, created_by, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET
         created_by = COALESCE(image_proxy_mappings.created_by, excluded.created_by),
         created_at = excluded.created_at`,
    )
    .bind(id, url, createdBy, Math.floor(Date.now() / 1000))
    .run();
  memoCache.set(url, id);
  return id;
}

/**
 * Register a URL a write path just saved, attributed to whoever saved it.
 *
 * Local assets and non-https values are skipped: the proxy only serves https
 * URLs, so a mapping for anything else would be dead weight the sweep later
 * removes. Failures are logged and swallowed — the row is already committed,
 * so a mapping error must not turn a successful save into an error response.
 */
export async function registerImageProxyMappingForWrite(
  db: D1Database,
  url: string | null | undefined,
  createdBy: string | null,
): Promise<void> {
  if (!url || !isProxyableUrl(url)) return;
  try {
    await registerImageProxyMapping(db, url, createdBy);
  } catch (err) {
    console.error("[image-proxy] failed to register mapping:", err);
  }
}

/**
 * Rewrite an image URL to route through the sanitizing reverse proxy.
 * Local assets (starting with "/") are made absolute using the base URL.
 * Returns null when the input is null/undefined/empty.
 *
 * Registers the mapping inline so the returned URL is always servable.
 * No createdBy because this is the read-path helper — call sites are
 * rendering data that already has its own ownership chain (avatar_url
 * belongs to the user row, icon_url to the app row, etc.).
 */
export async function proxyImageUrl(
  baseUrl: string,
  db: D1Database,
  url: string | null | undefined,
): Promise<string | null> {
  if (!url) return null;
  if (url.startsWith("/")) return `${baseUrl}${url}`;
  const id = await registerImageProxyMapping(db, url);
  return `${baseUrl}/api/proxy/image/${id}`;
}

const HTML_IMG_SRC_RE = /<img\b[^>]*\bsrc\s*=\s*"([^"]+)"/gi;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/** Undo the HTML entities marked emits in attribute values, so the stored URL
 *  is the one the browser requests (matching what the client's DOMPurify pass
 *  hands to the proxy). */
function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,
    (match, body: string) => {
      if (body[0] === "#") {
        const code =
          body[1] === "x" || body[1] === "X"
            ? Number.parseInt(body.slice(2), 16)
            : Number.parseInt(body.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : match;
      }
      return NAMED_ENTITIES[body.toLowerCase()] ?? match;
    },
  );
}

/**
 * Pull every https:// image URL out of a markdown blob.
 *
 * Parses with marked — the same parser the client renders with — and reads
 * the <img src> the HTML ends up with. That covers inline, reference-style
 * and angle-bracket destinations and correctly unwraps parentheses inside a
 * URL (`![a](https://x/y(1).png)`), none of which a regex over the source
 * gets right. Used by the README, notice and legal-document save paths so a
 * signed-out viewer, who can't hit the authenticated /register endpoint,
 * still finds every embedded image already mapped.
 */
export function extractMarkdownImageUrls(source: string): string[] {
  const html = marked.parse(source, { async: false, gfm: true }) as string;
  const urls = new Set<string>();
  let m: RegExpExecArray | null;
  HTML_IMG_SRC_RE.lastIndex = 0;
  while ((m = HTML_IMG_SRC_RE.exec(html)) !== null)
    urls.add(decodeHtmlEntities(m[1]));
  return [...urls].filter(isProxyableUrl);
}

/**
 * Register every image URL embedded in a markdown blob. Idempotent.
 *
 * Each URL is registered independently and a failure is swallowed: the
 * document that holds the markdown is already committed by the time this
 * runs, so a mapping error must not turn the save into an error response.
 */
export async function registerMarkdownImageMappings(
  db: D1Database,
  source: string | null | undefined,
  createdBy: string | null = null,
): Promise<void> {
  if (!source) return;
  const urls = extractMarkdownImageUrls(source);
  if (urls.length === 0) return;
  await Promise.all(
    urls.map((u) => registerImageProxyMappingForWrite(db, u, createdBy)),
  );
}

/**
 * Build the set of every external image URL the deployment is currently
 * referencing — avatars, icons, the site icon, plus images embedded in
 * profile READMEs and the GitHub README cache. Used both by the admin
 * backfill (turn URLs INTO mappings) and by the orphan sweep (find
 * mappings whose URL is no longer referenced anywhere).
 */
export async function collectReferencedImageUrls(
  db: D1Database,
): Promise<Set<string>> {
  const urls = new Set<string>();
  const add = (v: string | null | undefined) => {
    if (!v) return;
    const trimmed = v.trim();
    if (!trimmed || trimmed.startsWith("/")) return;
    urls.add(trimmed);
  };

  const [
    users,
    teams,
    apps,
    sources,
    siteIcon,
    readmes,
    ghReadmes,
    notices,
    legal,
  ] = await Promise.all([
    db
      .prepare(
        "SELECT avatar_url FROM users WHERE avatar_url IS NOT NULL AND avatar_url != ''",
      )
      .all<{ avatar_url: string }>(),
    db
      .prepare(
        "SELECT avatar_url FROM teams WHERE avatar_url IS NOT NULL AND avatar_url != ''",
      )
      .all<{ avatar_url: string }>(),
    db
      .prepare(
        "SELECT icon_url FROM oauth_apps WHERE icon_url IS NOT NULL AND icon_url != ''",
      )
      .all<{ icon_url: string }>(),
    db
      .prepare(
        "SELECT icon_url FROM oauth_sources WHERE icon_url IS NOT NULL AND icon_url != ''",
      )
      .all<{ icon_url: string }>(),
    db
      .prepare("SELECT value FROM site_config WHERE key = 'site_icon_url'")
      .first<{ value: string }>(),
    db
      .prepare(
        "SELECT profile_readme FROM users WHERE profile_readme IS NOT NULL AND profile_readme != ''",
      )
      .all<{ profile_readme: string }>(),
    db
      .prepare(
        "SELECT content FROM github_readme_cache WHERE content IS NOT NULL AND status = 200",
      )
      .all<{ content: string }>(),
    // Both tables came from a later migration; on an instance that hasn't
    // applied it, the sweep must still run for everything else.
    readWithFallback(
      async () =>
        (await db.prepare("SELECT body FROM notices").all<{ body: string }>())
          .results,
      [] as Array<{ body: string }>,
    ),
    readWithFallback(
      async () =>
        (
          await db
            .prepare("SELECT content FROM legal_documents")
            .all<{ content: string }>()
        ).results,
      [] as Array<{ content: string }>,
    ),
  ]);

  for (const r of users.results) add(r.avatar_url);
  for (const r of teams.results) add(r.avatar_url);
  for (const r of apps.results) add(r.icon_url);
  for (const r of sources.results) add(r.icon_url);
  if (siteIcon?.value) {
    try {
      const parsed = JSON.parse(siteIcon.value);
      if (typeof parsed === "string") add(parsed);
    } catch {
      // Older rows may store the URL raw — treat as a string.
      add(siteIcon.value);
    }
  }
  for (const r of readmes.results) {
    for (const u of extractMarkdownImageUrls(r.profile_readme)) add(u);
  }
  for (const r of ghReadmes.results) {
    for (const u of extractMarkdownImageUrls(r.content)) add(u);
  }
  for (const r of notices) {
    for (const u of extractMarkdownImageUrls(r.body)) add(u);
  }
  for (const r of legal) {
    for (const u of extractMarkdownImageUrls(r.content)) add(u);
  }

  return urls;
}

/**
 * Delete image_proxy_mappings rows whose URL no longer appears in any
 * reference column. Cron-safe (idempotent, bounded work) and also called
 * via waitUntil after deletes that are likely to orphan large batches
 * (admin user delete, README rewrite, etc.).
 *
 * Mappings created within graceSeconds are skipped so a registration
 * racing this sweep doesn't get pruned before the parent row's INSERT
 * lands. Default 5 minutes — comfortable for a typical write path.
 *
 * Also flushes the per-isolate registration memo so a URL that was
 * just deleted will be re-inserted on the next register call rather
 * than silently skipped.
 */
export async function sweepOrphanedImageProxyMappings(
  db: D1Database,
  opts: { graceSeconds?: number } = {},
): Promise<{ deleted: number }> {
  const grace = opts.graceSeconds ?? 5 * 60;
  const cutoff = Math.floor(Date.now() / 1000) - grace;

  const referenced = await collectReferencedImageUrls(db);

  const candidates = await db
    .prepare("SELECT id, url FROM image_proxy_mappings WHERE created_at < ?")
    .bind(cutoff)
    .all<{ id: string; url: string }>();

  const orphans = candidates.results.filter((r) => !referenced.has(r.url));
  if (orphans.length === 0) return { deleted: 0 };

  // D1 batch caps around 100 statements; chunk to be safe.
  const CHUNK = 50;
  for (let i = 0; i < orphans.length; i += CHUNK) {
    const slice = orphans.slice(i, i + CHUNK);
    await db.batch(
      slice.map((o) =>
        db.prepare("DELETE FROM image_proxy_mappings WHERE id = ?").bind(o.id),
      ),
    );
  }

  // Drop memoized URLs that we just deleted so a subsequent register
  // call actually re-INSERTs instead of returning the cached id.
  for (const o of orphans) memoCache.delete(o.url);

  return { deleted: orphans.length };
}

/** A user row with its avatar routed through the image proxy, keeping the
 *  original URL as `unproxied_avatar_url`. */
export async function proxyUserAvatar<T extends Record<string, unknown>>(
  baseUrl: string,
  db: D1Database,
  row: T,
): Promise<T & { unproxied_avatar_url: unknown }> {
  return {
    ...row,
    avatar_url: await proxyImageUrl(
      baseUrl,
      db,
      row.avatar_url as string | null,
    ),
    unproxied_avatar_url: row.avatar_url,
  };
}
