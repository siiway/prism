import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import auditRoutes from "../src/worker/routes/audit";
import {
  auditFilterWhere,
  auditSearchClause,
  parseAuditFilters,
} from "../src/worker/lib/auditFilters";
import { signJWT } from "../src/worker/lib/jwt";
import { SESSION_COOKIE } from "../src/worker/lib/cookies";
import { d1, executionCtx, migratedDatabase } from "./setup/d1";

const JWT_SECRET = "test-jwt-secret-audit-filters";

class MemoryKv {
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
}

let sqlite: Database;
let env: Env;
let app: Hono;
const originalFetch = globalThis.fetch;

async function seedUser(opts: {
  id: string;
  username: string;
  email: string;
  role?: "admin" | "user";
}): Promise<string> {
  const role = opts.role ?? "user";
  const sessionId = `sess-${opts.id}`;
  sqlite
    .prepare(
      `INSERT INTO users (id, email, username, display_name, password_hash, role, email_verified, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, 1, 1, 1000, 1000)`,
    )
    .run(opts.id, opts.email, opts.username, opts.username, role);
  sqlite
    .prepare(
      `INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at)
       VALUES (?, ?, ?, 9999999999, 1000)`,
    )
    .run(sessionId, opts.id, `tok-${sessionId}`);
  const jwt = await signJWT(
    {
      sub: opts.id,
      role,
      sessionId,
      email: opts.email,
      username: opts.username,
      display_name: opts.username,
      avatar_url: null,
    },
    JWT_SECRET,
    3600,
  );
  return `${SESSION_COOKIE}=${jwt}`;
}

function insertEvent(row: {
  id: string;
  scope?: "user" | "team" | "platform";
  scope_id?: string | null;
  action: string;
  actor_id?: string | null;
  actor_name?: string | null;
  resource_type?: string | null;
  resource_id?: string | null;
  resource_name?: string | null;
  ip?: string | null;
  user_agent?: string | null;
  ip_geo?: string | null;
  metadata?: Record<string, unknown>;
  created_at: number;
}) {
  sqlite
    .prepare(
      `INSERT INTO audit_events
         (id, scope, scope_id, action, actor_id, actor_name, resource_type, resource_id, resource_name, ip, user_agent, ip_geo, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.scope ?? "platform",
      row.scope_id ?? null,
      row.action,
      row.actor_id ?? null,
      row.actor_name ?? null,
      row.resource_type ?? null,
      row.resource_id ?? null,
      row.resource_name ?? null,
      row.ip ?? "203.0.*",
      row.user_agent ?? "PrismTest/1.0",
      row.ip_geo ?? null,
      JSON.stringify(row.metadata ?? {}),
      row.created_at,
    );
}

async function req(
  path: string,
  init: RequestInit & { cookie?: string; cf?: Record<string, unknown> } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("Cookie", init.cookie);
  if (init.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  headers.set("CF-Connecting-IP", "198.51.100.7");
  headers.set("User-Agent", "PrismAuditFilterTest/1.0");
  const request = new Request(`https://prism.example${path}`, {
    ...init,
    headers,
  });
  if (init.cf) {
    Object.defineProperty(request, "cf", { value: init.cf });
  }
  return app.fetch(request, env, executionCtx);
}

beforeEach(() => {
  sqlite = migratedDatabase();
  env = {
    DB: d1(sqlite),
    APP_URL: "https://prism.example",
    KV_CACHE: new MemoryKv() as unknown as KVNamespace,
    KV_SESSIONS: new MemoryKv({
      "system:jwt_secret": JWT_SECRET,
    }) as unknown as KVNamespace,
  } as unknown as Env;
  app = new Hono();
  app.route("/api/audit", auditRoutes);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  sqlite.close();
});

describe("auditFilters unit tests", () => {
  test("parses valid structured filters and rejects malformed ones", () => {
    expect(parseAuditFilters(undefined)).toEqual([]);
    expect(
      parseAuditFilters(
        JSON.stringify([
          { field: "action", operator: "wildcard", values: ["oauth.*"] },
          { field: "actor", operator: "empty", values: [] },
        ]),
      ),
    ).toHaveLength(2);

    expect(parseAuditFilters("not-json")).toBeNull();
    expect(parseAuditFilters("{}")).toBeNull();
    expect(
      parseAuditFilters(
        JSON.stringify([{ field: "unknown", operator: "eq", values: ["x"] }]),
      ),
    ).toBeNull();
    expect(
      parseAuditFilters(
        JSON.stringify([{ field: "action", operator: "empty", values: ["x"] }]),
      ),
    ).toBeNull();
    expect(
      parseAuditFilters(
        JSON.stringify([{ field: "action", operator: "eq", values: [] }]),
      ),
    ).toBeNull();
    // IP field rejects suffix-probing operators and accepts clamped prefixes
    expect(
      parseAuditFilters(
        JSON.stringify([
          { field: "ip", operator: "contains", values: ["113"] },
        ]),
      ),
    ).toBeNull();
    // Non-string field / operator values must be rejected instead of throwing or bypassing checks
    expect(
      parseAuditFilters(
        JSON.stringify([
          { field: ["ip"], operator: "contains", values: [".113.7"] },
        ]),
      ),
    ).toBeNull();
    expect(
      parseAuditFilters(
        JSON.stringify([
          { field: "action", operator: ["wildcard"], values: ["*"] },
        ]),
      ),
    ).toBeNull();
    expect(
      parseAuditFilters(
        JSON.stringify([
          { field: "ip", operator: "prefix", values: ["203.0.113.9"] },
        ]),
      ),
    ).toHaveLength(1);
    const ipWhere = auditFilterWhere([
      { field: "ip", operator: "prefix", values: ["203.0.113.9"] },
    ]);
    expect(ipWhere.args).toEqual(["203.0.%"]);
  });

  test("clamps metadata LIKE pattern when free-text query is a full IP", () => {
    const res = auditSearchClause("203.0.113.7");
    expect(res.args[res.args.length - 2]).toBe("%203.0.%");
    expect(res.args[res.args.length - 1]).toBe("203.0.%");
    expect(res.args[res.args.length - 2]).not.toContain("113.7");

    const v6 = auditSearchClause("2001:db8:abcd::1");
    expect(v6.args[v6.args.length - 2]).toBe("%2001:db8:%");
    expect(v6.args[v6.args.length - 1]).toBe("2001:db8:%");

    // Non-IP strings with dots or colons must NOT be falsely clamped or append an ip LIKE clause
    for (const nonIp of [
      "app.example.com",
      "user.profile.update",
      "alice@mail.example.com",
      "https://example.com:8443/cb",
      "urn:oasis:names",
    ]) {
      const nonIpRes = auditSearchClause(nonIp);
      expect(nonIpRes.args).toHaveLength(8);
      expect(nonIpRes.args[nonIpRes.args.length - 1]).toBe(`%${nonIp}%`);
    }
  });

  test("escapes LIKE metacharacters while translating * and ? globs", () => {
    const res = auditFilterWhere([
      { field: "action", operator: "wildcard", values: ["user_100%.*"] },
    ]);
    expect(res.clauses).toHaveLength(1);
    expect(res.args).toEqual(["user!_100!%.%"]);
  });

  test("trims valid values and rejects raw values exceeding MAX_AUDIT_VALUE_LENGTH", () => {
    const trimmed = parseAuditFilters(
      JSON.stringify([
        { field: "action", operator: "eq", values: ["  user.login  "] },
      ]),
    );
    expect(trimmed).toEqual([
      { field: "action", operator: "eq", values: ["user.login"] },
    ]);

    const padded = `${" ".repeat(120)}a${" ".repeat(120)}`;
    expect(
      parseAuditFilters(
        JSON.stringify([{ field: "action", operator: "eq", values: [padded] }]),
      ),
    ).toBeNull();
  });
});

describe("audit query filtering, sorting, paging, and export auditing", () => {
  test("supports q, wildcard action, actor, resource, auth_via, site_admin, filters, limit, and sort", async () => {
    const adminCookie = await seedUser({
      id: "admin1",
      username: "admin1",
      email: "admin1@example.com",
      role: "admin",
    });
    const userCookie = await seedUser({
      id: "u1",
      username: "alice",
      email: "alice@example.com",
    });

    insertEvent({
      id: "e1",
      scope: "user",
      scope_id: "u1",
      action: "user.login",
      actor_id: "u1",
      actor_name: "alice",
      resource_type: "session",
      resource_id: "s1",
      resource_name: "Chrome",
      metadata: { auth_via: "session", method: "password" },
      created_at: 100,
    });
    insertEvent({
      id: "e2",
      scope: "user",
      scope_id: "u1",
      action: "user.profile.update",
      actor_id: "u1",
      actor_name: "alice",
      resource_type: "user",
      resource_id: "u1",
      resource_name: "@alice",
      metadata: { auth_via: "pat", pat_name: "Deploy Bot" },
      created_at: 200,
    });
    insertEvent({
      id: "e3",
      scope: "user",
      scope_id: "u1",
      action: "admin.user.update",
      actor_id: "admin1",
      actor_name: "admin1",
      resource_type: "user",
      resource_id: "u1",
      resource_name: "@alice",
      metadata: { auth_via: "session", site_admin: true, reason: "support" },
      created_at: 300,
    });
    insertEvent({
      id: "e4",
      scope: "user",
      scope_id: "u1",
      action: "user.login.failed",
      actor_id: null,
      actor_name: "unknown_bot",
      metadata: { reason: "invalid_credentials" },
      created_at: 400,
    });

    // Wildcard action filter
    const wcRes = await req("/api/audit/me/events?action=user.login*", {
      cookie: userCookie,
    });
    expect(wcRes.status).toBe(200);
    const wcData = (await wcRes.json()) as {
      events: Array<{ id: string }>;
      total: number;
      page_size: number;
    };
    expect(wcData.events.map((e) => e.id)).toEqual(["e4", "e1"]);
    expect(wcData.page_size).toBe(50);

    // Free-text search q matches metadata content
    const qRes = await req("/api/audit/me/events?q=Deploy%20Bot", {
      cookie: userCookie,
    });
    expect(qRes.status).toBe(200);
    const qData = (await qRes.json()) as { events: Array<{ id: string }> };
    expect(qData.events.map((e) => e.id)).toEqual(["e2"]);

    // auth_via filter
    const patRes = await req("/api/audit/me/events?auth_via=pat", {
      cookie: userCookie,
    });
    const patData = (await patRes.json()) as { events: Array<{ id: string }> };
    expect(patData.events.map((e) => e.id)).toEqual(["e2"]);

    // site_admin=1 filter
    const saRes = await req("/api/audit/me/events?site_admin=1", {
      cookie: userCookie,
    });
    const saData = (await saRes.json()) as { events: Array<{ id: string }> };
    expect(saData.events.map((e) => e.id)).toEqual(["e3"]);

    // actor filter by name (works even when actor_id is null)
    const actorRes = await req("/api/audit/me/events?actor=unknown_*", {
      cookie: userCookie,
    });
    const actorData = (await actorRes.json()) as {
      events: Array<{ id: string }>;
    };
    expect(actorData.events.map((e) => e.id)).toEqual(["e4"]);

    // sort=asc + limit=2
    const pageRes = await req("/api/audit/me/events?sort=asc&limit=2&page=1", {
      cookie: userCookie,
    });
    const pageData = (await pageRes.json()) as {
      events: Array<{ id: string }>;
      total: number;
      page_size: number;
    };
    expect(pageData.events.map((e) => e.id)).toEqual(["e1", "e2"]);
    expect(pageData.total).toBe(4);
    expect(pageData.page_size).toBe(2);

    // Structured filters JSON + malformed filter rejection
    const filtersParam = encodeURIComponent(
      JSON.stringify([
        { field: "action", operator: "notContains", values: ["login"] },
      ]),
    );
    const fRes = await req(`/api/audit/me/events?filters=${filtersParam}`, {
      cookie: userCookie,
    });
    expect(fRes.status).toBe(200);
    const fData = (await fRes.json()) as { events: Array<{ id: string }> };
    expect(fData.events.map((e) => e.id)).toEqual(["e3", "e2"]);

    const badRes = await req("/api/audit/me/events?filters=bad-json", {
      cookie: userCookie,
    });
    expect(badRes.status).toBe(400);

    // Malformed JSON in metadata must not crash auth_via / site_admin filters
    sqlite
      .prepare(
        `INSERT INTO audit_events
           (id, scope, scope_id, action, actor_id, actor_name, ip, metadata, created_at)
         VALUES ('e_badjson', 'user', 'u1', 'user.logout', 'u1', 'alice', '203.0.113.77', '{not-json', 50)`,
      )
      .run();
    const safeJsonRes = await req("/api/audit/me/events?auth_via=pat", {
      cookie: userCookie,
    });
    expect(safeJsonRes.status).toBe(200);
    // Searching by hidden suffix on a legacy unredacted IP row must not match
    const oracleRes = await req("/api/audit/me/events?q=113.77", {
      cookie: userCookie,
    });
    expect(oracleRes.status).toBe(200);
    const oracleData = (await oracleRes.json()) as {
      events: Array<{ id: string }>;
    };
    expect(oracleData.events.map((e) => e.id)).not.toContain("e_badjson");

    // Valid-JSON legacy metadata with IP keys must not be oracle-probed either
    insertEvent({
      id: "e_legacy_meta_ip",
      scope: "user",
      scope_id: "u1",
      action: "user.logout",
      actor_id: "u1",
      actor_name: "alice",
      ip: "203.0.*",
      metadata: { ip: "203.0.113.7", ip_address: "203.0.113.7" },
      created_at: 40,
    });
    for (const probe of ['"ip":"203.0.113.7', "0.113", "113.7"]) {
      const pRes = await req(
        `/api/audit/me/events?q=${encodeURIComponent(probe)}`,
        { cookie: userCookie },
      );
      expect(pRes.status).toBe(200);
      const pData = (await pRes.json()) as { events: Array<{ id: string }> };
      expect(pData.events.map((e) => e.id)).not.toContain("e_legacy_meta_ip");
    }

    // Multi-value IN filter uses json_each (single bind per column)
    const inParam = encodeURIComponent(
      JSON.stringify([
        {
          field: "actor",
          operator: "in",
          values: ["admin1", "unknown_bot"],
        },
      ]),
    );
    const inRes = await req(`/api/audit/me/events?filters=${inParam}`, {
      cookie: userCookie,
    });
    expect(inRes.status).toBe(200);
    const inData = (await inRes.json()) as { events: Array<{ id: string }> };
    expect(inData.events.map((e) => e.id)).toEqual(["e4", "e3"]);

    // Export as admin on another user's log records audit.export in user AND platform scopes
    const expRes = await req(
      "/api/audit/user/u1/export?format=json&action=user.login*&sort=asc",
      { cookie: adminCookie },
    );
    expect(expRes.status).toBe(200);
    const exported = (await expRes.json()) as Array<{ id: string }>;
    expect(exported.map((e) => e.id)).toEqual(["e1", "e4"]);

    await Bun.sleep(25);
    const exportAuditRows = sqlite
      .query(
        "SELECT scope, scope_id, action, metadata FROM audit_events WHERE action = 'audit.export' ORDER BY scope ASC",
      )
      .all() as Array<{
      scope: string;
      scope_id: string | null;
      action: string;
      metadata: string;
    }>;
    expect(exportAuditRows.map((r) => r.scope)).toEqual(["platform", "user"]);
    expect(exportAuditRows[1]!.scope_id).toBe("u1");
    const expMeta = JSON.parse(exportAuditRows[0]!.metadata);
    expect(expMeta).toMatchObject({
      format: "json",
      count: 2,
      truncated: false,
      site_admin: true,
      filters: { action: "user.login*", sort: "asc" },
    });
  });
});

describe("audit webhook test endpoint, diffing, and enriched payloads", () => {
  test("POST /webhooks/:id/test delivers directly to inactive webhooks and interpolates location/context", async () => {
    const adminCookie = await seedUser({
      id: "admin1",
      username: "admin1",
      email: "admin1@example.com",
      role: "admin",
    });

    const sent: Array<{
      url: string;
      body: string;
      headers: Record<string, string>;
    }> = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      const parsed = new URL(url);
      if (
        parsed.hostname === "cloudflare-dns.com" &&
        parsed.pathname === "/dns-query"
      ) {
        const type = parsed.searchParams.get("type");
        return new Response(
          JSON.stringify({
            Status: 0,
            Answer: type === "A" ? [{ type: 1, data: "93.184.216.34" }] : [],
          }),
          { status: 200, headers: { "Content-Type": "application/dns-json" } },
        );
      }
      const hdrs: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          hdrs[k.toLowerCase()] = v;
        });
      }
      sent.push({
        url,
        body: typeof init?.body === "string" ? init.body : "",
        headers: hdrs,
      });
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;

    // 1. Create an INACTIVE Discord webhook — should NOT fire on create
    const createDiscord = await req("/api/audit/platform/webhooks", {
      method: "POST",
      cookie: adminCookie,
      cf: { city: "Tokyo", region: "Tokyo", country: "JP" },
      body: JSON.stringify({
        name: "Ops Discord",
        kind: "discord",
        is_active: false,
        events: ["admin.*"],
        config: { webhook_url: "https://discord.com/api/webhooks/1/secret" },
      }),
    });
    expect(createDiscord.status).toBe(201);
    const { webhook: discordHook } = (await createDiscord.json()) as {
      webhook: { id: string; is_active: boolean };
    };
    expect(discordHook.is_active).toBe(false);
    expect(sent).toHaveLength(0);

    // 2. Test the inactive Discord webhook directly — delivers once with Location + Via + green color
    const testDiscord = await req(
      `/api/audit/platform/webhooks/${discordHook.id}/test`,
      {
        method: "POST",
        cookie: adminCookie,
        cf: { city: "Tokyo", region: "Tokyo", country: "JP" },
      },
    );
    expect(testDiscord.status).toBe(200);
    const testData = (await testDiscord.json()) as {
      delivery: { success: boolean; status: number };
      webhook: { last_delivery: { success: boolean; status: number } };
    };
    expect(testData.delivery.success).toBe(true);
    expect(testData.delivery.status).toBe(200);
    expect(testData.webhook.last_delivery.success).toBe(true);
    expect(sent).toHaveLength(1);
    const discordPayload = JSON.parse(sent[0]!.body) as {
      embeds: Array<{
        color: number;
        fields: Array<{ name: string; value: string }>;
      }>;
    };
    expect(discordPayload.embeds[0]!.color).toBe(0x57f287);
    const fieldMap = Object.fromEntries(
      discordPayload.embeds[0]!.fields.map((f) => [f.name, f.value]),
    );
    expect(fieldMap.Action).toBe("webhook.test");
    expect(fieldMap.Location).toBe("Tokyo, JP");
    expect(fieldMap.Via).toContain("site_admin");

    // 3. Patch the webhook and verify non-secret diff in webhook.update audit event
    const patchRes = await req(
      `/api/audit/platform/webhooks/${discordHook.id}`,
      {
        method: "PATCH",
        cookie: adminCookie,
        body: JSON.stringify({
          name: "Ops Discord v2",
          is_active: true,
        }),
      },
    );
    expect(patchRes.status).toBe(200);
    const updateAudit = sqlite
      .query(
        "SELECT metadata FROM audit_events WHERE action = 'webhook.update' ORDER BY rowid DESC LIMIT 1",
      )
      .get() as { metadata: string };
    const updateMeta = JSON.parse(updateAudit.metadata);
    expect(updateMeta.changed_fields).toEqual(["name", "is_active"]);
    expect(updateMeta.changes).toEqual({
      name: { from: "Ops Discord", to: "Ops Discord v2" },
      is_active: { from: false, to: true },
    });
    expect(updateMeta.config_changed).toBe(false);
    expect(updateAudit.metadata).not.toContain("webhooks/1/secret");

    // 4. Create + test a General webhook using {scope}, {location}, and {ip_geo}
    sent.length = 0;
    const createGen = await req("/api/audit/platform/webhooks", {
      method: "POST",
      cookie: adminCookie,
      cf: { city: "Osaka", region: "Osaka", country: "JP" },
      body: JSON.stringify({
        name: "SIEM Hook",
        kind: "general",
        is_active: false,
        events: ["*"],
        config: {
          url: "https://siem.example.com/ingest",
          method: "POST",
          headers: { "X-Scope": "{scope}" },
          body: "action={action};loc={location};geo={ip_geo}",
        },
      }),
    });
    expect(createGen.status).toBe(201);
    const { webhook: genHook } = (await createGen.json()) as {
      webhook: { id: string };
    };
    const testGen = await req(
      `/api/audit/platform/webhooks/${genHook.id}/test`,
      {
        method: "POST",
        cookie: adminCookie,
        cf: { city: "Osaka", region: "Osaka", country: "JP" },
      },
    );
    expect(testGen.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toContain("action=webhook.test;loc=Osaka, JP;");
    expect(sent[0]!.body).toContain('"country":"JP"');

    // 5. Reject malformed Telegram bot_token and invalid webhook event patterns
    const badTg = await req("/api/audit/platform/webhooks", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        name: "Bad TG",
        kind: "telegram",
        config: { bot_token: "123:abc/../../getMe", chat_id: "1" },
      }),
    });
    expect(badTg.status).toBe(400);

    const badEvents = await req("/api/audit/platform/webhooks", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        name: "Bad Events",
        kind: "general",
        events: ["invalid event name!"],
        config: { url: "https://siem.example.com/ingest", method: "POST" },
      }),
    });
    expect(badEvents.status).toBe(400);

    // 6. Reject empty/whitespace name on PATCH
    const emptyName = await req(
      `/api/audit/platform/webhooks/${discordHook.id}`,
      {
        method: "PATCH",
        cookie: adminCookie,
        body: JSON.stringify({ name: "   " }),
      },
    );
    expect(emptyName.status).toBe(400);

    // 7. Export sanitizes unsafe characters in Content-Disposition filename
    const unsafeExport = await req(
      "/api/audit/user/u%22%3Bevil/export?format=json",
      { cookie: adminCookie },
    );
    expect(unsafeExport.status).toBe(200);
    const cd = unsafeExport.headers.get("Content-Disposition") ?? "";
    expect(cd).toContain('filename="audit-user-u__evil-');
    expect(cd).not.toContain('u";evil');

    // 8. General webhook strips CRLF in header values and skips invalid header names
    sent.length = 0;
    const createCrlf = await req("/api/audit/platform/webhooks", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        name: "Header Sanitize Hook",
        kind: "general",
        is_active: false,
        events: ["*"],
        config: {
          url: "https://siem.example.com/ingest",
          method: "POST",
          headers: {
            "X-Good": "a\r\nb\nc",
            "Bad Header": "ignored",
          },
          body: "{action}",
        },
      }),
    });
    expect(createCrlf.status).toBe(201);
    const { webhook: crlfHook } = (await createCrlf.json()) as {
      webhook: { id: string };
    };
    const testCrlf = await req(
      `/api/audit/platform/webhooks/${crlfHook.id}/test`,
      { method: "POST", cookie: adminCookie },
    );
    expect(testCrlf.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers["x-good"]).toBe("a b c");
    expect(sent[0]!.headers["bad header"]).toBeUndefined();

    // 9. Telegram webhook ignores non-numeric thread_id
    sent.length = 0;
    const createTgBadThread = await req("/api/audit/platform/webhooks", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        name: "TG Thread Check",
        kind: "telegram",
        is_active: false,
        events: ["*"],
        config: {
          bot_token: "123456:valid_token_abc",
          chat_id: "-100123",
          thread_id: "not-a-number",
        },
      }),
    });
    expect(createTgBadThread.status).toBe(201);
    const { webhook: tgHook } = (await createTgBadThread.json()) as {
      webhook: { id: string };
    };
    const testTg = await req(`/api/audit/platform/webhooks/${tgHook.id}/test`, {
      method: "POST",
      cookie: adminCookie,
    });
    expect(testTg.status).toBe(200);
    expect(sent).toHaveLength(1);
    const tgPayload = JSON.parse(sent[0]!.body) as Record<string, unknown>;
    expect(tgPayload.message_thread_id).toBeUndefined();

    // 10. Reject SECRET_MASK on create, Telegram without chat_id, non-object config, and malformed JSON bodies
    const maskDiscord = await req("/api/audit/platform/webhooks", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        name: "Masked Discord",
        kind: "discord",
        config: { webhook_url: "__prism_secret_unchanged__" },
      }),
    });
    expect(maskDiscord.status).toBe(400);

    const maskTg = await req("/api/audit/platform/webhooks", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        name: "Masked TG",
        kind: "telegram",
        config: { bot_token: "__prism_secret_unchanged__", chat_id: "-100123" },
      }),
    });
    expect(maskTg.status).toBe(400);

    const tgNoChat = await req("/api/audit/platform/webhooks", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        name: "TG No Chat",
        kind: "telegram",
        config: { bot_token: "123456:valid_token_abc" },
      }),
    });
    expect(tgNoChat.status).toBe(400);

    const arrayCfg = await req("/api/audit/platform/webhooks", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        name: "Bad Cfg",
        kind: "general",
        config: ["not-an-object"],
      }),
    });
    expect(arrayCfg.status).toBe(400);

    const badJson = await req("/api/audit/platform/webhooks", {
      method: "POST",
      cookie: adminCookie,
      body: "{not-json",
    });
    expect(badJson.status).toBe(400);

    const arrayBody = await req("/api/audit/platform/webhooks", {
      method: "POST",
      cookie: adminCookie,
      body: "[]",
    });
    expect(arrayBody.status).toBe(400);

    // 11. Extreme page numbers are clamped and never overflow SQLite
    const bigPageRes = await req("/api/audit/platform/events?page=1e20", {
      cookie: adminCookie,
    });
    expect(bigPageRes.status).toBe(200);

    // 12. CSV export neutralizes spreadsheet formula-leading cells
    insertEvent({
      id: "e_csv_formula",
      scope: "user",
      scope_id: "admin1",
      action: "user.profile.update",
      actor_id: "admin1",
      actor_name: "=cmd|' /C calc'!A0",
      resource_name: "+1-2",
      user_agent: "-1+1",
      metadata: { note: "@SUM(A1:A2)" },
      created_at: 999999,
    });
    const csvRes = await req("/api/audit/me/export?format=csv", {
      cookie: adminCookie,
    });
    expect(csvRes.status).toBe(200);
    const csvText = await csvRes.text();
    expect(csvText).toContain("'=cmd|' /C calc'!A0");
    expect(csvText).toContain("'+1-2");
    expect(csvText).toContain("'-1+1");

    // 13. Non-string webhook name and non-object headers return 400 (never 500)
    const numNameCreate = await req("/api/audit/platform/webhooks", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        name: 123,
        kind: "discord",
        config: { webhook_url: "https://discord.com/api/webhooks/1/secret" },
      }),
    });
    expect(numNameCreate.status).toBe(400);

    const nullNamePatch = await req(
      `/api/audit/platform/webhooks/${discordHook.id}`,
      {
        method: "PATCH",
        cookie: adminCookie,
        body: JSON.stringify({ name: null }),
      },
    );
    expect(nullNamePatch.status).toBe(400);

    const badHeadersCreate = await req("/api/audit/platform/webhooks", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        name: "Bad Headers",
        kind: "general",
        config: {
          url: "https://siem.example.com/ingest",
          method: "POST",
          headers: ["not-an-object"],
        },
      }),
    });
    expect(badHeadersCreate.status).toBe(400);

    // 14. Prototype keys in placeholders stay literal and cross-scope webhook test omits session_id
    sent.length = 0;
    const createProto = await req("/api/audit/platform/webhooks", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        name: "Proto Check",
        kind: "general",
        is_active: false,
        events: ["*"],
        config: {
          url: "https://siem.example.com/ingest",
          method: "POST",
          body: "c={constructor}|t={toString}|m={metadata}",
        },
      }),
    });
    expect(createProto.status).toBe(201);
    const { webhook: protoHook } = (await createProto.json()) as {
      webhook: { id: string };
    };

    sqlite
      .prepare(
        `INSERT INTO teams (id, name, created_at, updated_at) VALUES ('t_wh_priv', 'WH Team', 1000, 1000)`,
      )
      .run();
    const createTeamHook = await req("/api/audit/team/t_wh_priv/webhooks", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        name: "Team Hook",
        kind: "general",
        is_active: false,
        events: ["*"],
        config: {
          url: "https://siem.example.com/ingest",
          method: "POST",
          body: "c={constructor}|t={toString}|m={metadata}",
        },
      }),
    });
    expect(createTeamHook.status).toBe(201);
    const { webhook: teamHook } = (await createTeamHook.json()) as {
      webhook: { id: string };
    };

    const testTeamHook = await req(
      `/api/audit/team/t_wh_priv/webhooks/${teamHook.id}/test`,
      { method: "POST", cookie: adminCookie },
    );
    expect(testTeamHook.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body).toContain("c={constructor}|t={toString}|m=");
    expect(sent[0]!.body).not.toContain("sess-admin1");
    expect(sent[0]!.body).not.toContain("native code");

    // 15. audit.export clamps IP-shaped filters.q before storing metadata
    const ipExport = await req("/api/audit/platform/export?q=203.0.113.7", {
      cookie: adminCookie,
    });
    expect(ipExport.status).toBe(200);
    await Bun.sleep(25);
    const ipExpRow = sqlite
      .query(
        "SELECT metadata FROM audit_events WHERE action = 'audit.export' ORDER BY rowid DESC LIMIT 1",
      )
      .get() as { metadata: string };
    expect(ipExpRow.metadata).not.toContain("203.0.113.7");
    expect(JSON.parse(ipExpRow.metadata).filters.q).toBe("203.0.*");

    // 16. audit.export preserves non-IP filters.q verbatim
    const nonIpExport = await req(
      "/api/audit/platform/export?q=user.profile.update",
      { cookie: adminCookie },
    );
    expect(nonIpExport.status).toBe(200);
    await Bun.sleep(25);
    const nonIpExpRow = sqlite
      .query(
        "SELECT metadata FROM audit_events WHERE action = 'audit.export' ORDER BY rowid DESC LIMIT 1",
      )
      .get() as { metadata: string };
    expect(JSON.parse(nonIpExpRow.metadata).filters.q).toBe(
      "user.profile.update",
    );

    // 17. Telegram webhook trims padded bot_token/chat_id on save so deliveries succeed
    sent.length = 0;
    const createTgPadded = await req("/api/audit/platform/webhooks", {
      method: "POST",
      cookie: adminCookie,
      body: JSON.stringify({
        name: "TG Padded",
        kind: "telegram",
        is_active: false,
        events: ["*"],
        config: {
          bot_token: "  123456:valid_padded_tok  ",
          chat_id: "  -100999  ",
        },
      }),
    });
    expect(createTgPadded.status).toBe(201);
    const { webhook: paddedTg } = (await createTgPadded.json()) as {
      webhook: { id: string };
    };
    const testTgPadded = await req(
      `/api/audit/platform/webhooks/${paddedTg.id}/test`,
      { method: "POST", cookie: adminCookie },
    );
    expect(testTgPadded.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toContain("bot123456:valid_padded_tok/");
    expect(JSON.parse(sent[0]!.body).chat_id).toBe("-100999");
    void protoHook;
  });
});
