import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { Hono } from "hono";
import adminRoutes from "../src/worker/routes/admin";
import assetsRoutes from "../src/worker/routes/assets";
import proxyRoutes from "../src/worker/routes/proxy";
import publicRoutes from "../src/worker/routes/public";
import seoRoutes, { createSeoRoutes } from "../src/worker/routes/seo";
import { SESSION_COOKIE } from "../src/worker/lib/cookies";
import { signJWT } from "../src/worker/lib/jwt";
import {
  ADMIN_CONFIG_KEYS,
  prepareConfigUpdates,
} from "../src/worker/lib/adminConfig";
import {
  buildRobotsTxt,
  buildSitemapXml,
  isNoIndex,
  shouldNoIndexPath,
} from "../src/worker/lib/seo";
import { d1, executionCtx, MemoryKv, migratedDatabase } from "./setup/d1";

let sqlite: Database;
let db: D1Database;
let app: Hono<{ Bindings: Env }>;

function testEnv(overrides: Partial<Env> = {}): Env {
  return {
    DB: db,
    APP_URL: "https://prism.example/",
    KV_CACHE: new MemoryKv() as unknown as KVNamespace,
    KV_SESSIONS: new MemoryKv() as unknown as KVNamespace,
    ...overrides,
  } as unknown as Env;
}

function setConfig(key: string, value: unknown) {
  sqlite
    .prepare(
      "INSERT INTO site_config (key, value, updated_at) VALUES (?, ?, 1700000000) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    )
    .run(key, JSON.stringify(value));
}

beforeEach(() => {
  sqlite = migratedDatabase();
  db = d1(sqlite);
  app = new Hono<{ Bindings: Env }>();
  app.route("/", seoRoutes);
});

afterEach(() => {
  sqlite.close();
});

describe("SEO worker routes", () => {
  test("GET /robots.txt allows public pages and media proxy, blocks private routes, and links sitemap", async () => {
    const res = await app.fetch(
      new Request("https://prism.example/robots.txt"),
      testEnv(),
      executionCtx,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/plain");
    const body = await res.text();
    expect(body).toContain("User-agent: *");
    expect(body).toContain("Allow: /");
    expect(body).toContain("Allow: /api/proxy/image/");
    expect(body).toContain("Allow: /api/assets/");
    expect(body).toContain("Disallow: /api/");
    expect(body).toContain("Disallow: /admin");
    expect(body).toContain("Disallow: /oauth/");
    expect(body).toContain("Disallow: /teams");
    expect(body).toContain("Sitemap: https://prism.example/sitemap.xml");
  });

  test("GET /robots.txt disallows everything and omits sitemap when NOINDEX is enabled", async () => {
    const res = await app.fetch(
      new Request("https://preview.prism.example/robots.txt"),
      testEnv({
        APP_URL: "https://preview.prism.example",
        NOINDEX: "true",
      }),
      executionCtx,
    );
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toBe("User-agent: *\nDisallow: /\n");
    expect(body).not.toContain("Sitemap:");
  });

  test("GET /sitemap.xml returns 404 when NOINDEX is enabled", async () => {
    setConfig("initialized", true);
    const res = await app.fetch(
      new Request("https://preview.prism.example/sitemap.xml"),
      testEnv({ NOINDEX: "1" }),
      executionCtx,
    );
    expect(res.status).toBe(404);
  });

  test("runtime disable_search_indexing setting blocks robots, hides sitemaps, and sets X-Robots-Tag", async () => {
    setConfig("initialized", true);
    setConfig("disable_search_indexing", true);

    const robotsRes = await app.fetch(
      new Request("https://prism.example/robots.txt"),
      testEnv(),
      executionCtx,
    );
    expect(robotsRes.status).toBe(200);
    expect(robotsRes.headers.get("X-Robots-Tag")).toBe("noindex");
    expect(await robotsRes.text()).toBe("User-agent: *\nDisallow: /\n");

    const sitemapRes = await app.fetch(
      new Request("https://prism.example/sitemap.xml"),
      testEnv(),
      executionCtx,
    );
    expect(sitemapRes.status).toBe(404);
    expect(sitemapRes.headers.get("X-Robots-Tag")).toBe("noindex");

    const pageRes = await app.fetch(
      new Request("https://prism.example/sitemap-1.xml"),
      testEnv(),
      executionCtx,
    );
    expect(pageRes.status).toBe(404);
    expect(pageRes.headers.get("X-Robots-Tag")).toBe("noindex");

    const faviconRes = await app.fetch(
      new Request("https://prism.example/favicon.ico"),
      testEnv(),
      executionCtx,
    );
    expect(faviconRes.status).toBe(302);
    expect(faviconRes.headers.get("X-Robots-Tag")).toBe("noindex");
  });

  test("disabled search indexing short-circuits sitemap queries without scanning legal/users/teams", async () => {
    setConfig("initialized", true);
    setConfig("enable_public_profiles", true);
    setConfig("disable_search_indexing", true);

    const executedSql: string[] = [];
    const trackedDb = {
      ...db,
      prepare(sql: string) {
        executedSql.push(sql);
        return db.prepare(sql);
      },
    } as unknown as D1Database;

    for (const path of ["/sitemap.xml", "/sitemap-1.xml"]) {
      executedSql.length = 0;
      const res = await app.fetch(
        new Request(`https://prism.example${path}`),
        testEnv({ DB: trackedDb }),
        executionCtx,
      );
      expect(res.status).toBe(404);
      expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
      expect(
        executedSql.some((s) => /legal_documents|users|teams/i.test(s)),
      ).toBe(false);
    }
  });

  test("runtime disable_search_indexing adds X-Robots-Tag to public GPG, assets, and image proxy responses", async () => {
    setConfig("initialized", true);
    setConfig("avatar_proxy_cache_mode", "d1");

    // Seed GPG key, cached proxy image, and mock R2 object.
    sqlite
      .prepare(
        `INSERT INTO users
         (id, email, username, display_name, role, kind, is_active, profile_is_public, created_at, updated_at)
         VALUES ('u1', 'a@example.com', 'alice', 'Alice', 'user', 'user', 1, 1, 1700000000, 1700000000)`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO user_gpg_keys (id, user_id, fingerprint, key_id, name, public_key, created_at)
         VALUES ('k1', 'u1', 'FP1', 'KEY1', 'Main', '-----BEGIN PGP PUBLIC KEY BLOCK-----\nTEST\n-----END PGP PUBLIC KEY BLOCK-----', 1700000000)`,
      )
      .run();
    const imgId = "0123456789abcdef0123456789abcdef";
    sqlite
      .prepare(
        `INSERT INTO image_proxy_mappings (id, url, created_by, created_at)
         VALUES (?, 'https://cdn.example/a.png', NULL, 1700000000)`,
      )
      .run(imgId);
    const pngBytes = new Uint8Array([137, 80, 78, 71]);
    sqlite
      .prepare(
        `INSERT INTO avatar_proxy_cache (mapping_id, content_type, body, size_bytes, expires_at, created_at)
         VALUES (?, 'image/png', ?, ?, ?, 1700000000)`,
      )
      .run(
        imgId,
        pngBytes,
        pngBytes.byteLength,
        Math.floor(Date.now() / 1000) + 3600,
      );

    const mockR2 = {
      async get(key: string) {
        if (key !== "logo.png") return null;
        return {
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(pngBytes);
              controller.close();
            },
          }),
          writeHttpMetadata(headers: Headers) {
            headers.set("Content-Type", "image/png");
          },
        };
      },
    } as unknown as R2Bucket;

    const combined = new Hono<{ Bindings: Env }>();
    combined.route("/api/assets", assetsRoutes);
    combined.route("/api/proxy/image", proxyRoutes);
    combined.route("/", publicRoutes);

    const env = testEnv({ R2_ASSETS: mockR2 });

    // Indexing allowed: none of these emit X-Robots-Tag: noindex.
    setConfig("disable_search_indexing", false);
    for (const path of [
      "/users/alice.gpg",
      "/api/assets/logo.png",
      `/api/proxy/image/${imgId}`,
    ]) {
      const res = await combined.fetch(
        new Request(`https://prism.example${path}`),
        env,
        executionCtx,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("X-Robots-Tag")).toBeNull();
    }

    // Indexing disabled: all three emit X-Robots-Tag: noindex.
    setConfig("disable_search_indexing", true);
    for (const path of [
      "/users/alice.gpg",
      "/api/assets/logo.png",
      `/api/proxy/image/${imgId}`,
    ]) {
      const res = await combined.fetch(
        new Request(`https://prism.example${path}`),
        env,
        executionCtx,
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("X-Robots-Tag")).toBe("noindex");
    }
  });

  test("GET /api/admin/config reports noindex_enforced_by_env accurately", async () => {
    sqlite.exec(`
      INSERT INTO users (id, username, email, role, created_at, updated_at)
        VALUES ('admin', 'admin', 'admin@example.com', 'admin', 0, 0);
      INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at)
        VALUES ('s1', 'admin', 'h', 9999999999, 0);
    `);
    const jwtSecret = "test-jwt-secret-seo";
    const kvSessions = new MemoryKv();
    await kvSessions.put("system:jwt_secret", jwtSecret);
    const jwt = await signJWT(
      {
        sub: "admin",
        role: "admin",
        sessionId: "s1",
        email: "admin@example.com",
        username: "admin",
        display_name: "admin",
        avatar_url: null,
      },
      jwtSecret,
      3600,
    );

    const adminApp = new Hono<{ Bindings: Env }>();
    adminApp.route("/api/admin", adminRoutes);

    const req = () =>
      new Request("https://prism.example/api/admin/config", {
        headers: { Cookie: `${SESSION_COOKIE}=${jwt}` },
      });

    const offRes = await adminApp.fetch(
      req(),
      testEnv({ KV_SESSIONS: kvSessions as unknown as KVNamespace }),
      executionCtx,
    );
    expect(offRes.status).toBe(200);
    expect(
      ((await offRes.json()) as { noindex_enforced_by_env: boolean })
        .noindex_enforced_by_env,
    ).toBe(false);

    const onRes = await adminApp.fetch(
      req(),
      testEnv({
        KV_SESSIONS: kvSessions as unknown as KVNamespace,
        NOINDEX: "true",
      }),
      executionCtx,
    );
    expect(onRes.status).toBe(200);
    expect(
      ((await onRes.json()) as { noindex_enforced_by_env: boolean })
        .noindex_enforced_by_env,
    ).toBe(true);
  });

  test("admin config validation accepts boolean disable_search_indexing and rejects non-booleans", async () => {
    const ok = await prepareConfigUpdates(
      { disable_search_indexing: true },
      (k) => ADMIN_CONFIG_KEYS.has(k),
    );
    expect(ok).toEqual({ updates: { disable_search_indexing: true } });

    const bad = await prepareConfigUpdates(
      { disable_search_indexing: "yes" },
      (k) => ADMIN_CONFIG_KEYS.has(k),
    );
    expect(bad).toEqual({
      refused: {
        error: "field_must_be_boolean",
        params: { field: "disable_search_indexing" },
      },
    });
  });

  test("GET /sitemap.xml returns empty urlset before initialization", async () => {
    const res = await app.fetch(
      new Request("https://prism.example/sitemap.xml"),
      testEnv(),
      executionCtx,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/xml");
    const xml = await res.text();
    expect(xml).toContain("<urlset");
    expect(xml).not.toContain("<url>");
  });

  test("GET /sitemap.xml lists only public, active, non-dissolving resources", async () => {
    setConfig("initialized", true);
    setConfig("allow_registration", true);
    setConfig("invite_only", false);
    setConfig("enable_public_profiles", true);

    // Legal docs: privacy published, terms whitespace-only (unpublished)
    sqlite
      .prepare(
        "INSERT INTO legal_documents (slug, content, updated_at, updated_by) VALUES (?, ?, ?, NULL)",
      )
      .run("privacy", "# Privacy Policy", 1730000100);
    sqlite
      .prepare(
        "INSERT INTO legal_documents (slug, content, updated_at, updated_by) VALUES (?, ?, ?, NULL)",
      )
      .run("terms", "   \n\t  ", 1730000200);

    // Users: alice (public active), bob (private), carol (inactive), team_synth (team kind)
    const insertUser = sqlite.prepare(
      `INSERT INTO users
       (id, email, username, display_name, role, kind, is_active, profile_is_public,
        profile_readme_updated_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'user', ?, ?, ?, ?, 1700000000, ?)`,
    );
    insertUser.run(
      "u1",
      "alice@example.com",
      "alice",
      "Alice",
      "user",
      1,
      1,
      1735000000,
      1730000000,
    );
    insertUser.run(
      "u2",
      "bob@example.com",
      "bob",
      "Bob",
      "user",
      1,
      0,
      null,
      1730000000,
    );
    insertUser.run(
      "u3",
      "carol@example.com",
      "carol",
      "Carol",
      "user",
      0,
      1,
      null,
      1730000000,
    );
    insertUser.run(
      "t_synth",
      "t@teams.invalid",
      "team-synth",
      "Team",
      "team",
      1,
      1,
      null,
      1730000000,
    );

    // Teams: t1 (public), t2 (private), t3 (public but dissolving)
    const insertTeam = sqlite.prepare(
      `INSERT INTO teams
       (id, name, description, profile_is_public, dissolving_at, created_at, updated_at)
       VALUES (?, ?, '', ?, ?, 1700000000, ?)`,
    );
    insertTeam.run("team_pub", "Public Team", 1, null, 1731000000);
    insertTeam.run("team_priv", "Private Team", 0, null, 1731000000);
    insertTeam.run("team_gone", "Dissolving Team", 1, 1732000000, 1731000000);

    const res = await app.fetch(
      new Request("https://prism.example/sitemap.xml"),
      testEnv(),
      executionCtx,
    );
    expect(res.status).toBe(200);
    const xml = await res.text();

    expect(xml).toContain("<loc>https://prism.example/login</loc>");
    expect(xml).toContain("<loc>https://prism.example/register</loc>");
    expect(xml).toContain("<loc>https://prism.example/privacy</loc>");
    expect(xml).not.toContain("<loc>https://prism.example/terms</loc>");
    expect(xml).toContain("<loc>https://prism.example/u/alice</loc>");
    expect(xml).toContain(new Date(1735000000 * 1000).toISOString());
    expect(xml).not.toContain("/u/bob");
    expect(xml).not.toContain("/u/carol");
    expect(xml).not.toContain("/u/team-synth");
    expect(xml).toContain("<loc>https://prism.example/t/team_pub</loc>");
    expect(xml).not.toContain("/t/team_priv");
    expect(xml).not.toContain("/t/team_gone");
  });

  test("GET /sitemap.xml omits /register when invite-only and omits profiles when disabled", async () => {
    setConfig("initialized", true);
    setConfig("allow_registration", true);
    setConfig("invite_only", true);
    setConfig("enable_public_profiles", false);

    sqlite
      .prepare(
        `INSERT INTO users
         (id, email, username, display_name, role, kind, is_active, profile_is_public, created_at, updated_at)
         VALUES ('u1', 'a@example.com', 'alice', 'Alice', 'user', 'user', 1, 1, 1700000000, 1700000000)`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO teams
         (id, name, description, profile_is_public, created_at, updated_at)
         VALUES ('team_1', 'Acme', '', 1, 1700000000, 1700000000)`,
      )
      .run();

    const res = await app.fetch(
      new Request("https://prism.example/sitemap.xml"),
      testEnv(),
      executionCtx,
    );
    const xml = await res.text();
    expect(xml).toContain("<loc>https://prism.example/login</loc>");
    expect(xml).not.toContain("/register");
    expect(xml).not.toContain("/u/alice");
    expect(xml).not.toContain("/t/team_1");
  });

  test("GET /sitemap.xml switches to a paginated sitemap index when URLs exceed the per-file cap", async () => {
    setConfig("initialized", true);
    setConfig("allow_registration", true);
    setConfig("invite_only", false);
    setConfig("enable_public_profiles", true);

    const insertUser = sqlite.prepare(
      `INSERT INTO users
       (id, email, username, display_name, role, kind, is_active, profile_is_public, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'user', 'user', 1, 1, 1700000000, 1700000000)`,
    );
    insertUser.run("u1", "a@example.com", "alice", "Alice");
    insertUser.run("u2", "b@example.com", "bob", "Bob");
    sqlite
      .prepare(
        `INSERT INTO teams
         (id, name, description, profile_is_public, created_at, updated_at)
         VALUES ('team_1', 'Acme', '', 1, 1700000000, 1700000000)`,
      )
      .run();

    // 5 total URLs (/login, /register, /u/alice, /u/bob, /t/team_1) with cap 2 => 3 pages.
    const pagedApp = new Hono<{ Bindings: Env }>();
    pagedApp.route("/", createSeoRoutes({ maxSitemapUrls: 2 }));

    const indexRes = await pagedApp.fetch(
      new Request("https://prism.example/sitemap.xml"),
      testEnv(),
      executionCtx,
    );
    expect(indexRes.status).toBe(200);
    const indexXml = await indexRes.text();
    expect(indexXml).toContain("<sitemapindex");
    expect(indexXml).toContain(
      "<loc>https://prism.example/sitemap-1.xml</loc>",
    );
    expect(indexXml).toContain(
      "<loc>https://prism.example/sitemap-2.xml</loc>",
    );
    expect(indexXml).toContain(
      "<loc>https://prism.example/sitemap-3.xml</loc>",
    );

    const pages = await Promise.all(
      [1, 2, 3].map(async (n) => {
        const res = await pagedApp.fetch(
          new Request(`https://prism.example/sitemap-${n}.xml`),
          testEnv(),
          executionCtx,
        );
        expect(res.status).toBe(200);
        return res.text();
      }),
    );
    expect(pages[0]).toContain("<loc>https://prism.example/login</loc>");
    expect(pages[0]).toContain("<loc>https://prism.example/register</loc>");
    expect(pages[1]).toContain("<loc>https://prism.example/u/alice</loc>");
    expect(pages[1]).toContain("<loc>https://prism.example/u/bob</loc>");
    expect(pages[2]).toContain("<loc>https://prism.example/t/team_1</loc>");

    const oobRes = await pagedApp.fetch(
      new Request("https://prism.example/sitemap-4.xml"),
      testEnv(),
      executionCtx,
    );
    expect(oobRes.status).toBe(404);
  });

  test("GET /favicon.ico redirects to default icon or configured site_icon_url", async () => {
    const resDefault = await app.fetch(
      new Request("https://prism.example/favicon.ico"),
      testEnv(),
      executionCtx,
    );
    expect(resDefault.status).toBe(302);
    expect(resDefault.headers.get("Location")).toBe(
      "/ic_fluent_lock_shield_48_color.svg",
    );

    setConfig("site_icon_url", "https://cdn.example/logo.png");
    const resCustom = await app.fetch(
      new Request("https://prism.example/favicon.ico"),
      testEnv(),
      executionCtx,
    );
    expect(resCustom.status).toBe(302);
    expect(resCustom.headers.get("Location")).toMatch(
      /^https:\/\/prism\.example\/api\/proxy\/image\/[0-9a-f]{32}$/,
    );
  });

  test("helpers escape XML entities and parse NOINDEX variants", () => {
    expect(isNoIndex({ NOINDEX: "true" })).toBe(true);
    expect(isNoIndex({ NOINDEX: "1" })).toBe(true);
    expect(isNoIndex({ NOINDEX: "yes" })).toBe(true);
    expect(isNoIndex({ NOINDEX: "on" })).toBe(true);
    expect(isNoIndex({ NOINDEX: "false" })).toBe(false);
    expect(isNoIndex({ NOINDEX: undefined })).toBe(false);

    const xml = buildSitemapXml([
      { loc: "https://prism.example/u/a&b", lastmod: 1700000000 },
    ]);
    expect(xml).toContain("<loc>https://prism.example/u/a&amp;b</loc>");
    expect(xml).toContain("<lastmod>2023-11-14T22:13:20.000Z</lastmod>");
    expect(buildRobotsTxt({ origin: "", noIndex: false })).not.toContain(
      "Sitemap:",
    );

    expect(shouldNoIndexPath("/api/site")).toBe(true);
    expect(shouldNoIndexPath("/.well-known/openid-configuration")).toBe(true);
    expect(shouldNoIndexPath("/saml/metadata")).toBe(true);
    expect(shouldNoIndexPath("/api/proxy/image/abc123")).toBe(false);
    expect(shouldNoIndexPath("/api/assets/logo.png")).toBe(false);
    expect(shouldNoIndexPath("/u/alice")).toBe(false);
    expect(shouldNoIndexPath("/login")).toBe(false);
  });
});
