import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import connections from "../src/worker/routes/connections";
import { hashPassword } from "../src/worker/lib/crypto";
import { signJWT } from "../src/worker/lib/jwt";
import { SESSION_COOKIE } from "../src/worker/lib/cookies";
import { d1, executionCtx, MemoryKv, migratedDatabase } from "./setup/d1";

const JWT_SECRET = "test-jwt-secret-connection-providers";

let sqlite: Database;
let app: Hono;

beforeEach(async () => {
  sqlite = migratedDatabase();
  const now = Math.floor(Date.now() / 1000);
  sqlite.run(
    `INSERT INTO users (id, username, email, password_hash, created_at, updated_at)
     VALUES ('alice', 'alice', 'alice@example.com', ?, ?, ?)`,
    [await hashPassword("correct-horse"), now, now],
  );
  app = new Hono();
  app.route("/api/connections", connections);
});

afterEach(() => sqlite.close());

async function listConnections(query = "?providers=1") {
  sqlite.run(
    "INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('s-alice', 'alice', 'h-alice', 9999999999, 0)",
  );
  const jwt = await signJWT(
    {
      sub: "alice",
      role: "user",
      sessionId: "s-alice",
      email: "alice@example.com",
      username: "alice",
      display_name: "alice",
      avatar_url: null,
    },
    JWT_SECRET,
    3600,
  );
  const res = await app.fetch(
    new Request(`https://prism.example/api/connections${query}`, {
      headers: { Cookie: `${SESSION_COOKIE}=${jwt}` },
    }),
    {
      DB: d1(sqlite),
      APP_URL: "https://prism.example",
      KV_CACHE: new MemoryKv() as unknown as KVNamespace,
      KV_SESSIONS: new MemoryKv({
        "system:jwt_secret": JWT_SECRET,
      }) as unknown as KVNamespace,
    } as unknown as Env,
    executionCtx,
  );
  return (await res.json()) as {
    connections: Array<{
      id: string;
      provider: string;
      provider_user_id: string;
      profile: unknown;
      connected_at: number;
    }>;
    providers?: Array<{
      slug: string;
      name: string;
      provider: string;
      icon_proxied_url: string;
      icon_invert_on_dark: boolean;
      enabled: boolean;
    }>;
    sources_complete?: boolean;
  };
}

describe("listing a user's connections", () => {
  test("names and illustrates a source an admin has disabled", async () => {
    sqlite.run(
      `INSERT INTO oauth_sources (id, slug, provider, name, client_id, client_secret, enabled, created_at)
       VALUES ('o1', 'github-work', 'github', 'GitHub (Work)', 'id', 'secret', 0, 0)`,
    );
    sqlite.run(
      `INSERT INTO social_connections (id, user_id, provider, provider_user_id, access_token, profile_data, connected_at)
       VALUES ('c1', 'alice', 'github-work', 'gh-1', 'token', '{}', 0)`,
    );

    const body = await listConnections();
    expect(body.connections).toEqual([
      {
        id: "c1",
        provider: "github-work",
        provider_user_id: "gh-1",
        profile: {},
        connected_at: 0,
      },
    ]);
    expect(body.providers).toEqual([
      {
        slug: "github-work",
        name: "GitHub (Work)",
        provider: "github",
        icon_proxied_url: "/provider-icons/github.svg",
        icon_invert_on_dark: true,
        enabled: false,
      },
    ]);
    expect(body.sources_complete).toBe(true);
  });

  test("reads a source's own enabled flag, whatever /api/site said", async () => {
    sqlite.run(
      `INSERT INTO oauth_sources (id, slug, provider, name, client_id, client_secret, enabled, created_at)
       VALUES ('o1', 'github-work', 'github', 'GitHub (Work)', 'id', 'secret', 1, 0)`,
    );
    sqlite.run(
      `INSERT INTO social_connections (id, user_id, provider, provider_user_id, access_token, profile_data, connected_at)
       VALUES ('c1', 'alice', 'github-work', 'gh-1', 'token', '{}', 0)`,
    );

    const body = await listConnections();
    expect(body.providers).toEqual([
      expect.objectContaining({ slug: "github-work", enabled: true }),
    ]);
  });

  test("leaves the display metadata out when it is not asked for", async () => {
    sqlite.run(
      `INSERT INTO oauth_sources (id, slug, provider, name, client_id, client_secret, enabled, created_at)
       VALUES ('o1', 'github-work', 'github', 'GitHub (Work)', 'id', 'secret', 1, 0)`,
    );
    sqlite.run(
      `INSERT INTO social_connections (id, user_id, provider, provider_user_id, access_token, profile_data, connected_at)
       VALUES ('c1', 'alice', 'github-work', 'gh-1', 'token', '{}', 0)`,
    );

    const body = await listConnections("");
    expect(body.connections).toEqual([
      {
        id: "c1",
        provider: "github-work",
        provider_user_id: "gh-1",
        profile: {},
        connected_at: 0,
      },
    ]);
    expect(body.providers).toBeUndefined();
  });
});
