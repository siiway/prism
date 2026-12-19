import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import {
  ipFilterPrefix,
  redactIp,
  redactMetadataIps,
  redactMetadataJson,
} from "../src/shared/ip";
import { maskIp } from "../src/web/lib/auditFormat";
import authRoutes from "../src/worker/routes/auth";
import adminRoutes from "../src/worker/routes/admin";
import auditRoutes from "../src/worker/routes/audit";
import { recordAudit } from "../src/worker/lib/audit";
import { setConfigValues } from "../src/worker/lib/config";
import { recordSessionIp } from "../src/worker/lib/geo";
import { logLoginError } from "../src/worker/lib/loginRateLimit";
import { deliverUserEmailNotifications } from "../src/worker/lib/notifications";
import { signJWT } from "../src/worker/lib/jwt";
import { SESSION_COOKIE } from "../src/worker/lib/cookies";
import { d1, executionCtx, MemoryKv, migratedDatabase } from "./setup/d1";

describe("redactIp & maskIp", () => {
  test("redacts IPv4 to first two octets and is idempotent", () => {
    expect(redactIp("203.0.113.7")).toBe("203.0.*");
    expect(redactIp("203.0.*")).toBe("203.0.*");
    expect(redactIp("203.0.113.7:54321")).toBe("203.0.*");
    expect(maskIp("203.0.113.7")).toBe("203.0.*");
  });

  test("redacts IPv6 to first two groups and is idempotent", () => {
    expect(redactIp("2001:db8:85a3::8a2e:370:7334")).toBe("2001:db8:*");
    expect(redactIp("2001:db8:*")).toBe("2001:db8:*");
    expect(redactIp("[2001:db8:85a3::1]:443")).toBe("2001:db8:*");
    expect(redactIp("2001::1")).toBe("2001::*");
    expect(redactIp("2001::*")).toBe("2001::*");
    expect(redactIp("::1")).toBe("::*");
    expect(redactIp("::*")).toBe("::*");
    expect(redactIp("fe80::1%eth0")).toBe("fe80::*");
    expect(redactIp("fe80::1%eth0.10")).toBe("fe80::*");
    expect(redactIp("2001:db8:85a3::1%eth0.10")).toBe("2001:db8:*");
    expect(redactIp("::ffff:cb00:7107")).toBe("::*");
    expect(redactIp("0:0:0:0:0:ffff:cb00:7107")).toBe("0:0:*");
  });

  test("handles IPv4-mapped IPv6 and comma-separated lists", () => {
    expect(redactIp("::ffff:203.0.113.7")).toBe("::ffff:203.0.*");
    expect(redactIp("::FfFf:203.0.113.7")).toBe("::FfFf:203.0.*");
    expect(redactIp("::ffff:203.0.113.7%eth0.10")).toBe("::ffff:203.0.*");
    expect(redactIp("::ffff:203.0.*")).toBe("::ffff:203.0.*");
    expect(redactIp("203.0.113.7, 198.51.100.2")).toBe("203.0.*, 198.51.*");
  });

  test("handles empty and sentinel values", () => {
    expect(redactIp(null)).toBeNull();
    expect(redactIp(undefined)).toBeNull();
    expect(redactIp("   ")).toBeNull();
    expect(redactIp("unknown")).toBe("unknown");
    expect(maskIp(null)).toBe("—");
    expect(maskIp("")).toBe("—");
  });
});

describe("ipFilterPrefix", () => {
  test("clamps queries to the visible prefix and strips trailing *", () => {
    expect(ipFilterPrefix("203.0.*")).toBe("203.0.");
    expect(ipFilterPrefix("203.0")).toBe("203.0");
    expect(ipFilterPrefix("203.0.113")).toBe("203.0.");
    expect(ipFilterPrefix("203.0.113.7")).toBe("203.0.");
    expect(ipFilterPrefix("2001:db8:*")).toBe("2001:db8:");
    expect(ipFilterPrefix("2001:db8:85a3::1")).toBe("2001:db8:");
    expect(ipFilterPrefix("[2001:db8:85a3::1]:443")).toBe("2001:db8:");
    expect(ipFilterPrefix("2001:db8:85a3::1%eth0.10")).toBe("2001:db8:");
    expect(ipFilterPrefix("fe80::1%eth0.10")).toBe("fe80::");
    expect(ipFilterPrefix("::ffff:203.0.113.7")).toBe("::ffff:203.0.");
    expect(ipFilterPrefix("::FfFf:203.0.113.7%eth0.10")).toBe("::FfFf:203.0.");
    expect(ipFilterPrefix("::ffff:cb00:7107")).toBe("::");
    expect(ipFilterPrefix("0:0:0:0:0:ffff:cb00:7107")).toBe("0:0:");
  });
});

describe("metadata IP redaction", () => {
  test("redacts IP keys inside objects and JSON strings", () => {
    expect(
      redactMetadataIps({
        session_id: "s1",
        ip: "203.0.113.7",
        nested: [{ ip_address: "2001:db8:1::1", other: "keep" }],
      }),
    ).toEqual({
      session_id: "s1",
      ip: "203.0.*",
      nested: [{ ip_address: "2001:db8:*", other: "keep" }],
    });

    expect(
      redactMetadataJson(
        JSON.stringify({ session_id: "s1", ip: "198.51.100.42" }),
      ),
    ).toBe(JSON.stringify({ session_id: "s1", ip: "198.51.*" }));

    expect(redactMetadataJson("not-json")).toBe("not-json");
  });
});

describe("server-side IP redaction across routes, exports, webhooks, and notifications", () => {
  const jwtSecret = "test-jwt-secret-ip-redaction";
  let sqlite: Database;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    sqlite = migratedDatabase();
    originalFetch = globalThis.fetch;
    const now = Math.floor(Date.now() / 1000);
    sqlite.exec(`
      INSERT INTO users (id, username, email, display_name, role, email_verified, created_at, updated_at)
        VALUES ('admin', 'admin', 'admin@example.com', 'Admin', 'admin', 1, ${now}, ${now});
      INSERT INTO sessions (id, user_id, token_hash, user_agent, ip_address, expires_at, created_at)
        VALUES ('s1', 'admin', 'h1', 'Mozilla/5.0 Chrome/120', '203.0.113.7', 9999999999, ${now});
      INSERT INTO session_ips (session_id, ip_address, geo, first_seen, last_seen)
        VALUES
          ('s1', '203.0.113.7', '{"country":"US"}', ${now}, ${now + 100}),
          ('s1', '2001:db8:85a3::1', '{"country":"DE"}', ${now + 50}, ${now + 150}),
          ('s1', '2001:db8:9999::2', NULL, ${now + 40}, ${now + 200});
      INSERT INTO login_errors (id, error_code, identifier, ip_address, user_agent, ip_geo, metadata, created_at)
        VALUES
          ('le1', 'invalid_credentials', 'alice', '203.0.113.7', 'curl/8.0', NULL, '{"ip":"203.0.113.7"}', ${now}),
          ('le2', 'invalid_credentials', 'bob', '203.0.113.99', 'curl/8.0', NULL, '{}', ${now + 1}),
          ('le3', 'invalid_credentials', 'carol', '2001:db8:85a3::42', 'curl/8.0', NULL, '{}', ${now + 2}),
          ('le4', 'invalid_credentials', 'dave', '2001:db8:ffff::1', 'curl/8.0', NULL, '{}', ${now + 3});
      INSERT INTO audit_events (id, scope, scope_id, action, actor_id, actor_name, ip, user_agent, ip_geo, metadata, created_at)
        VALUES ('ae1', 'platform', NULL, 'admin.session.revoke', 'admin', 'admin', '203.0.113.7', 'Chrome', NULL, '{"session_id":"s0","ip":"198.51.100.9"}', ${now});
    `);
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    sqlite.close();
  });

  function makeEnv() {
    return {
      DB: d1(sqlite),
      APP_URL: "https://prism.example",
      KV_CACHE: new MemoryKv() as unknown as KVNamespace,
      KV_SESSIONS: new MemoryKv({
        "system:jwt_secret": jwtSecret,
      }) as unknown as KVNamespace,
    } as unknown as Env;
  }

  async function adminCookie() {
    const jwt = await signJWT(
      {
        sub: "admin",
        role: "admin",
        sessionId: "s1",
        email: "admin@example.com",
        username: "admin",
        display_name: "Admin",
        avatar_url: null,
      },
      jwtSecret,
      3600,
    );
    return `${SESSION_COOKIE}=${jwt}`;
  }

  test("redacts IPs on user session endpoints", async () => {
    const app = new Hono();
    app.route("/api/auth", authRoutes);
    const cookie = await adminCookie();
    const env = makeEnv();

    const listRes = await app.fetch(
      new Request("https://prism.example/api/auth/sessions", {
        headers: { Cookie: cookie },
      }),
      env,
      executionCtx,
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      sessions: Array<{ ip_address: string | null; ip_geo: string | null }>;
    };
    expect(listBody.sessions[0].ip_address).toBe("203.0.*");
    // Geo lookup still joins on the stored raw IP.
    expect(listBody.sessions[0].ip_geo).toBe('{"country":"US"}');

    const ipsRes = await app.fetch(
      new Request("https://prism.example/api/auth/sessions/s1/ips", {
        headers: { Cookie: cookie },
      }),
      env,
      executionCtx,
    );
    expect(ipsRes.status).toBe(200);
    const ipsBody = (await ipsRes.json()) as {
      ips: Array<{
        ip_address: string;
        geo: string | null;
        first_seen: number;
        last_seen: number;
      }>;
    };
    // Two raw IPv6 addresses in 2001:db8:* collapse into one row with earliest
    // first_seen, latest last_seen, and most recent non-null geo.
    expect(ipsBody.ips.map((r) => r.ip_address)).toEqual([
      "2001:db8:*",
      "203.0.*",
    ]);
    expect(ipsBody.ips[0].geo).toBe('{"country":"DE"}');
    expect(ipsBody.ips[0].last_seen - ipsBody.ips[0].first_seen).toBe(160);
  });

  test("redacts IPs on admin user, sessions, and login-errors endpoints and clamps IP search", async () => {
    const app = new Hono();
    app.route("/api/admin", adminRoutes);
    const cookie = await adminCookie();
    const env = makeEnv();

    const userRes = await app.fetch(
      new Request("https://prism.example/api/admin/users/admin", {
        headers: { Cookie: cookie },
      }),
      env,
      executionCtx,
    );
    expect(userRes.status).toBe(200);
    const userBody = (await userRes.json()) as {
      sessions: Array<{ ip_address: string | null }>;
    };
    expect(userBody.sessions[0].ip_address).toBe("203.0.*");

    const sessRes = await app.fetch(
      new Request("https://prism.example/api/admin/users/admin/sessions", {
        headers: { Cookie: cookie },
      }),
      env,
      executionCtx,
    );
    expect(sessRes.status).toBe(200);
    const sessBody = (await sessRes.json()) as {
      sessions: Array<{
        ip_address: string | null;
        ips: Array<{ ip_address: string | null }>;
      }>;
    };
    expect(sessBody.sessions[0].ip_address).toBe("203.0.*");
    expect(sessBody.sessions[0].ips.map((i) => i.ip_address)).toEqual([
      "2001:db8:*",
      "203.0.*",
    ]);

    // Searching by the redacted prefix matches both rows in 203.0.*.
    const errRes = await app.fetch(
      new Request("https://prism.example/api/admin/login-errors?ip=203.0.*", {
        headers: { Cookie: cookie },
      }),
      env,
      executionCtx,
    );
    expect(errRes.status).toBe(200);
    const errBody = (await errRes.json()) as {
      errors: Array<{ ip_address: string | null; metadata: string }>;
    };
    expect(errBody.errors.length).toBe(2);
    expect(errBody.errors.every((e) => e.ip_address === "203.0.*")).toBe(true);
    expect(JSON.stringify(errBody)).not.toContain("203.0.113.7");
    expect(JSON.stringify(errBody)).not.toContain("203.0.113.99");

    // Passing a full IP cannot distinguish .113.7 from .113.99 (no suffix oracle).
    const probeRes = await app.fetch(
      new Request(
        "https://prism.example/api/admin/login-errors?ip=203.0.113.7",
        { headers: { Cookie: cookie } },
      ),
      env,
      executionCtx,
    );
    const probeBody = (await probeRes.json()) as { errors: unknown[] };
    expect(probeBody.errors.length).toBe(2);

    // Searching for the hidden suffix alone matches nothing.
    const suffixRes = await app.fetch(
      new Request("https://prism.example/api/admin/login-errors?ip=113.7", {
        headers: { Cookie: cookie },
      }),
      env,
      executionCtx,
    );
    const suffixBody = (await suffixRes.json()) as { errors: unknown[] };
    expect(suffixBody.errors.length).toBe(0);

    // IPv6 suffix-oracle protection: full IPv6 query matches all rows in 2001:db8:*.
    const v6Probe = await app.fetch(
      new Request(
        "https://prism.example/api/admin/login-errors?ip=2001:db8:85a3::42",
        { headers: { Cookie: cookie } },
      ),
      env,
      executionCtx,
    );
    const v6Body = (await v6Probe.json()) as {
      errors: Array<{ ip_address: string | null }>;
    };
    expect(v6Body.errors.length).toBe(2);
    expect(v6Body.errors.every((e) => e.ip_address === "2001:db8:*")).toBe(
      true,
    );

    // SQL LIKE wildcards are escaped rather than widening the match.
    const pctRes = await app.fetch(
      new Request("https://prism.example/api/admin/login-errors?ip=203.%25", {
        headers: { Cookie: cookie },
      }),
      env,
      executionCtx,
    );
    expect(((await pctRes.json()) as { errors: unknown[] }).errors.length).toBe(
      0,
    );
    const underRes = await app.fetch(
      new Request("https://prism.example/api/admin/login-errors?ip=203._", {
        headers: { Cookie: cookie },
      }),
      env,
      executionCtx,
    );
    expect(
      ((await underRes.json()) as { errors: unknown[] }).errors.length,
    ).toBe(0);

    // Revoking a session stores a redacted IP in audit_events.metadata.
    sqlite.exec(`
      INSERT INTO sessions (id, user_id, token_hash, user_agent, ip_address, expires_at, created_at)
        VALUES ('s2', 'admin', 'h2', 'Firefox', '198.51.100.77', 9999999999, 100);
    `);
    const pending: Promise<unknown>[] = [];
    const trackedCtx = {
      waitUntil(p: Promise<unknown>) {
        pending.push(p);
      },
      passThroughOnException() {},
    } as unknown as ExecutionContext;
    const delRes = await app.fetch(
      new Request("https://prism.example/api/admin/users/admin/sessions/s2", {
        method: "DELETE",
        headers: { Cookie: cookie },
      }),
      env,
      trackedCtx,
    );
    expect(delRes.status).toBe(200);
    await Promise.all(pending);
    const revokeAudit = sqlite
      .query(
        "SELECT metadata FROM audit_events WHERE action = 'admin.session.revoke' ORDER BY rowid DESC LIMIT 1",
      )
      .get() as { metadata: string };
    expect(revokeAudit.metadata).toContain("198.51.*");
    expect(revokeAudit.metadata).not.toContain("198.51.100.77");
  });

  test("redacts IPs on audit events API and JSON/CSV exports", async () => {
    const app = new Hono();
    app.route("/api/audit", auditRoutes);
    const cookie = await adminCookie();
    const env = makeEnv();

    const listRes = await app.fetch(
      new Request("https://prism.example/api/audit/platform/events", {
        headers: { Cookie: cookie },
      }),
      env,
      executionCtx,
    );
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).toContain("203.0.*");
    expect(listText).toContain("198.51.*");
    expect(listText).not.toContain("203.0.113.7");
    expect(listText).not.toContain("198.51.100.9");

    const jsonExport = await app.fetch(
      new Request(
        "https://prism.example/api/audit/platform/export?format=json",
        { headers: { Cookie: cookie } },
      ),
      env,
      executionCtx,
    );
    const jsonText = await jsonExport.text();
    expect(jsonText).toContain("203.0.*");
    expect(jsonText).toContain("198.51.*");
    expect(jsonText).not.toContain("203.0.113.7");
    expect(jsonText).not.toContain("198.51.100.9");

    const csvExport = await app.fetch(
      new Request(
        "https://prism.example/api/audit/platform/export?format=csv",
        { headers: { Cookie: cookie } },
      ),
      env,
      executionCtx,
    );
    const csvText = await csvExport.text();
    expect(csvText).toContain("203.0.*");
    expect(csvText).toContain("198.51.*");
    expect(csvText).not.toContain("203.0.113.7");
    expect(csvText).not.toContain("198.51.100.9");
  });

  test("redacts IPs in outbound audit webhooks (Discord, Telegram, General)", async () => {
    const sent: Array<{ url: string; body: string }> = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      // Let DNS-over-HTTPS in safeFetch resolve example webhook hosts cleanly.
      if (new URL(url).pathname === "/dns-query") {
        return new Response(
          JSON.stringify({
            Status: 0,
            Answer: [{ type: 1, data: "93.184.216.34" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      sent.push({ url, body: String(init?.body ?? "") });
      return new Response("ok", { status: 200 });
    }) as typeof globalThis.fetch;

    sqlite.exec(`
      INSERT INTO audit_webhooks (id, scope, scope_id, name, kind, config, events, is_active, created_by, created_at, updated_at)
      VALUES
        ('wh-dc', 'platform', NULL, 'dc', 'discord', '{"webhook_url":"https://discord.com/api/webhooks/1/tok"}', '["*"]', 1, 'admin', 0, 0),
        ('wh-tg', 'platform', NULL, 'tg', 'telegram', '{"bot_token":"123:abc","chat_id":"456"}', '["*"]', 1, 'admin', 0, 0),
        ('wh-gen', 'platform', NULL, 'gen', 'general', '{"url":"https://hooks.example.org/audit","method":"POST","headers":{},"body":"ip={ip} meta={metadata}"}', '["*"]', 1, 'admin', 0, 0);
    `);

    await recordAudit(
      makeEnv(),
      executionCtx,
      {
        scope: "platform",
        scopeId: null,
        action: "admin.session.revoke",
        actorId: "admin",
        actorName: "admin",
        ip: "203.0.113.7",
        metadata: { session_id: "s0", ip: "198.51.100.9" },
      },
      { awaitDelivery: true },
    );

    expect(sent.length).toBe(3);
    for (const delivery of sent) {
      expect(delivery.body).toContain("203.0.*");
      expect(delivery.body).not.toContain("203.0.113.7");
      expect(delivery.body).not.toContain("198.51.100.9");
    }
    const general = sent.find(
      (s) => s.url === "https://hooks.example.org/audit",
    )!;
    expect(general.body).toContain("198.51.*");
  });

  test("evaluates notification rules on raw IP while redacting IP in delivered messages", async () => {
    const sentBodies: string[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/users/@me/channels")) {
        return new Response(JSON.stringify({ id: "dm-1" }), { status: 200 });
      }
      sentBodies.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof globalThis.fetch;

    const env = makeEnv();
    await setConfigValues(env.DB, {
      email_provider: "resend",
      resend_api_key: "re_test_key",
      email_from: "no-reply@example.com",
      tg_notify_source_slug: "tg-main",
      discord_notify_source_slug: "dc-main",
      discord_bot_token: "dc_bot_tok",
    });

    sqlite.exec(`
      INSERT INTO oauth_sources (slug, provider, name, client_id, client_secret, enabled, created_at)
      VALUES
        ('tg-main', 'telegram', 'Telegram', 'tg_id', '123:abc', 1, 0),
        ('dc-main', 'discord', 'Discord', 'dc_id', 'dc_sec', 1, 0);
      INSERT INTO social_connections (id, user_id, provider, provider_user_id, connected_at)
      VALUES
        ('tg1', 'admin', 'telegram', '999', 0),
        ('dc1', 'admin', 'discord', '888', 0);
      INSERT INTO notification_rulesets (id, user_id, name, is_active, rules, created_at, updated_at)
      VALUES (
        'rs1',
        'admin',
        'IP match rule',
        1,
        '[{"id":"r1","name":"Match exact IP","enabled":true,"match":{"expression":"ip.src in {203.0.113.7 2001:db8:85a3::1}"},"action":{"type":"send","channels":[{"kind":"email","email_id":"primary","level":"full"},{"kind":"tg","connection_id":"tg1","level":"full"},{"kind":"discord","connection_id":"dc1","level":"full"}]}}]',
        0,
        0
      );
    `);

    await deliverUserEmailNotifications(
      env,
      "admin",
      "security.passkey_added",
      {
        name: "YubiKey",
        operator_ip: "203.0.113.7",
        operator_user_agent: "Firefox/130",
      },
      "https://prism.example",
    );

    // Rule matched on raw IP (all 3 channels fired), and every channel redacted it.
    expect(sentBodies.length).toBe(3);
    for (const body of sentBodies) {
      expect(body).toContain("203.0.*");
      expect(body).not.toContain("203.0.113.7");
    }

    sentBodies.length = 0;
    await deliverUserEmailNotifications(
      env,
      "admin",
      "security.passkey_added",
      {
        name: "YubiKey",
        operator_ip: "2001:db8:85a3::1",
        operator_user_agent: "Firefox/130",
      },
      "https://prism.example",
    );
    expect(sentBodies.length).toBe(3);
    for (const body of sentBodies) {
      expect(body).toContain("2001:db8:*");
      expect(body).not.toContain("2001:db8:85a3::1");
    }
  });

  test("redacts IPs on write to D1 and on read through the admin D1 console", async () => {
    const env = {
      ...makeEnv(),
      D1_CONSOLE: "readonly",
    } as unknown as Env;
    const now = Math.floor(Date.now() / 1000);

    await recordSessionIp(env.DB, "s1", "198.51.100.22", null, now);
    await logLoginError(
      env.DB,
      "invalid_credentials",
      "mallory",
      "198.51.100.33",
      "curl/8.0",
      null,
      { ip: "198.51.100.33" },
    );
    await recordAudit(
      env,
      executionCtx,
      {
        scope: "platform",
        scopeId: null,
        action: "test.write",
        ip: "198.51.100.44",
        metadata: { ip: "198.51.100.45" },
      },
      { awaitDelivery: true },
    );

    // Persisted rows store redacted IPs, never raw addresses.
    const storedSessionIp = sqlite
      .query(
        "SELECT ip_address FROM session_ips WHERE session_id = 's1' AND ip_address LIKE '198.51.%'",
      )
      .get() as { ip_address: string } | null;
    expect(storedSessionIp?.ip_address).toBe("198.51.*");

    const storedLoginErr = sqlite
      .query(
        "SELECT ip_address, metadata FROM login_errors WHERE identifier = 'mallory'",
      )
      .get() as { ip_address: string; metadata: string };
    expect(storedLoginErr.ip_address).toBe("198.51.*");
    expect(storedLoginErr.metadata).toContain("198.51.*");
    expect(storedLoginErr.metadata).not.toContain("198.51.100.33");

    const storedAudit = sqlite
      .query(
        "SELECT ip, metadata FROM audit_events WHERE action = 'test.write'",
      )
      .get() as { ip: string; metadata: string };
    expect(storedAudit.ip).toBe("198.51.*");
    expect(storedAudit.metadata).toContain("198.51.*");
    expect(storedAudit.metadata).not.toContain("198.51.100.45");

    // Admin D1 console redacts even pre-existing legacy rows on browse and query.
    const app = new Hono();
    app.route("/api/admin", adminRoutes);
    const cookie = await adminCookie();

    const browseRes = await app.fetch(
      new Request(
        "https://prism.example/api/admin/db/tables/audit_events/rows",
        {
          headers: { Cookie: cookie },
        },
      ),
      env,
      executionCtx,
    );
    expect(browseRes.status).toBe(200);
    const browseText = await browseRes.text();
    expect(browseText).toContain("203.0.*");
    expect(browseText).not.toContain("203.0.113.7");
    expect(browseText).not.toContain("198.51.100.9");

    const queryRes = await app.fetch(
      new Request("https://prism.example/api/admin/db/query", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({
          sql: "SELECT ip_address FROM sessions WHERE id = 's1'",
        }),
      }),
      env,
      executionCtx,
    );
    expect(queryRes.status).toBe(200);
    const queryText = await queryRes.text();
    expect(queryText).toContain("203.0.*");
    expect(queryText).not.toContain("203.0.113.7");
  });
});
