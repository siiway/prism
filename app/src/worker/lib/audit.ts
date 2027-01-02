// Transparent Control audit logs.
//
// A single append-only table (audit_events) backs three scopes:
//   • user     — a user's own security-relevant actions + authorizations of
//                the apps they own.
//   • team     — every edit / membership change under a team + authorizations
//                of apps the team owns.
//   • platform — every platform-admin action.
//
// Each recorded event can fan out to scoped "audit webhooks" (Discord /
// Telegram / General) so owners get real-time pushes. Delivery is always
// best-effort and must be wrapped in ctx.waitUntil at the call site.

import { randomId, sha256Hex } from "./crypto";
import { decryptSecret } from "./secretCrypto";
import { safeFetch, validateOutboundUrl } from "./safeFetch";
import { geoJson } from "./geo";
import { getConfigValue } from "./config";
import type { Context } from "hono";
import { getIp } from "./clientIp";
import {
  redactIp,
  redactMetadataIps,
  redactMetadataJson,
} from "../../shared/ip";
import type { Variables, WaitUntilCtx } from "../types";

export type AuditScope = "user" | "team" | "platform";

export interface AuditInput {
  scope: AuditScope;
  scopeId: string | null;
  action: string;
  actorId?: string | null;
  actorName?: string | null;
  resourceType?: string | null;
  resourceId?: string | null;
  resourceName?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  /** JSON snapshot of the request's Cloudflare geolocation (src/worker/lib/geo.ts
   *  geoJson). Populated automatically by auditRequestMeta. */
  geo?: string | null;
  metadata?: unknown;
}

export interface AuditEventRow {
  id: string;
  scope: AuditScope;
  scope_id: string | null;
  action: string;
  actor_id: string | null;
  actor_name: string | null;
  resource_type: string | null;
  resource_id: string | null;
  resource_name: string | null;
  ip: string | null;
  user_agent: string | null;
  ip_geo: string | null;
  metadata: string;
  created_at: number;
}

const DELIVERY_TIMEOUT_MS = 10_000;

/**
 * Record one or more audit events and fan them out to matching webhooks.
 * Never throws — failures are swallowed so a logging hiccup can't break the
 * request it is observing. Call inside ctx.waitUntil for non-blocking writes,
 * or await it when ordering matters.
 *
 * Pass `opts.awaitDelivery` to block on the webhook fan-out instead of
 * deferring it to ctx.waitUntil. Webhook lifecycle events use this so the
 * newly-created / edited hook actually receives its own event (a live test)
 * and, for deletions, so delivery completes before the row is removed.
 */
function normalizeAuditMetadata(metadata: unknown): unknown {
  if (metadata === undefined || metadata === null) return {};
  if (typeof metadata === "string") {
    const trimmed = metadata.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        return redactMetadataIps(JSON.parse(trimmed) as unknown);
      } catch {
        return redactMetadataJson(metadata);
      }
    }
    return redactMetadataJson(metadata);
  }
  return redactMetadataIps(metadata);
}

export async function recordAudit(
  env: Env,
  ctx: WaitUntilCtx,
  inputs: AuditInput | AuditInput[],
  opts: { awaitDelivery?: boolean; skipWebhooks?: boolean } = {},
): Promise<void> {
  const list = Array.isArray(inputs) ? inputs : [inputs];
  const now = Math.floor(Date.now() / 1000);
  try {
    for (const input of list) {
      const id = randomId();
      const redactedIp = redactIp(input.ip);
      const redactedMetadata = normalizeAuditMetadata(input.metadata);
      await env.DB.prepare(
        `INSERT INTO audit_events
           (id, scope, scope_id, action, actor_id, actor_name, resource_type,
            resource_id, resource_name, ip, user_agent, ip_geo, metadata, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          id,
          input.scope,
          input.scopeId ?? null,
          input.action,
          input.actorId ?? null,
          input.actorName ?? null,
          input.resourceType ?? null,
          input.resourceId ?? null,
          input.resourceName ?? null,
          redactedIp,
          input.userAgent ?? null,
          input.geo ?? null,
          JSON.stringify(redactedMetadata),
          now,
        )
        .run();

      if (!opts.skipWebhooks) {
        const delivery = deliverAuditWebhooks(env, {
          ...input,
          ip: redactedIp,
          metadata: redactedMetadata,
          id,
          created_at: now,
        }).catch(() => {});
        if (opts.awaitDelivery) await delivery;
        else ctx.waitUntil(delivery);
      }
    }
  } catch {
    // swallow — auditing must never break the observed request
  }
}

// ─── Account deletion ────────────────────────────────────────────────────────

/**
 * Announce that an account is going away, to every team that will notice.
 *
 * Deletion previously emitted at most a platform-scope event, and only from
 * the admin panel — self-deletion was previously silent. Platform scope alone
 * does not reach team owners, because webhook
 * delivery matches on (scope, scope_id): a team subscribing to its own log
 * would never learn that one of its members had vanished, leaving downstream
 * apps holding a subject id that resolves to nothing.
 *
 * So this fans out one `team.member.account_deleted` per team the user
 * belongs to, alongside the platform-scope record. Apps that already
 * subscribe to their team's audit webhook for membership changes pick it up
 * with no extra wiring.
 *
 * MUST be called *before* the row is deleted — the membership rows it reads
 * are cascade-deleted along with the user.
 */
export async function recordAccountDeletion(
  env: Env,
  ctx: WaitUntilCtx,
  user: { id: string; username: string },
  opts: {
    /** Who performed it: the user themselves, an admin, or the reaper. */
    actorId?: string | null;
    actorName?: string | null;
    /** `self`, `admin`, `team_dissolved`, or `pending_expired`. */
    cause: "self" | "admin" | "team_dissolved" | "pending_expired";
    ip?: string | null;
    userAgent?: string | null;
    geo?: string | null;
    /** Memberships read before the row was deleted. Callers that must delete
     *  first — because the delete is conditional and may not happen — read
     *  them up front and pass them here. */
    teamIds?: string[];
    /** Additional team scopes to notify (e.g. `origin_team_id` for a pending
     *  restricted account that never completed joining `team_members`). */
    extraTeamIds?: string[];
    /** Extra structured details merged alongside `cause`. */
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  let teamIds: string[] = opts.teamIds ? [...opts.teamIds] : [];
  if (!opts.teamIds) {
    try {
      const { results } = await env.DB.prepare(
        "SELECT team_id FROM team_members WHERE user_id = ?",
      )
        .bind(user.id)
        .all<{ team_id: string }>();
      teamIds = results.map((r) => r.team_id);
    } catch {
      // A failed lookup must not block the deletion it is describing.
    }
  }
  if (opts.extraTeamIds?.length) {
    const seen = new Set(teamIds);
    for (const id of opts.extraTeamIds) {
      if (id && !seen.has(id)) {
        seen.add(id);
        teamIds.push(id);
      }
    }
  }

  const base = {
    actorId: opts.actorId ?? null,
    actorName: opts.actorName ?? null,
    resourceType: "user",
    resourceId: user.id,
    resourceName: `@${user.username}`,
    ip: opts.ip ?? null,
    userAgent: opts.userAgent ?? null,
    geo: opts.geo ?? null,
  };

  // Full details (email, role, origin_team_id, etc.) stay on platform scope;
  // team logs only receive team-safe deletion info so a member's private email
  // or platform role never leaks to team owners/webhooks.
  const originTeamId =
    typeof opts.metadata?.origin_team_id === "string"
      ? opts.metadata.origin_team_id
      : null;

  const inputs: AuditInput[] = [
    {
      scope: "platform",
      scopeId: null,
      action: "user.account.deleted",
      ...base,
      metadata: { ...(opts.metadata ?? {}), cause: opts.cause },
    },
    ...teamIds.map((teamId) => ({
      scope: "team" as const,
      scopeId: teamId,
      action: "team.member.account_deleted",
      ...base,
      metadata: {
        cause: opts.cause,
        ...(originTeamId === teamId ? { origin_team_id: teamId } : {}),
      },
    })),
  ];

  await recordAudit(env, ctx, inputs);
}

// ─── Metadata extraction from the request ────────────────────────────────────

export function auditRequestMeta(c: {
  req: { header: (h: string) => string | undefined; raw: Request };
}): { ip: string | null; userAgent: string | null; geo: string | null } {
  const ip =
    c.req.header("CF-Connecting-IP") ?? c.req.header("X-Forwarded-For") ?? null;
  const userAgent = c.req.header("User-Agent") ?? null;
  // Same Cloudflare edge geolocation the sessions view uses, captured at the
  // moment of the audited action. Spread-style callers (`...auditRequestMeta`)
  // pick this up for free; the explicit `ip: meta.ip` callers pass meta.geo.
  return { ip, userAgent, geo: geoJson(c) };
}

/** Where an audit entry is written. */
export interface AuditTarget {
  scope: AuditScope;
  scopeId: string | null;
}

export const PLATFORM_AUDIT: AuditTarget = { scope: "platform", scopeId: null };

/** Deduplicate audit targets by `(scope, scopeId)` while preserving order. */
export function dedupeAuditTargets(targets: AuditTarget[]): AuditTarget[] {
  const seen = new Set<string>();
  const out: AuditTarget[] = [];
  for (const t of targets) {
    const key = `${t.scope}:${t.scopeId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

/** Parse JSON defensively inside audit builders so a corrupt DB column can
 *  never crash the route being audited. */
export function safeJsonParse<T>(
  raw: string | null | undefined,
  fallback: T,
): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** Strip userinfo, query string, and fragment from URLs before persisting them
 *  in audit events or forwarding them to external webhooks. */
export function sanitizeAuditUrl(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    return `${u.origin}${u.pathname}`;
  } catch {
    return trimmed.replace(/[?#].*$/, "");
  }
}

/** Non-reversible deterministic identifier for an invite token in audit logs
 *  (never leaks a plaintext token prefix and never collides on `__HASH_v1__`). */
export async function inviteAuditId(token: string): Promise<string> {
  return `invite:${(await sha256Hex(token)).slice(0, 12)}`;
}

/** True when a target scope may receive actor-private credential identifiers
 *  such as `session_id`, `pat_id`, `pat_name`, or `token_id`. */
export function targetGetsPrivateAuth(
  target: AuditTarget,
  actorId: string | null,
): boolean {
  return (
    target.scope === "platform" ||
    (target.scope === "user" && actorId !== null && target.scopeId === actorId)
  );
}

/** Describe how the current request authenticated (session, PAT, or app-self)
 *  so audit entries distinguish browser actions from API tokens. Pass
 *  `{ includePrivate: false }` when writing to a non-actor scope so live
 *  `session_id` / `pat_id` / `pat_name` never leak across scopes. */
export function auditAuthContext(
  c: Context<{ Bindings: Env; Variables: Variables }>,
  opts: { includePrivate?: boolean } = {},
): Record<string, unknown> {
  const includePrivate = opts.includePrivate !== false;
  if (c.get("patAuth")) {
    return {
      auth_via: "pat",
      ...(includePrivate && c.get("patId") ? { pat_id: c.get("patId") } : {}),
      ...(includePrivate && c.get("patName")
        ? { pat_name: c.get("patName") }
        : {}),
    };
  }
  const appSelf = c.get("appSelfAuth");
  if (appSelf) {
    return {
      auth_via: "app_self",
      actor_app_id: appSelf.appId,
      actor_client_id: appSelf.clientId,
    };
  }
  const sessionId = c.get("sessionId");
  if (sessionId) {
    return {
      auth_via: "session",
      ...(includePrivate ? { session_id: sessionId } : {}),
    };
  }
  return {};
}

/** Compute `{ fields, changes }` between two snapshots for a fixed key list,
 *  omitting keys whose value did not actually change. */
export function diffFields(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  keys: readonly string[],
): {
  fields: string[];
  changes: Record<string, { from: unknown; to: unknown }>;
} {
  const fields: string[] = [];
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of keys) {
    const fromVal = before[key] ?? null;
    const toVal = after[key] ?? null;
    if (JSON.stringify(fromVal) === JSON.stringify(toVal)) continue;
    fields.push(key);
    changes[key] = { from: fromVal, to: toVal };
  }
  return { fields, changes };
}

/** Record, in the background, an action the signed-in user took in this
 *  request: actor, auth provenance, and request metadata (IP, user agent, geo)
 *  are filled in, and the same entry is written once per target scope. */
export function auditRequestAction(
  c: Context<{ Bindings: Env; Variables: Variables }>,
  entry: Pick<
    AuditInput,
    "action" | "resourceType" | "resourceId" | "resourceName" | "metadata"
  >,
  targets: AuditTarget[] = [PLATFORM_AUDIT],
): void {
  const actor = c.get("user");
  const appSelf = c.get("appSelfAuth");
  const actorId = actor?.id ?? appSelf?.appId ?? null;
  const meta = auditRequestMeta(c);
  const privateAuthCtx = auditAuthContext(c, { includePrivate: true });
  const publicAuthCtx = auditAuthContext(c, { includePrivate: false });
  const mergeMeta = (authCtx: Record<string, unknown>) =>
    entry.metadata &&
    typeof entry.metadata === "object" &&
    !Array.isArray(entry.metadata)
      ? { ...authCtx, ...(entry.metadata as Record<string, unknown>) }
      : entry.metadata === undefined
        ? authCtx
        : { ...authCtx, value: entry.metadata };
  const privateMeta = mergeMeta(privateAuthCtx);
  const publicMeta = mergeMeta(publicAuthCtx);
  const base = {
    ...entry,
    actorId,
    actorName: actor?.username ?? appSelf?.clientId ?? null,
    ip: meta.ip ?? getIp(c),
    userAgent: meta.userAgent,
    geo: meta.geo,
  };
  const uniqueTargets = dedupeAuditTargets(targets);
  c.executionCtx.waitUntil(
    recordAudit(
      c.env,
      c.executionCtx,
      uniqueTargets.map((t) => ({
        ...base,
        ...t,
        metadata: targetGetsPrivateAuth(t, actorId) ? privateMeta : publicMeta,
      })),
    ),
  );
}

// ─── Webhook delivery ────────────────────────────────────────────────────────

interface AuditWebhookRow {
  id: string;
  kind: "discord" | "telegram" | "general";
  config: string;
  events: string;
}

interface DeliveredEvent extends AuditInput {
  id: string;
  created_at: number;
}

// Avatar shown alongside Discord webhook messages.
const DISCORD_AVATAR_URL =
  "https://icons.siiway.org/prism/border/android-chrome-512x512.png";

// How much of the response body to persist for the "last push" summary. The
// UI truncates further based on the viewer's available width.
const MAX_STORED_BODY = 512;

export interface AuditDeliveryOutcome {
  success: boolean;
  status: number | null;
  body: string;
}

type DeliveryOutcome = AuditDeliveryOutcome;

/** Linear-time iterative glob matcher supporting `*` and `?` without RegExp
 *  backtracking (immune to ReDoS). */
export function matchGlob(pattern: string, text: string): boolean {
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (ti < text.length) {
    if (
      pi < pattern.length &&
      (pattern[pi] === "?" || pattern[pi] === text[ti])
    ) {
      pi++;
      ti++;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starIdx = pi++;
      matchIdx = ti;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      ti = ++matchIdx;
    } else {
      return false;
    }
  }
  while (pi < pattern.length && pattern[pi] === "*") pi++;
  return pi === pattern.length;
}

/**
 * True when `action` matches any of the configured event patterns. Patterns
 * may be literal action names (`app.create`), `*` (all), or fnmatch-style
 * globs (`app.*`, `team.member.*`).
 */
function matchesEventPattern(patterns: string[], action: string): boolean {
  return patterns.some((p) => {
    if (p === "*" || p === action) return true;
    if (!p.includes("*") && !p.includes("?")) return false;
    return matchGlob(p, action);
  });
}

async function summarizeResponse(res: Response): Promise<DeliveryOutcome> {
  let body: string;
  try {
    body = (await res.text()).slice(0, MAX_STORED_BODY);
  } catch {
    body = "";
  }
  return { success: res.ok, status: res.status, body };
}

async function recordDelivery(
  env: Env,
  id: string,
  outcome: DeliveryOutcome,
): Promise<void> {
  await env.DB.prepare(
    `UPDATE audit_webhooks
        SET last_delivery_at = ?, last_delivery_success = ?,
            last_delivery_status = ?, last_delivery_body = ?
      WHERE id = ?`,
  )
    .bind(
      Math.floor(Date.now() / 1000),
      outcome.success ? 1 : 0,
      outcome.status,
      outcome.body,
      id,
    )
    .run()
    .catch(() => {});
}

async function deliverAuditWebhooks(
  env: Env,
  event: DeliveredEvent,
): Promise<void> {
  const { results } = await env.DB.prepare(
    "SELECT id, kind, config, events FROM audit_webhooks WHERE scope = ? AND is_active = 1 AND ((scope_id IS NULL AND ? IS NULL) OR scope_id = ?)",
  )
    .bind(event.scope, event.scopeId ?? null, event.scopeId ?? null)
    .all<AuditWebhookRow>();

  const matching = results.filter((wh) => {
    let evts: string[];
    try {
      evts = JSON.parse(wh.events) as string[];
    } catch {
      return false;
    }
    return matchesEventPattern(evts, event.action);
  });
  if (!matching.length) return;

  // Redact request and metadata IPs before anything leaves the worker.
  const outboundEvent: DeliveredEvent = {
    ...event,
    ip: redactIp(event.ip),
    metadata: normalizeAuditMetadata(event.metadata),
  };

  // Discord and Telegram messages name the instance, not the software.
  const siteName = await getConfigValue(env.DB, "site_name").catch(
    () => "Prism",
  );

  await Promise.all(
    matching.map((wh) =>
      deliverSingleWebhook(env, wh, outboundEvent, siteName),
    ),
  );
}

/** Compact `"City, Region, Country"` string from a stored Cloudflare geo JSON
 *  snapshot (deduplicating repeated parts such as city-states). */
function formatAuditLocation(geo: string | null | undefined): string {
  if (!geo) return "";
  try {
    const parsed = JSON.parse(geo) as {
      city?: string | null;
      region?: string | null;
      country?: string | null;
    };
    if (!parsed || typeof parsed !== "object") return "";
    const parts = [parsed.city, parsed.region, parsed.country].filter(
      (p): p is string => typeof p === "string" && p.trim().length > 0,
    );
    const seen = new Set<string>();
    return parts
      .filter((p) => {
        const key = p.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .join(", ");
  } catch {
    return "";
  }
}

function metadataRecord(metadata: unknown): Record<string, unknown> | null {
  return metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? (metadata as Record<string, unknown>)
    : null;
}

/** Compact non-secret context line for Discord / Telegram embeds. */
function summarizeAuditContext(metadata: unknown): {
  via: string;
  details: string;
} {
  const m = metadataRecord(metadata);
  if (!m) return { via: "", details: "" };

  const viaParts: string[] = [];
  if (typeof m.auth_via === "string" && m.auth_via) {
    viaParts.push(m.auth_via);
  }
  if (m.site_admin === true) {
    viaParts.push("site_admin");
  }

  const detailParts: string[] = [];
  if (typeof m.method === "string" && m.method) {
    detailParts.push(`method=${m.method}`);
  }
  if (typeof m.reason === "string" && m.reason) {
    detailParts.push(`reason=${m.reason}`);
  }
  if (typeof m.cause === "string" && m.cause) {
    detailParts.push(`cause=${m.cause}`);
  }
  if (typeof m.format === "string" && m.format) {
    const count = typeof m.count === "number" ? ` (${m.count})` : "";
    detailParts.push(`format=${m.format}${count}`);
  }
  const captcha = metadataRecord(m.captcha);
  if (captcha && typeof captcha.provider === "string") {
    const status =
      captcha.passed === false
        ? "failed"
        : captcha.enabled === false
          ? "disabled"
          : "ok";
    detailParts.push(`captcha=${captcha.provider}:${status}`);
  }
  const rawFields = Array.isArray(m.changed_fields)
    ? m.changed_fields
    : Array.isArray(m.fields)
      ? m.fields
      : metadataRecord(m.changes)
        ? Object.keys(metadataRecord(m.changes)!)
        : null;
  if (rawFields && rawFields.length > 0) {
    const names = rawFields
      .filter((f): f is string => typeof f === "string")
      .slice(0, 6);
    if (names.length > 0) {
      const suffix = rawFields.length > names.length ? ", …" : "";
      detailParts.push(`fields=${names.join(", ")}${suffix}`);
    }
  }

  return {
    via: viaParts.join(" · "),
    details: detailParts.join(" · ").slice(0, 240),
  };
}

function discordEmbedColor(action: string, metadata: unknown): number {
  if (action === "webhook.test") {
    return 0x57f287; // green — explicit connectivity test
  }
  if (
    action === "admin.reset.confirm" ||
    /(?:^|\.)(failed|deny|error|replay_detected|delete_failed|change_failed|verify_failed|reverify_failed|add_failed|remove_failed|backup_codes_failed|refresh_failed)$/.test(
      action,
    )
  ) {
    return 0xed4245; // red — failure / security alert
  }
  const m = metadataRecord(metadata);
  if (
    m?.site_admin === true ||
    /(?:^|\.)(delete|deleted|remove|removed|revoke|revoked|terminate|dissolve|reset|unverify|unpublish|2fa_reset|password_set|transfer)/.test(
      action,
    )
  ) {
    return 0xfaa61a; // amber — destructive / revocation / admin override
  }
  if (
    /(?:^|\.)(create|register|verify|verified|enable|publish|add|init|authorized|test)$/.test(
      action,
    )
  ) {
    return 0x57f287; // green — creation / verification / test
  }
  return 0x5865f2; // blurple — default
}

function eventSummary(event: DeliveredEvent): string {
  const parts: string[] = [event.action];
  if (event.actorName) parts.push(`by ${event.actorName}`);
  if (event.resourceName) parts.push(`on ${event.resourceName}`);
  return parts.join(" ");
}

/** Values available to {placeholder} interpolation in General webhooks. */
function auditPlaceholders(event: DeliveredEvent): Record<string, string> {
  return {
    id: event.id,
    scope: event.scope,
    scope_id: event.scopeId ?? "",
    action: event.action,
    actor_id: event.actorId ?? "",
    actor_name: event.actorName ?? "",
    resource_type: event.resourceType ?? "",
    resource_id: event.resourceId ?? "",
    resource_name: event.resourceName ?? "",
    ip: event.ip ?? "",
    ip_geo: event.geo ?? "",
    location: formatAuditLocation(event.geo),
    user_agent: event.userAgent ?? "",
    timestamp: String(event.created_at),
    metadata: JSON.stringify(event.metadata ?? {}),
    summary: eventSummary(event),
  };
}

function interpolate(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (m, key: string) =>
    Object.hasOwn(values, key) ? values[key]! : m,
  );
}

async function deliverSingleWebhook(
  env: Env,
  wh: Pick<AuditWebhookRow, "id" | "kind" | "config">,
  outboundEvent: DeliveredEvent,
  siteName: string,
): Promise<DeliveryOutcome> {
  let config: Record<string, unknown>;
  try {
    const decrypted = (await decryptSecret(env, wh.config)) ?? wh.config;
    config = JSON.parse(decrypted) as Record<string, unknown>;
  } catch {
    return { success: false, status: null, body: "invalid webhook config" };
  }
  let outcome: DeliveryOutcome;
  try {
    if (wh.kind === "discord")
      outcome = await deliverDiscord(env, config, outboundEvent, siteName);
    else if (wh.kind === "telegram")
      outcome = await deliverTelegram(env, config, outboundEvent, siteName);
    else outcome = await deliverGeneral(env, config, outboundEvent);
  } catch (err) {
    // Scrub URLs / bot tokens so encrypted webhook credentials can never be
    // echoed back into plaintext `last_delivery_body`.
    const raw = err instanceof Error ? err.message : String(err);
    const sanitized = raw
      .replace(/https?:\/\/\S+/gi, "[redacted-url]")
      .replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot[redacted]")
      .slice(0, MAX_STORED_BODY);
    outcome = {
      success: false,
      status: null,
      body: sanitized || "request failed",
    };
  }
  await recordDelivery(env, wh.id, outcome);
  return outcome;
}

/** Deliver a test event directly to a single webhook (bypassing its event
 *  filter and active flag so owners can verify credentials before enabling). */
export async function testAuditWebhook(
  env: Env,
  wh: Pick<AuditWebhookRow, "id" | "kind" | "config">,
  input: AuditInput,
): Promise<AuditDeliveryOutcome> {
  const now = Math.floor(Date.now() / 1000);
  const outboundEvent: DeliveredEvent = {
    ...input,
    ip: redactIp(input.ip),
    metadata: normalizeAuditMetadata(input.metadata),
    id: randomId(),
    created_at: now,
  };
  const siteName = await getConfigValue(env.DB, "site_name").catch(
    () => "Prism",
  );
  return deliverSingleWebhook(env, wh, outboundEvent, siteName);
}

async function deliverDiscord(
  env: Env,
  config: Record<string, unknown>,
  event: DeliveredEvent,
  siteName: string,
): Promise<DeliveryOutcome> {
  const url = String(config.webhook_url ?? "");
  if (validateOutboundUrl(url) !== null)
    return { success: false, status: null, body: "invalid webhook_url" };
  const location = formatAuditLocation(event.geo);
  const { via, details } = summarizeAuditContext(event.metadata);
  const fields = [
    { name: "Action", value: event.action, inline: true },
    event.actorName
      ? { name: "Actor", value: event.actorName, inline: true }
      : null,
    event.resourceName
      ? { name: "Resource", value: event.resourceName, inline: true }
      : null,
    event.ip ? { name: "IP", value: event.ip, inline: true } : null,
    location ? { name: "Location", value: location, inline: true } : null,
    via ? { name: "Via", value: via, inline: true } : null,
    details ? { name: "Details", value: details, inline: false } : null,
  ].filter(Boolean);
  // Discord rejects empty or over-80-character usernames and any containing
  // "discord" or "clyde"; leave it unset then so the webhook's own name shows.
  const username = siteName.trim().slice(0, 80);
  const body = JSON.stringify({
    username:
      username && !/discord|clyde/i.test(username) ? username : undefined,
    avatar_url: DISCORD_AVATAR_URL,
    embeds: [
      {
        title: `${siteName} audit event`,
        description: eventSummary(event),
        color: discordEmbedColor(event.action, event.metadata),
        fields,
        timestamp: new Date(event.created_at * 1000).toISOString(),
      },
    ],
  });
  const res = await safeFetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
  });
  return summarizeResponse(res);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function deliverTelegram(
  env: Env,
  config: Record<string, unknown>,
  event: DeliveredEvent,
  siteName: string,
): Promise<DeliveryOutcome> {
  const token = String(config.bot_token ?? "").trim();
  const chatId = String(config.chat_id ?? "").trim();
  const threadId = config.thread_id ? String(config.thread_id).trim() : "";
  if (!token || !chatId)
    return { success: false, status: null, body: "missing bot_token/chat_id" };
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(token))
    return { success: false, status: null, body: "invalid bot_token" };
  const location = formatAuditLocation(event.geo);
  const { via, details } = summarizeAuditContext(event.metadata);
  const lines = [
    `<b>${escapeHtml(siteName)} audit event</b>`,
    `<b>Action:</b> ${escapeHtml(event.action)}`,
    event.actorName ? `<b>Actor:</b> ${escapeHtml(event.actorName)}` : "",
    event.resourceName
      ? `<b>Resource:</b> ${escapeHtml(event.resourceName)}`
      : "",
    event.ip ? `<b>IP:</b> ${escapeHtml(event.ip)}` : "",
    location ? `<b>Location:</b> ${escapeHtml(location)}` : "",
    via ? `<b>Via:</b> ${escapeHtml(via)}` : "",
    details ? `<b>Details:</b> ${escapeHtml(details)}` : "",
  ].filter(Boolean);
  const payload: Record<string, unknown> = {
    chat_id: chatId,
    text: lines.join("\n"),
    parse_mode: "HTML",
  };
  const parsedThread = Number(threadId);
  if (threadId && Number.isInteger(parsedThread) && parsedThread > 0)
    payload.message_thread_id = parsedThread;
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    redirect: "manual",
    signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
  });
  return summarizeResponse(res);
}

async function deliverGeneral(
  env: Env,
  config: Record<string, unknown>,
  event: DeliveredEvent,
): Promise<DeliveryOutcome> {
  const values = auditPlaceholders(event);
  const url = interpolate(String(config.url ?? ""), values);
  if (validateOutboundUrl(url) !== null)
    return { success: false, status: null, body: "invalid url" };
  const method = String(config.method ?? "POST").toUpperCase();
  const headers: Record<string, string> = {};
  const rawHeaders =
    config.headers &&
    typeof config.headers === "object" &&
    !Array.isArray(config.headers)
      ? (config.headers as Record<string, unknown>)
      : {};
  for (const [k, v] of Object.entries(rawHeaders)) {
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(k)) continue;
    headers[k] = interpolate(String(v), values).replace(/[\r\n]+/g, " ");
  }
  const init: RequestInit = {
    method,
    headers,
    signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
  };
  if (method !== "GET" && method !== "HEAD" && config.body != null) {
    init.body = interpolate(String(config.body), values);
  }
  const res = await safeFetch(url, init);
  return summarizeResponse(res);
}

/** Platform audit entry for a site-admin action, stamped `site_admin: true`
 *  (and also written to the team's own log when the resource is a team, plus
 *  any extra scopes such as an affected user or app owner), so it lands in
 *  Transparent Platform Control and every affected scope's audit log. */
export function auditAdmin(
  c: Context<{ Bindings: Env; Variables: Variables }>,
  action: string,
  resourceType: string | null,
  resourceId: string | null,
  metadata: unknown,
  resourceName: string | null = null,
  extraTargets: AuditTarget[] = [],
): void {
  const targets: AuditTarget[] = [PLATFORM_AUDIT, ...extraTargets];
  if (resourceType === "team" && resourceId) {
    targets.push({ scope: "team", scopeId: resourceId });
  }
  auditRequestAction(
    c,
    {
      action,
      resourceType,
      resourceId,
      resourceName,
      metadata:
        metadata && typeof metadata === "object"
          ? { ...(metadata as Record<string, unknown>), site_admin: true }
          : { value: metadata, site_admin: true },
    },
    targets,
  );
}
