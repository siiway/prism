// Inbound email verification: proving an address by sending an email to the
// instance (Email Workers or IMAP poll) instead of clicking a link.

import { Hono } from "hono";
import { emailOwnedElsewhere } from "../lib/accountEmails";
import { getConfig } from "../lib/config";
import { newEmailVerifyToken } from "../lib/emailVerifyToken";
import { randomId } from "../lib/crypto";
import {
  emailConfigFromSite,
  sendEmail,
  verifyEmailTemplate,
} from "../lib/email";
import { hashSecret, isHashedSecret } from "../lib/secretCrypto";
import { verifyCaptcha } from "../middleware/captcha";
import { auditRequestAction } from "../lib/audit";
import { requireAuth } from "../middleware/auth";
import type { Variables } from "../types";

type AppEnv = { Bindings: Env; Variables: Variables };
const app = new Hono<AppEnv>();

// ─── Inbound email verification (user sends email to us) ─────────────────────

app.post("/email-verify-code", requireAuth, async (c) => {
  const body: unknown = await c.req.json().catch(() => ({}));
  const captcha = await verifyCaptcha(c, body);
  if (captcha.error) return c.json({ error: captcha.error }, 403);

  const authUser = c.get("user");

  const user = await c.env.DB.prepare(
    "SELECT id, email, email_verified, email_verify_code FROM users WHERE id = ?",
  )
    .bind(authUser.id)
    .first<{
      id: string;
      email: string;
      email_verified: number;
      email_verify_code: string | null;
    }>();
  if (!user) return c.json({ error: "user_not_found" }, 404);
  if (user.email_verified)
    return c.json({ error: "email_already_verified" }, 400);

  // Reuse existing code or generate a new one. Stored value is the
  // keyed hash (or legacy plaintext when SECRETS_KEY is unbound) — but
  // the user is shown the plaintext via the response so they can paste
  // it into the email subject.
  let code: string;
  let reusedLegacyCode = false;
  const storedCode = user.email_verify_code;
  if (storedCode && !isHashedSecret(storedCode)) {
    // Legacy unmigrated plaintext row — return as-is so the user can
    // continue with the same code. Migration will hash it later.
    code = storedCode;
    reusedLegacyCode = true;
  } else {
    // No code yet, or a hashed one whose plaintext can't be recovered:
    // issue a fresh code.
    code = randomId(12);
    const newStored = await hashSecret(c.env, code);
    await c.env.DB.prepare(
      "UPDATE users SET email_verify_code = ? WHERE id = ?",
    )
      .bind(newStored, user.id)
      .run();
  }

  const config = await getConfig(c.env.DB);
  const method = config.email_receive_provider === "imap" ? "imap" : "email";
  auditRequestAction(
    c,
    {
      action: "user.email.verify_code_requested",
      resourceType: "user",
      resourceId: user.id,
      resourceName: user.email,
      metadata: {
        email: user.email,
        method,
        reused_legacy_code: reusedLegacyCode,
        captcha: captcha.audit,
      },
    },
    [{ scope: "user", scopeId: user.id }],
  );

  if (config.email_receive_provider === "imap") {
    // IMAP mode: user sends email with code as subject to the IMAP mailbox
    return c.json({ address: config.imap_user, code, method: "imap" as const });
  }

  // Cloudflare Email Workers mode: user sends email to verify-<code>@<host>
  const emailHost =
    config.email_receive_host || new URL(c.env.APP_URL).hostname;
  const verifyAddress = `verify-${code}@${emailHost}`;
  return c.json({ address: verifyAddress, code, method: "email" as const });
});

app.post("/check-email-verification", requireAuth, async (c) => {
  const authUser = c.get("user");

  // Quick DB check first
  const user = await c.env.DB.prepare(
    "SELECT email_verified FROM users WHERE id = ?",
  )
    .bind(authUser.id)
    .first<{ email_verified: number }>();
  if (!user) return c.json({ error: "user_not_found" }, 404);
  if (user.email_verified) return c.json({ verified: true, taken: false });

  // If IMAP, do an on-demand poll to process any pending emails
  const config = await getConfig(c.env.DB);
  if (config.email_receive_provider === "imap") {
    if (config.imap_host && config.imap_user && config.imap_password) {
      try {
        const { runImapPoll } = await import("../cron/imap-poll");
        await runImapPoll(c.env, c.env.KV_CACHE, c.executionCtx);
      } catch {
        // IMAP poll failure shouldn't block the status check
      }
    }
  }

  // Re-check after potential IMAP poll
  const updated = await c.env.DB.prepare(
    "SELECT email, email_verified FROM users WHERE id = ?",
  )
    .bind(authUser.id)
    .first<{ email: string; email_verified: number }>();
  if (!updated) return c.json({ error: "user_not_found" }, 404);
  if (updated.email_verified) return c.json({ verified: true, taken: false });

  // Mail for an address another account has since proved it owns is
  // dropped; say so, or the user would wait for nothing.
  return c.json({
    verified: false,
    taken: await emailOwnedElsewhere(c.env.DB, updated.email, authUser.id),
  });
});

app.post("/resend-verify-email", requireAuth, async (c) => {
  const body: unknown = await c.req.json().catch(() => ({}));
  const captcha = await verifyCaptcha(c, body);
  if (captcha.error) return c.json({ error: captcha.error }, 403);

  const authUser = c.get("user");

  const user = await c.env.DB.prepare(
    "SELECT id, email, email_verified, display_name FROM users WHERE id = ?",
  )
    .bind(authUser.id)
    .first<{
      id: string;
      email: string;
      email_verified: number;
      display_name: string;
    }>();
  if (!user) return c.json({ error: "user_not_found" }, 404);
  if (user.email_verified)
    return c.json({ error: "email_already_verified" }, 400);

  const config = await getConfig(c.env.DB);
  if (config.email_provider === "none")
    return c.json({ error: "email_not_configured" }, 503);

  // Generate a fresh token; stored as the keyed hash but emailed as
  // plaintext so the click-through URL is verifiable.
  const verifyToken = newEmailVerifyToken();
  const storedVerifyToken = await hashSecret(c.env, verifyToken);
  await c.env.DB.prepare("UPDATE users SET email_verify_token = ? WHERE id = ?")
    .bind(storedVerifyToken, user.id)
    .run();

  const verifyUrl = `${c.env.APP_URL}/api/auth/verify-email?token=${verifyToken}`;
  const tmpl = verifyEmailTemplate(config.site_name, verifyUrl);
  await sendEmail(
    c.env,
    {
      to: user.email,
      subject: `Verify your email — ${config.site_name}`,
      ...tmpl,
    },
    emailConfigFromSite(config),
  );

  auditRequestAction(
    c,
    {
      action: "user.email.verification_resent",
      resourceType: "user",
      resourceId: user.id,
      resourceName: user.email,
      metadata: {
        email: user.email,
        target: "primary",
        email_provider: config.email_provider,
        captcha: captcha.audit,
      },
    },
    [{ scope: "user", scopeId: user.id }],
  );

  return c.json({ ok: true });
});

export default app;
