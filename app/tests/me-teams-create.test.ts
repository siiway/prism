import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import meRoutes from "../src/worker/routes/oauth-me";
import { d1, executionCtx, MemoryKv, migratedDatabase } from "./setup/d1";

let sqlite: Database;

beforeEach(() => {
  sqlite = migratedDatabase();
  const now = Math.floor(Date.now() / 1000);
  sqlite.run(
    "INSERT INTO users (id, username, email, created_at, updated_at) VALUES ('u', 'u', 'u@example.com', ?, ?)",
    [now, now],
  );
  sqlite.run(
    `INSERT INTO oauth_tokens (id, access_token, client_id, user_id, scopes, expires_at, created_at)
     VALUES ('t1', 'tok', 'client', 'u', '["teams:create","teams:write"]', ?, ?)`,
    [now + 600, now],
  );
});

afterEach(() => sqlite.close());

function send(method: string, path: string, body?: unknown, token = "tok") {
  const app = new Hono();
  app.route("/api/oauth", meRoutes);
  return app.fetch(
    new Request(`https://prism.example/api/oauth${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }),
    {
      DB: d1(sqlite),
      APP_URL: "https://prism.example",
      KV_CACHE: new MemoryKv() as unknown as KVNamespace,
      KV_SESSIONS: new MemoryKv() as unknown as KVNamespace,
    } as unknown as Env,
    executionCtx,
  );
}

const teamInfo = "/me/team/t/info";

function setupTeamInfo() {
  sqlite.exec(`
    INSERT INTO users (id, username, email, created_at, updated_at) VALUES ('g', 'g', 'g@example.com', 0, 0);
    INSERT INTO teams (id, name, created_at, updated_at) VALUES ('t', 'Crew', 0, 0);
    INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ('t', 'g', 'admin', 0), ('t', 'u', 'owner', 0);
    INSERT INTO team_scope_grants (id, grantor_user_id, team_id, client_id, permissions, granted_at)
      VALUES ('grant', 'g', 't', 'client', '["read","write"]', 0);
    UPDATE oauth_tokens SET user_id = 'g', scopes = '["team:t:read","team:t:write"]' WHERE id = 't1';
  `);
}

test("team info allows an active OAuth admin grant to read and write", async () => {
  setupTeamInfo();
  expect((await send("PATCH", teamInfo, { name: "Band" })).status).toBe(200);
  const response = await send("GET", teamInfo);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ team: { name: "Band" } });
});

test("a demoted OAuth grantor retains only team info read access", async () => {
  setupTeamInfo();
  sqlite.run("UPDATE team_members SET role = 'member' WHERE user_id = 'g'");
  const response = await send("PATCH", teamInfo, { name: "Band" });
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: "actor_not_team_admin" });
  const read = await send("GET", teamInfo);
  expect(read.status).toBe(200);
  expect(await read.json()).toMatchObject({ team: { name: "Crew" } });
});

test("a removed OAuth grantor loses both team info permissions", async () => {
  setupTeamInfo();
  sqlite.run("DELETE FROM team_members WHERE user_id = 'g'");
  const read = await send("GET", teamInfo);
  expect(read.status).toBe(403);
  expect(await read.json()).toEqual({ error: "actor_not_team_member" });
  const write = await send("PATCH", teamInfo, { name: "Band" });
  expect(write.status).toBe(403);
  expect(await write.json()).toEqual({ error: "actor_not_team_admin" });
});

test("another member's later grant on the same app cannot widen or revive a grantor's token", async () => {
  setupTeamInfo();
  const now = Math.floor(Date.now() / 1000);
  sqlite.exec(`
    INSERT INTO users (id, username, email, created_at, updated_at) VALUES ('m', 'm', 'm@example.com', 0, 0);
    INSERT INTO team_scope_grants (id, grantor_user_id, team_id, client_id, permissions, granted_at)
      VALUES ('grant_owner', 'u', 't', 'client', '["read"]', 10);
    UPDATE oauth_tokens SET scopes = '["team:t:read","team:t:write","team:t:member:write"]' WHERE id = 't1';
    INSERT INTO oauth_tokens (id, access_token, client_id, user_id, scopes, expires_at, created_at)
      VALUES ('t_owner', 'tok_owner', 'client', 'u', '["team:t:read"]', ${now + 600}, ${now});
  `);

  // Admin 'g' cannot inherit owner 'u''s role from the newer grant.
  const escalate = await send("POST", "/me/team/t/members", {
    user_id: "m",
    role: "admin",
  });
  expect(escalate.status).toBe(403);
  expect(await escalate.json()).toEqual({ error: "team_owner_required" });

  // Demoting or removing 'g' drops 'g''s token even though 'u''s newer grant exists.
  sqlite.run("UPDATE team_members SET role = 'member' WHERE user_id = 'g'");
  expect((await send("PATCH", teamInfo, { name: "Band" })).status).toBe(403);
  sqlite.run("DELETE FROM team_members WHERE user_id = 'g'");
  expect((await send("GET", teamInfo)).status).toBe(403);

  // Owner 'u''s own token is unaffected by 'g''s removal.
  expect((await send("GET", teamInfo, undefined, "tok_owner")).status).toBe(
    200,
  );
});

test("team info honours inherited sub-team roles and drops them when ancestor role changes", async () => {
  setupTeamInfo();
  sqlite.exec(`
    INSERT INTO teams (id, name, parent_team_id, created_at, updated_at)
      VALUES ('sub', 'Sub', 't', 0, 0);
    INSERT INTO team_scope_grants (id, grantor_user_id, team_id, client_id, permissions, granted_at)
      VALUES ('grant_sub', 'g', 'sub', 'client', '["read","write"]', 0);
    UPDATE oauth_tokens SET scopes = '["team:sub:read","team:sub:write"]' WHERE id = 't1';
  `);
  expect(
    (await send("PATCH", "/me/team/sub/info", { name: "Renamed" })).status,
  ).toBe(200);

  sqlite.run(
    "UPDATE team_members SET role = 'member' WHERE team_id = 't' AND user_id = 'g'",
  );
  expect(
    (await send("PATCH", "/me/team/sub/info", { name: "Again" })).status,
  ).toBe(403);
  expect((await send("GET", "/me/team/sub/info")).status).toBe(200);

  sqlite.run("DELETE FROM team_members WHERE team_id = 't' AND user_id = 'g'");
  expect((await send("GET", "/me/team/sub/info")).status).toBe(403);
});

test("team info checks the PAT holder's current membership", async () => {
  setupTeamInfo();
  const token = "prism_pat_team_info";
  sqlite.run(
    `INSERT INTO personal_access_tokens (id, user_id, name, token, scopes, created_at)
     VALUES ('pat', 'u', 'test', ?, '["team:t:read","team:t:write"]', 0)`,
    [token],
  );
  const write = () => send("PATCH", teamInfo, { name: "Band" }, token);
  const read = () => send("GET", teamInfo, undefined, token);
  expect((await write()).status).toBe(200);
  sqlite.run("UPDATE team_members SET role = 'member' WHERE user_id = 'u'");
  expect((await read()).status).toBe(200);
  expect((await write()).status).toBe(403);
  sqlite.run("DELETE FROM team_members WHERE user_id = 'u'");
  expect((await read()).status).toBe(403);
});

test("creating a team with a token respects the switch that turns it off", async () => {
  sqlite.run(
    "INSERT INTO site_config (key, value, updated_at) VALUES ('disable_user_create_team', 'true', 0)",
  );
  const res = await send("POST", "/me/teams", { name: "Crew" });
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({ error: "team_creation_disabled" });
});

test("a team created with a token is stood up as the dashboard does it", async () => {
  const res = await send("POST", "/me/teams", { name: "Crew" });
  expect(res.status).toBe(201);
  const { team } = (await res.json()) as { team: { id: string } };
  // The team-user its apps are owned by.
  expect(
    sqlite.query("SELECT kind FROM users WHERE id = ?").get(team.id),
  ).toEqual({ kind: "team" });

  const bad = await send("POST", "/me/teams", {
    name: "Crew",
    avatar_url: "http://example.com/a.png",
  });
  expect(bad.status).toBe(400);
});

test("a team's avatar set with a token gets the dashboard's check", async () => {
  sqlite.exec(`
    INSERT INTO teams (id, name, created_at, updated_at) VALUES ('t', 'Crew', 0, 0);
    INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ('t', 'u', 'owner', 0);
  `);
  for (const avatar_url of ["http://example.com/a.png", 42]) {
    const res = await send("PATCH", "/me/teams/t", { avatar_url });
    expect(res.status).toBe(400);
  }
  expect(
    sqlite.query("SELECT avatar_url FROM teams WHERE id = 't'").get(),
  ).toEqual({ avatar_url: null });
});

test("renaming a team with a token renames its team-user too", async () => {
  sqlite.exec(`
    INSERT INTO teams (id, name, created_at, updated_at) VALUES ('t', 'Crew', 0, 0);
    INSERT INTO team_members (team_id, user_id, role, joined_at) VALUES ('t', 'u', 'owner', 0);
    INSERT INTO users (id, username, email, display_name, kind, created_at, updated_at)
      VALUES ('t', 'team:t', 'team-t@teams.invalid', 'Crew', 'team', 0, 0);
  `);
  const res = await send("PATCH", "/me/teams/t", { name: "Band" });
  expect(res.status).toBe(200);
  expect(
    sqlite.query("SELECT display_name FROM users WHERE id = 't'").get(),
  ).toEqual({ display_name: "Band" });
});
