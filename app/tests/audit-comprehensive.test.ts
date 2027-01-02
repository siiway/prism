import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import type { Format1ChallengeResult } from "capjs-core";
import authRoutes from "../src/worker/routes/auth";
import inviteRegistrationRoutes from "../src/worker/routes/invite-registration";
import initRoutes from "../src/worker/routes/init";
import userRoutes from "../src/worker/routes/user";
import teamRoutes from "../src/worker/routes/teams";
import appRoutes from "../src/worker/routes/apps";
import oauthRoutes from "../src/worker/routes/oauth";
import samlProfileRoutes from "../src/worker/routes/samlProfiles";
import adminRoutes from "../src/worker/routes/admin";
import { setConfigValues } from "../src/worker/lib/config";
import { issueCapChallenge, redeemCapChallenge } from "../src/worker/lib/cap";
import { hashPassword, sha256Hex } from "../src/worker/lib/crypto";
import { signJWT } from "../src/worker/lib/jwt";
import { SESSION_COOKIE } from "../src/worker/lib/cookies";
import { PRISM_INTERNAL_CLIENT_ID, grantSudo } from "../src/worker/lib/sudo";
import { d1, executionCtx, migratedDatabase } from "./setup/d1";

const JWT_SECRET = "test-jwt-secret-audit-comprehensive";

class ListableMemoryKv {
  private store: Map<string, string>;
  constructor(initial: Record<string, string> = {}) {
    this.store = new Map(Object.entries(initial));
  }
  async get(key: string) {
    return this.store.get(key) ?? null;
  }
  async put(key: string, value: string) {
    this.store.set(key, value);
  }
  async delete(key: string) {
    this.store.delete(key);
  }
  async list(opts?: { prefix?: string; cursor?: string; limit?: number }) {
    const prefix = opts?.prefix ?? "";
    const keys: Array<{ name: string }> = [];
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) keys.push({ name: key });
    }
    return { keys, list_complete: true };
  }
}

let sqlite: Database;
let kvCache: ListableMemoryKv;
let kvSessions: ListableMemoryKv;
let env: Env;
let app: Hono;
const originalFetch = globalThis.fetch;

interface AuditRow {
  id: string;
  scope: string;
  scope_id: string | null;
  action: string;
  actor_id: string | null;
  actor_name: string | null;
  resource_type: string | null;
  resource_id: string | null;
  resource_name: string | null;
  ip: string | null;
  user_agent: string | null;
  metadata: string;
  created_at: number;
}

function buildApp(): Hono {
  const h = new Hono();
  h.route("/api/init", initRoutes);
  h.route("/api", inviteRegistrationRoutes);
  h.route("/api/auth", authRoutes);
  h.route("/api/user", userRoutes);
  h.route("/api/teams", teamRoutes);
  h.route("/api/apps", appRoutes);
  h.route("/api/oauth", oauthRoutes);
  h.route("/api/saml/profiles", samlProfileRoutes);
  h.route("/api/admin", adminRoutes);
  return h;
}

function queryAudit(action?: string): AuditRow[] {
  if (action) {
    return sqlite
      .query(
        "SELECT * FROM audit_events WHERE action = ? ORDER BY created_at ASC, rowid ASC",
      )
      .all(action) as AuditRow[];
  }
  return sqlite
    .query("SELECT * FROM audit_events ORDER BY created_at ASC, rowid ASC")
    .all() as AuditRow[];
}

async function waitAudit(): Promise<void> {
  await Bun.sleep(25);
}

async function sessionCookieFor(user: {
  id: string;
  username: string;
  email: string;
  role: "admin" | "user";
  sessionId: string;
}): Promise<string> {
  const jwt = await signJWT(
    {
      sub: user.id,
      role: user.role,
      sessionId: user.sessionId,
      email: user.email,
      username: user.username,
      display_name: user.username,
      avatar_url: null,
    },
    JWT_SECRET,
    3600,
  );
  return `${SESSION_COOKIE}=${jwt}`;
}

async function seedUser(opts: {
  id: string;
  username: string;
  email: string;
  password?: string;
  role?: "admin" | "user";
  sessionId?: string;
}): Promise<{ cookie: string; sessionId: string }> {
  const role = opts.role ?? "user";
  const sessionId = opts.sessionId ?? `sess-${opts.id}`;
  const hash = opts.password ? await hashPassword(opts.password) : null;
  sqlite
    .prepare(
      `INSERT INTO users (id, email, username, display_name, password_hash, role, email_verified, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 1, 1000, 1000)`,
    )
    .run(opts.id, opts.email, opts.username, opts.username, hash, role);
  sqlite
    .prepare(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at)
       VALUES (?, ?, ?, 9999999999, 1000)`,
    )
    .run(sessionId, opts.id, `tokhash-${sessionId}`);
  const cookie = await sessionCookieFor({
    id: opts.id,
    username: opts.username,
    email: opts.email,
    role,
    sessionId,
  });
  return { cookie, sessionId };
}

function fnv1a(str: string): number {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash +=
      (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  return hash >>> 0;
}

function prng(seed: string, length: number): string {
  let state = fnv1a(seed);
  let out = "";
  while (out.length < length) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out += (state >>> 0).toString(16).padStart(8, "0");
  }
  return out.slice(0, length);
}

async function solveSha256Format1(
  ch: Format1ChallengeResult,
): Promise<number[]> {
  const solutions: number[] = [];
  for (let i = 1; i <= ch.challenge.c; i++) {
    const salt = prng(`${ch.token}${i}`, ch.challenge.s);
    const target = prng(`${ch.token}${i}d`, ch.challenge.d);
    let nonce = 0;
    while (true) {
      const hex = await sha256Hex(`${salt}${nonce}`);
      if (hex.startsWith(target)) {
        solutions.push(nonce);
        break;
      }
      nonce++;
    }
  }
  return solutions;
}

async function req(
  path: string,
  init: RequestInit & { cookie?: string } = {},
  envOverride?: Partial<Env>,
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("Cookie", init.cookie);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  headers.set("CF-Connecting-IP", "203.0.113.42");
  headers.set("User-Agent", "PrismAuditTest/1.0");
  return app.fetch(
    new Request(`https://prism.example${path}`, { ...init, headers }),
    { ...env, ...envOverride } as Env,
    executionCtx,
  );
}

beforeEach(() => {
  sqlite = migratedDatabase();
  kvCache = new ListableMemoryKv();
  kvSessions = new ListableMemoryKv({ "system:jwt_secret": JWT_SECRET });
  env = {
    DB: d1(sqlite),
    APP_URL: "https://prism.example",
    KV_CACHE: kvCache as unknown as KVNamespace,
    KV_SESSIONS: kvSessions as unknown as KVNamespace,
  } as unknown as Env;
  app = buildApp();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  sqlite.close();
});

describe("registration and captcha audit logging", () => {
  test("POST /api/auth/register logs user + platform user.register and user.login when captcha is disabled", async () => {
    await setConfigValues(env.DB, {
      allow_registration: true,
      captcha_providers: ["none"],
    });

    const res = await req("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({
        email: "alice@example.com",
        username: "alice",
        password: "Password123!",
        display_name: "Alice Example",
      }),
    });
    expect(res.status).toBe(201);
    await waitAudit();

    const regRows = queryAudit("user.register");
    expect(regRows.map((r) => r.scope).sort()).toEqual(["platform", "user"]);
    for (const row of regRows) {
      expect(row.actor_name).toBe("alice");
      expect(row.resource_name).toBe("@alice");
      expect(row.ip).toBe("203.0.*");
      const meta = JSON.parse(row.metadata);
      expect(meta.method).toBe("password");
      expect(meta.email).toBe("alice@example.com");
      expect(meta.display_name).toBe("Alice Example");
      expect(meta.captcha).toMatchObject({
        enabled: false,
        provider: "none",
        passed: true,
      });
      // Passwords must never appear in audit metadata
      expect(row.metadata).not.toContain("Password123!");
    }

    const loginRows = queryAudit("user.login");
    expect(loginRows).toHaveLength(1);
    expect(loginRows[0].scope).toBe("user");
    const loginMeta = JSON.parse(loginRows[0].metadata);
    expect(loginMeta.method).toBe("register");
    expect(loginMeta.captcha.provider).toBe("none");
  });

  test("POST /api/auth/register records Turnstile china variant telemetry and logs failure details", async () => {
    await setConfigValues(env.DB, {
      allow_registration: true,
      captcha_providers: ["turnstile"],
      turnstile_site_key: "site-global",
      turnstile_secret_key: "secret-global",
      turnstile_china_site_key: "site-china",
      turnstile_china_secret_key: "secret-china",
      turnstile_endpoint_mode: "china",
    });

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: true,
          hostname: "prism.example",
          action: "register",
          challenge_ts: "2026-12-20T00:00:00Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const okRes = await req("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({
        email: "bob@example.com",
        username: "bob",
        password: "Password123!",
        provider: "turnstile",
        captcha_variant: "china",
        captcha_token: "cf-tok-123",
      }),
    });
    expect(okRes.status).toBe(201);
    await waitAudit();

    const regRows = queryAudit("user.register");
    expect(regRows).toHaveLength(2);
    const meta = JSON.parse(regRows[0].metadata);
    expect(meta.captcha).toMatchObject({
      enabled: true,
      provider: "turnstile",
      declared_provider: "turnstile",
      used_default: false,
      enabled_providers: ["turnstile"],
      passed: true,
      variant: "china",
      hostname: "prism.example",
      action: "register",
      challenge_ts: "2026-12-20T00:00:00Z",
    });
    expect(regRows[0].metadata).not.toContain("cf-tok-123");
    expect(regRows[0].metadata).not.toContain("secret-china");

    // Failed Turnstile attempt -> user.register.failed in platform scope
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: false,
          "error-codes": ["invalid-input-response"],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const failRes = await req("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({
        email: "bot@example.com",
        username: "botuser",
        password: "Password123!",
        provider: "turnstile",
        captcha_variant: "global",
        captcha_token: "bad-tok",
      }),
    });
    expect(failRes.status).toBe(400);
    await waitAudit();

    const failRows = queryAudit("user.register.failed");
    expect(failRows).toHaveLength(1);
    expect(failRows[0].scope).toBe("platform");
    const failMeta = JSON.parse(failRows[0].metadata);
    expect(failMeta.reason).toBe("captcha_failed");
    expect(failMeta.username).toBe("botuser");
    expect(failMeta.captcha).toMatchObject({
      enabled: true,
      provider: "turnstile",
      variant: "global",
      passed: false,
      error_codes: ["invalid-input-response"],
    });
  });

  test("POST /api/auth/register records Cap embedded PoW protocol and parameters", async () => {
    await setConfigValues(env.DB, {
      allow_registration: true,
      captcha_providers: ["cap"],
      cap_mode: "embedded",
      cap_protocol: "sha256",
      cap_challenge_count: 2,
      cap_challenge_difficulty: 2,
      cap_instrumentation: false,
      cap_block_automated_browsers: false,
    });

    const issued = (await issueCapChallenge(env, {
      protocol: "sha256",
      challengeCount: 2,
      challengeDifficulty: 2,
      hashwxChallengeCount: 2,
      hashwxDifficulty: 2000,
      rswT: 1000,
      instrumentation: false,
      blockAutomatedBrowsers: false,
    })) as Format1ChallengeResult;
    const solutions = await solveSha256Format1(issued);
    const redeemed = await redeemCapChallenge(env, {
      token: issued.token,
      solutions,
    });
    expect(redeemed.success).toBe(true);
    if (!redeemed.success) throw new Error("expected cap token");

    const res = await req("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({
        email: "capuser@example.com",
        username: "capuser",
        password: "Password123!",
        provider: "cap",
        cap_token: redeemed.token,
      }),
    });
    expect(res.status).toBe(201);
    await waitAudit();

    const regRows = queryAudit("user.register");
    expect(regRows).toHaveLength(2);
    const meta = JSON.parse(regRows[0].metadata);
    expect(meta.captcha).toMatchObject({
      enabled: true,
      provider: "cap",
      passed: true,
      mode: "embedded",
      protocol: "sha256",
      challenge_count: 2,
      difficulty: 2,
      instrumentation: false,
      block_automated_browsers: false,
    });
    expect(regRows[0].metadata).not.toContain(redeemed.token);
  });

  test("POST /api/auth/register records GeeTest telemetry and site invite metadata without raw invite token", async () => {
    await seedUser({
      id: "admin1",
      username: "admin1",
      email: "admin1@example.com",
      role: "admin",
    });
    await setConfigValues(env.DB, {
      allow_registration: true,
      invite_only: true,
      captcha_providers: ["geetest"],
      geetest_captcha_id: "gt-id-1",
      geetest_captcha_key: "gt-secret-key",
      geetest_fail_open: true,
    });
    sqlite
      .prepare(
        `INSERT INTO site_invites (id, token, email, note, max_uses, use_count, created_by, created_at, enabled)
         VALUES ('inv-1', 'secret-invite-token-xyz', 'gt@example.com', 'VIP batch', 5, 0, 'admin1', 1000, 1)`,
      )
      .run();

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ status: "success", result: "success", reason: "" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const res = await req("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({
        email: "gt@example.com",
        username: "gtuser",
        password: "Password123!",
        invite_token: "secret-invite-token-xyz",
        provider: "geetest",
        geetest: {
          lot_number: "lot-999",
          captcha_output: "out-abc",
          pass_token: "pass-xyz",
          gen_time: "1700000000",
        },
      }),
    });
    expect(res.status).toBe(201);
    await waitAudit();

    const regRows = queryAudit("user.register");
    expect(regRows).toHaveLength(2);
    const meta = JSON.parse(regRows[0].metadata);
    expect(meta.captcha).toMatchObject({
      enabled: true,
      provider: "geetest",
      passed: true,
      lot_number: "lot-999",
      gen_time: "1700000000",
      fail_open: true,
      failed_open: false,
    });
    expect(meta.invite).toMatchObject({
      id: "inv-1",
      email: "gt@example.com",
      note: "VIP batch",
      max_uses: 5,
      use_count: 1,
    });
    // Raw invite token and GeeTest key must never leak into audit logs
    expect(regRows[0].metadata).not.toContain("secret-invite-token-xyz");
    expect(regRows[0].metadata).not.toContain("gt-secret-key");
  });

  test("POST /api/auth/register-with-invite logs user, platform, and team audit entries with captcha details", async () => {
    const { cookie: adminCookie } = await seedUser({
      id: "admin1",
      username: "admin1",
      email: "admin1@example.com",
      role: "admin",
    });
    await setConfigValues(env.DB, {
      allow_registration: true,
      captcha_providers: ["none"],
    });
    const teamRes = await req("/api/teams", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({ name: "Mint Team" }),
    });
    const { team } = (await teamRes.json()) as { team: { id: string } };
    await req(`/api/admin/teams/${team.id}/invite-registration`, {
      method: "PATCH",
      cookie: adminCookie,
      body: JSON.stringify({
        granted: true,
        exemptions: { email_verification: true },
      }),
    });
    const invRes = await req(`/api/teams/${team.id}/invites`, {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        role: "member",
        max_uses: 5,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        allows_registration: true,
      }),
    });
    expect(invRes.status).toBe(201);
    const { invite } = (await invRes.json()) as { invite: { token: string } };

    const regRes = await req("/api/auth/register-with-invite", {
      method: "POST",
      body: JSON.stringify({
        team_id: team.id,
        invite_token: invite.token,
        username: "minted1",
        password: "Password123!",
      }),
    });
    expect(regRes.status).toBe(201);
    await waitAudit();

    const userRegs = queryAudit("user.register");
    expect(userRegs.map((r) => r.scope).sort()).toEqual(["platform", "user"]);
    const teamRegs = queryAudit("team.member.invite_register");
    expect(teamRegs).toHaveLength(1);
    expect(teamRegs[0].scope).toBe("team");
    expect(teamRegs[0].scope_id).toBe(team.id);
    const tMeta = JSON.parse(teamRegs[0].metadata);
    expect(tMeta.method).toBe("team_invite");
    expect(tMeta.team_id).toBe(team.id);
    expect(tMeta.captcha).toMatchObject({ enabled: false, provider: "none" });
    expect(teamRegs[0].metadata).not.toContain(invite.token);
  });

  test("POST /api/init emits platform.init in platform and user scopes", async () => {
    const res = await req("/api/init", {
      method: "POST",
      body: JSON.stringify({
        site_name: "My Prism",
        email: "founder@example.com",
        username: "founder",
        password: "Password123!",
      }),
    });
    expect(res.status).toBe(201);
    await waitAudit();

    const initRows = queryAudit("platform.init");
    expect(initRows.map((r) => r.scope).sort()).toEqual(["platform", "user"]);
    const meta = JSON.parse(initRows[0].metadata);
    expect(meta.site_name).toBe("My Prism");
    expect(meta.username).toBe("founder");

    const loginRows = queryAudit("user.login");
    expect(loginRows).toHaveLength(1);
    expect(JSON.parse(loginRows[0].metadata)).toMatchObject({
      method: "init",
      initial_setup: true,
    });
  });
});

describe("login, logout, user settings, and security audit logging", () => {
  test("login failure, login success, logout, profile diff with token redaction, password change, and PAT lifecycle", async () => {
    const { cookie } = await seedUser({
      id: "u1",
      username: "alice",
      email: "alice@example.com",
      password: "OldPassword123!",
    });

    // Wrong password -> user.login.failed in user scope
    const badLogin = await req("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({
        identifier: "alice",
        password: "WrongPassword1!",
      }),
    });
    expect(badLogin.status).toBe(401);
    await waitAudit();
    const failedLogins = queryAudit("user.login.failed");
    expect(failedLogins).toHaveLength(1);
    expect(failedLogins[0].scope_id).toBe("u1");
    expect(JSON.parse(failedLogins[0].metadata).reason).toBe(
      "invalid_credentials",
    );

    // Valid login -> user.login with password method + captcha
    const okLogin = await req("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({
        identifier: "alice",
        password: "OldPassword123!",
      }),
    });
    expect(okLogin.status).toBe(200);
    await waitAudit();
    const logins = queryAudit("user.login");
    expect(logins).toHaveLength(1);
    expect(JSON.parse(logins[0].metadata)).toMatchObject({
      method: "password",
      identifier_type: "username",
    });

    // PATCH /api/user/me tracks all fields and masks github_readme_token
    const patchRes = await req("/api/user/me", {
      method: "PATCH",
      cookie,
      body: JSON.stringify({
        display_name: "Alice Updated",
        profile_is_public: true,
        github_readme_token: "ghp_supersecret123456",
      }),
    });
    expect(patchRes.status).toBe(200);
    await waitAudit();
    const profileRows = queryAudit("user.profile.update");
    expect(profileRows).toHaveLength(1);
    expect(profileRows[0].metadata).not.toContain("ghp_supersecret123456");
    const pMeta = JSON.parse(profileRows[0].metadata);
    expect(pMeta.changed_fields).toContain("display_name");
    expect(pMeta.changed_fields).toContain("profile_is_public");
    expect(pMeta.changed_fields).toContain("github_readme_token");
    expect(pMeta.changes.github_readme_token).toEqual({
      from: "",
      to: "***",
    });

    // Change password failure + success
    const badPw = await req("/api/user/me/change-password", {
      method: "POST",
      cookie,
      body: JSON.stringify({
        current_password: "Nope",
        new_password: "NewPassword123!",
      }),
    });
    expect(badPw.status).toBe(401);
    const okPw = await req("/api/user/me/change-password", {
      method: "POST",
      cookie,
      body: JSON.stringify({
        current_password: "OldPassword123!",
        new_password: "NewPassword123!",
      }),
    });
    expect(okPw.status).toBe(200);
    await waitAudit();
    expect(queryAudit("user.password.change_failed")).toHaveLength(1);
    const pwChanged = queryAudit("user.password.change");
    expect(pwChanged).toHaveLength(1);
    expect(pwChanged[0].metadata).not.toContain("NewPassword123!");

    // PAT create + use on /api/oauth/me/profile + revoke
    const patCreate = await req("/api/user/tokens", {
      method: "POST",
      cookie,
      body: JSON.stringify({
        name: "CI Token",
        scopes: ["profile:write"],
      }),
    });
    expect(patCreate.status).toBe(201);
    const { token: patPlain, id: patId } = (await patCreate.json()) as {
      token: string;
      id: string;
    };

    const oauthMePatch = await req("/api/oauth/me/profile", {
      method: "PATCH",
      headers: { Authorization: `Bearer ${patPlain}` },
      body: JSON.stringify({ display_name: "Via PAT" }),
    });
    expect(oauthMePatch.status).toBe(200);

    const patRevoke = await req(`/api/user/tokens/${patId}`, {
      method: "DELETE",
      cookie,
    });
    expect(patRevoke.status).toBe(200);
    await waitAudit();

    const patCreatedRows = queryAudit("user.token.create");
    expect(patCreatedRows).toHaveLength(1);
    expect(patCreatedRows[0].metadata).not.toContain(patPlain);
    expect(queryAudit("user.token.revoke")).toHaveLength(1);

    const allProfileUpdates = queryAudit("user.profile.update");
    expect(allProfileUpdates).toHaveLength(2);
    expect(JSON.parse(allProfileUpdates[1].metadata)).toMatchObject({
      auth_via: "pat",
      token_id: patId,
      pat_name: "CI Token",
    });

    // Logout -> user.logout
    const logoutRes = await req("/api/auth/logout", {
      method: "POST",
      cookie,
    });
    expect(logoutRes.status).toBe(200);
    await waitAudit();
    const logouts = queryAudit("user.logout");
    expect(logouts).toHaveLength(1);
    expect(JSON.parse(logouts[0].metadata)).toMatchObject({
      trigger: "user",
    });
  });
});

describe("teams, apps, OAuth, SAML, and admin audit logging", () => {
  test("team invite revoke never logs raw plaintext token; app secret rotation and SAML lifecycle are audited", async () => {
    const { cookie } = await seedUser({
      id: "u1",
      username: "owner1",
      email: "owner1@example.com",
    });
    await setConfigValues(env.DB, { saml_enabled: true });

    // Create team + invite + revoke invite
    const teamRes = await req("/api/teams", {
      method: "POST",
      cookie,
      body: JSON.stringify({ name: "Core Team" }),
    });
    expect(teamRes.status).toBe(201);
    const { team } = (await teamRes.json()) as { team: { id: string } };

    const invRes = await req(`/api/teams/${team.id}/invites`, {
      method: "POST",
      cookie,
      body: JSON.stringify({
        role: "member",
        max_uses: 3,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
      }),
    });
    expect(invRes.status).toBe(201);
    const { invite } = (await invRes.json()) as { invite: { token: string } };

    const delInv = await req(`/api/teams/${team.id}/invites/${invite.token}`, {
      method: "DELETE",
      cookie,
    });
    expect(delInv.status).toBe(200);
    await waitAudit();

    const invRevoked = queryAudit("team.invite.revoke");
    expect(invRevoked).toHaveLength(1);
    expect(invRevoked[0].resource_id).not.toBe(invite.token);
    expect(invRevoked[0].resource_id).toStartWith("invite:");
    expect(invRevoked[0].metadata).not.toContain(invite.token);

    // Create app + rotate secret + configure/delete SAML
    const appRes = await req("/api/apps", {
      method: "POST",
      cookie,
      body: JSON.stringify({
        name: "My App",
        redirect_uris: ["https://app.example/cb"],
      }),
    });
    expect(appRes.status).toBe(201);
    const createdApp = (await appRes.json()) as {
      app: { id: string; client_id: string };
    };

    const rotRes = await req(`/api/apps/${createdApp.app.id}/rotate-secret`, {
      method: "POST",
      cookie,
    });
    expect(rotRes.status).toBe(200);
    const { client_secret: rotatedSecret } = (await rotRes.json()) as {
      client_secret: string;
    };

    const samlPut = await req(`/api/apps/${createdApp.app.id}/saml`, {
      method: "PUT",
      cookie,
      body: JSON.stringify({
        entity_id: "https://sp.example/metadata",
        acs_urls: ["https://sp.example/acs"],
        name_id_format: "persistent",
        sign: "response",
      }),
    });
    expect(samlPut.status).toBe(200);

    const samlDel = await req(`/api/apps/${createdApp.app.id}/saml`, {
      method: "DELETE",
      cookie,
    });
    expect(samlDel.status).toBe(200);
    await waitAudit();

    const rotRows = queryAudit("app.secret.rotate");
    expect(rotRows).toHaveLength(1);
    expect(rotRows[0].metadata).not.toContain(rotatedSecret);
    expect(queryAudit("app.saml.configure")).toHaveLength(1);
    expect(queryAudit("app.saml.delete")).toHaveLength(1);

    // SAML profiles lifecycle
    const profCreate = await req("/api/saml/profiles", {
      method: "POST",
      cookie,
      body: JSON.stringify({ name: "Work Identity" }),
    });
    expect(profCreate.status).toBe(201);
    const { profile } = (await profCreate.json()) as {
      profile: { id: string };
    };
    const profPatch = await req(`/api/saml/profiles/${profile.id}`, {
      method: "PATCH",
      cookie,
      body: JSON.stringify({ name: "Corp Identity" }),
    });
    expect(profPatch.status).toBe(200);
    const profDel = await req(`/api/saml/profiles/${profile.id}`, {
      method: "DELETE",
      cookie,
    });
    expect(profDel.status).toBe(200);
    await waitAudit();

    expect(queryAudit("saml.profile.create")).toHaveLength(1);
    expect(queryAudit("saml.profile.update")).toHaveLength(1);
    expect(queryAudit("saml.profile.delete")).toHaveLength(1);
  });

  test("OAuth refresh token rotation and replay detection are audited", async () => {
    await seedUser({
      id: "u1",
      username: "bob",
      email: "bob@example.com",
    });
    sqlite
      .prepare(
        `INSERT INTO oauth_apps (id, owner_id, name, client_id, client_secret, redirect_uris, allowed_scopes, is_public, is_active, created_at, updated_at)
         VALUES ('app1', 'u1', 'Demo Client', 'cid_demo', 'csec_demo', '["https://client.example/cb"]', '["openid","offline_access"]', 0, 1, 1000, 1000)`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO oauth_tokens (id, access_token, refresh_token, client_id, user_id, scopes, expires_at, refresh_expires_at, created_at)
         VALUES ('tok1', 'at_initial', 'rt_initial', 'cid_demo', 'u1', '["openid","offline_access"]', 9999999999, 9999999999, 1000)`,
      )
      .run();

    // First refresh succeeds and rotates refresh_token
    const form1 = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: "cid_demo",
      client_secret: "csec_demo",
      refresh_token: "rt_initial",
    });
    const r1 = await req("/api/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form1.toString(),
    });
    expect(r1.status).toBe(200);

    // Replaying rt_initial revokes the grant and emits oauth.token.replay_detected
    const r2 = await req("/api/oauth/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form1.toString(),
    });
    expect(r2.status).toBe(400);
    await waitAudit();

    const issued = queryAudit("oauth.token.issue");
    expect(issued).toHaveLength(1);
    expect(JSON.parse(issued[0].metadata)).toMatchObject({
      grant_type: "refresh_token",
      client_id: "cid_demo",
      rotated_refresh_token: true,
    });

    const replays = queryAudit("oauth.token.replay_detected");
    expect(replays).toHaveLength(1);
    expect(JSON.parse(replays[0].metadata)).toMatchObject({
      client_id: "cid_demo",
      superseded_token_id: "tok1",
      reason: "refresh_token_replay",
      revoked_tokens: 1,
    });
  });

  test("admin user edit mirrors to user scope, KV purge sets prefix resourceId, and reset delivers audit before wipe", async () => {
    const { cookie: adminCookie } = await seedUser({
      id: "admin1",
      username: "admin1",
      email: "admin1@example.com",
      role: "admin",
    });
    await seedUser({
      id: "u2",
      username: "targetuser",
      email: "target@example.com",
    });

    // Admin PATCH /users/:id mirrors to both platform and user scopes
    const patchUser = await req("/api/admin/users/u2", {
      method: "PATCH",
      cookie: adminCookie,
      body: JSON.stringify({ display_name: "Fixed Name" }),
    });
    expect(patchUser.status).toBe(200);
    await waitAudit();
    const adminUserEdits = queryAudit("admin.user.update");
    expect(adminUserEdits.map((r) => r.scope).sort()).toEqual([
      "platform",
      "user",
    ]);
    const userCopy = adminUserEdits.find((r) => r.scope === "user")!;
    expect(userCopy.scope_id).toBe("u2");
    expect(JSON.parse(userCopy.metadata)).toMatchObject({
      display_name: "Fixed Name",
      site_admin: true,
      previous: { display_name: "targetuser" },
    });

    // KV purge logs prefix as resourceId (not "null")
    await kvCache.put("temp:1", "a");
    const purgeRes = await req(
      "/api/admin/kv/cache/purge?prefix=temp:",
      { method: "POST", cookie: adminCookie },
      { KV_CONSOLE: "full" },
    );
    expect(purgeRes.status).toBe(200);
    await waitAudit();
    const kvRows = queryAudit("admin.kv.purge");
    expect(kvRows).toHaveLength(1);
    expect(kvRows[0].resource_id).toBe("temp:");
    expect(JSON.parse(kvRows[0].metadata)).toMatchObject({
      namespace: "cache",
      prefix: "temp:",
      deleted: 1,
      site_admin: true,
    });

    // Instance reset: request -> cancel -> request -> confirm delivers webhook BEFORE wipe
    await grantSudo(
      env.KV_CACHE,
      "admin1",
      "sess-admin1",
      PRISM_INTERNAL_CLIENT_ID,
      15,
    );

    // Register a platform audit webhook so we can verify delivery before wipe
    sqlite
      .prepare(
        `INSERT INTO audit_webhooks (id, scope, scope_id, name, kind, config, events, is_active, created_by, created_at, updated_at)
         VALUES ('wh1', 'platform', NULL, 'Reset Watch', 'general', ?, '["admin.reset.*"]', 1, 'admin1', 1000, 1000)`,
      )
      .run(
        JSON.stringify({
          url: "https://hooks.example.com/audit",
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: '{"action":"{action}","actor":"{actor_name}"}',
        }),
      );

    const delivered: Array<{ action: string; actor: string }> = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      const parsed = new URL(url);
      if (parsed.hostname === "cloudflare-dns.com") {
        return new Response(
          JSON.stringify({
            Status: 0,
            Answer: [{ type: 1, data: "93.184.216.34" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (
        url === "https://hooks.example.com/audit" &&
        typeof init?.body === "string"
      ) {
        delivered.push(JSON.parse(init.body));
      }
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const resetEnv = { ENABLE_RESET: "true", NO_RESET_COOLDOWN: "true" };
    const req1 = await req(
      "/api/admin/reset/request",
      {
        method: "POST",
        cookie: adminCookie,
        body: JSON.stringify({}),
      },
      resetEnv,
    );
    expect(req1.status).toBe(200);

    const cancel1 = await req(
      "/api/admin/reset/cancel",
      { method: "POST", cookie: adminCookie },
      resetEnv,
    );
    expect(cancel1.status).toBe(200);
    await waitAudit();
    expect(queryAudit("admin.reset.request")).toHaveLength(1);
    expect(queryAudit("admin.reset.cancel")).toHaveLength(1);

    const req2 = await req(
      "/api/admin/reset/request",
      {
        method: "POST",
        cookie: adminCookie,
        body: JSON.stringify({}),
      },
      resetEnv,
    );
    expect(req2.status).toBe(200);

    const confirmRes = await req(
      "/api/admin/reset/confirm",
      {
        method: "POST",
        cookie: adminCookie,
        body: JSON.stringify({ confirm: "RESET_EVERYTHING" }),
      },
      resetEnv,
    );
    expect(confirmRes.status).toBe(200);

    expect(delivered.map((d) => d.action)).toEqual([
      "admin.reset.request",
      "admin.reset.cancel",
      "admin.reset.request",
      "admin.reset.confirm",
    ]);
  });

  test("step-up 2FA challenge creation, captcha failure, and deny are audited", async () => {
    const { cookie } = await seedUser({
      id: "u1",
      username: "carol",
      email: "carol@example.com",
    });
    await setConfigValues(env.DB, {
      captcha_providers: ["turnstile"],
      turnstile_site_key: "site-k",
      turnstile_secret_key: "sec-k",
      require_captcha_for_2fa: true,
    });
    sqlite
      .prepare(
        `INSERT INTO oauth_apps (id, owner_id, name, client_id, client_secret, redirect_uris, allowed_scopes, is_public, is_active, created_at, updated_at)
         VALUES ('app2fa', 'u1', 'Bank App', 'cid_bank', 'csec_bank', '[{"type":"equals","value":"https://bank.example/2fa"}]', '["openid"]', 0, 1, 1000, 1000)`,
      )
      .run();

    const chRes = await req("/api/oauth/2fa/challenges", {
      method: "POST",
      body: JSON.stringify({
        client_id: "cid_bank",
        client_secret: "csec_bank",
        redirect_uri: "https://bank.example/2fa",
        action: "Wire transfer",
        require_captcha: true,
      }),
    });
    expect(chRes.status).toBe(200);
    const { challenge_id: chId } = (await chRes.json()) as {
      challenge_id: string;
    };

    // Failing captcha before consuming challenge -> oauth.2fa.failed with captcha telemetry
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: false,
          "error-codes": ["timeout-or-duplicate"],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as unknown as typeof fetch;

    const failCap = await req("/api/oauth/2fa/authorize", {
      method: "POST",
      cookie,
      body: JSON.stringify({
        challenge_id: chId,
        decision: "approve",
        provider: "turnstile",
        captcha_token: "stale-tok",
        totp_code: "123456",
      }),
    });
    expect(failCap.status).toBe(400);

    // Denying challenge -> oauth.2fa.deny
    const denyRes = await req("/api/oauth/2fa/authorize", {
      method: "POST",
      cookie,
      body: JSON.stringify({
        challenge_id: chId,
        decision: "deny",
      }),
    });
    expect(denyRes.status).toBe(200);
    await waitAudit();

    expect(queryAudit("oauth.2fa.challenge_create")).toHaveLength(1);
    const failed2fa = queryAudit("oauth.2fa.failed");
    expect(failed2fa).toHaveLength(1);
    expect(JSON.parse(failed2fa[0].metadata)).toMatchObject({
      challenge_id: chId,
      reason: "captcha_failed",
      captcha: {
        provider: "turnstile",
        passed: false,
        error_codes: ["timeout-or-duplicate"],
      },
    });
    expect(queryAudit("oauth.2fa.deny")).toHaveLength(1);
  });

  test("register-with-invite keeps registrant email out of team-scoped audit events", async () => {
    const { cookie: adminCookie } = await seedUser({
      id: "admin_priv",
      username: "admin_priv",
      email: "admin_priv@example.com",
      role: "admin",
    });
    await setConfigValues(env.DB, {
      allow_registration: true,
      captcha_providers: ["none"],
    });
    const teamRes = await req("/api/teams", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({ name: "Privacy Team" }),
    });
    const { team } = (await teamRes.json()) as { team: { id: string } };
    await req(`/api/admin/teams/${team.id}/invite-registration`, {
      method: "PATCH",
      cookie: adminCookie,
      body: JSON.stringify({
        granted: true,
        exemptions: { email_verification: false },
      }),
    });
    const invRes = await req(`/api/teams/${team.id}/invites`, {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        role: "member",
        max_uses: 5,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        allows_registration: true,
      }),
    });
    expect(invRes.status).toBe(201);
    const { invite } = (await invRes.json()) as { invite: { token: string } };

    const regRes = await req("/api/auth/register-with-invite", {
      method: "POST",
      body: JSON.stringify({
        team_id: team.id,
        invite_token: invite.token,
        username: "privuser1",
        email: "private-registrant@example.com",
        password: "Password123!",
      }),
    });
    expect(regRes.status).toBe(201);
    await waitAudit();

    const userRegs = queryAudit("user.register");
    expect(userRegs.map((r) => r.scope).sort()).toEqual(["platform", "user"]);
    for (const row of userRegs) {
      expect(JSON.parse(row.metadata).email).toBe(
        "private-registrant@example.com",
      );
    }

    const teamRegs = queryAudit("team.member.invite_register");
    expect(teamRegs).toHaveLength(1);
    expect("email" in JSON.parse(teamRegs[0].metadata)).toBe(false);
    expect(teamRegs[0].metadata).not.toContain(
      "private-registrant@example.com",
    );
  });

  test("DELETE /api/oauth/me/teams/:id/members/:userId emits team.member.leave on self-leave", async () => {
    await setConfigValues(env.DB, { inherit_team_membership: true });
    await seedUser({
      id: "owner_sl",
      username: "owner_sl",
      email: "owner_sl@example.com",
    });
    await seedUser({
      id: "member_sl",
      username: "member_sl",
      email: "member_sl@example.com",
    });
    sqlite
      .prepare(
        `INSERT INTO teams (id, name, parent_team_id, created_at, updated_at) VALUES
           ('team_parent_sl', 'Parent Team', NULL, 1000, 1000),
           ('team_sl', 'Leave Team', 'team_parent_sl', 1000, 1000)`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES
           ('team_parent_sl', 'member_sl', 'owner', 1000),
           ('team_sl', 'owner_sl', 'owner', 1000),
           ('team_sl', 'member_sl', 'member', 1000)`,
      )
      .run();
    const patRaw = "prism_pat_self_leave_test_token";
    sqlite
      .prepare(
        `INSERT INTO personal_access_tokens (id, user_id, name, token, scopes, created_at)
         VALUES ('pat_sl', 'member_sl', 'Leave PAT', ?, '["teams:write"]', 1000)`,
      )
      .run(patRaw);

    const res = await req("/api/oauth/me/teams/team_sl/members/member_sl", {
      method: "DELETE",
      headers: { Authorization: `Bearer ${patRaw}` },
    });
    expect(res.status).toBe(200);
    await waitAudit();

    const leaves = queryAudit("team.member.leave");
    expect(leaves.map((r) => r.scope).sort()).toEqual(["team", "user"]);
    expect(queryAudit("team.member.remove")).toHaveLength(0);
    expect(queryAudit("user.team.removed")).toHaveLength(0);
  });
});
