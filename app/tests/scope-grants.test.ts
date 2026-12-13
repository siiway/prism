import { describe, expect, test } from "bun:test";
import {
  heldTeamScopes,
  parseScopeList,
  stripTeamGrant,
  teamGrantMatcher,
} from "../src/worker/lib/scopeGrants";
import { PLATFORM_SCOPES } from "../src/shared/scopes";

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
});
