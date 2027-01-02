// OAuth client helpers shared by the authorization server's endpoints:
// grant-type identifiers, reading a request body, client authentication,
// and the app summary shown on consent screens. The app summary and the
// notice and audit trail of an authorization serve SAML sign-ins too.

import type { Context } from "hono";
import { timingSafeSecretEqual } from "./secretCrypto";
import { parseBasicAuth } from "./basicAuth";
import {
  assertionClientId,
  CLIENT_ASSERTION_TYPE,
  verifyClientAssertion,
} from "./clientAssertion";
import {
  auditAuthContext,
  auditRequestMeta,
  dedupeAuditTargets,
  recordAudit,
  targetGetsPrivateAuth,
  type AuditInput,
  type AuditTarget,
} from "./audit";
import {
  deliverUserEmailNotifications,
  notificationActorMetaFromHeaders,
} from "./notifications";
import { proxyImageUrl } from "./proxyImage";
import { verifyPkce } from "./crypto";
import type { OAuthAppRow, Variables } from "../types";

type AppEnv = { Bindings: Env; Variables: Variables };

/** RFC 8628 device authorization grant. */
export const DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";

/** RFC 8693 token exchange. */
export const TOKEN_EXCHANGE_GRANT_TYPE =
  "urn:ietf:params:oauth:grant-type:token-exchange";
export const TOKEN_TYPE_ACCESS_TOKEN =
  "urn:ietf:params:oauth:token-type:access_token";

/**
 * Authenticate an OAuth client against its stored secret.
 *
 * Public clients (PKCE) carry no secret and always pass — PKCE binds the
 * exchange instead. Confidential clients are verified in constant time via
 * timingSafeSecretEqual; this returns false (never throws) when either the
 * stored or presented secret is empty, so a confidential app whose secret is
 * unset can never authenticate by sending an empty one.
 *
 * Centralized so the three token-issuing endpoints (token, 2FA verify,
 * authorize-confirm) enforce byte-for-byte identical client-auth rules.
 */
async function clientSecretValid(
  env: Env,
  oauthApp: OAuthAppRow,
  clientSecret: string | undefined,
): Promise<boolean> {
  if (oauthApp.is_public) return true;
  return timingSafeSecretEqual(env, oauthApp.client_secret, clientSecret ?? "");
}

/**
 * Build the public "app" summary returned by the consent and 2FA screens.
 * Proxies the icon URL so the browser fetches it through the image proxy and
 * maps the SQLite 0/1 flags to booleans. Shared so both screens describe an
 * app identically.
 */
export async function buildConsentAppSummary(
  env: Env,
  app: OAuthAppRow,
  isVerified: boolean,
) {
  return {
    id: app.id,
    name: app.name,
    description: app.description,
    icon_url: await proxyImageUrl(env.APP_URL, env.DB, app.icon_url),
    unproxied_icon_url: app.icon_url,
    website_url: app.website_url,
    is_verified: isVerified,
    is_official: app.is_official === 1,
    is_first_party: app.is_first_party === 1,
    is_public: app.is_public === 1,
  };
}

/** Read an OAuth request body as either JSON or form-encoded, exposing the raw
 *  URLSearchParams (for repeated parameters like `resource`) and the parsed
 *  JSON value when present. */
export async function readOAuthBody(c: Context<AppEnv>): Promise<{
  params: Record<string, string>;
  form: URLSearchParams | null;
  json: Record<string, unknown> | null;
}> {
  const ct = c.req.header("Content-Type") ?? "";
  if (ct.includes("application/json")) {
    const raw = await c.req.json().catch(() => null);
    const json =
      raw && typeof raw === "object" && !Array.isArray(raw)
        ? (raw as Record<string, unknown>)
        : {};
    const params: Record<string, string> = {};
    for (const [k, v] of Object.entries(json))
      if (typeof v === "string") params[k] = v;
    return { params, form: null, json };
  }
  const text = await c.req.text();
  const form = new URLSearchParams(text);
  return { params: Object.fromEntries(form), form, json: null };
}

/** Audiences a private_key_jwt client assertion may name (RFC 7523 §3): the
 *  issuer, the token endpoint, and the concrete endpoint being called. */
function acceptedAssertionAudiences(c: Context<AppEnv>): string[] {
  const base = c.env.APP_URL;
  const url = new URL(c.req.url);
  return [base, `${base}/api/oauth/token`, `${url.origin}${url.pathname}`];
}

/**
 * Authenticate the calling OAuth client. Supports three methods:
 *   - private_key_jwt (RFC 7523): a signed `client_assertion` verified against
 *     the client's registered JWKS.
 *   - client_secret_basic / client_secret_post: a shared secret.
 *   - none: a public client (client_id only, PKCE binds the exchange).
 *
 * `usedBasic` reports whether an HTTP Basic header was presented, so the caller
 * can add the RFC 6749 §5.2 `WWW-Authenticate` challenge to a 401.
 */
export async function authenticateClient(
  c: Context<AppEnv>,
  params: Record<string, string>,
): Promise<
  | {
      ok: true;
      app: OAuthAppRow;
      method: "none" | "client_secret" | "private_key_jwt";
      usedBasic: boolean;
    }
  | { ok: false; usedBasic: boolean; badRequest?: boolean }
> {
  const basic = parseBasicAuth(c.req.header("Authorization"));
  const usedBasic = !!basic;

  // ── private_key_jwt (RFC 7523) ─────────────────────────────────────────────
  const assertion = params.client_assertion;
  const assertionType = params.client_assertion_type;
  if (assertion || assertionType) {
    if (assertionType !== CLIENT_ASSERTION_TYPE || !assertion)
      return { ok: false, usedBasic, badRequest: true };
    const clientId = params.client_id ?? assertionClientId(assertion);
    const app = clientId
      ? await c.env.DB.prepare(
          "SELECT * FROM oauth_apps WHERE client_id = ? AND is_active = 1",
        )
          .bind(clientId)
          .first<OAuthAppRow>()
      : null;
    if (!app) return { ok: false, usedBasic };
    const ok = await verifyClientAssertion(
      c.env,
      app,
      assertion,
      acceptedAssertionAudiences(c),
    );
    return ok
      ? { ok: true, app, method: "private_key_jwt", usedBasic }
      : { ok: false, usedBasic };
  }

  // ── client_secret_* / none ─────────────────────────────────────────────────
  const clientId = basic?.clientId ?? params.client_id;
  const clientSecret = basic?.clientSecret ?? params.client_secret;
  const app = clientId
    ? await c.env.DB.prepare(
        "SELECT * FROM oauth_apps WHERE client_id = ? AND is_active = 1",
      )
        .bind(clientId)
        .first<OAuthAppRow>()
    : null;
  if (!app) return { ok: false, usedBasic };
  // A client that registered private_key_jwt must not fall back to a secret.
  if (app.token_endpoint_auth_method === "private_key_jwt")
    return { ok: false, usedBasic };
  if (!(await clientSecretValid(c.env, app, clientSecret)))
    return { ok: false, usedBasic };
  return {
    ok: true,
    app,
    method: app.is_public ? "none" : "client_secret",
    usedBasic,
  };
}

/** How often a code redeemed with PKCE `plain` refreshes the app's
 *  `pkce_plain_used_at`, so busy apps don't write on every exchange. */
const PLAIN_PKCE_NOTE_INTERVAL = 3600;

/** Whether a request's PKCE parameters must be refused: a code_challenge
 *  needs an explicit, supported code_challenge_method. RFC 7636 would read a
 *  missing one as `plain`; asking for it keeps a client that forgot it from
 *  weakening PKCE silently, and from failing only at the token request. */
export function pkceMethodInvalid(
  challenge: string | null | undefined,
  method: string | null | undefined,
): boolean {
  return !!challenge && method !== "S256" && method !== "plain";
}

/** Audit scope that owns `app`: its team when team-owned, else its owner user. */
export function appOwnerAuditTarget(
  app: Pick<OAuthAppRow, "owner_id" | "team_id">,
): AuditTarget {
  return app.team_id
    ? { scope: "team", scopeId: app.team_id }
    : { scope: "user", scopeId: app.owner_id };
}

/**
 * Check a PKCE verifier presented by `app`. Requests are refused without a
 * method (pkceMethodInvalid), so a missing one only comes from codes issued
 * before that, and is read as S256. `plain` still passes, but a pass is
 * noted on the app so its OAuth tab warns the owner: with `plain` the
 * challenge is the verifier, sent in the clear in the authorization request.
 */
export async function verifyAppPkce(
  db: D1Database,
  app: OAuthAppRow,
  verifier: string,
  challenge: string,
  method: string | null,
  c?: Context<AppEnv>,
): Promise<boolean> {
  const resolved = method ?? "S256";
  const ok = await verifyPkce(verifier, challenge, resolved);
  if (ok && resolved === "plain") {
    const now = Math.floor(Date.now() / 1000);
    // Only a warning: if it can't be written (no column yet, or any other
    // database error), the exchange still goes through.
    const res = await db
      .prepare(
        `UPDATE oauth_apps SET pkce_plain_used_at = ?
          WHERE id = ?
            AND (pkce_plain_used_at IS NULL OR pkce_plain_used_at < ?)`,
      )
      .bind(now, app.id, now - PLAIN_PKCE_NOTE_INTERVAL)
      .run()
      .catch(() => null);
    if (c && res?.meta.changes) {
      const meta = auditRequestMeta(c);
      c.executionCtx.waitUntil(
        recordAudit(c.env, c.executionCtx, {
          ...appOwnerAuditTarget(app),
          action: "app.oauth.pkce_plain_used",
          actorId: app.id,
          actorName: app.client_id,
          resourceType: "app",
          resourceId: app.id,
          resourceName: app.name,
          ip: meta.ip,
          userAgent: meta.userAgent,
          geo: meta.geo,
          metadata: { client_id: app.client_id, pkce_method: "plain" },
        }),
      );
    }
  }
  return ok;
}

/**
 * A user authorized an app (an OAuth code, or a SAML assertion): email the
 * user, and record it in the user's audit log and in the app owner's.
 * `auto`: no consent was asked for (a remembered one, or a first-party
 * app), which only notifies when the user opted in. `protocol` is noted in
 * the audit metadata, for sign-ins that aren't OAuth.
 */
export async function recordAppAuthorization(
  c: Context<AppEnv>,
  opts: {
    user: { id: string; username: string };
    app: OAuthAppRow;
    scopes: string[];
    auto: boolean;
    protocol?: "saml";
    /** Pseudonymous subject identifier for SAML apps — keeps the user's real
     *  Prism id/username out of the SP owner's audit log. */
    subject?: string | null;
    /** User-scope details (consent preferences, SAML profile label, amr). */
    details?: Record<string, unknown>;
    /** SP/app-visible details written to the app owner's audit scope. */
    appOwnerDetails?: Record<string, unknown>;
  },
): Promise<void> {
  const { user, app, scopes, protocol, details, appOwnerDetails } = opts;
  let notify = !opts.auto;
  if (!notify && !app.is_first_party) {
    const prefs = await c.env.DB.prepare(
      "SELECT notify_on_auto_authorization FROM users WHERE id = ?",
    )
      .bind(user.id)
      .first<{ notify_on_auto_authorization: number }>();
    notify = prefs?.notify_on_auto_authorization === 1;
  }
  if (notify)
    c.executionCtx.waitUntil(
      deliverUserEmailNotifications(
        c.env,
        user.id,
        "oauth.consent_granted",
        {
          app_name: app.name,
          scopes,
          ...notificationActorMetaFromHeaders(c.req.raw.headers),
        },
        c.env.APP_URL,
      ).catch(() => {}),
    );

  // Transparent Control: the authorizing user sees the authorization in
  // their own log; the app's owner (user or team) sees it as an
  // app-authorization without actor-private session/PAT/consent details.
  const meta = auditRequestMeta(c);
  const userTarget: AuditTarget = { scope: "user", scopeId: user.id };
  const ownerTarget = appOwnerAuditTarget(app);
  const ownerGetsPrivate = targetGetsPrivateAuth(ownerTarget, user.id);
  const userAuthCtx = auditAuthContext(c, { includePrivate: true });
  const ownerAuthCtx = auditAuthContext(c, {
    includePrivate: ownerGetsPrivate,
  });
  const base = {
    resourceType: "app",
    resourceId: app.id,
    resourceName: app.name,
    ip: meta.ip,
    userAgent: meta.userAgent,
    geo: meta.geo,
  };
  const commonMeta: Record<string, unknown> = {
    scopes,
    client_id: app.client_id,
    protocol: protocol ?? "oauth",
  };
  const userMeta: Record<string, unknown> = {
    ...userAuthCtx,
    ...commonMeta,
    auto_authorized: !!opts.auto,
    ...(details ?? {}),
  };
  const isPseudonymousSaml = protocol === "saml";
  const ownerMeta: Record<string, unknown> = {
    ...ownerAuthCtx,
    ...commonMeta,
    ...(appOwnerDetails ?? {}),
    ...(isPseudonymousSaml
      ? { ...(opts.subject ? { subject: opts.subject } : {}) }
      : { user_id: user.id }),
  };
  const events: AuditInput[] = [
    {
      ...base,
      ...userTarget,
      actorId: user.id,
      actorName: user.username,
      action: "oauth.authorize",
      metadata: userMeta,
    },
    {
      ...base,
      ...ownerTarget,
      actorId: isPseudonymousSaml ? (opts.subject ?? null) : user.id,
      actorName: isPseudonymousSaml ? null : user.username,
      action: "app.authorized",
      metadata: ownerMeta,
    },
  ];
  c.executionCtx.waitUntil(recordAudit(c.env, c.executionCtx, events));
}

export { dedupeAuditTargets };
