// Elevated team scope grants: what `team:<id>:*` authority an application
// holds, and how to take it back.
//
// `team_scope_grants` is written when someone approves an app, but it is only
// a record. The authority itself lives in the user's stored approval
// (oauth_consents) and in the tokens issued under it, so withdrawing a grant
// has to change those too.

import { parseBoundTeamScope } from "./scopes";
import { getDescendantTeamIds, getEffectiveMember, hasRole } from "./teams";

/** Scope lists are stored as JSON arrays; older rows may be space-separated. */
export function parseScopeList(raw: string | null | undefined): string[] {
  const text = raw?.trim();
  if (!text) return [];
  if (text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (Array.isArray(parsed))
        return parsed.filter((s): s is string => typeof s === "string");
    } catch {
      // Fall through and treat it as a plain list.
    }
  }
  return text.split(/\s+/).filter(Boolean);
}

/** Whether a scope is bound to this team (`team:<id>:<permission>`). */
export function teamGrantMatcher(teamId: string): (scope: string) => boolean {
  const prefix = `team:${teamId}:`;
  return (s) => s.startsWith(prefix);
}

/** The permissions of a team grant that a stored list holds, without the
 *  `team:<id>:` prefix. */
export function heldTeamScopes(
  lists: (string | null | undefined)[],
  teamId: string,
): string[] {
  const prefix = `team:${teamId}:`;
  const held = new Set<string>();
  for (const raw of lists)
    for (const s of parseScopeList(raw))
      if (s.startsWith(prefix)) held.add(s.slice(prefix.length));
  return [...held].sort();
}

/** A stored approval with the team grant taken out. `null` when nothing else
 *  is left, so the approval should be deleted rather than kept empty. */
export function stripTeamGrant(
  raw: string | null | undefined,
  teamId: string,
): string | null {
  const matches = teamGrantMatcher(teamId);
  const rest = parseScopeList(raw).filter((s) => !matches(s));
  return rest.length ? JSON.stringify(rest) : null;
}

/** Minimum team role required to exercise a bound `team:<id>:<permission>`
 *  scope. Mirrors the `/me/team/:teamId/*` route guards and the `team:delete`
 *  grant check. */
export function teamPermissionAllowedForRole(
  permission: string,
  role: string | null,
): boolean {
  if (!role) return false;
  switch (permission) {
    case "read":
    case "member:read":
    case "member:profile:read":
      return hasRole(role, "member");
    case "write":
    case "member:write":
      return hasRole(role, "admin");
    case "delete":
      return hasRole(role, "co-owner");
    default:
      return false;
  }
}

/** Drop bound `team:<teamId>:<permission>` scopes that `role` may no longer
 *  exercise, leaving all other scopes untouched. */
export function narrowScopesForTeamRole(
  raw: string | null | undefined,
  teamId: string,
  role: string | null,
): { changed: boolean; remaining: string[]; hasEffectiveScopes: boolean } {
  const scopes = parseScopeList(raw);
  const remaining = scopes.filter((scope) => {
    const parsed = parseBoundTeamScope(scope);
    if (!parsed || parsed.teamId !== teamId) return true;
    return teamPermissionAllowedForRole(parsed.permission, role);
  });
  return {
    changed: remaining.length !== scopes.length,
    remaining,
    hasEffectiveScopes: remaining.some((s) => s !== "offline_access"),
  };
}

/** Whether a grantor currently holds a recorded team grant for `(clientId,
 *  teamId)` and what effective team role they hold right now. */
export async function effectiveTeamGrantRole(
  db: D1Database,
  teamId: string,
  userId: string,
  clientId: string | null,
): Promise<string | null> {
  if (clientId !== null) {
    const grant = await db
      .prepare(
        "SELECT 1 AS ok FROM team_scope_grants WHERE client_id = ? AND team_id = ? AND grantor_user_id = ? LIMIT 1",
      )
      .bind(clientId, teamId, userId)
      .first<{ ok: number }>();
    if (!grant) return null;
  }
  const member = await getEffectiveMember(db, teamId, userId);
  return member?.role ?? null;
}

/** Filter any bound `team:<teamId>:<permission>` scopes in `scopes` against
 *  the grantor's current effective team role and recorded grant. Fast-paths
 *  with no DB queries when `scopes` contains no bound team scopes. */
export async function filterBoundTeamScopesForUser(
  db: D1Database,
  userId: string,
  clientId: string,
  scopes: string[],
): Promise<string[]> {
  const teamIds = new Set<string>();
  for (const s of scopes) {
    const parsed = parseBoundTeamScope(s);
    if (parsed) teamIds.add(parsed.teamId);
  }
  if (teamIds.size === 0) return scopes;

  const roles = new Map<string, string | null>();
  await Promise.all(
    [...teamIds].map(async (tid) => {
      roles.set(tid, await effectiveTeamGrantRole(db, tid, userId, clientId));
    }),
  );

  return scopes.filter((s) => {
    const parsed = parseBoundTeamScope(s);
    if (!parsed) return true;
    return teamPermissionAllowedForRole(
      parsed.permission,
      roles.get(parsed.teamId) ?? null,
    );
  });
}

/** Reconcile one user's stored team grants, consents, tokens, and pending
 *  authorization codes for a single team against their current effective role. */
async function reconcileUserTeamGrantForTeam(
  db: D1Database,
  userId: string,
  teamId: string,
): Promise<void> {
  const role = (await getEffectiveMember(db, teamId, userId))?.role ?? null;
  if (role === "owner" || role === "co-owner") return;

  const like = `%team:${teamId}:%`;
  const [grants, consents, tokens, codes] = await Promise.all([
    db
      .prepare(
        "SELECT id, permissions FROM team_scope_grants WHERE grantor_user_id = ? AND team_id = ?",
      )
      .bind(userId, teamId)
      .all<{ id: string; permissions: string }>(),
    db
      .prepare(
        "SELECT id, scopes FROM oauth_consents WHERE user_id = ? AND scopes LIKE ?",
      )
      .bind(userId, like)
      .all<{ id: string; scopes: string }>(),
    db
      .prepare(
        "SELECT id, scopes FROM oauth_tokens WHERE user_id = ? AND scopes LIKE ?",
      )
      .bind(userId, like)
      .all<{ id: string; scopes: string }>(),
    db
      .prepare(
        "SELECT code, scopes FROM oauth_codes WHERE user_id = ? AND scopes LIKE ?",
      )
      .bind(userId, like)
      .all<{ code: string; scopes: string }>(),
  ]);

  const statements: D1PreparedStatement[] = [];

  for (const row of grants.results) {
    const perms = parseScopeList(row.permissions);
    const kept = perms.filter((p) => teamPermissionAllowedForRole(p, role));
    if (kept.length === perms.length) continue;
    statements.push(
      kept.length > 0
        ? db
            .prepare(
              "UPDATE team_scope_grants SET permissions = ? WHERE id = ?",
            )
            .bind(JSON.stringify(kept), row.id)
        : db.prepare("DELETE FROM team_scope_grants WHERE id = ?").bind(row.id),
    );
  }

  for (const row of consents.results) {
    const res = narrowScopesForTeamRole(row.scopes, teamId, role);
    if (!res.changed) continue;
    statements.push(
      res.hasEffectiveScopes
        ? db
            .prepare("UPDATE oauth_consents SET scopes = ? WHERE id = ?")
            .bind(JSON.stringify(res.remaining), row.id)
        : db.prepare("DELETE FROM oauth_consents WHERE id = ?").bind(row.id),
    );
  }

  for (const row of tokens.results) {
    const res = narrowScopesForTeamRole(row.scopes, teamId, role);
    if (!res.changed) continue;
    // Full removal from the team revokes tokens carrying its bound scopes
    // outright (matching admin scope-grant revocation so any signed JWT stops
    // working everywhere). Demotion narrows the stored scopes, dropping the
    // token if nothing usable remains.
    statements.push(
      role !== null && res.hasEffectiveScopes
        ? db
            .prepare("UPDATE oauth_tokens SET scopes = ? WHERE id = ?")
            .bind(JSON.stringify(res.remaining), row.id)
        : db.prepare("DELETE FROM oauth_tokens WHERE id = ?").bind(row.id),
    );
  }

  for (const row of codes.results) {
    const res = narrowScopesForTeamRole(row.scopes, teamId, role);
    if (!res.changed) continue;
    statements.push(
      db.prepare("DELETE FROM oauth_codes WHERE code = ?").bind(row.code),
    );
  }

  if (statements.length > 0) await db.batch(statements);
}

/** Reconcile a user's bound team grants across `teamId` and any sub-teams
 *  whose inherited role may have dropped when their membership changed. */
export async function reconcileUserTeamGrants(
  db: D1Database,
  userId: string,
  teamId: string,
): Promise<void> {
  const teamIds = await getDescendantTeamIds(db, teamId);
  for (const tid of teamIds) {
    await reconcileUserTeamGrantForTeam(db, userId, tid);
  }
}

/** Reconcile all recorded team grants across a team subtree — used when a
 *  team is reparented and ancestor admins lose inherited membership. */
export async function reconcileTeamSubtreeGrants(
  db: D1Database,
  teamId: string,
): Promise<void> {
  const teamIds = await getDescendantTeamIds(db, teamId);
  if (teamIds.length === 0) return;
  const placeholders = teamIds.map(() => "?").join(", ");
  const { results } = await db
    .prepare(
      `SELECT DISTINCT grantor_user_id, team_id
         FROM team_scope_grants
        WHERE team_id IN (${placeholders})`,
    )
    .bind(...teamIds)
    .all<{ grantor_user_id: string; team_id: string }>();
  for (const row of results) {
    await reconcileUserTeamGrantForTeam(db, row.grantor_user_id, row.team_id);
  }
}
