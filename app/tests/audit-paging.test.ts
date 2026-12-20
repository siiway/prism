import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono, type Context, type Next } from "hono";
import auditRoutes from "../src/worker/routes/audit";
import type { AuditEventsResponse } from "../src/shared/api";
import { d1, executionCtx, migratedDatabase } from "./setup/d1";

let sqlite: Database;
let app: Hono;

const as =
  (user: { id: string; role: "admin" | "user" }) =>
  async (c: Context, next: Next) => {
    c.set("user", {
      id: user.id,
      username: user.id,
      display_name: user.id,
      email: `${user.id}@example.com`,
      role: user.role,
      email_verified: true,
      kind: "user",
    } as never);
    await next();
  };

function build(user: { id: string; role: "admin" | "user" }) {
  const app = new Hono();
  app.use("*", as(user));
  app.route("/audit", auditRoutes);
  return app;
}

function event(
  action: string,
  createdAt: number,
  extra: Record<string, unknown> = {},
) {
  sqlite.run(
    `INSERT INTO audit_events
       (id, scope, scope_id, action, actor_id, actor_name, resource_type, resource_id,
        resource_name, ip, user_agent, ip_geo, metadata, created_at)
     VALUES (?, 'platform', NULL, ?, 'admin', 'admin', 'user', 'u1', 'Target',
             '203.0.113.9', 'curl/8', NULL, '{}', ?)`,
    [String(extra.id ?? action + createdAt), action, createdAt],
  );
}

async function list(query = ""): Promise<AuditEventsResponse> {
  const res = await app.fetch(
    new Request(`https://prism.example/audit/platform/events${query}`),
    { DB: d1(sqlite), APP_URL: "https://prism.example" } as unknown as Env,
    executionCtx,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as AuditEventsResponse;
}

beforeEach(() => {
  sqlite = migratedDatabase();
  const now = Math.floor(Date.now() / 1000);
  sqlite.run(
    `INSERT INTO users (id, username, email, role, created_at, updated_at)
     VALUES ('admin', 'admin', 'admin@example.com', 'admin', ?, ?)`,
    [now, now],
  );
  for (let i = 0; i < 5; i++) event(`user.update`, 1_000 + i, { id: `e${i}` });
  app = build({ id: "admin", role: "admin" });
});

afterEach(() => sqlite.close());

describe("platform audit log paging", () => {
  test("wildcards narrow before counting and paging while keeping legacy filters", async () => {
    event("team.delete", 2_000, { id: "t1" });
    const filters = encodeURIComponent(
      JSON.stringify([
        { field: "action", operator: "wildcard", values: ["USER.*"] },
      ]),
    );
    const page = await list(`?filters=${filters}&limit=2`);
    expect(page.total).toBe(5);
    expect(page.events).toHaveLength(2);
    expect((await list(`?filters=${filters}&action=team.delete`)).total).toBe(
      0,
    );
  });

  test("rejects unknown structured filters and preserves scope authorization", async () => {
    const filters = encodeURIComponent(
      JSON.stringify([{ field: "scope", operator: "wildcard", values: ["*"] }]),
    );
    const res = await app.fetch(
      new Request(
        `https://prism.example/audit/platform/events?filters=${filters}`,
      ),
      { DB: d1(sqlite) } as unknown as Env,
      executionCtx,
    );
    expect(res.status).toBe(400);
    app = build({ id: "someone", role: "user" });
    const denied = await app.fetch(
      new Request("https://prism.example/audit/platform/events?filters=[]"),
      { DB: d1(sqlite) } as unknown as Env,
      executionCtx,
    );
    expect(denied.status).toBe(403);
  });

  test("defaults to the newest 50 rows with the page size reported", async () => {
    const body = await list();
    expect(body.total).toBe(5);
    expect(body.page).toBe(1);
    expect(body.page_size).toBe(50);
    expect(body.events.map((e) => e.id)).toEqual([
      "e4",
      "e3",
      "e2",
      "e1",
      "e0",
    ]);
  });

  test("takes the page size from the query, within bounds", async () => {
    const body = await list("?limit=2");
    expect(body.page_size).toBe(2);
    expect(body.events).toHaveLength(2);
    expect(body.events[0]?.id).toBe("e4");

    const second = await list("?limit=2&page=2");
    expect(second.events.map((e) => e.id)).toEqual(["e2", "e1"]);

    expect((await list("?limit=0")).page_size).toBe(1);
    expect((await list("?limit=1000")).page_size).toBe(100);
    expect((await list("?limit=abc")).page_size).toBe(50);
  });

  test("sorts oldest first on request", async () => {
    const body = await list("?sort=asc&limit=2");
    expect(body.events.map((e) => e.id)).toEqual(["e0", "e1"]);
  });

  test("keeps the existing filters alongside paging", async () => {
    event("team.delete", 2_000, { id: "t1" });
    const body = await list(`?action=${encodeURIComponent("team.delete")}`);
    expect(body.total).toBe(1);
    expect(body.events[0]?.id).toBe("t1");
    expect(body.actions).toContain("user.update");
  });

  test("narrows by actor and resource", async () => {
    expect((await list("?actor_id=nobody")).total).toBe(0);
    expect((await list("?resource_id=u1")).total).toBe(5);
    expect((await list("?resource_type=team")).total).toBe(0);
  });

  test("refuses a non-admin", async () => {
    app = build({ id: "someone", role: "user" });
    const res = await app.fetch(
      new Request("https://prism.example/audit/platform/events"),
      { DB: d1(sqlite), APP_URL: "https://prism.example" } as unknown as Env,
      executionCtx,
    );
    expect(res.status).toBe(403);
  });
});

// The platform log is the only trial panel; the user, team and per-user logs
// must keep the page size and scoping they always had.
describe("audit scopes stay isolated", () => {
  async function fetchAs(
    user: { id: string; role: "admin" | "user" },
    path: string,
    query = "",
  ) {
    const scoped = build(user);
    return scoped.fetch(
      new Request(`https://prism.example${path}${query}`),
      { DB: d1(sqlite), APP_URL: "https://prism.example" } as unknown as Env,
      executionCtx,
    );
  }

  /** A row in a scope other than platform. */
  function scopedEvent(
    scope: "user" | "team",
    scopeId: string,
    id: string,
    createdAt: number,
  ) {
    sqlite.run(
      `INSERT INTO audit_events
         (id, scope, scope_id, action, actor_id, actor_name, resource_type, resource_id,
          resource_name, ip, user_agent, ip_geo, metadata, created_at)
       VALUES (?, ?, ?, 'user.update', 'admin', 'admin', 'user', 'u1', 'Target',
               '203.0.113.9', 'curl/8', NULL, '{}', ?)`,
      [id, scope, scopeId, createdAt],
    );
  }

  test("the platform list never shows another scope's rows", async () => {
    scopedEvent("user", "admin", "own1", 1_500);
    scopedEvent("team", "t1", "team1", 1_501);
    const body = await list();
    // Only the five platform rows seeded in beforeEach.
    expect(body.total).toBe(5);
    expect(body.events.map((e) => e.id)).not.toContain("own1");
    expect(body.events.map((e) => e.id)).not.toContain("team1");
  });

  test("the user scope keeps its own 50-row default and hides others", async () => {
    scopedEvent("user", "admin", "u-a", 1_500);
    scopedEvent("user", "other", "u-b", 1_501);
    const res = await fetchAs(
      { id: "admin", role: "admin" },
      "/audit/user/admin/events",
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as AuditEventsResponse;
    expect(body.page_size).toBe(50);
    expect(body.events.map((e) => e.id)).toEqual(["u-a"]);
  });

  test("limit never lifts the default page size on a scoped list", async () => {
    const res = await fetchAs(
      { id: "admin", role: "admin" },
      "/audit/me/events",
      "?limit=2",
    );
    // me routes to the caller's own user scope; empty here, but the response
    // still reports the size it applied.
    expect(res.status).toBe(200);
    const body = (await res.json()) as AuditEventsResponse;
    expect(body.page_size).toBe(2);
  });
});

// Export honours the same filters as the table, so what leaves the building is
// what the reader was looking at — and an out-of-range page can't sneak in
// rows the table hid.
describe("audit export", () => {
  async function exportAs(
    path: string,
    query: string,
  ): Promise<{ status: number; text: string; type: string | null }> {
    const res = await app.fetch(
      new Request(`https://prism.example${path}${query}`),
      { DB: d1(sqlite), APP_URL: "https://prism.example" } as unknown as Env,
      executionCtx,
    );
    return {
      status: res.status,
      text: await res.text(),
      type: res.headers.get("Content-Type"),
    };
  }

  test("a filtered export contains only the matching rows", async () => {
    event("team.delete", 2_000, { id: "t1" });
    const csv = await exportAs(
      "/audit/platform/export",
      `?format=csv&action=${encodeURIComponent("team.delete")}`,
    );
    expect(csv.status).toBe(200);
    expect(csv.type).toContain("text/csv");
    const lines = csv.text.trim().split("\n");
    // Header plus the one matching event.
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("team.delete");
    expect(csv.text).not.toContain("user.update");
  });

  test("an export ignores paging and returns every match", async () => {
    const json = await exportAs("/audit/platform/export", "?format=json");
    expect(json.status).toBe(200);
    const rows = JSON.parse(json.text) as Array<{ action: string }>;
    expect(rows).toHaveLength(5);
    expect(rows.every((r) => r.action === "user.update")).toBe(true);
  });

  test("an export applies structured wildcard conditions", async () => {
    event("team.delete", 2_000, { id: "t1" });
    const filters = encodeURIComponent(
      JSON.stringify([
        { field: "action", operator: "wildcard", values: ["TEAM.?elete"] },
      ]),
    );
    const json = await exportAs(
      "/audit/platform/export",
      `?filters=${filters}`,
    );
    expect(json.status).toBe(200);
    expect(JSON.parse(json.text).map((row: { id: string }) => row.id)).toEqual([
      "t1",
    ]);
  });

  test("a non-admin cannot export the platform log", async () => {
    app = build({ id: "someone", role: "user" });
    const res = await exportAs("/audit/platform/export", "?format=csv");
    expect(res.status).toBe(403);
  });
});
