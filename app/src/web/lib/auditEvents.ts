// Catalog of audit event types / events for the webhook "pick events" popup,
// plus helpers to parse an event-filter string into a selection and back.
//
// A filter string is a comma-separated list of tokens, each one of:
//   *              — every event (including future / unknown ones)
//   <type>.*       — every event under a type (fnmatch, e.g. app.* )
//   <type>.<event> — a single event (e.g. app.create, team.member.add)

export type AuditScopeKey = "user" | "team" | "platform";

// type → list of event names (names may themselves contain dots).
export const AUDIT_EVENT_CATALOG: Record<
  AuditScopeKey,
  Record<string, string[]>
> = {
  user: {
    user: [
      "register",
      "login",
      "login.failed",
      "logout",
      "profile.update",
      "password.change",
      "password.change_failed",
      "avatar.upload",
      "readme.update",
      "readme.sync",
      "account.delete_failed",
      "restriction.converted",
      "email.add",
      "email.remove",
      "email.set_primary",
      "email.verified",
      "email.verification_resent",
      "email.verify_code_requested",
      "email.verification_expired",
      "totp.setup",
      "totp.enable",
      "totp.verify_failed",
      "totp.remove",
      "totp.remove_failed",
      "totp.backup_codes_regenerate",
      "totp.backup_codes_failed",
      "passkey.add",
      "passkey.add_failed",
      "passkey.verify",
      "passkey.verify_failed",
      "passkey.remove",
      "session.revoke",
      "sessions.revoke_all",
      "token.create",
      "token.revoke",
      "gpg_key.add",
      "gpg_key.delete",
      "connection.add",
      "connection.refresh",
      "connection.refresh_failed",
      "connection.remove",
      "notifications.update",
      "notification_ruleset.create",
      "notification_ruleset.update",
      "notification_ruleset.delete",
      "team.join",
      "team.removed",
      "team.role_change",
      "team.visibility_update",
      "notice.dismiss",
    ],
    app: [
      "create",
      "update",
      "delete",
      "transfer",
      "authorized",
      "revoked",
      "secret.rotate",
      "webhook.create",
      "webhook.update",
      "webhook.delete",
      "webhook.test",
      "scope_definition.create",
      "scope_definition.update",
      "scope_definition.delete",
      "scope_access_rule.create",
      "scope_access_rule.delete",
      "access_rule.create",
      "access_rule.delete",
      "saml.configure",
      "saml.delete",
      "oauth.pkce_plain_used",
    ],
    oauth: [
      "authorize",
      "authorize.deny",
      "revoke",
      "consent.update",
      "par.create",
      "device.authorize_start",
      "token.issue",
      "token.revoke",
      "token.replay_detected",
      "2fa.challenge_create",
      "2fa.authorize",
      "2fa.deny",
      "2fa.failed",
      "2fa.sudo_revoke",
      "2fa.verify",
    ],
    saml: [
      "authorize.deny",
      "logout",
      "profile.create",
      "profile.update",
      "profile.share",
      "profile.delete",
    ],
    team: [
      "create",
      "delete",
      "member.add",
      "member.role_change",
      "member.leave",
      "member.remove",
      "member.groups_change",
      "ownership.transfer",
    ],
    domain: [
      "add",
      "verify",
      "verify_failed",
      "reverify_failed",
      "delete",
      "transfer",
      "share",
    ],
    proxy: ["image.register"],
    platform: ["init"],
    audit: ["export"],
    webhook: ["create", "update", "delete", "test"],
    // Written into the user's own scope when a site administrator acts on
    // the account — the events an account holder most wants pushed at them.
    admin: [
      "user.update",
      "user.sessions_terminate",
      "user.password_set",
      "user.2fa_reset",
      "user.totp_removed",
      "user.passkey_removed",
      "user.token_revoked",
      "user.connection_removed",
      "user.gpg_key_removed",
      "user.email_verified",
      "user.primary_email_changed",
      "user.email_removed",
      "user.domain_removed",
      "user.authorization_revoked",
      "user.notification_rulesets_cleared",
      "user.converted",
      "user.saml",
      "session.revoke",
      "revoke.user_grants",
      "revoke.app",
      "app.update",
      "app.transfer",
      "app.saml",
      "domain.force_verify",
      "domain.unverify",
      "domain.delete",
    ],
  },
  team: {
    team: [
      "create",
      "subteam.create",
      "update",
      "delete",
      "member.add",
      "member.invite_register",
      "member.role_change",
      "member.leave",
      "member.remove",
      "member.account_deleted",
      "member.restriction_lifted",
      "ownership.transfer",
      "group.create",
      "group.update",
      "group.delete",
      "member.groups_change",
      "invite.create",
      "invite.update",
      "invite.enable",
      "invite.disable",
      "invite.revoke",
      "oauth.scope_grant",
    ],
    user: ["register.failed"],
    app: [
      "create",
      "update",
      "delete",
      "transfer",
      "authorized",
      "revoked",
      "secret.rotate",
      "webhook.create",
      "webhook.update",
      "webhook.delete",
      "webhook.test",
      "scope_definition.create",
      "scope_definition.update",
      "scope_definition.delete",
      "scope_access_rule.create",
      "scope_access_rule.delete",
      "access_rule.create",
      "access_rule.delete",
      "saml.configure",
      "saml.delete",
      "oauth.pkce_plain_used",
    ],
    oauth: [
      "par.create",
      "device.authorize_start",
      "token.issue",
      "token.revoke",
      "token.replay_detected",
      "2fa.challenge_create",
      "2fa.authorize",
      "2fa.deny",
      "2fa.verify",
    ],
    saml: ["authorize.deny"],
    domain: [
      "add",
      "verify",
      "verify_failed",
      "reverify_failed",
      "delete",
      "transfer",
      "share",
    ],
    audit: ["export"],
    webhook: ["create", "update", "delete", "test"],
    admin: [
      "app.update",
      "app.transfer",
      "app.saml",
      "revoke.app",
      "domain.force_verify",
      "domain.unverify",
      "domain.delete",
      "team.delete",
      "team.invite_registration",
      "team.saml",
      "team.dissolve_started",
      "team.dissolve_cancelled",
      "team.dissolve_completed",
      "team_invite.revoke",
      "scope_grant.revoke",
      "user.converted",
      "notice.create",
      "notice.update",
      "notice.publish",
      "notice.unpublish",
      "notice.delete",
    ],
  },
  platform: {
    platform: ["init"],
    user: ["register", "register.failed", "account.deleted"],
    admin: [
      "app.update",
      "app.transfer",
      "app.saml",
      "config.update",
      "test_email",
      "test_email_receiving",
      "user.update",
      "user.delete",
      "user.sessions_terminate",
      "user.password_set",
      "user.2fa_reset",
      "user.totp_removed",
      "user.passkey_removed",
      "user.token_revoked",
      "user.connection_removed",
      "user.gpg_key_removed",
      "user.email_verified",
      "user.primary_email_changed",
      "user.email_removed",
      "user.domain_removed",
      "user.authorization_revoked",
      "user.converted",
      "user.notification_rulesets_cleared",
      "user.saml",
      "users.bulk_activate",
      "users.bulk_deactivate",
      "users.bulk_delete",
      "team.delete",
      "team.invite_registration",
      "team.saml",
      "team.dissolve_started",
      "team.dissolve_cancelled",
      "team.dissolve_completed",
      "team_invite.revoke",
      "scope_grant.revoke",
      "session.revoke",
      "domain.force_verify",
      "domain.unverify",
      "domain.delete",
      "revoke.all_sessions",
      "revoke.app",
      "revoke.user_grants",
      "image_proxy.delete",
      "sweep_image_proxy",
      "migrate_image_proxy",
      "migrate_teams_as_users",
      "migrate_recovery_codes",
      "secrets.migrate",
      "d1_secrets.migrate",
      "audit.migrate_legacy_webhooks",
      "db.query.read",
      "db.query.write",
      "db.query.error",
      "db.row.insert",
      "db.row.update",
      "db.row.delete",
      "kv.read",
      "kv.write",
      "kv.delete",
      "kv.purge",
      "maintenance.run",
      "maintenance.error",
      "notice.create",
      "notice.update",
      "notice.publish",
      "notice.unpublish",
      "notice.delete",
      "legal.publish",
      "legal.update",
      "legal.unpublish",
      "reset.request",
      "reset.cancel",
      "reset.confirm",
    ],
    invite: ["create", "update", "enable", "disable", "revoke"],
    oauth_source: ["create", "update", "delete", "migrate"],
    // Elevated admin actions on teams, apps, and domains are mirrored to platform scope.
    team: [
      "create",
      "subteam.create",
      "update",
      "delete",
      "member.add",
      "member.role_change",
      "member.leave",
      "member.remove",
      "ownership.transfer",
      "group.create",
      "group.update",
      "group.delete",
      "member.groups_change",
      "invite.create",
      "invite.update",
      "invite.enable",
      "invite.disable",
      "invite.revoke",
      "oauth.scope_grant",
    ],
    app: [
      "create",
      "update",
      "delete",
      "transfer",
      "secret.rotate",
      "webhook.create",
      "webhook.update",
      "webhook.delete",
      "webhook.test",
      "scope_definition.create",
      "scope_definition.update",
      "scope_definition.delete",
      "scope_access_rule.create",
      "scope_access_rule.delete",
      "access_rule.create",
      "access_rule.delete",
      "saml.configure",
      "saml.delete",
    ],
    domain: ["add", "verify", "verify_failed", "delete", "transfer", "share"],
    audit: ["export"],
    webhook: ["create", "update", "delete", "test"],
  },
};

export function scopeKeyFromBase(base: string): AuditScopeKey {
  if (base === "platform") return "platform";
  if (base.startsWith("team")) return "team";
  return "user";
}

export interface EventSelection {
  all: boolean;
  // fully-qualified leaf keys, e.g. "app.create"
  leaves: Set<string>;
}

export type ParseResult =
  | { ok: true; selection: EventSelection }
  | { ok: false; reason: "format" | "unknown"; token: string };

const TYPE_TOKEN = /^[a-z_]+$/;
const GLOB_TOKEN = /^[a-z0-9_.*?]+$/;

function matchGlob(pattern: string, text: string): boolean {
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

/** Parse a filter string into a checkbox selection, validating every token. */
export function parseEvents(raw: string, scope: AuditScopeKey): ParseResult {
  const catalog = AUDIT_EVENT_CATALOG[scope];
  const tokens = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const leaves = new Set<string>();
  let all = false;

  for (const token of tokens) {
    if (token === "*") {
      all = true;
      continue;
    }
    if (token.includes("*") || token.includes("?")) {
      if (!GLOB_TOKEN.test(token))
        return { ok: false, reason: "format", token };
      let matched = 0;
      for (const [type, events] of Object.entries(catalog)) {
        for (const e of events) {
          const full = `${type}.${e}`;
          if (matchGlob(token, full)) {
            leaves.add(full);
            matched++;
          }
        }
      }
      if (matched === 0) return { ok: false, reason: "unknown", token };
      continue;
    }
    const dot = token.indexOf(".");
    if (dot <= 0) return { ok: false, reason: "format", token };
    const type = token.slice(0, dot);
    const event = token.slice(dot + 1);
    if (!TYPE_TOKEN.test(type) || !event)
      return { ok: false, reason: "format", token };
    if (!(type in catalog)) return { ok: false, reason: "unknown", token };
    if (!catalog[type].includes(event))
      return { ok: false, reason: "unknown", token };
    leaves.add(`${type}.${event}`);
  }

  return { ok: true, selection: { all, leaves } };
}

/** True when every event under `type` is present in the selection. */
export function isTypeFullySelected(
  selection: EventSelection,
  type: string,
  scope: AuditScopeKey,
): boolean {
  const events = AUDIT_EVENT_CATALOG[scope][type] ?? [];
  return (
    events.length > 0 &&
    events.every((e) => selection.leaves.has(`${type}.${e}`))
  );
}

/** True when some (but not necessarily all) events under `type` are selected. */
export function isTypePartiallySelected(
  selection: EventSelection,
  type: string,
  scope: AuditScopeKey,
): boolean {
  const events = AUDIT_EVENT_CATALOG[scope][type] ?? [];
  return events.some((e) => selection.leaves.has(`${type}.${e}`));
}

/** Collapse a selection back to the shortest set of filter tokens. */
function selectionToEvents(
  selection: EventSelection,
  scope: AuditScopeKey,
): string[] {
  if (selection.all) return ["*"];
  const catalog = AUDIT_EVENT_CATALOG[scope];
  const out: string[] = [];
  for (const type of Object.keys(catalog)) {
    const events = catalog[type];
    const selected = events.filter((e) => selection.leaves.has(`${type}.${e}`));
    if (selected.length === 0) continue;
    if (selected.length === events.length) out.push(`${type}.*`);
    else for (const e of selected) out.push(`${type}.${e}`);
  }
  return out;
}

export function selectionToString(
  selection: EventSelection,
  scope: AuditScopeKey,
): string {
  return selectionToEvents(selection, scope).join(", ");
}
