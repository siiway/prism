import { describe, expect, test } from "bun:test";
import {
  heldTeamScopes,
  parseScopeList,
  stripTeamGrant,
  teamGrantMatcher,
} from "../src/worker/lib/scopeGrants";
import { PLATFORM_SCOPES } from "../src/shared/scopes";
import { migratedDatabase } from "./setup/d1";

const dropSiteScopes = await Bun.file(
  "src/worker/db/migrations/0095_drop_site_scopes.sql",
).text();

describe("parseScopeList", () => {
  test("reads JSON arrays and space-separated lists", () => {
    expect(parseScopeList('["openid","profile"]')).toEqual([
      "openid",
      "profile",
    ]);
    expect(parseScopeList("openid  profile")).toEqual(["openid", "profile"]);
    expect(parseScopeList(null)).toEqual([]);
  });
});

describe("team scope grants", () => {
  test("teamGrantMatcher only matches its own team", () => {
    const m = teamGrantMatcher("t1");
    expect(m("team:t1:read")).toBe(true);
    expect(m("team:t10:read")).toBe(false);
    expect(m("teams:read")).toBe(false);
  });

  test("heldTeamScopes merges lists and strips the team prefix", () => {
    expect(
      heldTeamScopes(
        ['["openid","team:t1:read"]', '["team:t1:member:read","team:t2:read"]'],
        "t1",
      ),
    ).toEqual(["member:read", "read"]);
  });

  test("stripTeamGrant keeps other scopes and returns null when empty", () => {
    expect(
      stripTeamGrant('["openid","team:t1:read","team:t2:read"]', "t1"),
    ).toBe('["openid","team:t2:read"]');
    expect(stripTeamGrant('["team:t1:read"]', "t1")).toBeNull();
  });

  test("platform scopes include no site:* or admin:* scopes", () => {
    expect(
      PLATFORM_SCOPES.some(
        (s) => s.startsWith("site:") || s.startsWith("admin:"),
      ),
    ).toBe(false);
  });

  test("migration 0095 strips JSON and legacy scopes without dropping already-empty rows", () => {
    const db = migratedDatabase();
    try {
      db.exec(`
        INSERT INTO users (id, username, email, role, created_at, updated_at)
          VALUES ('u1', 'u1', 'u1@example.com', 'admin', 0, 0);
        INSERT INTO oauth_apps (id, client_id, client_secret, name, owner_id, redirect_uris, allowed_scopes, optional_scopes, created_at, updated_at)
          VALUES ('a1', 'c1', 's', 'A', 'u1', '[]', '["openid","site:user:read","admin:users:read","app:x:admin:p"]', '["admin:users:read"]', 0, 0);
        INSERT INTO oauth_consents (id, user_id, client_id, scopes, granted_at) VALUES
          ('keep_empty', 'u1', 'empty_app', '[]', 1),
          ('strip_legacy', 'u1', 'legacy_app', 'openid  admin:users:read profile', 1),
          ('drop_only', 'u1', 'only_app', '["site:team:read","admin:config:read"]', 1);
        INSERT INTO oauth_tokens (id, access_token, client_id, user_id, scopes, expires_at, created_at) VALUES
          ('t_empty', 'h0', 'empty_app', 'u1', '[]', 9999999999, 1),
          ('t_legacy', 'h1', 'legacy_app', 'u1', 'openid site:user:read', 9999999999, 1),
          ('t_only', 'h2', 'only_app', 'u1', '["admin:config:read"]', 9999999999, 1);
        INSERT INTO oauth_codes (code, client_id, user_id, redirect_uri, scopes, expires_at, created_at) VALUES
          ('code_drop', 'c1', 'u1', 'https://a.example/cb', 'openid admin:users:read', 9999999999, 1),
          ('code_keep', 'c1', 'u1', 'https://a.example/cb', '["openid","app:x:admin:p"]', 9999999999, 1);
        INSERT INTO oauth_device_codes (device_code, user_code, client_id, scopes, expires_at, created_at) VALUES
          ('dc_drop', 'ABCD-EFGH', 'c1', '["openid","admin:users:read"]', 9999999999, 1),
          ('dc_keep', 'JKLM-NPQR', 'c1', '["openid"]', 9999999999, 1);
        INSERT INTO personal_access_tokens (id, user_id, name, token, scopes, created_at) VALUES
          ('p_empty', 'u1', 'e', 'ph0', '[]', 1),
          ('p_mix', 'u1', 'm', 'ph1', '["profile","admin:invites:create"]', 1),
          ('p_only', 'u1', 'o', 'ph2', '["admin:invites:read"]', 1);
      `);
      db.exec(dropSiteScopes);
      expect(
        db
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'site_scope_grants'",
          )
          .get(),
      ).toBeNull();
      expect(
        db
          .query(
            "SELECT allowed_scopes, optional_scopes FROM oauth_apps WHERE id = 'a1'",
          )
          .get(),
      ).toEqual({
        allowed_scopes: '["openid","app:x:admin:p"]',
        optional_scopes: "[]",
      });
      expect(
        db.query("SELECT id, scopes FROM oauth_consents ORDER BY id").all(),
      ).toEqual([
        { id: "keep_empty", scopes: "[]" },
        { id: "strip_legacy", scopes: '["openid","profile"]' },
      ]);
      expect(
        db.query("SELECT id, scopes FROM oauth_tokens ORDER BY id").all(),
      ).toEqual([
        { id: "t_empty", scopes: "[]" },
        { id: "t_legacy", scopes: '["openid"]' },
      ]);
      expect(
        db.query("SELECT code FROM oauth_codes ORDER BY code").all(),
      ).toEqual([{ code: "code_keep" }]);
      expect(
        db
          .query(
            "SELECT device_code FROM oauth_device_codes ORDER BY device_code",
          )
          .all(),
      ).toEqual([{ device_code: "dc_keep" }]);
      expect(
        db
          .query("SELECT id, scopes FROM personal_access_tokens ORDER BY id")
          .all(),
      ).toEqual([
        { id: "p_empty", scopes: "[]" },
        { id: "p_mix", scopes: '["profile"]' },
      ]);
    } finally {
      db.close();
    }
  });
});
