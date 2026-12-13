// Elevated team scope grants: what `team:<id>:*` authority an application
// holds, and how to take it back.
//
// `team_scope_grants` is written when someone approves an app, but it is only
// a record. The authority itself lives in the user's stored approval
// (oauth_consents) and in the tokens issued under it, so withdrawing a grant
// has to change those too.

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
