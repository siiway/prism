import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import oauthRoutes from "../src/worker/routes/oauth";
import { signJWT } from "../src/worker/lib/jwt";
import { SESSION_COOKIE } from "../src/worker/lib/cookies";
import { d1, executionCtx, MemoryKv, migratedDatabase } from "./setup/d1";

const jwtSecret = "test-jwt-secret-oauth";
let sqlite: Database;
let db: D1Database;
let app: Hono;

function testEnv(): Env {
  return {
    DB: db,
    APP_URL: "https://prism.example",
    KV_CACHE: new MemoryKv() as unknown as KVNamespace,
    KV_SESSIONS: new MemoryKv({
      "system:jwt_secret": jwtSecret,
    }) as unknown as KVNamespace,
  } as unknown as Env;
}

beforeEach(() => {
  sqlite = migratedDatabase();
  db = d1(sqlite);

  app = new Hono();
  app.route("/oauth", oauthRoutes);
});

afterEach(() => sqlite.close());

async function makeSessionCookie(
  userId: string,
  username: string,
): Promise<string> {
  const sessionId = `s_${userId}`;
  const now = Math.floor(Date.now() / 1000);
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

describe("OAuth auto-authorization with production routes", () => {
  test("GET /oauth/app-info calculates auto_authorize_eligible accurately based on DB record and scopes", async () => {
    const now = Math.floor(Date.now() / 1000);
    sqlite.run(
      `INSERT INTO users (id, username, email, created_at, updated_at) VALUES ('u1', 'alice', 'alice@example.com', ?, ?)`,
      [now, now],
    );
    sqlite.run(
      `INSERT INTO oauth_apps (id, client_id, client_secret, name, owner_id, redirect_uris, allowed_scopes, created_at, updated_at)
       VALUES ('app_1', 'client_1', 'x', 'Test App', 'u1', '["https://example.com/cb"]', '["openid","profile","email"]', ?, ?)`,
      [now, now],
    );

    const cookie = await makeSessionCookie("u1", "alice");

    // Case 1: No prior consent in DB -> auto_authorize_eligible = false
    const res1 = await app.fetch(
      new Request(
        "https://prism.example/oauth/app-info?client_id=client_1&redirect_uri=https://example.com/cb&response_type=code&scope=openid%20profile",
        { headers: { Cookie: cookie } },
      ),
      testEnv(),
      executionCtx,
    );
    expect(res1.status).toBe(200);
    const body1 = await res1.json<{ auto_authorize_eligible: boolean }>();
    expect(body1.auto_authorize_eligible).toBe(false);

    // Case 2: Prior consent with auto_authorize = 1 and exact scope match ["openid", "profile"]
    sqlite.run(
      `INSERT INTO oauth_consents (id, user_id, client_id, scopes, granted_at, auto_authorize)
       VALUES ('c1', 'u1', 'client_1', '["openid","profile"]', ?, 1)`,
      [now],
    );

    const res2 = await app.fetch(
      new Request(
        "https://prism.example/oauth/app-info?client_id=client_1&redirect_uri=https://example.com/cb&response_type=code&scope=profile%20openid",
        { headers: { Cookie: cookie } },
      ),
      testEnv(),
      executionCtx,
    );
    expect(res2.status).toBe(200);
    const body2 = await res2.json<{ auto_authorize_eligible: boolean }>();
    expect(body2.auto_authorize_eligible).toBe(true);

    // Case 2b: a repeated scope token is the same request, so it still matches
    const res2b = await app.fetch(
      new Request(
        "https://prism.example/oauth/app-info?client_id=client_1&redirect_uri=https://example.com/cb&response_type=code&scope=openid%20profile%20openid",
        { headers: { Cookie: cookie } },
      ),
      testEnv(),
      executionCtx,
    );
    expect(res2b.status).toBe(200);
    const body2b = await res2b.json<{
      auto_authorize_eligible: boolean;
      scopes: string[];
    }>();
    expect(body2b.auto_authorize_eligible).toBe(true);
    expect(body2b.scopes).toEqual(["openid", "profile"]);

    // Case 3: Scope changed (e.g. requesting email now) -> auto_authorize_eligible = false
    const res3 = await app.fetch(
      new Request(
        "https://prism.example/oauth/app-info?client_id=client_1&redirect_uri=https://example.com/cb&response_type=code&scope=openid%20profile%20email",
        { headers: { Cookie: cookie } },
      ),
      testEnv(),
      executionCtx,
    );
    expect(res3.status).toBe(200);
    const body3 = await res3.json<{ auto_authorize_eligible: boolean }>();
    expect(body3.auto_authorize_eligible).toBe(false);

    // Case 4: prompt=consent forces UI -> auto_authorize_eligible = false
    const res4 = await app.fetch(
      new Request(
        "https://prism.example/oauth/app-info?client_id=client_1&redirect_uri=https://example.com/cb&response_type=code&scope=openid%20profile&prompt=consent",
        { headers: { Cookie: cookie } },
      ),
      testEnv(),
      executionCtx,
    );
    expect(res4.status).toBe(200);
    const body4 = await res4.json<{ auto_authorize_eligible: boolean }>();
    expect(body4.auto_authorize_eligible).toBe(false);
  });

  test("an optional scope the person keeps declining doesn't end a remembered authorization", async () => {
    const now = Math.floor(Date.now() / 1000);
    sqlite.run(
      `INSERT INTO users (id, username, email, created_at, updated_at) VALUES ('u1', 'alice', 'alice@example.com', ?, ?)`,
      [now, now],
    );
    // The app can ask for profile as an optional extra.
    sqlite.run(
      `INSERT INTO oauth_apps (id, client_id, client_secret, name, owner_id, redirect_uris, allowed_scopes, optional_scopes, created_at, updated_at)
       VALUES ('app_1', 'client_1', 'x', 'Test App', 'u1', '["https://example.com/cb"]',
               '["openid","profile","email"]', '["profile"]', ?, ?)`,
      [now, now],
    );
    const cookie = await makeSessionCookie("u1", "alice");
    const appInfo = async (query: string) =>
      (
        await app.fetch(
          new Request(
            `https://prism.example/oauth/app-info?client_id=client_1&redirect_uri=https://example.com/cb&response_type=code&${query}`,
            { headers: { Cookie: cookie } },
          ),
          testEnv(),
          executionCtx,
        )
      ).json<{
        auto_authorize_eligible: boolean;
        silent_scopes: string[];
      }>();
    const approve = (body: Record<string, unknown>) =>
      app.fetch(
        new Request("https://prism.example/oauth/authorize", {
          method: "POST",
          headers: { Cookie: cookie, "Content-Type": "application/json" },
          body: JSON.stringify({
            client_id: "client_1",
            redirect_uri: "https://example.com/cb",
            action: "approve",
            ...body,
          }),
        }),
        testEnv(),
        executionCtx,
      );

    // First sign-in: asked for openid profile, the person gives openid
    // only, and says always.
    expect(
      (await approve({ scope: "openid", authorization_mode: "always" })).status,
    ).toBe(200);

    // The app asks for the same thing again, profile included. Nothing it
    // needs is new, so the sign-in goes through and grants what was given.
    const info = await appInfo("scope=openid%20profile");
    expect(info.auto_authorize_eligible).toBe(true);
    expect(info.silent_scopes).toEqual(["openid"]);

    // The silent approval, as the page sends it: "auto" and the server's
    // scopes. The remembered authorization is left as it was.
    const silent = await approve({
      scope: info.silent_scopes.join(" "),
      authorization_mode: "auto",
    });
    expect(silent.status).toBe(200);
    const consent = sqlite
      .query(
        "SELECT auto_authorize, scopes FROM oauth_consents WHERE user_id = 'u1' AND client_id = 'client_1'",
      )
      .get() as { auto_authorize: number; scopes: string };
    expect(consent).toMatchObject({
      auto_authorize: 1,
      scopes: '["openid"]',
    });

    // A scope the app needs and was never given still asks: nothing may be
    // granted without the screen.
    const asked = await appInfo("scope=openid%20email");
    expect(asked.auto_authorize_eligible).toBe(false);
    expect(asked.silent_scopes).toEqual([]);
  });

  test("an automatic approval is checked against the consent as it is then", async () => {
    const now = Math.floor(Date.now() / 1000);
    sqlite.run(
      `INSERT INTO users (id, username, email, created_at, updated_at) VALUES ('u1', 'alice', 'alice@example.com', ?, ?)`,
      [now, now],
    );
    sqlite.run(
      `INSERT INTO oauth_apps (id, client_id, client_secret, name, owner_id, redirect_uris, allowed_scopes, created_at, updated_at)
       VALUES ('app_1', 'client_1', 'x', 'Test App', 'u1', '["https://example.com/cb"]',
               '["openid","profile"]', ?, ?)`,
      [now, now],
    );
    sqlite.run(
      `INSERT INTO oauth_consents (id, user_id, client_id, scopes, granted_at, auto_authorize)
       VALUES ('c1', 'u1', 'client_1', '["openid","profile"]', ?, 1)`,
      [now],
    );
    const cookie = await makeSessionCookie("u1", "alice");
    const auto = (scope: string) =>
      app.fetch(
        new Request("https://prism.example/oauth/authorize", {
          method: "POST",
          headers: { Cookie: cookie, "Content-Type": "application/json" },
          body: JSON.stringify({
            client_id: "client_1",
            redirect_uri: "https://example.com/cb",
            scope,
            action: "approve",
            authorization_mode: "auto",
          }),
        }),
        testEnv(),
        executionCtx,
      );
    // The page loaded when the consent was remembered; it is turned off
    // before the approval arrives. Nobody decided on a screen, so the
    // choice to not remember it stands: the approval goes through as an
    // ordinary one-time approval would, and doesn't turn it back on.
    sqlite.run("UPDATE oauth_consents SET auto_authorize = 0");
    expect((await auto("openid")).status).toBe(200);
    const consent = sqlite
      .query("SELECT auto_authorize FROM oauth_consents WHERE id = 'c1'")
      .get() as { auto_authorize: number };
    expect(consent.auto_authorize).toBe(0);

    // Revoked in between: the claim finds no consent to stand on and
    // counts for nothing. What it writes is a fresh, unremembered consent
    // under its code, as an ordinary one-time approval would.
    sqlite.run("DELETE FROM oauth_consents");
    expect((await auto("openid")).status).toBe(200);
    const rows = sqlite
      .query(
        "SELECT c.auto_authorize, (SELECT COUNT(*) FROM oauth_codes o WHERE o.consent_id = c.id) AS codes FROM oauth_consents c",
      )
      .all() as Array<{ auto_authorize: number; codes: number }>;
    expect(rows).toEqual([{ auto_authorize: 0, codes: 1 }]);
  });

  test("a code issued under a revoked consent is not redeemed", async () => {
    const now = Math.floor(Date.now() / 1000);
    sqlite.run(
      `INSERT INTO users (id, username, email, created_at, updated_at) VALUES ('u1', 'alice', 'alice@example.com', ?, ?)`,
      [now, now],
    );
    sqlite.run(
      `INSERT INTO oauth_apps (id, client_id, client_secret, name, owner_id, redirect_uris, allowed_scopes, created_at, updated_at)
       VALUES ('app_1', 'client_1', 'x', 'Test App', 'u1', '["https://example.com/cb"]',
               '["openid"]', ?, ?)`,
      [now, now],
    );
    const cookie = await makeSessionCookie("u1", "alice");
    const res = await app.fetch(
      new Request("https://prism.example/oauth/authorize", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: "client_1",
          redirect_uri: "https://example.com/cb",
          scope: "openid",
          action: "approve",
          authorization_mode: "always",
        }),
      }),
      testEnv(),
      executionCtx,
    );
    expect(res.status).toBe(200);
    const row = sqlite
      .query("SELECT code, consent_id FROM oauth_codes")
      .get() as { code: string; consent_id: string };
    expect(row.consent_id).toMatch(/^.{8,}$/);

    // The consent goes (as revoking the app does), the code row stays: the
    // window the revocation's own delete missed.
    sqlite.run("DELETE FROM oauth_consents");
    const redeem = await app.fetch(
      new Request("https://prism.example/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: row.code,
          redirect_uri: "https://example.com/cb",
          client_id: "client_1",
          client_secret: "x",
        }).toString(),
      }),
      testEnv(),
      executionCtx,
    );
    expect(redeem.status).toBe(400);
    expect(await redeem.json()).toMatchObject({ error: "invalid_grant" });
  });

  test("POST /oauth/authorize derives authorization_mode and auto_authorize in DB correctly", async () => {
    const now = Math.floor(Date.now() / 1000);
    sqlite.run(
      `INSERT INTO users (id, username, email, created_at, updated_at) VALUES ('u1', 'alice', 'alice@example.com', ?, ?)`,
      [now, now],
    );
    sqlite.run(
      `INSERT INTO oauth_apps (id, client_id, client_secret, name, owner_id, redirect_uris, allowed_scopes, created_at, updated_at)
       VALUES ('app_1', 'client_1', 'x', 'Test App', 'u1', '["https://example.com/cb"]', '["openid","profile","email"]', ?, ?)`,
      [now, now],
    );

    const cookie = await makeSessionCookie("u1", "alice");

    // Approve with authorization_mode: "always"
    const approveRes = await app.fetch(
      new Request("https://prism.example/oauth/authorize", {
        method: "POST",
        headers: {
          Cookie: cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          client_id: "client_1",
          redirect_uri: "https://example.com/cb",
          scope: "openid profile profile",
          action: "approve",
          authorization_mode: "always",
        }),
      }),
      testEnv(),
      executionCtx,
    );

    expect(approveRes.status).toBe(200);
    const consent = sqlite
      .query(
        "SELECT auto_authorize, scopes FROM oauth_consents WHERE user_id = 'u1' AND client_id = 'client_1'",
      )
      .get() as { auto_authorize: number; scopes: string };
    expect(consent.auto_authorize).toBe(1);
    expect(JSON.parse(consent.scopes)).toEqual(["openid", "profile"]);

    // Next time, approve with authorization_mode: "once" resets auto_authorize to 0
    const approveOnceRes = await app.fetch(
      new Request("https://prism.example/oauth/authorize", {
        method: "POST",
        headers: {
          Cookie: cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          client_id: "client_1",
          redirect_uri: "https://example.com/cb",
          scope: "openid profile",
          action: "approve",
          authorization_mode: "once",
        }),
      }),
      testEnv(),
      executionCtx,
    );

    expect(approveOnceRes.status).toBe(200);
    const consentAfter = sqlite
      .query(
        "SELECT auto_authorize FROM oauth_consents WHERE user_id = 'u1' AND client_id = 'client_1'",
      )
      .get() as { auto_authorize: number };
    expect(consentAfter.auto_authorize).toBe(0);
  });

  test("PATCH /oauth/consents/:clientId disables auto_authorize", async () => {
    const now = Math.floor(Date.now() / 1000);
    sqlite.run(
      `INSERT INTO users (id, username, email, created_at, updated_at) VALUES ('u1', 'alice', 'alice@example.com', ?, ?)`,
      [now, now],
    );
    sqlite.run(
      `INSERT INTO oauth_consents (id, user_id, client_id, scopes, granted_at, auto_authorize)
       VALUES ('c1', 'u1', 'client_1', '["openid"]', ?, 1)`,
      [now],
    );

    const cookie = await makeSessionCookie("u1", "alice");

    const patchRes = await app.fetch(
      new Request("https://prism.example/oauth/consents/client_1", {
        method: "PATCH",
        headers: {
          Cookie: cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ auto_authorize: false }),
      }),
      testEnv(),
      executionCtx,
    );

    expect(patchRes.status).toBe(200);
    const row = sqlite
      .query(
        "SELECT auto_authorize FROM oauth_consents WHERE user_id = 'u1' AND client_id = 'client_1'",
      )
      .get() as { auto_authorize: number };
    expect(row.auto_authorize).toBe(0);
  });
});
