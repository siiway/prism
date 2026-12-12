import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import adminRoutes from "../src/worker/routes/admin";
import { adminRoutes as adminNoticeRoutes } from "../src/worker/routes/notices";
import { adminRoutes as adminLegalRoutes } from "../src/worker/routes/legal";
import { signJWT } from "../src/worker/lib/jwt";
import { SESSION_COOKIE } from "../src/worker/lib/cookies";
import {
  collectReferencedImageUrls,
  extractMarkdownImageUrls,
  forgetImageProxyMapping,
  registerImageProxyMapping,
  registerImageProxyMappingForWrite,
  registerMarkdownImageMappings,
  sweepOrphanedImageProxyMappings,
} from "../src/worker/lib/proxyImage";
import { d1, executionCtx, MemoryKv, migratedDatabase } from "./setup/d1";

const jwtSecret = "test-jwt-secret-image-proxy";
const AVATAR = "https://images.example.test/avatar.png";
const ICON = "https://images.example.test/icon.svg";

let sqlite: Database;

function mapping(
  url: string,
): { created_by: string | null; created_at: number } | null {
  return sqlite
    .query(
      "SELECT created_by, created_at FROM image_proxy_mappings WHERE url = ?",
    )
    .get(url) as { created_by: string | null; created_at: number } | null;
}

function creator(url: string): string | null {
  return mapping(url)?.created_by ?? null;
}

beforeEach(() => {
  sqlite = migratedDatabase();
  // The registration memo is module-level and outlives a test's throwaway
  // database: a URL cached by an earlier test would return its id without
  // inserting a row into this one.
  forgetImageProxyMapping(AVATAR);
  forgetImageProxyMapping(ICON);
  const now = Math.floor(Date.now() / 1000);
  sqlite.run(
    `INSERT INTO users (id, username, email, role, avatar_url, created_at, updated_at) VALUES
       ('admin', 'admin', 'admin@example.com', 'admin', NULL, ?, ?),
       ('alice', 'alice', 'alice@example.com', 'user', NULL, ?, ?),
       ('bob', 'bob', 'bob@example.com', 'user', NULL, ?, ?)`,
    [now, now, now, now, now, now],
  );
  sqlite.run(
    "INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('s1', 'admin', 'h', 9999999999, 0)",
  );
});

afterEach(() => sqlite.close());

const env = () =>
  ({
    DB: d1(sqlite),
    APP_URL: "https://prism.example",
    KV_CACHE: new MemoryKv(),
    KV_SESSIONS: new MemoryKv({ "system:jwt_secret": jwtSecret }),
  }) as unknown as Env;

async function adminApp() {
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
  const app = new Hono();
  app.route("/api/admin", adminRoutes);
  app.route("/api/admin", adminNoticeRoutes);
  app.route("/api/admin", adminLegalRoutes);
  const send = (path: string, method: string, body?: unknown) =>
    app.fetch(
      new Request(`https://prism.example${path}`, {
        method,
        headers: {
          Cookie: `${SESSION_COOKIE}=${jwt}`,
          "Content-Type": "application/json",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env(),
      executionCtx,
    );
  return { send };
}

describe("reading image URLs out of markdown", () => {
  test("inline images, including a URL with parentheses", () => {
    expect(extractMarkdownImageUrls("![a](https://x.test/y(1).png)")).toEqual([
      "https://x.test/y(1).png",
    ]);
  });

  test("reference-style images", () => {
    expect(
      extractMarkdownImageUrls("![a][brand]\n\n[brand]: https://x.test/b.png"),
    ).toEqual(["https://x.test/b.png"]);
  });

  test("raw HTML images and their escaped ampersands", () => {
    expect(
      extractMarkdownImageUrls('<img src="https://x.test/a.png?b=1&amp;c=2">'),
    ).toEqual(["https://x.test/a.png?b=1&c=2"]);
  });

  test("local assets and non-https URLs are dropped", () => {
    expect(
      extractMarkdownImageUrls(
        "![l](/api/assets/x.png) ![h](http://x.test/y.png)",
      ),
    ).toEqual([]);
  });
});

describe("registering an image proxy mapping", () => {
  test("a write path names the user who set the image", async () => {
    await registerImageProxyMapping(d1(sqlite), AVATAR, "alice");
    expect(mapping(AVATAR)).not.toBeNull();
    expect(creator(AVATAR)).toBe("alice");
  });

  test("a render first leaves no user, and the write fills it in", async () => {
    const db = d1(sqlite);
    await registerImageProxyMapping(db, AVATAR);
    // The render really did create the row; the assertion below is about
    // attribution, not a missing row.
    expect(mapping(AVATAR)).not.toBeNull();
    expect(creator(AVATAR)).toBeNull();
    await registerImageProxyMapping(db, AVATAR, "alice");
    expect(creator(AVATAR)).toBe("alice");
  });

  test("whoever was recorded first keeps the attribution", async () => {
    const db = d1(sqlite);
    await registerImageProxyMapping(db, AVATAR, "alice");
    await registerImageProxyMapping(db, AVATAR, "bob");
    expect(creator(AVATAR)).toBe("alice");
  });

  test("a render never overwrites a named user", async () => {
    const db = d1(sqlite);
    await registerImageProxyMapping(db, AVATAR, "alice");
    await registerImageProxyMapping(db, AVATAR);
    expect(creator(AVATAR)).toBe("alice");
  });

  test("reusing a mapping refreshes its age, so the sweep spares it", async () => {
    const db = d1(sqlite);
    await registerImageProxyMapping(db, AVATAR, "alice");
    sqlite.run("UPDATE image_proxy_mappings SET created_at = 0");
    await registerImageProxyMapping(db, AVATAR, "alice");
    expect(mapping(AVATAR)!.created_at).toBeGreaterThan(0);
  });

  test("the same URL is stored once under one id", async () => {
    const db = d1(sqlite);
    const first = await registerImageProxyMapping(db, AVATAR, "alice");
    const second = await registerImageProxyMapping(db, AVATAR, "bob");
    expect(second).toBe(first);
    expect(
      (
        sqlite
          .query("SELECT COUNT(*) AS n FROM image_proxy_mappings")
          .get() as { n: number }
      ).n,
    ).toBe(1);
  });

  test("images in markdown are registered to the author", async () => {
    await registerMarkdownImageMappings(
      d1(sqlite),
      `![a](${AVATAR}) <img src="${ICON}">`,
      "bob",
    );
    expect(creator(AVATAR)).toBe("bob");
    expect(creator(ICON)).toBe("bob");
  });
});

describe("the write-path helper", () => {
  test("skips local assets and non-https values", async () => {
    const db = d1(sqlite);
    await registerImageProxyMappingForWrite(db, "/api/assets/x.png", "alice");
    await registerImageProxyMappingForWrite(db, "http://x.test/y.png", "alice");
    await registerImageProxyMappingForWrite(db, "", "alice");
    expect(
      (
        sqlite
          .query("SELECT COUNT(*) AS n FROM image_proxy_mappings")
          .get() as { n: number }
      ).n,
    ).toBe(0);
  });

  test("a mapping failure is swallowed, not thrown at the caller", async () => {
    const brokenDb = {
      prepare() {
        throw new Error("boom");
      },
    } as unknown as D1Database;
    await expect(
      registerImageProxyMappingForWrite(brokenDb, AVATAR, "alice"),
    ).resolves.toBeUndefined();
  });
});

describe("the orphan sweep", () => {
  test("keeps an image a notice uses", async () => {
    await registerImageProxyMapping(d1(sqlite), AVATAR, "admin");
    sqlite.run("UPDATE image_proxy_mappings SET created_at = 0");
    sqlite.run(
      "INSERT INTO notices (id, title, body, audience, is_published, created_by, created_at, updated_at) VALUES ('n1', 'Hi', ?, 'public', 1, 'admin', 0, 0)",
      [`before ![logo](${AVATAR}) after`],
    );
    expect((await sweepOrphanedImageProxyMappings(d1(sqlite))).deleted).toBe(0);
    expect(creator(AVATAR)).toBe("admin");
  });

  test("keeps an image a legal page uses", async () => {
    await registerImageProxyMapping(d1(sqlite), AVATAR, "admin");
    sqlite.run("UPDATE image_proxy_mappings SET created_at = 0");
    sqlite.run(
      "INSERT INTO legal_documents (slug, content, updated_at, updated_by) VALUES ('terms', ?, 0, 'admin')",
      [`<img src="${AVATAR}">`],
    );
    expect((await sweepOrphanedImageProxyMappings(d1(sqlite))).deleted).toBe(0);
  });

  test("removes an image nothing uses any more", async () => {
    await registerImageProxyMapping(d1(sqlite), AVATAR, "admin");
    sqlite.run("UPDATE image_proxy_mappings SET created_at = 0");
    expect((await sweepOrphanedImageProxyMappings(d1(sqlite))).deleted).toBe(1);
    expect(creator(AVATAR)).toBeNull();
  });

  test("the sweep counts notices and legal pages as references", async () => {
    sqlite.run(
      "INSERT INTO notices (id, title, body, audience, is_published, created_by, created_at, updated_at) VALUES ('n1', 'Hi', ?, 'users', 1, 'admin', 0, 0)",
      [`![a](${AVATAR})`],
    );
    sqlite.run(
      "INSERT INTO legal_documents (slug, content, updated_at, updated_by) VALUES ('privacy', ?, 0, 'admin')",
      [`<img src="${ICON}">`],
    );
    const urls = await collectReferencedImageUrls(d1(sqlite));
    expect(urls.has(AVATAR)).toBe(true);
    expect(urls.has(ICON)).toBe(true);
  });
});

describe("the admin image list", () => {
  test("names a team once, not again through its user-shaped row", async () => {
    sqlite.run(
      "INSERT INTO teams (id, name, avatar_url, created_at, updated_at) VALUES ('team1', 'Siw', ?, 0, 0)",
      [AVATAR],
    );
    sqlite.run(
      `INSERT INTO users (id, email, username, display_name, avatar_url, kind, created_at, updated_at)
       VALUES ('team1', 'team1@prism.local', 'team_x', 'Siw', ?, 'team', 0, 0)`,
      [AVATAR],
    );
    await registerImageProxyMapping(d1(sqlite), AVATAR, "alice");

    const { send } = await adminApp();
    const res = await send("/api/admin/image-proxy", "GET");
    const data = (await res.json()) as {
      mappings: {
        url: string;
        created_by: string | null;
        resources: Resource[];
      }[];
    };
    expect(res.status).toBe(200);
    const row = data.mappings.find((m) => m.url === AVATAR);
    expect(row?.created_by).toBe("alice");
    expect(row?.resources).toEqual([
      { type: "team", id: "team1", name: "Siw" },
    ]);
  });

  test("still lists a real user's avatar as a user", async () => {
    sqlite.run("UPDATE users SET avatar_url = ? WHERE id = 'alice'", [AVATAR]);
    await registerImageProxyMapping(d1(sqlite), AVATAR, "alice");
    const { send } = await adminApp();
    const res = await send("/api/admin/image-proxy", "GET");
    const data = (await res.json()) as {
      mappings: { resources: Resource[] }[];
    };
    expect(data.mappings[0]?.resources).toEqual([
      { type: "user", id: "alice", name: "" },
    ]);
  });

  test("names the notice and legal page that embed an image", async () => {
    sqlite.run(
      "INSERT INTO notices (id, title, body, audience, is_published, created_by, created_at, updated_at) VALUES ('n1', 'Welcome', ?, 'public', 1, 'admin', 3, 3)",
      [`![a](${AVATAR})`],
    );
    sqlite.run(
      "INSERT INTO legal_documents (slug, content, updated_at, updated_by) VALUES ('terms', ?, 3, 'admin')",
      [`![b](${AVATAR})`],
    );
    await registerImageProxyMapping(d1(sqlite), AVATAR, "admin");

    const { send } = await adminApp();
    const res = await send("/api/admin/image-proxy", "GET");
    const data = (await res.json()) as {
      mappings: { url: string; resources: Resource[] }[];
    };
    const row = data.mappings.find((m) => m.url === AVATAR);
    expect(row?.resources).toEqual([
      { type: "notice", id: "n1", name: "Welcome" },
      { type: "legal", id: "terms", name: "terms" },
    ]);
  });
});

describe("saving a notice or legal page", () => {
  test("a new notice registers its images to the admin", async () => {
    const { send } = await adminApp();
    const res = await send("/api/admin/notices", "POST", {
      title: "Hello",
      body: `![logo](${AVATAR})`,
    });
    expect(res.status).toBe(201);
    expect(creator(AVATAR)).toBe("admin");
  });

  test("an edited notice registers its images to the admin", async () => {
    sqlite.run(
      "INSERT INTO notices (id, title, body, audience, is_published, created_by, created_at, updated_at) VALUES ('n1', 'Hi', 'plain', 'users', 1, 'admin', 0, 0)",
    );
    const { send } = await adminApp();
    const res = await send("/api/admin/notices/n1", "PATCH", {
      body: `<img src="${ICON}">`,
    });
    expect(res.status).toBe(200);
    expect(creator(ICON)).toBe("admin");
  });

  test("a legal page registers its images to the admin", async () => {
    const { send } = await adminApp();
    const res = await send("/api/admin/legal/terms", "PUT", {
      content: `![logo](${AVATAR})`,
    });
    expect(res.status).toBe(200);
    expect(creator(AVATAR)).toBe("admin");
  });
});

interface Resource {
  type: string;
  id: string;
  name: string;
}
