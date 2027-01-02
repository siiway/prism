import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  AUDIT_EVENT_CATALOG,
  parseEvents,
  type AuditScopeKey,
} from "../src/web/lib/auditEvents";

const WORKER_DIR = path.resolve(import.meta.dir, "../src/worker");

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

/** Collect static audit action literals emitted anywhere under src/worker. */
function collectEmittedActions(): Set<string> {
  const actions = new Set<string>();
  const actionProp = /action:\s*"([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)"/g;
  const helperPatterns = [
    /auditAdmin\([^,]+,\s*"([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)"/g,
    /auditTeam\([^,]+,\s*[^,]+,\s*"([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)"/g,
    /auditOps\([^,]+,\s*"([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)"/g,
    /auditDb\([^,]+,\s*"([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)"/g,
    /auditKv\([^,]+,\s*"([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)"/g,
    /auditNotice\([^,]+,\s*"([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)"/g,
    /auditAppLifecycle\([^,]+,\s*"([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)"/g,
    /recordWebhookLifecycle\([^,]+,\s*[^,]+,\s*[^,]+,\s*[^,]+,\s*"([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)"/g,
  ];
  const adminUserPattern =
    /auditUser\([^,]+,\s*[^,]+,\s*[^,]+,\s*"([a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+)"/g;
  const domainEventPattern =
    /recordDomainEvent\([^,]+,\s*"(added|verified|deleted)"/g;
  const domainEventMap = {
    added: "domain.add",
    verified: "domain.verify",
    deleted: "domain.delete",
  } as const;

  for (const file of walkTs(WORKER_DIR)) {
    const src = fs.readFileSync(file, "utf8");
    for (const m of src.matchAll(actionProp)) actions.add(m[1]);
    for (const re of helperPatterns) {
      for (const m of src.matchAll(re)) actions.add(m[1]);
    }
    for (const m of src.matchAll(adminUserPattern))
      actions.add(`admin.${m[1]}`);
    for (const m of src.matchAll(domainEventPattern))
      actions.add(domainEventMap[m[1] as keyof typeof domainEventMap]);
  }
  return actions;
}

describe("audit event catalog", () => {
  test("includes team invite and member-group writes", () => {
    expect(AUDIT_EVENT_CATALOG.team.team).toContain("invite.create");
    expect(AUDIT_EVENT_CATALOG.team.team).toContain("invite.revoke");
    expect(AUDIT_EVENT_CATALOG.team.team).toContain("invite.update");
    expect(AUDIT_EVENT_CATALOG.team.team).toContain("group.create");
    expect(AUDIT_EVENT_CATALOG.team.team).toContain("member.groups_change");
    expect(parseEvents("team.invite.create", "team").ok).toBe(true);
  });

  test("includes site invite writes", () => {
    expect(AUDIT_EVENT_CATALOG.platform.invite).toContain("update");
    expect(parseEvents("invite.*", "platform").ok).toBe(true);
  });

  test("includes elevated resource actions in both scope catalogs", () => {
    expect(parseEvents("admin.app.update", "user").ok).toBe(true);
    expect(parseEvents("admin.app.update", "team").ok).toBe(true);
    expect(parseEvents("admin.team.invite_registration", "team").ok).toBe(true);
    expect(parseEvents("admin.team.invite_registration", "platform").ok).toBe(
      true,
    );
  });

  test("includes registration, OAuth, SAML, and security actions", () => {
    expect(parseEvents("user.register", "user").ok).toBe(true);
    expect(parseEvents("user.register", "platform").ok).toBe(true);
    expect(parseEvents("user.register.failed", "platform").ok).toBe(true);
    expect(parseEvents("user.register.failed", "team").ok).toBe(true);
    expect(parseEvents("oauth.token.issue", "user").ok).toBe(true);
    expect(parseEvents("oauth.token.replay_detected", "user").ok).toBe(true);
    expect(parseEvents("oauth.2fa.authorize", "user").ok).toBe(true);
    expect(parseEvents("saml.profile.create", "user").ok).toBe(true);
    expect(parseEvents("admin.reset.confirm", "platform").ok).toBe(true);
    expect(parseEvents("platform.init", "platform").ok).toBe(true);
    expect(parseEvents("audit.export", "user").ok).toBe(true);
    expect(parseEvents("audit.export", "team").ok).toBe(true);
    expect(parseEvents("audit.export", "platform").ok).toBe(true);
    expect(parseEvents("webhook.test", "user").ok).toBe(true);
    expect(parseEvents("webhook.test", "team").ok).toBe(true);
    expect(parseEvents("webhook.test", "platform").ok).toBe(true);
    expect(parseEvents("team.member.*", "team").ok).toBe(true);
    expect(parseEvents("*.failed", "user").ok).toBe(true);
    expect(parseEvents("app.create", "platform").ok).toBe(true);
    expect(parseEvents("team.update", "platform").ok).toBe(true);
    expect(parseEvents("domain.transfer", "platform").ok).toBe(true);
  });

  test("has no duplicate entries and every event parses cleanly", () => {
    for (const scope of ["user", "team", "platform"] as AuditScopeKey[]) {
      const catalog = AUDIT_EVENT_CATALOG[scope];
      for (const [type, events] of Object.entries(catalog)) {
        expect(new Set(events).size).toBe(events.length);
        for (const event of events) {
          const full = `${type}.${event}`;
          expect(parseEvents(full, scope).ok).toBe(true);
        }
      }
    }
  });

  test("covers every audit action emitted in src/worker", () => {
    const allCatalogActions = new Set<string>();
    for (const scope of ["user", "team", "platform"] as AuditScopeKey[]) {
      for (const [type, events] of Object.entries(AUDIT_EVENT_CATALOG[scope])) {
        for (const event of events) allCatalogActions.add(`${type}.${event}`);
      }
    }

    const emitted = collectEmittedActions();
    expect(emitted.size).toBeGreaterThan(80);
    const missing = [...emitted]
      .filter((a) => !allCatalogActions.has(a))
      .sort();
    expect(missing).toEqual([]);
  });
});
