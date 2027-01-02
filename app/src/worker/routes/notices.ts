// Notice board.
//
// Two audiences, one table. Administrators write and schedule notices; anyone
// else reads the ones aimed at them. The read side is deliberately the cheap
// path — it runs on every page load for every signed-in user, so it is one
// indexed query with the audience test pushed into SQL rather than a fan-out
// the worker filters afterwards.
//
// Mounted twice: the reader at /api/notices (optional auth — public notices
// are the point of the signed-out pages) and the admin surface under
// /api/admin/notices, which inherits requireAdmin.

import { Hono } from "hono";
import { randomId } from "../lib/crypto";
import {
  PLATFORM_AUDIT,
  auditRequestAction,
  diffFields,
  type AuditTarget,
} from "../lib/audit";
import { likePattern, readPage } from "../lib/pagination";
import { optionalAuth } from "../middleware/auth";
import { MIGRATIONS_PENDING, readWithFallback } from "../lib/schema";
import type { NoticeRow, Variables } from "../types";
import type { CodedError } from "../lib/apiError";
import {
  NOTICE_AUDIENCES as AUDIENCES,
  NOTICE_LEVELS as LEVELS,
  type NoticeAudience,
  type NoticeLevel,
} from "../../shared/api";
import { NOTICE_TITLE_MAX_LENGTH } from "../../shared/limits";

type AppEnv = { Bindings: Env; Variables: Variables };

const MAX_BODY_BYTES = 8_000;

function serialize(row: NoticeRow) {
  return {
    ...row,
    is_published: row.is_published === 1,
    is_dismissible: row.is_dismissible === 1,
    pinned: row.pinned === 1,
  };
}

// ─── Reader ───────────────────────────────────────────────────────────────────

export const readerRoutes = new Hono<AppEnv>();

readerRoutes.use("*", optionalAuth);

/** The notices this viewer should see right now.
 *
 *  Signed out, that is the `public` ones only — which is the whole reason the
 *  route takes optional rather than required auth. "The instance is down for
 *  maintenance at 02:00" is most useful to the person who cannot sign in.
 *
 *  Dismissals are joined rather than filtered afterwards so a viewer who has
 *  dismissed everything costs one query and returns nothing, instead of
 *  fetching every live notice to throw it away. */
readerRoutes.get("/", async (c) => {
  const user = c.get("user");
  const now = Math.floor(Date.now() / 1000);

  const audiences: string[] = ["public"];
  if (user) {
    audiences.push("users");
    if (user.role === "admin") audiences.push("admins");
  }
  const placeholders = audiences.map(() => "?").join(", ");

  // Team notices need the viewer's memberships, including inherited ones. The
  // recursive walk lives in teams.ts and is not worth a second query here on
  // a hot path: a direct-membership join covers the case a team notice is for
  // (its own members), and a sub-team member who should also see it is
  // reachable by posting to the ancestor they belong to.
  const teamClause = user
    ? `OR (n.audience = 'team' AND n.team_id IN (
           SELECT team_id FROM team_members WHERE user_id = ?
         ))`
    : "";

  const args: unknown[] = [...audiences];
  if (user) args.push(user.id);
  args.push(now, now);
  if (user) args.push(user.id);

  // This query runs on every page load, signed in or out. If the notices
  // migration has not been applied yet it must read as "there are no
  // notices", not as a 500 on the login screen — the board is the only thing
  // that should be missing when its tables are.
  const results = await readWithFallback(
    async () =>
      (
        await c.env.DB.prepare(
          `SELECT n.*, t.name AS team_name
             FROM notices n
             LEFT JOIN teams t ON t.id = n.team_id
            WHERE n.is_published = 1
              AND (n.audience IN (${placeholders}) ${teamClause})
              AND (n.starts_at IS NULL OR n.starts_at <= ?)
              AND (n.ends_at IS NULL OR n.ends_at > ?)
              ${
                user
                  ? `AND n.id NOT IN (
                       SELECT notice_id FROM notice_dismissals WHERE user_id = ?
                     )`
                  : ""
              }
            ORDER BY n.pinned DESC, n.created_at DESC
            LIMIT 20`,
        )
          .bind(...(args as never[]))
          .all<NoticeRow & { team_name: string | null }>()
      ).results,
    [] as Array<NoticeRow & { team_name: string | null }>,
  );

  return c.json({ notices: results.map(serialize) });
});

/** Dismiss one notice for the calling user.
 *
 *  Signed-out viewers cannot dismiss — there is nowhere to record it, and a
 *  notice they could hide would come straight back on the next page load,
 *  which is worse than no dismiss button at all. */
readerRoutes.post("/:id/dismiss", async (c) => {
  const user = c.get("user");
  if (!user) return c.json({ error: "unauthorized" }, 401);

  // Enforce the exact same visibility predicates as GET /api/notices before
  // checking dismissibility or writing `notice.title` to the caller's audit
  // log, so unpublished drafts, admin-only notices, and other teams' private
  // notices cannot be probed or leaked via dismissal.
  const now = Math.floor(Date.now() / 1000);
  const audiences: string[] = ["public", "users"];
  if (user.role === "admin") audiences.push("admins");
  const placeholders = audiences.map(() => "?").join(", ");
  const notice = await readWithFallback(
    () =>
      c.env.DB.prepare(
        `SELECT id, title, is_dismissible
           FROM notices
          WHERE id = ?
            AND is_published = 1
            AND (audience IN (${placeholders})
                 OR (audience = 'team' AND team_id IN (
                       SELECT team_id FROM team_members WHERE user_id = ?
                     )))
            AND (starts_at IS NULL OR starts_at <= ?)
            AND (ends_at IS NULL OR ends_at > ?)`,
      )
        .bind(c.req.param("id"), ...audiences, user.id, now, now)
        .first<{ id: string; title: string; is_dismissible: number }>(),
    null,
  );
  if (!notice) return c.json({ error: "notice_not_found" }, 404);
  if (notice.is_dismissible !== 1)
    return c.json({ error: "notice_not_dismissible" }, 403);

  const inserted = await c.env.DB.prepare(
    `INSERT INTO notice_dismissals (notice_id, user_id, dismissed_at)
     VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
  )
    .bind(notice.id, user.id, Math.floor(Date.now() / 1000))
    .run();

  if (inserted.meta.changes) {
    auditRequestAction(
      c,
      {
        action: "user.notice.dismiss",
        resourceType: "notice",
        resourceId: notice.id,
        resourceName: notice.title,
        metadata: { notice_id: notice.id },
      },
      [{ scope: "user", scopeId: user.id }],
    );
  }

  return c.json({ ok: true });
});

// ─── Admin ────────────────────────────────────────────────────────────────────

export const adminRoutes = new Hono<AppEnv>();

// The authoring side says so plainly rather than degrading: an administrator
// who opens this page wants to write a notice, and silently showing an empty
// list would leave them composing into a table that does not exist. 503
// because the feature is unavailable rather than the request wrong, and the
// message names the command that fixes it.
//
// Asks the schema directly instead of catching the failed query: Hono's
// dispatcher handles a downstream rejection itself, so a `try { await next() }`
// here never sees one. One indexed lookup against sqlite_master, only on the
// authoring routes — not a page anyone loads in a loop.
adminRoutes.use("*", async (c, next) => {
  const present = await c.env.DB.prepare(
    "SELECT 1 AS n FROM sqlite_master WHERE type = 'table' AND name = 'notices'",
  ).first<{ n: number }>();
  if (!present)
    return c.json({ error: MIGRATIONS_PENDING, migrations_pending: true }, 503);
  await next();
});

function auditNotice(
  c: import("hono").Context<AppEnv>,
  action: string,
  notice: { id: string; title: string },
  metadata: Record<string, unknown> = {},
  extraTargets: AuditTarget[] = [],
): void {
  auditRequestAction(
    c,
    {
      action,
      resourceType: "notice",
      resourceId: notice.id,
      resourceName: notice.title,
      metadata: { ...metadata, site_admin: true },
    },
    [PLATFORM_AUDIT, ...extraTargets],
  );
}

/** Validate the writable fields. Returns an error string, or null. */
async function validate(
  db: D1Database,
  body: Partial<{
    title: string;
    body: string;
    level: string;
    audience: string;
    team_id: string | null;
    starts_at: number | null;
    ends_at: number | null;
  }>,
): Promise<CodedError | null> {
  if (body.title !== undefined) {
    const t = body.title.trim();
    if (!t) return { error: "field_required", params: { field: "title" } };
    if (t.length > NOTICE_TITLE_MAX_LENGTH)
      return {
        error: "field_max_length",
        params: { field: "title", max: NOTICE_TITLE_MAX_LENGTH },
      };
  }
  if (body.body !== undefined) {
    if (!body.body.trim())
      return { error: "field_required", params: { field: "body" } };
    const bytes = new TextEncoder().encode(body.body).byteLength;
    if (bytes > MAX_BODY_BYTES)
      return {
        error: "field_max_bytes",
        params: { field: "body", max: MAX_BODY_BYTES },
      };
  }
  if (body.level !== undefined && !LEVELS.includes(body.level as NoticeLevel))
    return {
      error: "field_one_of",
      params: { field: "level", values: LEVELS.join(", ") },
    };
  if (body.audience !== undefined) {
    if (!AUDIENCES.includes(body.audience as NoticeAudience))
      return {
        error: "field_one_of",
        params: { field: "audience", values: AUDIENCES.join(", ") },
      };
    if (body.audience === "team") {
      if (!body.team_id)
        return { error: "field_required", params: { field: "team_id" } };
      const team = await db
        .prepare("SELECT id FROM teams WHERE id = ?")
        .bind(body.team_id)
        .first<{ id: string }>();
      if (!team) return { error: "team_not_found" };
    }
  }
  // A window that has already closed would publish to nobody, which reads as
  // the feature being broken rather than the dates being wrong.
  if (
    body.starts_at != null &&
    body.ends_at != null &&
    body.ends_at <= body.starts_at
  )
    return { error: "notice_window_invalid" };
  return null;
}

/** A notice with what the admin screens show beside it. */
const ADMIN_SELECT = `SELECT n.*, t.name AS team_name, u.username AS created_by_username,
        (SELECT COUNT(*) FROM notice_dismissals d WHERE d.notice_id = n.id)
          AS dismissal_count
   FROM notices n
   LEFT JOIN teams t ON t.id = n.team_id
   LEFT JOIN users u ON u.id = n.created_by`;

/** Every notice, drafts included. `q` matches the title. */
adminRoutes.get("/", async (c) => {
  const { page, limit, offset } = readPage(
    c.req.query("page"),
    c.req.query("limit"),
    20,
    100,
  );
  const q = c.req.query("q")?.trim();
  const where = q ? "WHERE LOWER(n.title) LIKE LOWER(?) ESCAPE '\\'" : "";
  const params = q ? [likePattern(q)] : [];

  const [rows, count] = await Promise.all([
    c.env.DB.prepare(
      `${ADMIN_SELECT} ${where}
        ORDER BY n.pinned DESC, n.created_at DESC
        LIMIT ? OFFSET ?`,
    )
      .bind(...params, limit, offset)
      .all<NoticeRow & Record<string, unknown>>(),
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM notices n ${where}`)
      .bind(...params)
      .first<{ n: number }>(),
  ]);

  return c.json({
    notices: rows.results.map(serialize),
    total: count?.n ?? 0,
    page,
    limit,
  });
});

adminRoutes.get("/:id", async (c) => {
  const row = await c.env.DB.prepare(`${ADMIN_SELECT} WHERE n.id = ?`)
    .bind(c.req.param("id"))
    .first<NoticeRow & Record<string, unknown>>();
  if (!row) return c.json({ error: "notice_not_found" }, 404);
  return c.json({ notice: serialize(row) });
});

adminRoutes.post("/", async (c) => {
  const admin = c.get("user");
  const body = await c.req.json<{
    title: string;
    body: string;
    level?: NoticeLevel;
    audience?: NoticeAudience;
    team_id?: string | null;
    is_published?: boolean;
    starts_at?: number | null;
    ends_at?: number | null;
    is_dismissible?: boolean;
    pinned?: boolean;
  }>();

  const err = await validate(c.env.DB, {
    ...body,
    title: body.title ?? "",
    body: body.body ?? "",
    audience: body.audience ?? "users",
  });
  if (err) return c.json(err, 400);

  const id = randomId();
  const now = Math.floor(Date.now() / 1000);
  const audience = body.audience ?? "users";

  await c.env.DB.prepare(
    `INSERT INTO notices
       (id, title, body, level, audience, team_id, is_published, starts_at,
        ends_at, is_dismissible, pinned, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      body.title.trim(),
      body.body,
      body.level ?? "info",
      audience,
      audience === "team" ? (body.team_id ?? null) : null,
      body.is_published ? 1 : 0,
      body.starts_at ?? null,
      body.ends_at ?? null,
      body.is_dismissible === false ? 0 : 1,
      body.pinned ? 1 : 0,
      admin.id,
      now,
      now,
    )
    .run();

  const teamTarget =
    audience === "team" && body.is_published ? (body.team_id ?? null) : null;
  auditNotice(
    c,
    body.is_published ? "admin.notice.publish" : "admin.notice.create",
    { id, title: body.title.trim() },
    {
      audience,
      level: body.level ?? "info",
      team_id: audience === "team" ? (body.team_id ?? null) : null,
      is_published: !!body.is_published,
      starts_at: body.starts_at ?? null,
      ends_at: body.ends_at ?? null,
      is_dismissible: body.is_dismissible !== false,
      pinned: !!body.pinned,
    },
    teamTarget ? [{ scope: "team", scopeId: teamTarget }] : [],
  );

  const created = await c.env.DB.prepare("SELECT * FROM notices WHERE id = ?")
    .bind(id)
    .first<NoticeRow>();
  return c.json({ notice: serialize(created!) }, 201);
});

adminRoutes.patch("/:id", async (c) => {
  const id = c.req.param("id");
  const existing = await c.env.DB.prepare("SELECT * FROM notices WHERE id = ?")
    .bind(id)
    .first<NoticeRow>();
  if (!existing) return c.json({ error: "notice_not_found" }, 404);

  const body = await c.req.json<
    Partial<{
      title: string;
      body: string;
      level: NoticeLevel;
      audience: NoticeAudience;
      team_id: string | null;
      is_published: boolean;
      starts_at: number | null;
      ends_at: number | null;
      is_dismissible: boolean;
      pinned: boolean;
      /** Clear every dismissal so the notice reappears for everyone. */
      reset_dismissals: boolean;
    }>
  >();

  // Validate against the merged result, not the patch: a request that only
  // moves `ends_at` still has to land after the stored `starts_at`.
  const err = await validate(c.env.DB, {
    ...body,
    audience: body.audience ?? (existing.audience as NoticeAudience),
    team_id: body.team_id ?? existing.team_id,
    starts_at:
      body.starts_at !== undefined ? body.starts_at : existing.starts_at,
    ends_at: body.ends_at !== undefined ? body.ends_at : existing.ends_at,
  });
  if (err) return c.json(err, 400);

  const updates: string[] = [];
  const values: unknown[] = [];
  const set = (col: string, v: unknown) => {
    updates.push(`${col} = ?`);
    values.push(v);
  };

  if (body.title !== undefined) set("title", body.title.trim());
  if (body.body !== undefined) set("body", body.body);
  if (body.level !== undefined) set("level", body.level);
  if (body.audience !== undefined) {
    set("audience", body.audience);
    // A notice that stops being team-scoped must not keep pointing at a team;
    // the read query would ignore it, but the admin list would still show one.
    set(
      "team_id",
      body.audience === "team" ? (body.team_id ?? existing.team_id) : null,
    );
  } else if (body.team_id !== undefined && existing.audience === "team") {
    set("team_id", body.team_id);
  }
  if (body.is_published !== undefined)
    set("is_published", body.is_published ? 1 : 0);
  if (body.starts_at !== undefined) set("starts_at", body.starts_at);
  if (body.ends_at !== undefined) set("ends_at", body.ends_at);
  if (body.is_dismissible !== undefined)
    set("is_dismissible", body.is_dismissible ? 1 : 0);
  if (body.pinned !== undefined) set("pinned", body.pinned ? 1 : 0);

  if (!updates.length && !body.reset_dismissals)
    return c.json({ error: "nothing_to_update" }, 400);

  if (updates.length) {
    set("updated_at", Math.floor(Date.now() / 1000));
    await c.env.DB.prepare(
      `UPDATE notices SET ${updates.join(", ")} WHERE id = ?`,
    )
      .bind(...(values as never[]), id)
      .run();
  }

  // Editing a notice does not un-dismiss it — someone who dismissed a typo
  // does not want it back because the typo was fixed. Bringing it back is a
  // separate, deliberate act.
  let resetCount = 0;
  if (body.reset_dismissals) {
    const before = await c.env.DB.prepare(
      "SELECT COUNT(*) AS n FROM notice_dismissals WHERE notice_id = ?",
    )
      .bind(id)
      .first<{ n: number }>();
    resetCount = before?.n ?? 0;
    await c.env.DB.prepare("DELETE FROM notice_dismissals WHERE notice_id = ?")
      .bind(id)
      .run();
  }

  const updated = await c.env.DB.prepare("SELECT * FROM notices WHERE id = ?")
    .bind(id)
    .first<NoticeRow>();
  const noticeKeys = [
    "title",
    "body",
    "level",
    "audience",
    "team_id",
    "is_published",
    "starts_at",
    "ends_at",
    "is_dismissible",
    "pinned",
  ] as const;
  const diff = updated
    ? diffFields(
        existing as unknown as Record<string, unknown>,
        updated as unknown as Record<string, unknown>,
        noticeKeys,
      )
    : {
        fields: [] as string[],
        changes: {} as Record<string, { from: unknown; to: unknown }>,
      };
  if (diff.changes.body) {
    diff.changes.body = {
      from: { bytes: new TextEncoder().encode(existing.body).byteLength },
      to: { bytes: new TextEncoder().encode(updated!.body).byteLength },
    };
  }
  const wasPublished = existing.is_published === 1;
  const nowPublished = updated ? updated.is_published === 1 : wasPublished;
  const noticeAction =
    !wasPublished && nowPublished
      ? "admin.notice.publish"
      : wasPublished && !nowPublished
        ? "admin.notice.unpublish"
        : "admin.notice.update";
  const samePublishedTeam =
    existing.audience === "team" &&
    updated?.audience === "team" &&
    existing.team_id !== null &&
    existing.team_id === updated.team_id &&
    wasPublished &&
    nowPublished;

  // Full diff always goes to platform scope; only mirror the diff directly to
  // a team when the notice stayed on that same team and was/is published.
  // Cross-audience or cross-team moves emit a sanitized team entry so internal
  // admin notice titles or another team's ID never leak.
  auditNotice(
    c,
    noticeAction,
    { id, title: updated?.title ?? existing.title },
    {
      fields: diff.fields,
      changes: diff.changes,
      dismissals_reset: resetCount,
    },
    samePublishedTeam ? [{ scope: "team", scopeId: existing.team_id! }] : [],
  );

  if (!samePublishedTeam) {
    if (existing.audience === "team" && existing.team_id && wasPublished) {
      auditRequestAction(
        c,
        {
          action: "admin.notice.unpublish",
          resourceType: "notice",
          resourceId: id,
          resourceName: existing.title,
          metadata: {
            site_admin: true,
            team_id: existing.team_id,
            dismissals_reset: resetCount,
          },
        },
        [{ scope: "team", scopeId: existing.team_id }],
      );
    }
    if (updated?.audience === "team" && updated.team_id && nowPublished) {
      auditRequestAction(
        c,
        {
          action: "admin.notice.publish",
          resourceType: "notice",
          resourceId: id,
          resourceName: updated.title,
          metadata: {
            site_admin: true,
            team_id: updated.team_id,
            level: updated.level,
            starts_at: updated.starts_at,
            ends_at: updated.ends_at,
            is_dismissible: updated.is_dismissible === 1,
            pinned: updated.pinned === 1,
          },
        },
        [{ scope: "team", scopeId: updated.team_id }],
      );
    }
  }

  return c.json({ notice: serialize(updated!), dismissals_reset: resetCount });
});

adminRoutes.delete("/:id", async (c) => {
  const id = c.req.param("id");
  const existing = await c.env.DB.prepare(
    "SELECT id, title, audience, level, team_id, is_published FROM notices WHERE id = ?",
  )
    .bind(id)
    .first<{
      id: string;
      title: string;
      audience: string;
      level: string;
      team_id: string | null;
      is_published: number;
    }>();
  if (!existing) return c.json({ error: "notice_not_found" }, 404);

  // Dismissals go with it through ON DELETE CASCADE.
  await c.env.DB.prepare("DELETE FROM notices WHERE id = ?").bind(id).run();
  auditNotice(
    c,
    "admin.notice.delete",
    existing,
    {
      audience: existing.audience,
      level: existing.level,
      team_id: existing.team_id,
      was_published: existing.is_published === 1,
    },
    existing.audience === "team" &&
      existing.team_id &&
      existing.is_published === 1
      ? [{ scope: "team", scopeId: existing.team_id }]
      : [],
  );
  return c.json({ ok: true });
});
