import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import oauthRoutes from "../src/worker/routes/oauth";
import teamsRoutes from "../src/worker/routes/teams";
import { signJWT } from "../src/worker/lib/jwt";
import { SESSION_COOKIE } from "../src/worker/lib/cookies";
import { d1, executionCtx, MemoryKv, migratedDatabase } from "./setup/d1";

const jwtSecret = "test-jwt-secret-team-grants";
let sqlite: Database;
let app: Hono;
let now: number;

function testEnv(): Env {
  return {
    DB: d1(sqlite),
    APP_URL: "https://prism.example",
    KV_CACHE: new MemoryKv() as unknown as KVNamespace,
    KV_SESSIONS: new MemoryKv({
      "system:jwt_secret": jwtSecret,
    }) as unknown as KVNamespace,
  } as unknown as Env;
}

async function sessionCookie(userId: string, username: string) {
  const sessionId = `sess_${userId}`;
  sqlite.run(
    "INSERT OR REPLACE INTO sessions (id, user_id, token_hash, created_at, expires_at) VALUES (?, ?, 'hash', ?, ?)",
    [sessionId, userId, now, now + 3600],
  );
  const jwt = await signJWT(
    {
      sub: userId,
      role: "user",
      sessionId,
      email: `${username}@example.com`,
      username,
      display_name: username,
      avatar_url: null,
    },
    jwtSecret,
    3600,
  );
  return `${SESSION_COOKIE}=${jwt}`;
}

function seedGrant(opts: {
  id: string;
  userId: string;
  teamId: string;
  permissions: string[];
  tokenScopes: string[];
  consentScopes?: string[];
  refreshToken?: string;
}) {
  const consentScopes = opts.consentScopes ?? opts.tokenScopes;
  sqlite.run(
    `INSERT INTO team_scope_grants (id, grantor_user_id, team_id, client_id, permissions, granted_at)
     VALUES (?, ?, ?, 'client_a', ?, ?)`,
    [
      `g_${opts.id}`,
      opts.userId,
      opts.teamId,
      JSON.stringify(opts.permissions),
      now,
    ],
  );
  sqlite.run(
    `INSERT OR REPLACE INTO oauth_consents (id, user_id, client_id, scopes, granted_at)
     VALUES (?, ?, 'client_a', ?, ?)`,
    [`c_${opts.id}`, opts.userId, JSON.stringify(consentScopes), now],
  );
  sqlite.run(
    `INSERT INTO oauth_tokens (id, access_token, refresh_token, client_id, user_id, scopes, expires_at, refresh_expires_at, created_at)
     VALUES (?, ?, ?, 'client_a', ?, ?, ?, ?, ?)`,
    [
      `tok_${opts.id}`,
      `at_${opts.id}`,
      opts.refreshToken ?? `rt_${opts.id}`,
      opts.userId,
      JSON.stringify(opts.tokenScopes),
      now + 600,
      now + 86400,
      now,
    ],
  );
}

function refresh(refreshToken: string) {
  return app.fetch(
    new Request("https://prism.example/api/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: "client_a",
        refresh_token: refreshToken,
      }),
    }),
    testEnv(),
    executionCtx,
  );
}

beforeEach(() => {
  sqlite = migratedDatabase();
  now = Math.floor(Date.now() / 1000);
  sqlite.exec(`
    INSERT INTO users (id, username, email, created_at, updated_at) VALUES
      ('owner', 'owner', 'owner@example.com', ${now}, ${now}),
      ('admin', 'admin', 'admin@example.com', ${now}, ${now});
    INSERT INTO oauth_apps (id, client_id, client_secret, name, owner_id, redirect_uris, allowed_scopes, is_public, created_at, updated_at)
      VALUES ('app_a', 'client_a', '', 'App A', 'owner', '["https://app.example/cb"]', '["openid","offline_access","team:read","team:write"]', 1, ${now}, ${now});
    INSERT INTO teams (id, name, created_at, updated_at) VALUES ('t', 'Crew', ${now}, ${now});
    INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES
      ('t', 'owner', 'owner', ${now}),
      ('t', 'admin', 'admin', ${now});
  `);
  app = new Hono();
  app.route("/api/oauth", oauthRoutes);
  app.route("/api/teams", teamsRoutes);
});

afterEach(() => sqlite.close());

describe("team scope grant lifecycle on membership changes", () => {
  test("removing a grantor revokes their team grants, tokens, codes, and strips consents without touching other grantors", async () => {
    seedGrant({
      id: "admin",
      userId: "admin",
      teamId: "t",
      permissions: ["read", "write"],
      tokenScopes: ["openid", "team:t:read", "team:t:write", "offline_access"],
    });
    seedGrant({
      id: "owner",
      userId: "owner",
      teamId: "t",
      permissions: ["read", "write"],
      tokenScopes: ["team:t:read", "team:t:write", "offline_access"],
    });
    sqlite.run(
      `INSERT INTO oauth_codes (code, client_id, user_id, redirect_uri, scopes, expires_at, created_at)
       VALUES ('pending_code', 'client_a', 'admin', 'https://app.example/cb', '["team:t:write"]', ?, ?)`,
      [now + 600, now],
    );

    const cookie = await sessionCookie("owner", "owner");
    const del = await app.fetch(
      new Request("https://prism.example/api/teams/t/members/admin", {
        method: "DELETE",
        headers: { Cookie: cookie },
      }),
      testEnv(),
      executionCtx,
    );
    expect(del.status).toBe(200);

    // Grantor's rows are cleaned up; non-team consent scopes stay intact.
    expect(
      sqlite
        .query(
          "SELECT id FROM team_scope_grants WHERE grantor_user_id = 'admin'",
        )
        .all(),
    ).toEqual([]);
    expect(
      sqlite.query("SELECT id FROM oauth_tokens WHERE user_id = 'admin'").all(),
    ).toEqual([]);
    expect(
      sqlite
        .query("SELECT code FROM oauth_codes WHERE user_id = 'admin'")
        .all(),
    ).toEqual([]);
    expect(
      sqlite
        .query("SELECT scopes FROM oauth_consents WHERE user_id = 'admin'")
        .get(),
    ).toEqual({ scopes: '["openid","offline_access"]' });

    // Refreshing the removed grantor's token fails.
    expect((await refresh("rt_admin")).status).toBe(400);

    // Another grantor's token on the same app still works.
    const ownerInfo = await app.fetch(
      new Request("https://prism.example/api/oauth/me/team/t/info", {
        headers: { Authorization: "Bearer at_owner" },
      }),
      testEnv(),
      executionCtx,
    );
    expect(ownerInfo.status).toBe(200);
  });

  test("demoting a grantor narrows write grants to read and does not restore write on re-promotion", async () => {
    seedGrant({
      id: "admin",
      userId: "admin",
      teamId: "t",
      permissions: ["read", "write"],
      tokenScopes: ["team:t:read", "team:t:write", "offline_access"],
    });

    const cookie = await sessionCookie("owner", "owner");
    const demote = await app.fetch(
      new Request("https://prism.example/api/teams/t/members/admin", {
        method: "PATCH",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ role: "member" }),
      }),
      testEnv(),
      executionCtx,
    );
    expect(demote.status).toBe(200);

    expect(
      sqlite
        .query(
          "SELECT permissions FROM team_scope_grants WHERE grantor_user_id = 'admin'",
        )
        .get(),
    ).toEqual({ permissions: '["read"]' });
    expect(
      sqlite
        .query("SELECT scopes FROM oauth_consents WHERE user_id = 'admin'")
        .get(),
    ).toEqual({ scopes: '["team:t:read","offline_access"]' });

    // Read still works; write is refused.
    expect(
      (
        await app.fetch(
          new Request("https://prism.example/api/oauth/me/team/t/info", {
            headers: { Authorization: "Bearer at_admin" },
          }),
          testEnv(),
          executionCtx,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await app.fetch(
          new Request("https://prism.example/api/oauth/me/team/t/info", {
            method: "PATCH",
            headers: {
              Authorization: "Bearer at_admin",
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ name: "Defaced" }),
          }),
          testEnv(),
          executionCtx,
        )
      ).status,
    ).toBe(403);

    // Refreshing issues only the narrowed scope.
    const refreshed = await refresh("rt_admin");
    expect(refreshed.status).toBe(200);
    const body = await refreshed.json<{
      access_token: string;
      scope: string;
    }>();
    expect(body.scope).toBe("team:t:read offline_access");

    // Re-promoting later does not silently restore the stripped write scope.
    const promote = await app.fetch(
      new Request("https://prism.example/api/teams/t/members/admin", {
        method: "PATCH",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ role: "admin" }),
      }),
      testEnv(),
      executionCtx,
    );
    expect(promote.status).toBe(200);
    expect(
      (
        await app.fetch(
          new Request("https://prism.example/api/oauth/me/team/t/info", {
            method: "PATCH",
            headers: {
              Authorization: `Bearer ${body.access_token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ name: "Still Blocked" }),
          }),
          testEnv(),
          executionCtx,
        )
      ).status,
    ).toBe(403);
  });

  test("demoting a grantor whose token held only write + offline_access deletes the token outright", async () => {
    seedGrant({
      id: "write_only",
      userId: "admin",
      teamId: "t",
      permissions: ["write"],
      tokenScopes: ["team:t:write", "offline_access"],
    });

    const cookie = await sessionCookie("owner", "owner");
    const demote = await app.fetch(
      new Request("https://prism.example/api/teams/t/members/admin", {
        method: "PATCH",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ role: "member" }),
      }),
      testEnv(),
      executionCtx,
    );
    expect(demote.status).toBe(200);
    expect(
      sqlite
        .query("SELECT id FROM oauth_tokens WHERE id = 'tok_write_only'")
        .get(),
    ).toBeNull();
    expect(
      sqlite
        .query("SELECT id FROM team_scope_grants WHERE id = 'g_write_only'")
        .get(),
    ).toBeNull();
    expect((await refresh("rt_write_only")).status).toBe(400);
  });

  test("removing a parent-team admin or reparenting a sub-team revokes inherited sub-team grants", async () => {
    sqlite.exec(`
      INSERT INTO teams (id, name, parent_team_id, created_at, updated_at)
        VALUES ('sub', 'Sub', 't', ${now}, ${now});
      INSERT INTO team_members (team_id, user_id, role, joined_at)
        VALUES ('sub', 'owner', 'owner', ${now});
    `);
    seedGrant({
      id: "sub_admin",
      userId: "admin",
      teamId: "sub",
      permissions: ["read", "write"],
      tokenScopes: ["team:sub:read", "team:sub:write", "offline_access"],
    });

    // Reparenting 'sub' out of 't' drops inherited admin 'admin''s access.
    const cookie = await sessionCookie("owner", "owner");
    const reparent = await app.fetch(
      new Request("https://prism.example/api/teams/sub", {
        method: "PATCH",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ parent_team_id: null }),
      }),
      testEnv(),
      executionCtx,
    );
    expect(reparent.status).toBe(200);
    expect(
      sqlite
        .query("SELECT id FROM oauth_tokens WHERE id = 'tok_sub_admin'")
        .get(),
    ).toBeNull();
    expect((await refresh("rt_sub_admin")).status).toBe(400);
  });

  test("refresh_token re-validates bound team scopes even if membership changed out-of-band", async () => {
    seedGrant({
      id: "oob",
      userId: "admin",
      teamId: "t",
      permissions: ["read", "write"],
      tokenScopes: ["team:t:read", "team:t:write", "offline_access"],
    });

    // Simulate out-of-band demotion directly in DB.
    sqlite.run(
      "UPDATE team_members SET role = 'member' WHERE team_id = 't' AND user_id = 'admin'",
    );
    const demotedRefresh = await refresh("rt_oob");
    expect(demotedRefresh.status).toBe(200);
    const demotedBody = await demotedRefresh.json<{
      scope: string;
      refresh_token: string;
    }>();
    expect(demotedBody.scope).toBe("team:t:read offline_access");

    // Simulate out-of-band removal directly in DB.
    sqlite.run(
      "DELETE FROM team_members WHERE team_id = 't' AND user_id = 'admin'",
    );
    const removedRefresh = await refresh(demotedBody.refresh_token);
    expect(removedRefresh.status).toBe(400);
    expect(
      sqlite.query("SELECT id FROM oauth_tokens WHERE id = 'tok_oob'").get(),
    ).toBeNull();
  });
});
