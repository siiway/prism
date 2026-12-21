// Alternate email addresses: /api/user/me/emails — adding, verifying,
// promoting and removing the addresses on an account.

import { isSyntheticEmail } from "../lib/userCapabilities";
import { Hono } from "hono";
import {
  emailInUse,
  emailOwnedElsewhere,
  oldPrimaryDemotion,
} from "../lib/accountEmails";
import { randomId } from "../lib/crypto";
import { getConfig } from "../lib/config";
import { newEmailVerifyToken } from "../lib/emailVerifyToken";
import { hashSecret } from "../lib/secretCrypto";
import {
  emailConfigFromSite,
  sendEmail,
  verifyEmailTemplate,
} from "../lib/email";
import { auditRequestAction } from "../lib/audit";
import type { UserEmailRow, Variables } from "../types";

type AppEnv = { Bindings: Env; Variables: Variables };
const app = new Hono<AppEnv>();

// ─── Alternate Emails ─────────────────────────────────────────────────────────

// GET /api/user/me/emails — list primary + alternates
app.get("/me/emails", async (c) => {
  const user = c.get("user");
  const row = await c.env.DB.prepare(
    "SELECT email, email_verified FROM users WHERE id = ?",
  )
    .bind(user.id)
    .first<{ email: string; email_verified: number }>();
  if (!row) return c.json({ error: "user_not_found" }, 404);

  const { results } = await c.env.DB.prepare(
    "SELECT id, email, verified, verified_via, created_at FROM user_emails WHERE user_id = ? ORDER BY created_at ASC",
  )
    .bind(user.id)
    .all<
      Pick<
        UserEmailRow,
        "id" | "email" | "verified" | "verified_via" | "created_at"
      >
    >();

  return c.json({
    primary: { email: row.email, verified: row.email_verified === 1 },
    emails: results.map((r) => ({
      ...r,
      verified: r.verified === 1,
    })),
  });
});

// POST /api/user/me/emails — add alternate email
app.post("/me/emails", async (c) => {
  const user = c.get("user");
  const body = await c.req.json<{ email: string }>();

  const email = (body.email ?? "").toLowerCase().trim();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    return c.json({ error: "email_invalid" }, 400);

  // The account's own primary, or an address another account has proved it
  // owns. Someone else's unverified primary doesn't block it: whoever
  // verifies the address owns it. The primary is read from the database:
  // the session's copy is the one from sign-in, stale after a change.
  const primary = await c.env.DB.prepare("SELECT email FROM users WHERE id = ?")
    .bind(user.id)
    .first<{ email: string }>();
  if (
    email === primary?.email.toLowerCase() ||
    (await emailOwnedElsewhere(c.env.DB, email, user.id))
  )
    return c.json({ error: "email_taken" }, 409);

  // Check uniqueness against other alternate emails
  const altExisting = await c.env.DB.prepare(
    "SELECT id FROM user_emails WHERE email = ?",
  )
    .bind(email)
    .first();
  if (altExisting) return c.json({ error: "email_taken" }, 409);

  const now = Math.floor(Date.now() / 1000);
  const id = randomId();
  const verifyToken = newEmailVerifyToken();
  const storedVerifyToken = await hashSecret(c.env, verifyToken);

  try {
    await c.env.DB.prepare(
      "INSERT INTO user_emails (id, user_id, email, verified, verify_token, created_at) VALUES (?, ?, ?, 0, ?, ?)",
    )
      .bind(id, user.id, email, storedVerifyToken, now)
      .run();
  } catch (err) {
    // Added by another request between the check and the write.
    if (err instanceof Error && err.message.includes("UNIQUE"))
      return c.json({ error: "email_taken" }, 409);
    throw err;
  }

  // Send verification email if provider is configured
  const config = await getConfig(c.env.DB);
  const verificationEmailSent = config.email_provider !== "none";
  if (verificationEmailSent) {
    const verifyUrl = `${c.env.APP_URL}/api/auth/verify-email?token=${verifyToken}&alt=1`;
    const tmpl = verifyEmailTemplate(config.site_name, verifyUrl);
    c.executionCtx.waitUntil(
      sendEmail(
        c.env,
        {
          to: email,
          subject: `Verify your email — ${config.site_name}`,
          ...tmpl,
        },
        emailConfigFromSite(config),
      ).catch(() => {}),
    );
  }

  auditRequestAction(
    c,
    {
      action: "user.email.add",
      resourceType: "user_email",
      resourceId: id,
      resourceName: email,
      metadata: {
        email_id: id,
        email,
        verification_email_sent: verificationEmailSent,
        email_provider: verificationEmailSent ? config.email_provider : null,
      },
    },
    [{ scope: "user", scopeId: user.id }],
  );

  return c.json({ id, email, verified: false, created_at: now }, 201);
});

// POST /api/user/me/emails/:id/resend — resend verification for alternate email
app.post("/me/emails/:id/resend", async (c) => {
  const user = c.get("user");
  const emailRow = await c.env.DB.prepare(
    "SELECT id, email, verified FROM user_emails WHERE id = ? AND user_id = ?",
  )
    .bind(c.req.param("id"), user.id)
    .first<Pick<UserEmailRow, "id" | "email" | "verified">>();
  if (!emailRow) return c.json({ error: "email_not_found" }, 404);
  if (emailRow.verified) return c.json({ error: "already_verified" }, 400);

  const config = await getConfig(c.env.DB);
  if (config.email_provider === "none")
    return c.json({ error: "email_not_configured" }, 503);

  const verifyToken = newEmailVerifyToken();
  const storedVerifyToken = await hashSecret(c.env, verifyToken);
  await c.env.DB.prepare("UPDATE user_emails SET verify_token = ? WHERE id = ?")
    .bind(storedVerifyToken, emailRow.id)
    .run();

  const verifyUrl = `${c.env.APP_URL}/api/auth/verify-email?token=${verifyToken}&alt=1`;
  const tmpl = verifyEmailTemplate(config.site_name, verifyUrl);
  await sendEmail(
    c.env,
    {
      to: emailRow.email,
      subject: `Verify your email — ${config.site_name}`,
      ...tmpl,
    },
    emailConfigFromSite(config),
  );

  auditRequestAction(
    c,
    {
      action: "user.email.verification_resent",
      resourceType: "user_email",
      resourceId: emailRow.id,
      resourceName: emailRow.email,
      metadata: {
        email_id: emailRow.id,
        email: emailRow.email,
        target: "alternate",
        email_provider: config.email_provider,
      },
    },
    [{ scope: "user", scopeId: user.id }],
  );

  return c.json({ ok: true });
});

// POST /api/user/me/emails/:id/set-primary — make an alternate email the primary
app.post("/me/emails/:id/set-primary", async (c) => {
  const user = c.get("user");
  const emailRow = await c.env.DB.prepare(
    "SELECT id, email, verified, verified_via, verified_at FROM user_emails WHERE id = ? AND user_id = ?",
  )
    .bind(c.req.param("id"), user.id)
    .first<
      Pick<
        UserEmailRow,
        "id" | "email" | "verified" | "verified_via" | "verified_at"
      >
    >();
  if (!emailRow) return c.json({ error: "email_not_found" }, 404);
  if (!emailRow.verified)
    return c.json({ error: "email_unverified_primary" }, 400);

  const userRow = await c.env.DB.prepare(
    "SELECT email, email_verified, email_verified_via, email_verified_at, email_verify_token, email_verify_code FROM users WHERE id = ?",
  )
    .bind(user.id)
    .first<{
      email: string;
      email_verified: number;
      email_verified_via: string | null;
      email_verified_at: number | null;
      email_verify_token: string | null;
      email_verify_code: string | null;
    }>();
  if (!userRow) return c.json({ error: "user_not_found" }, 404);
  // Another account may still have it as its unverified primary.
  if (await emailInUse(c.env.DB, emailRow.email, user.id))
    return c.json({ error: "email_taken" }, 409);

  const now = Math.floor(Date.now() / 1000);

  // Swap: move current primary to user_emails, promote alternate to users.email
  const oldPrimaryId = randomId();
  // A synthesised placeholder is not an address anyone can reach, so it is
  // dropped rather than demoted — keeping it would leave an unreachable
  // `@users.invalid` row sitting in the account's email list forever.
  const demotion = await oldPrimaryDemotion(
    c.env.DB,
    user.id,
    userRow.email,
    !!userRow.email_verified,
  );
  const demoteOldPrimary = !isSyntheticEmail(userRow.email) && demotion.keep;
  try {
    await c.env.DB.batch([
      ...(demotion.dropClaim ? [demotion.dropClaim] : []),
      // Insert old primary as alternate. Carry the verification *state* but
      // explicitly drop the verify_token / verify_code — those are tied to a
      // specific outstanding inbound-mail challenge against the old primary
      // address; reusing them on a new alternate row would let a user replay
      // a code they already learned to flip a different address to verified.
      ...(demoteOldPrimary
        ? [
            c.env.DB.prepare(
              "INSERT INTO user_emails (id, user_id, email, verified, verify_token, verify_code, verified_via, verified_at, created_at) VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?)",
            ).bind(
              oldPrimaryId,
              user.id,
              userRow.email,
              userRow.email_verified,
              userRow.email_verified_via,
              userRow.email_verified_at,
              now,
            ),
          ]
        : []),
      // Update users table with new primary
      c.env.DB.prepare(
        "UPDATE users SET email = ?, email_verified = ?, email_verified_via = ?, email_verified_at = ?, email_verify_token = NULL, email_verify_code = NULL, updated_at = ? WHERE id = ?",
      ).bind(
        emailRow.email,
        emailRow.verified,
        emailRow.verified_via,
        emailRow.verified_at,
        now,
        user.id,
      ),
      // Delete the promoted alternate
      c.env.DB.prepare("DELETE FROM user_emails WHERE id = ?").bind(
        emailRow.id,
      ),
    ]);
  } catch (err) {
    // Taken between the check and the write.
    if (err instanceof Error && err.message.includes("UNIQUE"))
      return c.json({ error: "email_taken" }, 409);
    throw err;
  }

  auditRequestAction(
    c,
    {
      action: "user.email.set_primary",
      resourceType: "user_email",
      resourceId: emailRow.id,
      resourceName: emailRow.email,
      metadata: {
        email_id: emailRow.id,
        old_email: userRow.email,
        new_email: emailRow.email,
        old_email_demoted: demoteOldPrimary,
        old_email_was_synthetic: isSyntheticEmail(userRow.email),
        new_email_verified_via: emailRow.verified_via,
      },
    },
    [{ scope: "user", scopeId: user.id }],
  );

  return c.json({ ok: true });
});

export default app;
