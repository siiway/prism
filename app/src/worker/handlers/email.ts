// Cloudflare Email Worker handler — receives inbound emails for email verification

import { emailOwnedElsewhere } from "../lib/accountEmails";
import { hashLookupCandidate } from "../lib/secretCrypto";
import { recordAudit } from "../lib/audit";
import type { WaitUntilCtx } from "../types";

const NOOP_CTX: WaitUntilCtx = { waitUntil: () => {} };

export async function handleEmailWorker(
  message: EmailMessage & { setReject(reason: string): void },
  env: Env,
  ctx: WaitUntilCtx = NOOP_CTX,
): Promise<void> {
  const to = message.to.toLowerCase();

  // Extract code from verify-<code>@domain
  const match = to.match(/^verify-([a-f0-9]+)@/);
  if (!match) {
    message.setReject("Unknown recipient");
    return;
  }

  const code = match[1];
  const senderEmail = message.from.toLowerCase();

  // Check if this is an admin test email
  const testKey = `email-receive-test:${code}`;
  const testVal = await env.KV_CACHE.get(testKey);
  if (testVal) {
    await env.KV_CACHE.delete(testKey);
    console.log(`[email-receive-test] Success — received from ${senderEmail}`);
    return;
  }

  // Look up the user who owns this verify code. Try plaintext (legacy)
  // and the keyed hash so accounts created before SECRETS_KEY was wired
  // up keep working until the admin migrate sweep runs.
  const codeLookup = await hashLookupCandidate(env, code);
  if (!codeLookup) {
    message.setReject("Invalid verification code");
    return;
  }
  const user = await env.DB.prepare(
    "SELECT id, email FROM users WHERE (email_verify_code = ? OR email_verify_code = ?) AND email_verified = 0",
  )
    .bind(code, codeLookup)
    .first<{ id: string; email: string }>();

  if (!user) {
    // Also check alternate emails. The sender MUST match the address being
    // verified — otherwise anyone who can deliver to verify-<code>@<host>
    // (i.e. the entire internet) flips the row to verified just by
    // knowing the code. The matching code lives in user_emails.email so
    // we look it up case-insensitively.
    const altEmail = await env.DB.prepare(
      "SELECT id, user_id FROM user_emails WHERE (verify_code = ? OR verify_code = ?) AND LOWER(email) = ? AND verified = 0",
    )
      .bind(code, codeLookup, senderEmail)
      .first<{ id: string; user_id: string }>();
    if (altEmail) {
      // Someone else may have signed up with it since it was added.
      if (await emailOwnedElsewhere(env.DB, senderEmail, altEmail.user_id)) {
        message.setReject("Email address belongs to another account");
        return;
      }
      const ok = await verifyOrReject(
        message,
        env.DB.prepare(
          "UPDATE user_emails SET verified = 1, verify_code = NULL, verified_at = ? WHERE id = ?",
        ).bind(Math.floor(Date.now() / 1000), altEmail.id),
      );
      if (ok) {
        await recordAudit(env, ctx, {
          scope: "user",
          scopeId: altEmail.user_id,
          action: "user.email.verified",
          actorId: altEmail.user_id,
          actorName: null,
          resourceType: "user_email",
          resourceId: altEmail.id,
          resourceName: senderEmail,
          metadata: {
            email_id: altEmail.id,
            email: senderEmail,
            target: "alternate",
            method: "inbound_cf_worker",
          },
        });
      }
      return;
    }
    message.setReject("Invalid verification code");
    return;
  }

  // Only mail from the address itself proves it. Mail from one of the
  // account's other addresses proves nothing about this one.
  if (user.email.toLowerCase() !== senderEmail) {
    message.setReject("Sender does not match registered email");
    return;
  }

  // Another account may have proved it owns the address meanwhile.
  if (await emailOwnedElsewhere(env.DB, user.email, user.id)) {
    message.setReject("Email address belongs to another account");
    return;
  }

  const ok = await verifyOrReject(
    message,
    env.DB.prepare(
      "UPDATE users SET email_verified = 1, email_verify_code = NULL, email_verify_token = NULL, updated_at = ? WHERE id = ?",
    ).bind(Math.floor(Date.now() / 1000), user.id),
  );
  if (ok) {
    await recordAudit(env, ctx, {
      scope: "user",
      scopeId: user.id,
      action: "user.email.verified",
      actorId: user.id,
      actorName: null,
      resourceType: "user",
      resourceId: user.id,
      resourceName: user.email,
      metadata: {
        email: user.email,
        target: "primary",
        method: "inbound_cf_worker",
      },
    });
  }
}

/** Run the write that marks an address verified. If another account took
 *  the address between the check and the write, the database refuses it,
 *  and the mail is rejected like any other address in use. */
async function verifyOrReject(
  message: { setReject(reason: string): void },
  write: D1PreparedStatement,
): Promise<boolean> {
  try {
    await write.run();
    return true;
  } catch (err) {
    if (err instanceof Error && err.message.includes("UNIQUE")) {
      message.setReject("Email address belongs to another account");
      return false;
    }
    throw err;
  }
}
