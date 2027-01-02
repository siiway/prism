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
import { readerRoutes as noticeReaderRoutes } from "../src/worker/routes/notices";
import proxyRoutes from "../src/worker/routes/proxy";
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
  h.route("/api/notices", noticeReaderRoutes);
  h.route("/api/proxy/image", proxyRoutes);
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
    expect(regRows.map((r) => r.scope).sort()).toEqual(["platform", "user"]);
    const userReg = regRows.find((r) => r.scope === "user")!;
    const platReg = regRows.find((r) => r.scope === "platform")!;
    const userMeta = JSON.parse(userReg.metadata);
    const platMeta = JSON.parse(platReg.metadata);
    expect(platMeta.captcha).toMatchObject({
      enabled: true,
      provider: "geetest",
      passed: true,
      lot_number: "lot-999",
      gen_time: "1700000000",
      fail_open: true,
      failed_open: false,
    });
    expect(platMeta.invite).toMatchObject({
      id: "inv-1",
      email: "gt@example.com",
      note: "VIP batch",
      max_uses: 5,
      use_count: 1,
    });
    // Internal invite note, ID, and usage counts stay off the registrant's own log
    expect(userMeta.used_invite).toBe(true);
    expect(userMeta.invite).toBeUndefined();
    expect(userReg.metadata).not.toContain("VIP batch");
    expect(userReg.metadata).not.toContain("inv-1");
    // Raw invite token and GeeTest key must never leak into audit logs
    expect(platReg.metadata).not.toContain("secret-invite-token-xyz");
    expect(platReg.metadata).not.toContain("gt-secret-key");
    expect(userReg.metadata).not.toContain("secret-invite-token-xyz");
    expect(userReg.metadata).not.toContain("gt-secret-key");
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
    const userScopeReg = userRegs.find((r) => r.scope === "user")!;
    const userScopeMeta = JSON.parse(userScopeReg.metadata);
    expect(userScopeMeta.invite_id).toBeUndefined();
    expect(userScopeMeta.invite_uses).toBeUndefined();
    expect(userScopeMeta.invite_max_uses).toBeUndefined();
    expect(userScopeMeta.invite_email).toBeUndefined();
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
    const userScopeReg = userRegs.find((r) => r.scope === "user")!;
    const userScopeMeta = JSON.parse(userScopeReg.metadata);
    expect(userScopeMeta.invite_id).toBeUndefined();
    expect(userScopeMeta.invite_uses).toBeUndefined();
    expect(userScopeMeta.invite_max_uses).toBeUndefined();
    expect(userScopeMeta.invite_email).toBeUndefined();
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

describe("audit security and privacy regressions", () => {
  test("notice dismiss enforces visibility and draft->published transition does not leak old draft title", async () => {
    const { cookie: adminCookie } = await seedUser({
      id: "n_admin",
      username: "nadmin",
      email: "nadmin@example.com",
      role: "admin",
    });
    const { cookie: userCookie } = await seedUser({
      id: "n_user",
      username: "nuser",
      email: "nuser@example.com",
      role: "user",
    });

    sqlite
      .prepare(
        `INSERT INTO teams (id, name, created_at, updated_at) VALUES ('t_notice_a', 'Team A', 1000, 1000)`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO teams (id, name, created_at, updated_at) VALUES ('t_notice_b', 'Team B', 1000, 1000)`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ('t_notice_a', 'n_admin', 'owner', 1000)`,
      )
      .run();

    sqlite
      .prepare(
        `INSERT INTO notices (id, title, body, level, audience, team_id, is_published, is_dismissible, pinned, created_by, created_at, updated_at) VALUES
           ('n_draft', 'SECRET DRAFT TITLE', 'body', 'info', 'users', NULL, 0, 1, 0, 'n_admin', 1000, 1000),
           ('n_adm', 'SECRET ADMIN TITLE', 'body', 'info', 'admins', NULL, 1, 1, 0, 'n_admin', 1000, 1000),
           ('n_other_team', 'SECRET TEAM B TITLE', 'body', 'info', 'team', 't_notice_b', 1, 1, 0, 'n_admin', 1000, 1000),
           ('n_team_draft', 'CONFIDENTIAL OLD DRAFT', 'body', 'info', 'team', 't_notice_a', 0, 1, 0, 'n_admin', 1000, 1000)`,
      )
      .run();

    for (const id of ["n_draft", "n_adm", "n_other_team"]) {
      const res = await req(`/api/notices/${id}/dismiss`, {
        method: "POST",
        cookie: userCookie,
      });
      expect(res.status).toBe(404);
    }

    const patchRes = await req("/api/admin/notices/n_team_draft", {
      method: "PATCH",
      cookie: adminCookie,
      body: JSON.stringify({
        title: "Public Team Announcement",
        is_published: true,
      }),
    });
    expect(patchRes.status).toBe(200);
    await waitAudit();

    expect(queryAudit("user.notice.dismiss")).toHaveLength(0);
    const allEvents = queryAudit();
    expect(
      allEvents.some(
        (e) =>
          e.metadata.includes("SECRET DRAFT TITLE") ||
          e.metadata.includes("SECRET ADMIN TITLE") ||
          e.metadata.includes("SECRET TEAM B TITLE"),
      ),
    ).toBe(false);

    const teamNoticeEvents = allEvents.filter(
      (e) => e.scope === "team" && e.scope_id === "t_notice_a",
    );
    expect(
      teamNoticeEvents.some((e) =>
        e.metadata.includes("CONFIDENTIAL OLD DRAFT"),
      ),
    ).toBe(false);
  });

  test("captcha handles upstream 502 HTML and rejects malformed provider and geetest payloads", async () => {
    await setConfigValues(env.DB, {
      allow_registration: true,
      captcha_providers: ["turnstile", "geetest"],
      turnstile_site_key: "site-k",
      turnstile_secret_key: "sec-k",
      geetest_captcha_id: "gt-id",
      geetest_captcha_key: "gt-key",
    });

    globalThis.fetch = (async () =>
      new Response("<html>502 Bad Gateway</html>", {
        status: 502,
        headers: { "Content-Type": "text/html" },
      })) as unknown as typeof fetch;

    const badUpstream = await req("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({
        email: "cap502@example.com",
        username: "cap502",
        password: "Password123!",
        provider: "turnstile",
        captcha_token: "tok-502",
      }),
    });
    expect(badUpstream.status).toBe(400);

    const badProvider = await req("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({
        email: "capbad@example.com",
        username: "capbad",
        password: "Password123!",
        provider: ["turnstile"],
        captcha_token: "tok-bad",
      }),
    });
    expect(badProvider.status).toBe(400);

    const badGeetest = await req("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({
        email: "gtbad@example.com",
        username: "gtbad",
        password: "Password123!",
        provider: "geetest",
        geetest: {
          lot_number: "x".repeat(200),
          captcha_output: "abc",
          pass_token: "def",
          gen_time: "123",
        },
      }),
    });
    expect(badGeetest.status).toBe(400);
  });

  test("oauth.2fa.deny stays in user scope and cross-scope events hide actor session_id/pat_name/token_id", async () => {
    const { cookie: ownerCookie } = await seedUser({
      id: "owner_cs",
      username: "owner_cs",
      email: "owner_cs@example.com",
    });
    const { cookie: actorCookie } = await seedUser({
      id: "actor_cs",
      username: "actor_cs",
      email: "actor_cs@example.com",
    });
    await setConfigValues(env.DB, {
      captcha_providers: ["none"],
      inherit_team_membership: true,
    });

    const teamRes = await req("/api/teams", {
      method: "POST",
      cookie: ownerCookie,
      body: JSON.stringify({ name: "Cross Scope Team" }),
    });
    const { team } = (await teamRes.json()) as { team: { id: string } };
    sqlite
      .prepare(
        `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES (?, 'actor_cs', 'admin', 1000)`,
      )
      .run(team.id);
    sqlite
      .prepare(
        `INSERT INTO oauth_apps (id, owner_id, team_id, name, client_id, client_secret, redirect_uris, allowed_scopes, is_public, is_active, created_at, updated_at)
         VALUES ('app_cs', 'owner_cs', ?, 'Team 2FA App', 'cid_cs', 'csec_cs', '[{"type":"equals","value":"https://teamapp.example/cb"}]', '["openid"]', 0, 1, 1000, 1000)`,
      )
      .run(team.id);

    // 1. 2FA deny must go ONLY to actor's user scope, never team or app owner
    const chRes = await req("/api/oauth/2fa/challenges", {
      method: "POST",
      body: JSON.stringify({
        client_id: "cid_cs",
        client_secret: "csec_cs",
        redirect_uri: "https://teamapp.example/cb",
        action: "Sensitive op",
      }),
    });
    expect(chRes.status).toBe(200);
    const { challenge_id: chId } = (await chRes.json()) as {
      challenge_id: string;
    };
    const denyRes = await req("/api/oauth/2fa/authorize", {
      method: "POST",
      cookie: actorCookie,
      body: JSON.stringify({ challenge_id: chId, decision: "deny" }),
    });
    expect(denyRes.status).toBe(200);

    // 2. Actor updates team via session -> team scope hides actor session_id
    const updTeam = await req(`/api/teams/${team.id}`, {
      method: "PATCH",
      cookie: actorCookie,
      body: JSON.stringify({ description: "Updated desc" }),
    });
    expect(updTeam.status).toBe(200);

    // 3. Actor edits team via PAT -> team scope hides pat_id / pat_name
    const patRaw = "prism_pat_cross_scope_secret";
    sqlite
      .prepare(
        `INSERT INTO personal_access_tokens (id, user_id, name, token, scopes, created_at)
         VALUES ('pat_cs', 'actor_cs', 'Secret Laptop PAT', ?, '["teams:write"]', 1000)`,
      )
      .run(patRaw);
    const patUpd = await req(`/api/oauth/me/teams/${team.id}`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${patRaw}` },
      body: JSON.stringify({ description: "PAT desc" }),
    });
    expect(patUpd.status).toBe(200);
    await waitAudit();

    const denies = queryAudit("oauth.2fa.deny");
    expect(denies).toHaveLength(1);
    expect(denies[0].scope).toBe("user");
    expect(denies[0].scope_id).toBe("actor_cs");

    const teamUpdates = queryAudit("team.update").filter(
      (r) => r.scope === "team" && r.scope_id === team.id,
    );
    expect(teamUpdates.length).toBeGreaterThanOrEqual(2);
    for (const row of teamUpdates) {
      const meta = JSON.parse(row.metadata) as Record<string, unknown>;
      expect(meta.session_id).toBeUndefined();
      expect(meta.pat_id).toBeUndefined();
      expect(meta.pat_name).toBeUndefined();
      expect(meta.token_id).toBeUndefined();
    }
  });

  test("OAuth phantom revoke guard, max_age before team grant, and URL sanitization", async () => {
    const { cookie: ownerCookie } = await seedUser({
      id: "o_u1",
      username: "ou1",
      email: "ou1@example.com",
    });
    await setConfigValues(env.DB, {
      captcha_providers: ["none"],
    });
    const teamRes = await req("/api/teams", {
      method: "POST",
      cookie: ownerCookie,
      body: JSON.stringify({ name: "Grant Team" }),
    });
    const { team } = (await teamRes.json()) as { team: { id: string } };
    sqlite
      .prepare(
        `INSERT INTO oauth_apps (id, owner_id, name, client_id, client_secret, redirect_uris, allowed_scopes, is_public, is_active, created_at, updated_at)
         VALUES ('app_o1', 'o_u1', 'OAuth App', 'cid_o1', 'csec_o1', '[{"type":"equals","value":"https://app.example/cb"}]', '["openid","team:read"]', 0, 1, 1000, 1000)`,
      )
      .run();

    // 1. Revoking non-existent consent does NOT emit app.revoked
    const revokeRes = await req("/api/oauth/consents/cid_o1", {
      method: "DELETE",
      cookie: ownerCookie,
    });
    expect(revokeRes.status).toBe(200);

    // 2. Failing max_age on authorize with team_id does NOT insert grant or emit team.oauth.scope_grant
    const authRes = await req("/api/oauth/authorize", {
      method: "POST",
      cookie: ownerCookie,
      body: JSON.stringify({
        client_id: "cid_o1",
        redirect_uri: "https://app.example/cb",
        scope: "openid team:read",
        action: "approve",
        team_id: team.id,
        max_age: 1,
      }),
    });
    expect(authRes.status).toBe(400);
    const grants = sqlite
      .query("SELECT id FROM team_scope_grants WHERE team_id = ?")
      .all(team.id);
    expect(grants).toHaveLength(0);

    // 3. Image proxy registration & app webhook create/update strip query strings from audit URL
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (new URL(url).hostname === "cloudflare-dns.com") {
        return new Response(
          JSON.stringify({
            Status: 0,
            Answer: [{ type: 1, data: "93.184.216.34" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    const proxyRes = await req("/api/proxy/image/register", {
      method: "POST",
      cookie: ownerCookie,
      body: JSON.stringify({
        url: "https://images.example.com/pic.png?token=SUPER_SECRET_QUERY",
      }),
    });
    expect(proxyRes.status).toBe(200);

    const whCreate = await req("/api/apps/app_o1/webhooks", {
      method: "POST",
      cookie: ownerCookie,
      body: JSON.stringify({
        url: "https://hooks.example.com/app?key=HOOK_SECRET_1",
        events: ["user.authorized"],
      }),
    });
    expect(whCreate.status).toBe(201);
    const createdWh = (await whCreate.json()) as { id: string };

    const whPatch = await req(`/api/apps/app_o1/webhooks/${createdWh.id}`, {
      method: "PATCH",
      cookie: ownerCookie,
      body: JSON.stringify({
        url: "https://hooks.example.com/app2?key=HOOK_SECRET_2",
      }),
    });
    expect(whPatch.status).toBe(200);
    await waitAudit();

    expect(queryAudit("app.revoked")).toHaveLength(0);
    expect(queryAudit("team.oauth.scope_grant")).toHaveLength(0);

    const proxyAudits = queryAudit("proxy.image.register");
    expect(proxyAudits).toHaveLength(1);
    expect(proxyAudits[0].metadata).not.toContain("SUPER_SECRET_QUERY");
    expect(JSON.parse(proxyAudits[0].metadata).url).toBe(
      "https://images.example.com/pic.png",
    );

    const whAudits = [
      ...queryAudit("app.webhook.create"),
      ...queryAudit("app.webhook.update"),
    ];
    expect(whAudits.length).toBeGreaterThanOrEqual(2);
    for (const row of whAudits) {
      expect(row.metadata).not.toContain("HOOK_SECRET_1");
      expect(row.metadata).not.toContain("HOOK_SECRET_2");
    }
  });

  test("personal app edit by site admin skips platform mirror; team reparent sanitizes; invite patch uses fields[]; db/kv redact secrets", async () => {
    const { cookie: adminCookie } = await seedUser({
      id: "sa_reg",
      username: "sa_reg",
      email: "sa_reg@example.com",
      role: "admin",
    });

    // 1. Site admin editing their own personal app must NOT mirror to platform or set site_admin: true
    sqlite
      .prepare(
        `INSERT INTO oauth_apps (id, owner_id, name, client_id, client_secret, redirect_uris, allowed_scopes, is_public, is_active, created_at, updated_at)
         VALUES ('app_sa_own', 'sa_reg', 'My Personal App', 'cid_sa_own', 'csec_sa_own', '[{"type":"equals","value":"https://me.example/cb"}]', '["openid"]', 0, 1, 1000, 1000)`,
      )
      .run();
    const appPatch = await req("/api/apps/app_sa_own", {
      method: "PATCH",
      cookie: adminCookie,
      body: JSON.stringify({ description: "Personal edit" }),
    });
    expect(appPatch.status).toBe(200);

    // 2. Team reparent emits sanitized detach/attach events without cross-parent IDs or unrelated fields
    const p1Res = await req("/api/teams", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({ name: "Parent One" }),
    });
    const p2Res = await req("/api/teams", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({ name: "Parent Two" }),
    });
    const { team: p1 } = (await p1Res.json()) as { team: { id: string } };
    const { team: p2 } = (await p2Res.json()) as { team: { id: string } };
    const childRes = await req("/api/teams", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({ name: "Child Team", parent_team_id: p1.id }),
    });
    const { team: child } = (await childRes.json()) as { team: { id: string } };

    const reparentRes = await req(`/api/teams/${child.id}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: JSON.stringify({
        parent_team_id: p2.id,
        description: "Sensitive unrelated desc",
      }),
    });
    expect(reparentRes.status).toBe(200);

    // 3. Team invite PATCH logs fields as string[] and hashed invite_id
    const invCreate = await req(`/api/teams/${p1.id}/invites`, {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        role: "member",
        max_uses: 5,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
      }),
    });
    expect(invCreate.status).toBe(201);
    const { invite } = (await invCreate.json()) as {
      invite: { token: string };
    };
    const invPatch = await req(`/api/teams/${p1.id}/invites/${invite.token}`, {
      method: "PATCH",
      cookie: adminCookie,
      body: JSON.stringify({ max_uses: 10 }),
    });
    expect(invPatch.status).toBe(200);

    // 4. admin-db and admin-kv redact sensitive PKs, SQL IPs, and KV bearer-token keys
    const consoleEnv = { D1_CONSOLE: "full", KV_CONSOLE: "full" };
    const dbRes = await req(
      "/api/admin/db/query",
      {
        method: "POST",
        cookie: adminCookie,
        body: JSON.stringify({
          sql: "SELECT '198.51.100.42' AS ip_addr",
        }),
      },
      consoleEnv,
    );
    expect(dbRes.status).toBe(200);

    const dbDelRes = await req(
      "/api/admin/db/tables/team_invites/rows",
      {
        method: "DELETE",
        cookie: adminCookie,
        body: JSON.stringify({ key: { token: invite.token } }),
      },
      consoleEnv,
    );
    expect(dbDelRes.status).toBe(200);

    await kvCache.put("social:pending:secret_token_999", "payload");
    const kvDelRes = await req(
      "/api/admin/kv/cache/keys/social%3Apending%3Asecret_token_999",
      { method: "DELETE", cookie: adminCookie },
      consoleEnv,
    );
    expect(kvDelRes.status).toBe(200);
    await waitAudit();

    // Assertions
    const ownAppUpdates = queryAudit("app.update").filter(
      (r) => r.resource_id === "app_sa_own",
    );
    expect(ownAppUpdates.map((r) => r.scope)).toEqual(["user"]);
    expect(JSON.parse(ownAppUpdates[0].metadata).site_admin).toBeUndefined();

    const p1Updates = queryAudit("team.update").filter(
      (r) => r.scope === "team" && r.scope_id === p1.id,
    );
    expect(p1Updates).toHaveLength(1);
    const p1Meta = JSON.parse(p1Updates[0].metadata);
    expect(p1Meta.reparent).toBe("detached");
    expect(p1Updates[0].metadata).not.toContain(p2.id);
    expect(p1Updates[0].metadata).not.toContain("Sensitive unrelated desc");

    const p2Updates = queryAudit("team.update").filter(
      (r) => r.scope === "team" && r.scope_id === p2.id,
    );
    expect(p2Updates).toHaveLength(1);
    const p2Meta = JSON.parse(p2Updates[0].metadata);
    expect(p2Meta.reparent).toBe("attached");
    expect(p2Updates[0].metadata).not.toContain(p1.id);
    expect(p2Updates[0].metadata).not.toContain("Sensitive unrelated desc");

    const invUpdates = queryAudit("team.invite.update");
    expect(invUpdates.length).toBeGreaterThanOrEqual(1);
    for (const row of invUpdates) {
      const invMeta = JSON.parse(row.metadata);
      expect(Array.isArray(invMeta.fields)).toBe(true);
      expect(invMeta.fields).toContain("max_uses");
      expect(row.resource_id).toMatch(/^invite:[0-9a-f]{12}$/);
      expect(row.metadata).not.toContain(invite.token.slice(0, 8));
    }

    const dbRead = queryAudit("admin.db.query.read");
    expect(dbRead).toHaveLength(1);
    expect(dbRead[0].metadata).not.toContain("198.51.100.42");

    const dbDel = queryAudit("admin.db.row.delete");
    expect(dbDel).toHaveLength(1);
    expect(dbDel[0].metadata).not.toContain(invite.token);

    const kvDel = queryAudit("admin.kv.delete");
    expect(kvDel).toHaveLength(1);
    expect(kvDel[0].metadata).not.toContain("secret_token_999");
    expect(kvDel[0].resource_id).toBe("social:pending:[redacted]");
  });

  test("round-2 regressions: ML-DSA seed protection, KV prefix redaction, invalid 2FA decision, SAML anonymity, converted ex-member delete, notice null unpublish, elevated reparent/dissolve, app URL sanitization, admin session revoke key", async () => {
    const { cookie: adminCookie, sessionId: adminSessionId } = await seedUser({
      id: "r2_admin",
      username: "r2admin",
      email: "r2admin@example.com",
      role: "admin",
    });
    const { cookie: userCookie } = await seedUser({
      id: "r2_user",
      username: "r2user",
      email: "r2user@example.com",
    });
    const { cookie: ownerCookie } = await seedUser({
      id: "r2_owner",
      username: "r2owner",
      email: "r2owner@example.com",
    });
    const consoleEnv = { D1_CONSOLE: "full", KV_CONSOLE: "full" };

    // 1. ML-DSA signing seed is protected in KV browser and purge prefix is redacted
    await kvSessions.put("system:ml_dsa65_v1_seed", "SUPER_SECRET_SEED");
    const getSeed = await req(
      "/api/admin/kv/sessions/keys/system%3Aml_dsa65_v1_seed",
      { method: "GET", cookie: adminCookie },
      consoleEnv,
    );
    expect(getSeed.status).toBe(200);
    const seedBody = (await getSeed.json()) as {
      protected: boolean;
      value: string | null;
    };
    expect(seedBody.protected).toBe(true);
    expect(seedBody.value).toBeNull();

    const putSeed = await req(
      "/api/admin/kv/sessions/keys/system%3Aml_dsa65_v1_seed",
      {
        method: "PUT",
        cookie: adminCookie,
        body: JSON.stringify({ value: "overwritten" }),
      },
      consoleEnv,
    );
    expect(putSeed.status).toBe(403);

    await kvCache.put("2fa-sudo:r2_user:sess-secret-1:cid_x", "1");
    const purgeRes = await req(
      "/api/admin/kv/cache/purge?prefix=2fa-sudo%3Ar2_user%3Asess-secret-1%3Acid_x",
      { method: "POST", cookie: adminCookie },
      consoleEnv,
    );
    expect(purgeRes.status).toBe(200);

    // 2. Invalid decision on POST /api/oauth/2fa/authorize returns 400 (no captcha bypass)
    await setConfigValues(env.DB, {
      captcha_providers: ["turnstile"],
      turnstile_site_key: "sk",
      turnstile_secret_key: "sec",
      require_captcha_for_2fa: true,
    });
    sqlite
      .prepare(
        `INSERT INTO oauth_apps (id, owner_id, name, client_id, client_secret, redirect_uris, allowed_scopes, is_public, is_active, created_at, updated_at)
         VALUES ('r2_app', 'r2_owner', 'R2 App', 'cid_r2', 'csec_r2', '[{"type":"equals","value":"https://r2.example/cb"}]', '["openid"]', 0, 1, 1000, 1000)`,
      )
      .run();
    const chRes = await req("/api/oauth/2fa/challenges", {
      method: "POST",
      body: JSON.stringify({
        client_id: "cid_r2",
        client_secret: "csec_r2",
        redirect_uri: "https://r2.example/cb",
        action: "Approve payment",
        require_captcha: true,
      }),
    });
    expect(chRes.status).toBe(200);
    const { challenge_id: chId } = (await chRes.json()) as {
      challenge_id: string;
    };
    const badDecision = await req("/api/oauth/2fa/authorize", {
      method: "POST",
      cookie: userCookie,
      body: JSON.stringify({ challenge_id: chId, decision: "yes" }),
    });
    expect(badDecision.status).toBe(400);

    // 3. SAML token revoke and consent revoke keep user_id/username out of SP owner scope
    sqlite
      .prepare(
        `INSERT INTO saml_profiles (id, user_id, name_id, app_id, name, created_at, updated_at)
         VALUES ('sp_prof_1', 'r2_user', 'pseudo_nid_999', 'r2_app', NULL, 1000, 1000)`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO saml_profile_apps (app_id, user_id, profile_id, created_at)
         VALUES ('r2_app', 'r2_user', 'sp_prof_1', 1000)`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO oauth_tokens (id, access_token, client_id, user_id, scopes, subject, expires_at, created_at)
         VALUES ('tok_saml_1', 'at_saml_hash_1', 'cid_r2', 'r2_user', '["openid"]', 'pseudo_nid_999', 9999999999, 1000)`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO oauth_consents (id, user_id, client_id, scopes, granted_at, auto_authorize)
         VALUES ('cons_saml_1', 'r2_user', 'cid_r2', '["openid"]', 1000, 0)`,
      )
      .run();
    const tokDel = await req("/api/oauth/me/tokens/tok_saml_1", {
      method: "DELETE",
      cookie: userCookie,
    });
    expect(tokDel.status).toBe(200);
    const consDel = await req("/api/oauth/consents/cid_r2", {
      method: "DELETE",
      cookie: userCookie,
    });
    expect(consDel.status).toBe(200);

    // 4. Converted ex-member self-deletion does NOT notify former origin_team_id
    sqlite
      .prepare(
        `INSERT INTO teams (id, name, created_at, updated_at) VALUES ('t_origin_old', 'Old Origin', 1000, 1000)`,
      )
      .run();
    const { cookie: exCookie } = await seedUser({
      id: "r2_ex",
      username: "r2ex",
      email: "r2ex@example.com",
    });
    sqlite
      .prepare(
        `UPDATE users SET origin_team_id = 't_origin_old', origin_join_completed = 1 WHERE id = 'r2_ex'`,
      )
      .run();
    const delEx = await req("/api/user/me", {
      method: "DELETE",
      cookie: exCookie,
      body: JSON.stringify({ confirm: "DELETE" }),
    });
    expect(delEx.status).toBe(200);

    // 5. PATCH /api/admin/notices/:id with is_published: null logs unpublish and hides draft title from team scope
    sqlite
      .prepare(
        `INSERT INTO notices (id, title, body, level, audience, team_id, is_published, is_dismissible, pinned, created_by, created_at, updated_at)
         VALUES ('n_r2_pub', 'Published Notice', 'body', 'info', 'team', 't_origin_old', 1, 1, 0, 'r2_admin', 1000, 1000)`,
      )
      .run();
    const unpubRes = await req("/api/admin/notices/n_r2_pub", {
      method: "PATCH",
      cookie: adminCookie,
      body: JSON.stringify({
        is_published: null,
        title: "SECRET UNPUBLISHED TITLE",
      }),
    });
    expect(unpubRes.status).toBe(200);

    // 6. Elevated team reparent stamps site_admin: true on both parents & emits single platform event;
    //    elevated dissolve stamps site_admin: true on app.transfer & emits single platform team.delete
    sqlite
      .prepare(
        `INSERT INTO teams (id, name, parent_team_id, created_at, updated_at) VALUES
           ('t_r2_p1', 'R2 Parent 1', NULL, 1000, 1000),
           ('t_r2_p2', 'R2 Parent 2', NULL, 1000, 1000),
           ('t_r2_child', 'R2 Child', 't_r2_p1', 1000, 1000)`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES
           ('t_r2_p1', 'r2_owner', 'owner', 1000),
           ('t_r2_p2', 'r2_owner', 'owner', 1000),
           ('t_r2_child', 'r2_owner', 'owner', 1000)`,
      )
      .run();
    sqlite
      .prepare(
        `INSERT INTO oauth_apps (id, owner_id, team_id, name, client_id, client_secret, redirect_uris, allowed_scopes, is_public, is_active, created_at, updated_at)
         VALUES ('r2_tapp', 'r2_owner', 't_r2_child', 'Team App R2', 'cid_r2_tapp', 'csec_r2_tapp', '[{"type":"equals","value":"https://tapp.example/cb"}]', '["openid"]', 0, 1, 1000, 1000)`,
      )
      .run();
    const repRes = await req("/api/teams/t_r2_child", {
      method: "PATCH",
      cookie: adminCookie,
      body: JSON.stringify({ parent_team_id: "t_r2_p2" }),
    });
    expect(repRes.status).toBe(200);
    const delTeamRes = await req("/api/teams/t_r2_child", {
      method: "DELETE",
      cookie: adminCookie,
    });
    expect(delTeamRes.status).toBe(200);

    // 7. PATCH /api/apps/:id strips query secrets from backchannel_logout_uri / jwks_uri
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (new URL(url).hostname === "cloudflare-dns.com") {
        return new Response(
          JSON.stringify({
            Status: 0,
            Answer: [{ type: 1, data: "93.184.216.34" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const appPatchRes = await req("/api/apps/r2_app", {
      method: "PATCH",
      cookie: ownerCookie,
      body: JSON.stringify({
        backchannel_logout_uri: "https://rp.example/logout?secret=BC_SECRET_1",
        jwks_uri: "https://rp.example/jwks.json?token=JWKS_SECRET_1",
      }),
    });
    expect(appPatchRes.status).toBe(200);

    // 8. DELETE /api/admin/users/:id/sessions/:sessionId keeps actor session_id intact
    sqlite
      .prepare(
        `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at)
         VALUES ('target_sess_r2', 'r2_user', 'tok_target_r2', 9999999999, 1000)`,
      )
      .run();
    const revSessRes = await req(
      "/api/admin/users/r2_user/sessions/target_sess_r2",
      { method: "DELETE", cookie: adminCookie },
    );
    expect(revSessRes.status).toBe(200);
    await waitAudit();

    // Verify all assertions
    const kvPurge = queryAudit("admin.kv.purge");
    expect(kvPurge).toHaveLength(1);
    expect(kvPurge[0].metadata).not.toContain("sess-secret-1");
    expect(kvPurge[0].resource_id).toBe("2fa-sudo:[redacted]");

    const ownerTokRev = queryAudit("oauth.token.revoke").filter(
      (r) => r.scope === "user" && r.scope_id === "r2_owner",
    );
    expect(ownerTokRev).toHaveLength(1);
    expect(ownerTokRev[0].actor_id).toBe("pseudo_nid_999");
    expect(ownerTokRev[0].actor_name).toBeNull();
    expect(ownerTokRev[0].metadata).not.toContain("r2_user");
    expect(ownerTokRev[0].metadata).not.toContain("r2user");

    const ownerConsRev = queryAudit("app.revoked").filter(
      (r) => r.scope === "user" && r.scope_id === "r2_owner",
    );
    expect(ownerConsRev).toHaveLength(1);
    expect(ownerConsRev[0].actor_id).toBe("pseudo_nid_999");
    expect(ownerConsRev[0].actor_name).toBeNull();
    expect(ownerConsRev[0].metadata).not.toContain("r2_user");
    expect(ownerConsRev[0].metadata).not.toContain("r2user");

    expect(
      queryAudit("team.member.account_deleted").filter(
        (r) => r.scope === "team" && r.scope_id === "t_origin_old",
      ),
    ).toHaveLength(0);

    const unpubEvents = queryAudit("admin.notice.unpublish");
    expect(unpubEvents.length).toBeGreaterThanOrEqual(1);
    const teamNotice = unpubEvents.filter(
      (r) => r.scope === "team" && r.scope_id === "t_origin_old",
    );
    expect(teamNotice).toHaveLength(1);
    expect(teamNotice[0].metadata).not.toContain("SECRET UNPUBLISHED TITLE");

    const r2P1 = queryAudit("team.update").filter(
      (r) => r.scope === "team" && r.scope_id === "t_r2_p1",
    );
    const r2P2 = queryAudit("team.update").filter(
      (r) => r.scope === "team" && r.scope_id === "t_r2_p2",
    );
    const r2PlatUpd = queryAudit("team.update").filter(
      (r) => r.scope === "platform" && r.resource_id === "t_r2_child",
    );
    expect(JSON.parse(r2P1[0].metadata).site_admin).toBe(true);
    expect(JSON.parse(r2P2[0].metadata).site_admin).toBe(true);
    expect(r2PlatUpd).toHaveLength(1);

    const r2PlatDel = queryAudit("team.delete").filter(
      (r) => r.scope === "platform" && r.resource_id === "t_r2_child",
    );
    expect(r2PlatDel).toHaveLength(1);
    const r2AppTransfer = queryAudit("app.transfer").filter(
      (r) => r.scope === "user" && r.scope_id === "r2_owner",
    );
    expect(r2AppTransfer).toHaveLength(1);
    expect(JSON.parse(r2AppTransfer[0].metadata).site_admin).toBe(true);

    const r2AppUpd = queryAudit("app.update").filter(
      (r) => r.resource_id === "r2_app",
    );
    expect(r2AppUpd).toHaveLength(1);
    expect(r2AppUpd[0].metadata).not.toContain("BC_SECRET_1");
    expect(r2AppUpd[0].metadata).not.toContain("JWKS_SECRET_1");

    const revSess = queryAudit("admin.session.revoke").filter(
      (r) => r.scope === "platform",
    );
    expect(revSess).toHaveLength(1);
    const revSessMeta = JSON.parse(revSess[0].metadata);
    expect(revSessMeta.session_id).toBe(adminSessionId);
    expect(revSessMeta.revoked_session_id).toBe("target_sess_r2");
  });

  test("round-3 regressions: admin single/bulk delete origin_team_id gate, device_code DB redaction, avatar URL sanitization", async () => {
    const { cookie: adminCookie } = await seedUser({
      id: "r3_admin",
      username: "r3admin",
      email: "r3admin@example.com",
      role: "admin",
    });
    sqlite
      .prepare(
        `INSERT INTO teams (id, name, created_at, updated_at) VALUES ('t_r3_old', 'Former Team', 1000, 1000)`,
      )
      .run();

    // Seed two converted/completed ex-members who are NOT in team_members
    await seedUser({
      id: "r3_ex1",
      username: "r3ex1",
      email: "r3ex1@example.com",
    });
    await seedUser({
      id: "r3_ex2",
      username: "r3ex2",
      email: "r3ex2@example.com",
    });
    sqlite
      .prepare(
        `UPDATE users SET origin_team_id = 't_r3_old', origin_join_completed = 1 WHERE id IN ('r3_ex1', 'r3_ex2')`,
      )
      .run();

    // 1. Admin single delete and bulk delete must NOT notify former origin_team_id
    const delSingle = await req("/api/admin/users/r3_ex1", {
      method: "DELETE",
      cookie: adminCookie,
    });
    expect(delSingle.status).toBe(200);

    const delBulk = await req("/api/admin/users/bulk", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({ action: "delete", user_ids: ["r3_ex2"] }),
    });
    expect(delBulk.status).toBe(200);

    // 2. D1 console redacts oauth_device_codes.device_code
    sqlite
      .prepare(
        `INSERT INTO oauth_device_codes (device_code, user_code, client_id, scopes, expires_at, created_at)
         VALUES ('dev_code_secret_999', 'ABCD-EFGH', 'cid_dev', '["openid"]', 9999999999, 1000)`,
      )
      .run();
    const delDevCode = await req(
      "/api/admin/db/tables/oauth_device_codes/rows",
      {
        method: "DELETE",
        cookie: adminCookie,
        body: JSON.stringify({ key: { device_code: "dev_code_secret_999" } }),
      },
      { D1_CONSOLE: "full" },
    );
    expect(delDevCode.status).toBe(200);

    // 3. PATCH /api/user/me and PATCH /api/admin/users/:id strip query strings from avatar_url
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (new URL(url).hostname === "cloudflare-dns.com") {
        return new Response(
          JSON.stringify({
            Status: 0,
            Answer: [{ type: 1, data: "93.184.216.34" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { "Content-Type": "image/png" },
      });
    }) as unknown as typeof fetch;
    const { cookie: uCookie } = await seedUser({
      id: "r3_user",
      username: "r3user",
      email: "r3user@example.com",
    });
    const uPatch = await req("/api/user/me", {
      method: "PATCH",
      cookie: uCookie,
      body: JSON.stringify({
        avatar_url: "https://cdn.example.com/u.png?sig=USER_AVATAR_SECRET",
      }),
    });
    expect(uPatch.status).toBe(200);

    const aPatch = await req("/api/admin/users/r3_user", {
      method: "PATCH",
      cookie: adminCookie,
      body: JSON.stringify({
        avatar_url: "https://cdn.example.com/a.png?sig=ADMIN_AVATAR_SECRET",
      }),
    });
    expect(aPatch.status).toBe(200);
    await waitAudit();

    expect(
      queryAudit("team.member.account_deleted").filter(
        (r) => r.scope === "team" && r.scope_id === "t_r3_old",
      ),
    ).toHaveLength(0);

    const dbDel = queryAudit("admin.db.row.delete").filter(
      (r) => r.resource_name === "oauth_device_codes",
    );
    expect(dbDel).toHaveLength(1);
    expect(dbDel[0].metadata).not.toContain("dev_code_secret_999");

    const profUpd = queryAudit("user.profile.update").filter(
      (r) => r.actor_id === "r3_user",
    );
    expect(profUpd).toHaveLength(1);
    expect(profUpd[0].metadata).not.toContain("USER_AVATAR_SECRET");

    const admUpd = queryAudit("admin.user.update").filter(
      (r) => r.resource_id === "r3_user",
    );
    expect(admUpd.length).toBeGreaterThanOrEqual(1);
    for (const row of admUpd) {
      expect(row.metadata).not.toContain("USER_AVATAR_SECRET");
      expect(row.metadata).not.toContain("ADMIN_AVATAR_SECRET");
    }
  });
});
