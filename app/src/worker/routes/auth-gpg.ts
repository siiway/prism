// Signing in with a GPG key: /api/auth/gpg/* — a challenge the user clearsigns
// with a key registered on their account.

import { Hono } from "hono";
import { userForSignInEmail } from "../lib/accountEmails";
import { getConfig } from "../lib/config";
import { getIp } from "../lib/clientIp";
import { geoJson } from "../lib/geo";
import { randomId } from "../lib/crypto";
import { verifyAnyTotp } from "../lib/totp";
import { verifySignedMessage } from "../lib/gpg";
import { rateLimitIp } from "../middleware/rateLimit";
import { checkLoginTotpLimit, logLoginError } from "../lib/loginRateLimit";
import { issueSession } from "../lib/session";
import { auditRequestMeta, recordAudit } from "../lib/audit";
import { toSessionUser } from "../lib/sessionUser";
import type { UserRow, Variables } from "../types";

type AppEnv = { Bindings: Env; Variables: Variables };
const app = new Hono<AppEnv>();

// ─── GPG login ───────────────────────────────────────────────────────────────

// Step 1: request a challenge
app.post("/gpg-challenge", async (c) => {
  const ip = getIp(c);
  const {
    ipv6_rate_limit_prefix,
    gpg_challenge_prefix,
    site_name,
    allow_alt_email_login,
  } = await getConfig(c.env.DB);
  const rl = await rateLimitIp(
    c.env.DB,
    ip,
    "gpg-challenge",
    30,
    60,
    ipv6_rate_limit_prefix,
  );
  if (!rl.allowed) return c.json({ error: "too_many_requests" }, 429);
  const body = await c.req.json<{ identifier: string }>();
  if (!body.identifier?.trim())
    return c.json(
      { error: "field_required", params: { field: "identifier" } },
      400,
    );

  const identifier = body.identifier.toLowerCase().trim();
  const isEmail = identifier.includes("@");
  // The same account /gpg-login will find, or the challenge never matches.
  const user = await (isEmail
    ? userForSignInEmail(c.env.DB, identifier, allow_alt_email_login)
    : c.env.DB.prepare(
        "SELECT id FROM users WHERE username = ? AND kind = 'user'",
      )
        .bind(identifier)
        .first<{ id: string }>());

  // Always return success to avoid user enumeration
  const userId = user?.id ?? randomId(16);

  const challenge = randomId(32);
  const now = Math.floor(Date.now() / 1000);
  const prefix = gpg_challenge_prefix.trim();
  const text = [
    `${site_name} login`,
    ...(prefix ? [prefix] : []),
    `User: ${identifier}`,
    `Challenge: ${challenge}`,
    `Timestamp: ${now}`,
  ].join("\n");

  await c.env.KV_CACHE.put(`gpg:challenge:${challenge}`, userId, {
    expirationTtl: 300, // 5 minutes
  });

  return c.json({ challenge, text });
});

// Step 2: verify the signed challenge
app.post("/gpg-login", async (c) => {
  const rlIp = getIp(c);
  const gpgLoginConfig = await getConfig(c.env.DB);
  const rl2 = await rateLimitIp(
    c.env.DB,
    rlIp,
    "gpg-login",
    10,
    60,
    gpgLoginConfig.ipv6_rate_limit_prefix,
  );
  if (!rl2.allowed) return c.json({ error: "too_many_requests" }, 429);
  const body = await c.req.json<{
    identifier: string;
    signed_message: string;
    totp_code?: string;
  }>();
  if (!body.identifier?.trim() || !body.signed_message?.trim())
    return c.json(
      {
        error: "fields_required",
        params: { fields: "identifier, signed_message" },
      },
      400,
    );

  const ip = getIp(c);
  const ua = c.req.header("User-Agent") ?? null;
  const identifier = body.identifier.toLowerCase().trim();
  const isEmail = identifier.includes("@");

  // An email address finds its account the way password sign-in does.
  const user = await (isEmail
    ? userForSignInEmail(
        c.env.DB,
        identifier,
        gpgLoginConfig.allow_alt_email_login,
      )
    : c.env.DB.prepare(
        "SELECT * FROM users WHERE username = ? AND kind = 'user'",
      )
        .bind(identifier)
        .first<UserRow>());

  const gpgMeta = auditRequestMeta(c);
  const auditGpgFailure = (
    target: UserRow,
    reason: string,
    extra: Record<string, unknown> = {},
  ) => {
    c.executionCtx.waitUntil(
      recordAudit(c.env, c.executionCtx, {
        scope: "user",
        scopeId: target.id,
        action: "user.login.failed",
        actorId: null,
        actorName: null,
        resourceType: "user",
        resourceId: target.id,
        resourceName: `@${target.username}`,
        ip: gpgMeta.ip ?? ip,
        userAgent: gpgMeta.userAgent,
        geo: gpgMeta.geo,
        metadata: {
          method: "gpg",
          reason,
          identifier_type: isEmail ? "email" : "username",
          ...extra,
        },
      }),
    );
  };

  if (!user || !user.is_active) {
    c.executionCtx.waitUntil(
      logLoginError(
        c.env.DB,
        "invalid_credentials",
        body.identifier,
        ip,
        ua,
        geoJson(c),
        user ? { user_id: user.id } : {},
      ).catch(() => {}),
    );
    if (user) auditGpgFailure(user, "account_disabled");
    return c.json({ error: "invalid_credentials" }, 401);
  }

  // Load the user's GPG keys
  const { results: gpgKeys } = await c.env.DB.prepare(
    "SELECT id, fingerprint, key_id, name, public_key FROM user_gpg_keys WHERE user_id = ?",
  )
    .bind(user.id)
    .all<{
      id: string;
      fingerprint: string;
      key_id: string;
      name: string;
      public_key: string;
    }>();

  if (gpgKeys.length === 0) {
    c.executionCtx.waitUntil(
      logLoginError(
        c.env.DB,
        "gpg_no_keys",
        body.identifier,
        ip,
        ua,
        geoJson(c),
        {
          user_id: user.id,
        },
      ).catch(() => {}),
    );
    auditGpgFailure(user, "gpg_no_keys");
    return c.json({ error: "no_gpg_keys" }, 401);
  }

  // Verify the signature; a message that can't be parsed fails the same way.
  const verifyResult = await verifySignedMessage(
    body.signed_message,
    gpgKeys.map((k) => k.public_key),
  ).catch(() => null);
  if (!verifyResult?.valid) {
    c.executionCtx.waitUntil(
      logLoginError(
        c.env.DB,
        "gpg_invalid_signature",
        body.identifier,
        ip,
        ua,
        geoJson(c),
        { user_id: user.id },
      ).catch(() => {}),
    );
    auditGpgFailure(user, "gpg_invalid_signature");
    return c.json({ error: "signature_invalid" }, 401);
  }

  // Extract and validate the challenge from the signed text
  const challengeMatch = verifyResult.signedText.match(
    /\nChallenge:\s*([a-f0-9]+)/,
  );
  if (!challengeMatch) {
    auditGpgFailure(user, "signed_message_invalid");
    return c.json({ error: "signed_message_invalid" }, 401);
  }
  const challenge = challengeMatch[1];

  // Verify challenge was issued for this user
  const storedUserId = await c.env.KV_CACHE.get(`gpg:challenge:${challenge}`);
  if (!storedUserId || storedUserId !== user.id) {
    c.executionCtx.waitUntil(
      logLoginError(
        c.env.DB,
        "gpg_challenge_mismatch",
        body.identifier,
        ip,
        ua,
        geoJson(c),
        { user_id: user.id },
      ).catch(() => {}),
    );
    auditGpgFailure(user, "gpg_challenge_mismatch");
    return c.json({ error: "challenge_expired" }, 401);
  }

  // Same 2FA gate the password flow applies. A GPG key is a possession
  // factor, not a second one: without this, an account that enabled TOTP
  // could still be entered with the key alone, which is not what enabling it
  // promises. Checked before the challenge is consumed so the client can
  // resubmit the signed message with a code instead of signing again.
  //
  // The account holder can opt out via `gpg_require_2fa = 0` on the user row
  // (Security > GPG keys > "Require 2FA after GPG verification"). That flag
  // asserts explicit trust in the signing key as a standalone factor; when
  // clear, we skip the TOTP prompt even if authenticators are enrolled.
  const gpgTotpCount = await c.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM totp_authenticators WHERE user_id = ? AND enabled = 1",
  )
    .bind(user.id)
    .first<{ n: number }>();
  let usedTotp = false;
  if ((gpgTotpCount?.n ?? 0) > 0 && user.gpg_require_2fa !== 0) {
    if (!body.totp_code)
      return c.json({ error: "totp_required", totp_required: true }, 200);
    // Per account as well as per IP: the challenge survives a bad code, so
    // the IP limit alone would let many addresses guess it.
    const totpLimit = await checkLoginTotpLimit(
      c.env.DB,
      user.id,
      gpgLoginConfig,
    );
    if (!totpLimit.allowed) {
      c.executionCtx.waitUntil(
        logLoginError(
          c.env.DB,
          "rate_limited",
          body.identifier,
          ip,
          ua,
          geoJson(c),
          { user_id: user.id, factor: "totp" },
        ).catch(() => {}),
      );
      auditGpgFailure(user, "totp_rate_limited", { factor: "totp" });
      return c.json({ error: "too_many_requests" }, 429);
    }
    if (!(await verifyAnyTotp(c.env, user.id, body.totp_code))) {
      c.executionCtx.waitUntil(
        logLoginError(
          c.env.DB,
          "totp_invalid",
          body.identifier,
          ip,
          ua,
          geoJson(c),
          { user_id: user.id },
        ).catch(() => {}),
      );
      auditGpgFailure(user, "totp_invalid", { factor: "totp" });
      return c.json({ error: "totp_invalid" }, 401);
    }
    usedTotp = true;
  }

  // Consume the challenge (one-time use)
  await c.env.KV_CACHE.delete(`gpg:challenge:${challenge}`);

  // Update last_used_at on the row holding the signing key
  const signerKey =
    verifyResult.signerIndex !== null
      ? gpgKeys[verifyResult.signerIndex]
      : null;
  if (signerKey) {
    c.executionCtx.waitUntil(
      c.env.DB.prepare("UPDATE user_gpg_keys SET last_used_at = ? WHERE id = ?")
        .bind(Math.floor(Date.now() / 1000), signerKey.id)
        .run(),
    );
  }

  const ttl = gpgLoginConfig.session_ttl_days * 24 * 60 * 60;
  // swk: proof of a software-held key (RFC 8176).
  await issueSession(c, user, ttl, usedTotp ? ["swk", "otp", "mfa"] : ["swk"], {
    method: "gpg",
    identifier_type: isEmail ? "email" : "username",
    used_alt_email: isEmail && user.email !== identifier,
    gpg_key_id: signerKey?.id ?? null,
    gpg_fingerprint: signerKey?.fingerprint ?? null,
    gpg_key_name: signerKey?.name ?? null,
    used_totp: usedTotp,
    totp_skipped_by_preference: (gpgTotpCount?.n ?? 0) > 0 && !usedTotp,
  });
  return c.json({
    user: await toSessionUser(c.env.APP_URL, c.env.DB, user),
  });
});

export default app;
