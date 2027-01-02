// Transparent Control audit-log API.
//
// One router serves all three scopes, each behind its own authorization:
//   • /api/audit/me/*             — the caller's own user-scope log + webhooks
//   • /api/audit/team/:teamId/*   — team-scope log + webhooks (owner/co-owner)
//   • /api/audit/platform/*       — platform-scope log + webhooks (admin)

import { Hono } from "hono";
import { requireAuth } from "../middleware/auth";
import { randomId } from "../lib/crypto";
import { encryptSecret, decryptSecret } from "../lib/secretCrypto";
import { validateOutboundUrl } from "../lib/safeFetch";
import { getEffectiveMember } from "../lib/teams";
import {
  PLATFORM_AUDIT,
  auditAdmin,
  auditAuthContext,
  auditRequestAction,
  auditRequestMeta,
  dedupeAuditTargets,
  diffFields,
  recordAudit,
  safeJsonParse,
  targetGetsPrivateAuth,
  testAuditWebhook,
} from "../lib/audit";
import type { AuditScope, AuditEventRow, AuditTarget } from "../lib/audit";
import {
  MAX_AUDIT_SQL_ARGS,
  MAX_AUDIT_VALUE_LENGTH,
  auditFilterWhere,
  auditSearchClause,
  exactOrGlobClause,
  isValidAuditPattern,
  multiExactOrGlobClause,
  parseAuditFilters,
  type AuditFilter,
} from "../lib/auditFilters";
import { ipQueryPrefix, redactIp, redactMetadataJson } from "../../shared/ip";
import type { Variables } from "../types";
import type { CodedError } from "../lib/apiError";

type AppEnv = { Bindings: Env; Variables: Variables };

const app = new Hono<AppEnv>();

app.use("*", requireAuth);

const SECRET_MASK = "__prism_secret_unchanged__";
const WEBHOOK_KINDS = new Set(["discord", "telegram", "general"]);
const PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

// ─── Shared event querying ────────────────────────────────────────────────────

interface EventFilters {
  conditions: AuditFilter[];
  q?: string;
  from?: number;
  to?: number;
  action?: string;
  actorId?: string;
  actor?: string;
  resourceType?: string;
  resourceId?: string;
  resource?: string;
  authVia?: string;
  siteAdmin?: boolean;
  page: number;
  limit: number;
  ascending: boolean;
}

function readFilters(c: {
  req: { query: (k: string) => string | undefined };
}): EventFilters | null {
  const conditions = parseAuditFilters(c.req.query("filters"));
  if (!conditions) return null;
  const num = (v: string | undefined) => {
    const n = Number(v);
    return v && Number.isFinite(n) ? n : undefined;
  };
  const q = c.req.query("q")?.trim() || undefined;
  const action = c.req.query("action")?.trim() || undefined;
  const actorId = c.req.query("actor_id") || undefined;
  const actor = c.req.query("actor")?.trim() || undefined;
  const resourceType = c.req.query("resource_type") || undefined;
  const resourceId = c.req.query("resource_id") || undefined;
  const resource = c.req.query("resource")?.trim() || undefined;
  const authVia = c.req.query("auth_via")?.trim() || undefined;
  if (q && q.length > MAX_AUDIT_VALUE_LENGTH) return null;
  if (actorId && actorId.length > MAX_AUDIT_VALUE_LENGTH) return null;
  if (resourceType && resourceType.length > MAX_AUDIT_VALUE_LENGTH) return null;
  if (resourceId && resourceId.length > MAX_AUDIT_VALUE_LENGTH) return null;
  if (action && !isValidAuditPattern(action)) return null;
  if (actor && !isValidAuditPattern(actor)) return null;
  if (resource && !isValidAuditPattern(resource)) return null;
  if (authVia && authVia.length > 64) return null;
  const siteAdminRaw = c.req.query("site_admin");
  const siteAdmin =
    siteAdminRaw === "1" || siteAdminRaw === "true" ? true : undefined;
  return {
    conditions,
    q,
    from: num(c.req.query("from")),
    to: num(c.req.query("to")),
    action,
    actorId,
    actor,
    resourceType,
    resourceId,
    resource,
    authVia,
    siteAdmin,
    page: Math.min(
      100_000,
      Math.max(1, Math.floor(num(c.req.query("page")) ?? 1)),
    ),
    limit: Math.min(
      MAX_PAGE_SIZE,
      Math.max(1, Math.floor(num(c.req.query("limit")) ?? PAGE_SIZE)),
    ),
    ascending: c.req.query("sort") === "asc",
  };
}

/** The WHERE clause selecting one scope's events that match the filters. */
function eventWhere(
  scope: AuditScope,
  scopeId: string | null,
  f: EventFilters,
): { clause: string; args: unknown[] } {
  const where: string[] = ["scope = ?"];
  const args: unknown[] = [scope];
  if (scopeId === null) where.push("scope_id IS NULL");
  else {
    where.push("scope_id = ?");
    args.push(scopeId);
  }
  const exactFilters: Array<[string, unknown]> = [
    ["created_at >= ?", f.from],
    ["created_at <= ?", f.to],
    ["actor_id = ?", f.actorId],
    ["resource_type = ?", f.resourceType],
    ["resource_id = ?", f.resourceId],
  ];
  for (const [cond, value] of exactFilters) {
    if (value === undefined) continue;
    where.push(cond);
    args.push(value);
  }
  if (f.action) {
    const sub = exactOrGlobClause("action", f.action);
    where.push(sub.clause);
    args.push(...sub.args);
  }
  if (f.actor) {
    const sub = multiExactOrGlobClause(["actor_id", "actor_name"], f.actor);
    where.push(sub.clause);
    args.push(...sub.args);
  }
  if (f.resource) {
    const sub = multiExactOrGlobClause(
      ["resource_id", "resource_name"],
      f.resource,
    );
    where.push(sub.clause);
    args.push(...sub.args);
  }
  if (f.authVia) {
    where.push(
      "CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.auth_via') END = ?",
    );
    args.push(f.authVia);
  }
  if (f.siteAdmin) {
    where.push(
      "CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.site_admin') END = 1",
    );
  }
  if (f.q) {
    const sub = auditSearchClause(f.q);
    where.push(sub.clause);
    args.push(...sub.args);
  }
  const extra = auditFilterWhere(f.conditions);
  where.push(...extra.clauses);
  args.push(...extra.args);
  return { clause: where.join(" AND "), args };
}

function redactAuditRow(row: AuditEventRow): AuditEventRow {
  return {
    ...row,
    ip: redactIp(row.ip),
    metadata: redactMetadataJson(row.metadata),
  };
}

async function queryEvents(
  env: Env,
  scope: AuditScope,
  scopeId: string | null,
  f: EventFilters,
): Promise<{ events: AuditEventRow[]; total: number }> {
  const { clause, args } = eventWhere(scope, scopeId, f);
  const offset = (f.page - 1) * f.limit;
  const direction = f.ascending ? "ASC" : "DESC";

  const [{ results }, countRow] = await Promise.all([
    env.DB.prepare(
      `SELECT * FROM audit_events WHERE ${clause} ORDER BY created_at ${direction}, id ${direction} LIMIT ? OFFSET ?`,
    )
      .bind(...args, f.limit, offset)
      .all<AuditEventRow>(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM audit_events WHERE ${clause}`)
      .bind(...args)
      .first<{ n: number }>(),
  ]);

  return { events: results.map(redactAuditRow), total: countRow?.n ?? 0 };
}

/** Hard cap on an export. Large enough to be a real record, small enough that
 *  the response is built in memory without gambling on the worker's limits —
 *  a truncated export that arrives beats a complete one that 500s. */
const EXPORT_LIMIT = 10_000;

/** The same query as {@link queryEvents}, unpaginated up to the cap.
 *
 *  Deliberately a separate function rather than a `page: 0` special case:
 *  paging and exporting want different limits and different failure modes,
 *  and folding them together is how one of them quietly acquires the other's. */
async function exportEvents(
  env: Env,
  scope: AuditScope,
  scopeId: string | null,
  f: EventFilters,
): Promise<AuditEventRow[]> {
  const { clause, args } = eventWhere(scope, scopeId, f);
  const direction = f.ascending ? "ASC" : "DESC";

  const { results } = await env.DB.prepare(
    `SELECT * FROM audit_events WHERE ${clause}
      ORDER BY created_at ${direction}, id ${direction} LIMIT ?`,
  )
    .bind(...args, EXPORT_LIMIT)
    .all<AuditEventRow>();
  return results.map(redactAuditRow);
}

/** RFC 4180 quoting: wrap every field, double any embedded quote. Metadata is
 *  a JSON blob and will contain both commas and quotes, so nothing here is
 *  safe to emit bare. */
function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '""';
  const s = typeof value === "string" ? value : String(value);
  const safe = /^[\t\r ]*[=+\-@]|^[\t\r]/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
}

const CSV_COLUMNS: Array<keyof AuditEventRow> = [
  "created_at",
  "action",
  "actor_id",
  "actor_name",
  "resource_type",
  "resource_id",
  "resource_name",
  "ip",
  "user_agent",
  "ip_geo",
  "metadata",
];

function auditCsv(events: AuditEventRow[]): string {
  const header = ["timestamp", ...CSV_COLUMNS.slice(1)].join(",");
  const rows = events.map((e) =>
    CSV_COLUMNS.map((col) =>
      // created_at is a unix second; an ISO string is what a spreadsheet and
      // a human both read correctly, and the raw value is in the JSON export.
      col === "created_at"
        ? csvCell(new Date(e.created_at * 1000).toISOString())
        : csvCell(e[col]),
    ).join(","),
  );
  return [header, ...rows].join("\n");
}

/** Distinct action types present in a scope — powers the type filter dropdown. */
async function distinctActions(
  env: Env,
  scope: AuditScope,
  scopeId: string | null,
): Promise<string[]> {
  const { results } = await env.DB.prepare(
    scopeId === null
      ? "SELECT DISTINCT action FROM audit_events WHERE scope = ? AND scope_id IS NULL ORDER BY action"
      : "SELECT DISTINCT action FROM audit_events WHERE scope = ? AND scope_id = ? ORDER BY action",
  )
    .bind(...(scopeId === null ? [scope] : [scope, scopeId]))
    .all<{ action: string }>();
  return results.map((r) => r.action);
}

// ─── Shared webhook CRUD ──────────────────────────────────────────────────────

interface AuditWebhookRow {
  id: string;
  scope: string;
  scope_id: string | null;
  name: string;
  kind: string;
  config: string;
  events: string;
  is_active: number;
  created_at: number;
  updated_at: number;
  last_delivery_at: number | null;
  last_delivery_success: number | null;
  last_delivery_status: number | null;
  last_delivery_body: string | null;
}

/** Mask secret fields before returning a webhook config to its owner. */
function maskConfig(
  kind: string,
  config: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...config };
  if (kind === "discord" && out.webhook_url) out.webhook_url = SECRET_MASK;
  if (kind === "telegram" && out.bot_token) out.bot_token = SECRET_MASK;
  return out;
}

/** Merge an incoming config with the stored one, restoring masked secrets. */
function mergeConfig(
  kind: string,
  incoming: Record<string, unknown>,
  prior: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...incoming };
  if (kind === "discord" && out.webhook_url === SECRET_MASK)
    out.webhook_url = prior.webhook_url;
  if (kind === "telegram" && out.bot_token === SECRET_MASK)
    out.bot_token = prior.bot_token;
  return out;
}

/** Validate a webhook config for a kind. Returns an error string or null. */
function normalizeConfig(
  kind: string,
  config: Record<string, unknown>,
): Record<string, unknown> {
  if (kind === "discord") {
    return typeof config.webhook_url === "string"
      ? { ...config, webhook_url: config.webhook_url.trim() }
      : config;
  }
  if (kind === "telegram") {
    return {
      ...config,
      ...(typeof config.bot_token === "string"
        ? { bot_token: config.bot_token.trim() }
        : {}),
      ...(typeof config.chat_id === "string"
        ? { chat_id: config.chat_id.trim() }
        : {}),
      ...(typeof config.thread_id === "string"
        ? { thread_id: config.thread_id.trim() }
        : {}),
    };
  }
  if (kind === "general") {
    return {
      ...config,
      ...(typeof config.url === "string" ? { url: config.url.trim() } : {}),
      ...(typeof config.method === "string"
        ? { method: config.method.trim().toUpperCase() }
        : {}),
    };
  }
  return config;
}

function validateConfig(
  kind: string,
  config: Record<string, unknown>,
): CodedError | null {
  if (kind === "discord") {
    const url = String(config.webhook_url ?? "");
    if (!url)
      return { error: "field_required", params: { field: "webhook_url" } };
    if (validateOutboundUrl(url) !== null)
      return { error: "public_url_required", params: { field: "webhook_url" } };
    return null;
  }
  if (kind === "telegram") {
    const token = String(config.bot_token ?? "").trim();
    if (!token)
      return { error: "field_required", params: { field: "bot_token" } };
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(token))
      return { error: "field_invalid", params: { field: "bot_token" } };
    const chatId = String(config.chat_id ?? "").trim();
    if (!chatId)
      return { error: "field_required", params: { field: "chat_id" } };
    return null;
  }
  if (kind === "general") {
    const url = String(config.url ?? "");
    // The URL may contain {placeholders}; validate only when it has none.
    if (!url) return { error: "field_required", params: { field: "url" } };
    if (!/\{[a-z_]+\}/.test(url) && validateOutboundUrl(url) !== null)
      return { error: "public_url_required", params: { field: "url" } };
    const method = String(config.method ?? "POST").toUpperCase();
    if (!["GET", "POST"].includes(method))
      return {
        error: "field_one_of",
        params: { field: "method", values: "GET, POST" },
      };
    if (
      config.headers !== undefined &&
      (config.headers === null ||
        typeof config.headers !== "object" ||
        Array.isArray(config.headers))
    ) {
      return { error: "field_invalid", params: { field: "headers" } };
    }
    return null;
  }
  return { error: "field_invalid", params: { field: "kind" } };
}

async function decryptConfig(
  env: Env,
  row: AuditWebhookRow,
): Promise<Record<string, unknown>> {
  try {
    const raw = (await decryptSecret(env, row.config)) ?? row.config;
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function publicWebhook(row: AuditWebhookRow, config: Record<string, unknown>) {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    config: maskConfig(row.kind, config),
    events: safeJsonParse<string[]>(row.events, ["*"]),
    is_active: row.is_active === 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_delivery:
      row.last_delivery_at != null
        ? {
            at: row.last_delivery_at,
            success: row.last_delivery_success === 1,
            status: row.last_delivery_status,
            body: row.last_delivery_body ?? "",
          }
        : null,
  };
}

async function listWebhooks(
  env: Env,
  scope: AuditScope,
  scopeId: string | null,
) {
  const { results } = await env.DB.prepare(
    scopeId === null
      ? "SELECT * FROM audit_webhooks WHERE scope = ? AND scope_id IS NULL ORDER BY created_at DESC"
      : "SELECT * FROM audit_webhooks WHERE scope = ? AND scope_id = ? ORDER BY created_at DESC",
  )
    .bind(...(scopeId === null ? [scope] : [scope, scopeId]))
    .all<AuditWebhookRow>();
  return Promise.all(
    results.map(async (r) => publicWebhook(r, await decryptConfig(env, r))),
  );
}

interface WebhookBody {
  name?: string;
  kind?: string;
  config?: Record<string, unknown>;
  events?: string[];
  is_active?: boolean;
}

const WEBHOOK_EVENT_PATTERN = /^[a-z0-9_.*?]+$/i;
const MAX_WEBHOOK_EVENTS = 100;
const MAX_WEBHOOK_EVENT_LEN = 128;

function validateWebhookEvents(
  raw: unknown,
): { ok: true; events: string[] } | { ok: false; error: CodedError } {
  if (!Array.isArray(raw))
    return {
      ok: false,
      error: { error: "field_invalid", params: { field: "events" } },
    };
  if (raw.length === 0) return { ok: true, events: ["*"] };
  if (raw.length > MAX_WEBHOOK_EVENTS)
    return {
      ok: false,
      error: { error: "field_invalid", params: { field: "events" } },
    };
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string")
      return {
        ok: false,
        error: { error: "field_invalid", params: { field: "events" } },
      };
    const trimmed = item.trim();
    if (
      !trimmed ||
      trimmed.length > MAX_WEBHOOK_EVENT_LEN ||
      !WEBHOOK_EVENT_PATTERN.test(trimmed)
    )
      return {
        ok: false,
        error: { error: "field_invalid", params: { field: "events" } },
      };
    out.push(trimmed);
  }
  return { ok: true, events: out };
}

/**
 * Record a webhook lifecycle event (create / update / delete) in the same
 * scope as the webhook itself. The delivery is awaited so the affected hook
 * receives its own event: for create / update this doubles as a live test,
 * and for delete it must run before the row is removed. The caller controls
 * ordering by invoking this after an insert/update but *before* a delete.
 */
async function recordWebhookLifecycle(
  c: import("hono").Context<AppEnv>,
  scope: AuditScope,
  scopeId: string | null,
  elevated: boolean,
  action: string,
  wh: {
    id: string;
    name: string;
    kind: string;
    events?: string[];
    is_active?: boolean;
    extraMetadata?: Record<string, unknown>;
  },
  opts: { awaitDelivery?: boolean; skipWebhooks?: boolean } = {
    awaitDelivery: true,
  },
): Promise<void> {
  const actor = c.get("user");
  const meta = auditRequestMeta(c);
  const targets: AuditTarget[] = dedupeAuditTargets([
    { scope, scopeId },
    ...(elevated && scope !== "platform" ? [PLATFORM_AUDIT] : []),
  ]);
  const sharedMeta = {
    name: wh.name,
    kind: wh.kind,
    ...(wh.events ? { events: wh.events } : {}),
    ...(wh.is_active !== undefined ? { is_active: wh.is_active } : {}),
    ...(wh.extraMetadata ?? {}),
    ...(elevated || scope === "platform" ? { site_admin: true } : {}),
  };
  const privateAuthCtx = auditAuthContext(c, { includePrivate: true });
  const publicAuthCtx = auditAuthContext(c, { includePrivate: false });
  const base = {
    action,
    actorId: actor.id,
    actorName: actor.username,
    resourceType: "webhook",
    resourceId: wh.id,
    resourceName: wh.name,
    ip: meta.ip,
    userAgent: meta.userAgent,
    geo: meta.geo,
  };
  await recordAudit(
    c.env,
    c.executionCtx,
    targets.map((t) => ({
      ...t,
      ...base,
      metadata: {
        ...(targetGetsPrivateAuth(t, actor.id)
          ? privateAuthCtx
          : publicAuthCtx),
        ...sharedMeta,
      },
    })),
    opts,
  );
}

async function createWebhook(
  c: import("hono").Context<AppEnv>,
  scope: AuditScope,
  scopeId: string | null,
  elevated: boolean,
  createdBy: string,
  body: WebhookBody,
): Promise<Partial<CodedError> & { status?: number; webhook?: unknown }> {
  const env = c.env;
  const kind = String(body.kind ?? "");
  if (!WEBHOOK_KINDS.has(kind))
    return { error: "field_invalid", params: { field: "kind" }, status: 400 };
  if (typeof body.name !== "string" || !body.name.trim())
    return { error: "field_required", params: { field: "name" }, status: 400 };
  if (
    body.config !== undefined &&
    (body.config === null ||
      typeof body.config !== "object" ||
      Array.isArray(body.config))
  ) {
    return { error: "invalid_request", status: 400 };
  }
  const config = normalizeConfig(kind, body.config ?? {});
  const err = validateConfig(kind, config);
  if (err) return { ...err, status: 400 };

  let events = ["*"];
  if (body.events !== undefined) {
    const ev = validateWebhookEvents(body.events);
    if (!ev.ok) return { ...ev.error, status: 400 };
    events = ev.events;
  }

  const now = Math.floor(Date.now() / 1000);
  const id = randomId();
  const isActive = body.is_active !== false;
  const encrypted = await encryptSecret(env, JSON.stringify(config));

  await env.DB.prepare(
    `INSERT INTO audit_webhooks (id, scope, scope_id, name, kind, config, events, is_active, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      scope,
      scopeId,
      body.name.trim(),
      kind,
      encrypted,
      JSON.stringify(events),
      isActive ? 1 : 0,
      createdBy,
      now,
      now,
    )
    .run();

  // Record after the row exists so the new hook receives its own event.
  await recordWebhookLifecycle(c, scope, scopeId, elevated, "webhook.create", {
    id,
    name: body.name.trim(),
    kind,
    events,
    is_active: isActive,
  });

  const row = await env.DB.prepare("SELECT * FROM audit_webhooks WHERE id = ?")
    .bind(id)
    .first<AuditWebhookRow>();
  if (!row) return { error: "not_found", status: 404 };
  return { webhook: publicWebhook(row, await decryptConfig(env, row)) };
}

async function updateWebhook(
  c: import("hono").Context<AppEnv>,
  scope: AuditScope,
  scopeId: string | null,
  elevated: boolean,
  id: string,
  body: WebhookBody,
): Promise<Partial<CodedError> & { status?: number; webhook?: unknown }> {
  const env = c.env;
  const row = await env.DB.prepare(
    scopeId === null
      ? "SELECT * FROM audit_webhooks WHERE id = ? AND scope = ? AND scope_id IS NULL"
      : "SELECT * FROM audit_webhooks WHERE id = ? AND scope = ? AND scope_id = ?",
  )
    .bind(...(scopeId === null ? [id, scope] : [id, scope, scopeId]))
    .first<AuditWebhookRow>();
  if (!row) return { error: "not_found", status: 404 };

  if (
    body.config !== undefined &&
    (body.config === null ||
      typeof body.config !== "object" ||
      Array.isArray(body.config))
  ) {
    return { error: "invalid_request", status: 400 };
  }
  const kind = row.kind;
  const priorConfig = await decryptConfig(env, row);
  const config = normalizeConfig(
    kind,
    body.config ? mergeConfig(kind, body.config, priorConfig) : priorConfig,
  );
  const err = validateConfig(kind, config);
  if (err) return { ...err, status: 400 };

  let events = row.events;
  if (body.events !== undefined) {
    const ev = validateWebhookEvents(body.events);
    if (!ev.ok) return { ...ev.error, status: 400 };
    events = JSON.stringify(ev.events);
  }

  const now = Math.floor(Date.now() / 1000);
  const encrypted = await encryptSecret(env, JSON.stringify(config));
  if (
    body.name !== undefined &&
    (typeof body.name !== "string" || !body.name.trim())
  )
    return { error: "field_required", params: { field: "name" }, status: 400 };
  const name = body.name !== undefined ? body.name.trim() : row.name;

  await env.DB.prepare(
    "UPDATE audit_webhooks SET name = ?, config = ?, events = ?, is_active = ?, updated_at = ? WHERE id = ?",
  )
    .bind(
      name,
      encrypted,
      events,
      body.is_active === undefined ? row.is_active : body.is_active ? 1 : 0,
      now,
      id,
    )
    .run();

  // Record after the update so the edited hook is tested with its new config.
  const parseEv = (raw: string) => {
    try {
      return JSON.parse(raw) as string[];
    } catch {
      return ["*"];
    }
  };
  const priorEvents = parseEv(row.events);
  const parsedEvents = parseEv(events);
  const nextActive =
    body.is_active === undefined ? row.is_active === 1 : !!body.is_active;
  const configChanged = JSON.stringify(config) !== JSON.stringify(priorConfig);
  const diff = diffFields(
    {
      name: row.name,
      events: priorEvents,
      is_active: row.is_active === 1,
    },
    {
      name,
      events: parsedEvents,
      is_active: nextActive,
    },
    ["name", "events", "is_active"],
  );
  const changedFields = configChanged
    ? [...diff.fields, "config"]
    : diff.fields;
  await recordWebhookLifecycle(c, scope, scopeId, elevated, "webhook.update", {
    id,
    name,
    kind,
    events: parsedEvents,
    is_active: nextActive,
    extraMetadata: {
      changed_fields: changedFields,
      changes: diff.changes,
      config_changed: configChanged,
    },
  });

  const updated = await env.DB.prepare(
    "SELECT * FROM audit_webhooks WHERE id = ?",
  )
    .bind(id)
    .first<AuditWebhookRow>();
  if (!updated) return { error: "not_found", status: 404 };
  return {
    webhook: publicWebhook(updated, await decryptConfig(env, updated)),
  };
}

async function deleteWebhook(
  c: import("hono").Context<AppEnv>,
  scope: AuditScope,
  scopeId: string | null,
  elevated: boolean,
  id: string,
): Promise<boolean> {
  const env = c.env;
  const row = await env.DB.prepare(
    scopeId === null
      ? "SELECT id, name, kind, events, is_active FROM audit_webhooks WHERE id = ? AND scope = ? AND scope_id IS NULL"
      : "SELECT id, name, kind, events, is_active FROM audit_webhooks WHERE id = ? AND scope = ? AND scope_id = ?",
  )
    .bind(...(scopeId === null ? [id, scope] : [id, scope, scopeId]))
    .first<{
      id: string;
      name: string;
      kind: string;
      events: string;
      is_active: number;
    }>();
  if (!row) return false;

  let parsedEvents: string[];
  try {
    parsedEvents = JSON.parse(row.events) as string[];
  } catch {
    parsedEvents = [];
  }
  // Record (and deliver) *before* removing the row so the hook still exists
  // to receive its own farewell event.
  await recordWebhookLifecycle(c, scope, scopeId, elevated, "webhook.delete", {
    id: row.id,
    name: row.name,
    kind: row.kind,
    events: parsedEvents,
    is_active: row.is_active === 1,
  });

  const res = await env.DB.prepare(
    scopeId === null
      ? "DELETE FROM audit_webhooks WHERE id = ? AND scope = ? AND scope_id IS NULL"
      : "DELETE FROM audit_webhooks WHERE id = ? AND scope = ? AND scope_id = ?",
  )
    .bind(...(scopeId === null ? [id, scope] : [id, scope, scopeId]))
    .run();
  return (res.meta.changes ?? 0) > 0;
}

async function runTestWebhook(
  c: import("hono").Context<AppEnv>,
  scope: AuditScope,
  scopeId: string | null,
  elevated: boolean,
  id: string,
) {
  const env = c.env;
  const row = await env.DB.prepare(
    scopeId === null
      ? "SELECT * FROM audit_webhooks WHERE id = ? AND scope = ? AND scope_id IS NULL"
      : "SELECT * FROM audit_webhooks WHERE id = ? AND scope = ? AND scope_id = ?",
  )
    .bind(...(scopeId === null ? [id, scope] : [id, scope, scopeId]))
    .first<AuditWebhookRow>();
  if (!row) return null;

  const actor = c.get("user");
  const meta = auditRequestMeta(c);
  const delivery = await testAuditWebhook(
    env,
    {
      id: row.id,
      kind: row.kind as "discord" | "telegram" | "general",
      config: row.config,
    },
    {
      scope,
      scopeId,
      action: "webhook.test",
      actorId: actor.id,
      actorName: actor.username,
      resourceType: "webhook",
      resourceId: row.id,
      resourceName: row.name,
      ip: meta.ip,
      userAgent: meta.userAgent,
      geo: meta.geo,
      metadata: {
        ...auditAuthContext(c, {
          includePrivate: targetGetsPrivateAuth({ scope, scopeId }, actor.id),
        }),
        name: row.name,
        kind: row.kind,
        is_active: row.is_active === 1,
        ...(elevated || scope === "platform" ? { site_admin: true } : {}),
      },
    },
  );

  // Record in audit_events without re-delivering to webhooks (this test call
  // already delivered directly to the target hook).
  await recordWebhookLifecycle(
    c,
    scope,
    scopeId,
    elevated,
    "webhook.test",
    {
      id: row.id,
      name: row.name,
      kind: row.kind,
      is_active: row.is_active === 1,
      extraMetadata: {
        delivery_success: delivery.success,
        delivery_status: delivery.status,
      },
    },
    { skipWebhooks: true },
  );

  const updated = await env.DB.prepare(
    "SELECT * FROM audit_webhooks WHERE id = ?",
  )
    .bind(id)
    .first<AuditWebhookRow>();
  return {
    webhook: publicWebhook(
      updated ?? row,
      await decryptConfig(env, updated ?? row),
    ),
    delivery,
  };
}

// ─── Route registration ───────────────────────────────────────────────────────

function registerScope(
  base: string,
  resolveScope: (
    c: import("hono").Context<AppEnv>,
  ) => Promise<
    | { ok: true; scope: AuditScope; scopeId: string | null; elevated: boolean }
    | { ok: false }
  >,
) {
  app.get(`${base}/events`, async (c) => {
    const r = await resolveScope(c);
    if (!r.ok) return c.json({ error: "forbidden" }, 403);
    const filters = readFilters(c);
    if (!filters) return c.json({ error: "invalid_request" }, 400);
    if (
      eventWhere(r.scope, r.scopeId, filters).args.length > MAX_AUDIT_SQL_ARGS
    )
      return c.json({ error: "invalid_request" }, 400);
    const { events, total } = await queryEvents(
      c.env,
      r.scope,
      r.scopeId,
      filters,
    );
    const actions = await distinctActions(c.env, r.scope, r.scopeId);
    return c.json({
      events,
      total,
      page: filters.page,
      page_size: filters.limit,
      actions,
    });
  });

  // Export, on every scope rather than just the platform one. A team asked to
  // account for something needs its own log in a form it can hand over, and a
  // user asking what an instance holds about them is the same request. The
  // filters are the ones the table already uses, so what you export is what
  // you were looking at.
  app.get(`${base}/export`, async (c) => {
    const r = await resolveScope(c);
    if (!r.ok) return c.json({ error: "forbidden" }, 403);
    const filters = readFilters(c);
    if (!filters) return c.json({ error: "invalid_request" }, 400);
    if (
      eventWhere(r.scope, r.scopeId, filters).args.length > MAX_AUDIT_SQL_ARGS
    )
      return c.json({ error: "invalid_request" }, 400);
    const format = c.req.query("format") === "csv" ? "csv" : "json";
    const events = await exportEvents(c.env, r.scope, r.scopeId, filters);

    const targets: AuditTarget[] = dedupeAuditTargets([
      { scope: r.scope, scopeId: r.scopeId },
      ...(r.elevated && r.scope !== "platform" ? [PLATFORM_AUDIT] : []),
    ]);
    const activeFilters: Record<string, unknown> = {};
    if (filters.from !== undefined) activeFilters.from = filters.from;
    if (filters.to !== undefined) activeFilters.to = filters.to;
    if (filters.action) activeFilters.action = filters.action;
    if (filters.actorId) activeFilters.actor_id = filters.actorId;
    if (filters.actor) activeFilters.actor = filters.actor;
    if (filters.resourceType)
      activeFilters.resource_type = filters.resourceType;
    if (filters.resourceId) activeFilters.resource_id = filters.resourceId;
    if (filters.resource) activeFilters.resource = filters.resource;
    if (filters.authVia) activeFilters.auth_via = filters.authVia;
    if (filters.siteAdmin) activeFilters.site_admin = true;
    if (filters.q) {
      const qPrefix = ipQueryPrefix(filters.q);
      activeFilters.q =
        qPrefix && qPrefix !== filters.q.trim() ? `${qPrefix}*` : filters.q;
    }
    if (filters.conditions.length > 0)
      activeFilters.filters_count = filters.conditions.length;
    if (filters.ascending) activeFilters.sort = "asc";
    auditRequestAction(
      c,
      {
        action: "audit.export",
        resourceType: "audit_log",
        resourceId: r.scopeId ?? "platform",
        resourceName: r.scopeId ? `${r.scope}:${r.scopeId}` : "platform",
        metadata: {
          format,
          count: events.length,
          truncated: events.length >= EXPORT_LIMIT,
          filters: activeFilters,
          ...(r.elevated ? { site_admin: true } : {}),
        },
      },
      targets,
    );

    const stamp = new Date().toISOString().slice(0, 10);
    const safeScopeId = r.scopeId
      ? r.scopeId.replace(/[^A-Za-z0-9._-]/g, "_")
      : "";
    const name = `audit-${r.scope}${safeScopeId ? `-${safeScopeId}` : ""}-${stamp}`;

    if (format === "csv") {
      return new Response(auditCsv(events), {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="${name}.csv"`,
        },
      });
    }
    return new Response(JSON.stringify(events, null, 2), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${name}.json"`,
      },
    });
  });

  app.get(`${base}/webhooks`, async (c) => {
    const r = await resolveScope(c);
    if (!r.ok) return c.json({ error: "forbidden" }, 403);
    return c.json({ webhooks: await listWebhooks(c.env, r.scope, r.scopeId) });
  });

  app.post(`${base}/webhooks`, async (c) => {
    const r = await resolveScope(c);
    if (!r.ok) return c.json({ error: "forbidden" }, 403);
    const body = await c.req.json<WebhookBody>().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body))
      return c.json({ error: "invalid_request" }, 400);
    const res = await createWebhook(
      c,
      r.scope,
      r.scopeId,
      r.elevated,
      c.get("user").id,
      body,
    );
    if (res.error)
      return c.json(
        { error: res.error, params: res.params },
        (res.status ?? 400) as 400,
      );
    return c.json({ webhook: res.webhook }, 201);
  });

  app.patch(`${base}/webhooks/:id`, async (c) => {
    const r = await resolveScope(c);
    if (!r.ok) return c.json({ error: "forbidden" }, 403);
    const body = await c.req.json<WebhookBody>().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body))
      return c.json({ error: "invalid_request" }, 400);
    const res = await updateWebhook(
      c,
      r.scope,
      r.scopeId,
      r.elevated,
      c.req.param("id"),
      body,
    );
    if (res.error)
      return c.json(
        { error: res.error, params: res.params },
        (res.status ?? 400) as 400,
      );
    return c.json({ webhook: res.webhook });
  });

  app.delete(`${base}/webhooks/:id`, async (c) => {
    const r = await resolveScope(c);
    if (!r.ok) return c.json({ error: "forbidden" }, 403);
    const ok = await deleteWebhook(
      c,
      r.scope,
      r.scopeId,
      r.elevated,
      c.req.param("id"),
    );
    if (!ok) return c.json({ error: "not_found" }, 404);
    return c.json({ ok: true });
  });

  app.post(`${base}/webhooks/:id/test`, async (c) => {
    const r = await resolveScope(c);
    if (!r.ok) return c.json({ error: "forbidden" }, 403);
    const res = await runTestWebhook(
      c,
      r.scope,
      r.scopeId,
      r.elevated,
      c.req.param("id"),
    );
    if (!res) return c.json({ error: "not_found" }, 404);
    return c.json(res);
  });
}

// user scope — always self
registerScope("/me", async (c) => {
  const user = c.get("user");
  return { ok: true, scope: "user", scopeId: user.id, elevated: false };
});

// user scope by id — the account holder, or a site admin.
//
// The team and platform scopes both let an admin in; the user scope did not,
// which left the one log an operator most often needs (what happened to this
// account?) reachable only by reading the table directly. Everything an admin
// does to an account is written into this same log, so the account holder
// still sees it from their own side.
registerScope("/user/:userId", async (c) => {
  const user = c.get("user");
  const userId = c.req.param("userId");
  if (!userId) return { ok: false };
  if (userId === user.id)
    return { ok: true, scope: "user", scopeId: userId, elevated: false };
  if (user.role === "admin")
    return { ok: true, scope: "user", scopeId: userId, elevated: true };
  return { ok: false };
});

// team scope — owner / co-owner (or platform admin)
registerScope("/team/:teamId", async (c) => {
  const user = c.get("user");
  const teamId = c.req.param("teamId");
  if (!teamId) return { ok: false };
  const member = await getEffectiveMember(c.env.DB, teamId, user.id);
  if (member && (member.role === "owner" || member.role === "co-owner"))
    return { ok: true, scope: "team", scopeId: teamId, elevated: false };
  if (user.role === "admin")
    return { ok: true, scope: "team", scopeId: teamId, elevated: true };
  return { ok: false };
});

// platform scope — admins only
registerScope("/platform", async (c) => {
  const user = c.get("user");
  if (user.role !== "admin") return { ok: false };
  return { ok: true, scope: "platform", scopeId: null, elevated: true };
});

// ─── Admin: migrate legacy webhooks into the new audit-webhook system ──────────

app.get("/platform/legacy-webhooks-status", async (c) => {
  const user = c.get("user");
  if (user.role !== "admin") return c.json({ error: "forbidden" }, 403);

  const { results } = await c.env.DB.prepare(
    `SELECT w.id, w.name, w.user_id,
            (SELECT 1 FROM audit_webhooks aw WHERE aw.created_by = ? AND aw.name = w.name || ' (migrated)' LIMIT 1) AS migrated
     FROM webhooks w`,
  )
    .bind(user.id)
    .all<{
      id: string;
      name: string;
      user_id: string | null;
      migrated: number | null;
    }>();

  const total = results.length;
  const unmigrated = results.filter((r) => !r.migrated).length;

  return c.json({ total, unmigrated });
});

app.post("/platform/migrate-legacy-webhooks", async (c) => {
  const user = c.get("user");
  if (user.role !== "admin") return c.json({ error: "forbidden" }, 403);

  const { results } = await c.env.DB.prepare(
    "SELECT id, name, url, secret, events, user_id FROM webhooks",
  ).all<{
    id: string;
    name: string;
    url: string;
    secret: string;
    events: string;
    user_id: string | null;
  }>();

  let migrated = 0;
  const now = Math.floor(Date.now() / 1000);
  for (const wh of results) {
    // Skip anything already migrated (same name marker) to keep this idempotent.
    const existing = await c.env.DB.prepare(
      "SELECT id FROM audit_webhooks WHERE created_by = ? AND name = ? LIMIT 1",
    )
      .bind(user.id, `${wh.name} (migrated)`)
      .first();
    if (existing) continue;

    const scope: AuditScope = wh.user_id ? "user" : "platform";
    const scopeId = wh.user_id ?? null;
    const config = {
      url: wh.url,
      method: "POST",
      headers: {},
      body: "{summary}",
    };
    const encrypted = await encryptSecret(c.env, JSON.stringify(config));
    let events = '["*"]';
    try {
      const parsed = JSON.parse(wh.events) as string[];
      if (Array.isArray(parsed) && parsed.length)
        events = JSON.stringify(parsed);
    } catch {
      /* keep default */
    }
    await c.env.DB.prepare(
      `INSERT INTO audit_webhooks (id, scope, scope_id, name, kind, config, events, is_active, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'general', ?, ?, 1, ?, ?, ?)`,
    )
      .bind(
        randomId(),
        scope,
        scopeId,
        `${wh.name} (migrated)`,
        encrypted,
        events,
        user.id,
        now,
        now,
      )
      .run();
    migrated++;
  }

  auditAdmin(c, "admin.audit.migrate_legacy_webhooks", "audit_webhooks", null, {
    migrated,
    total: results.length,
  });

  return c.json({ migrated, total: results.length });
});

export default app;
