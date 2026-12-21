---
title: Audit Logs
description: Append-only security audit logs across user, team, and platform scopes, with CSV/JSON exports and real-time webhooks.
---

# Audit Logs (Transparent Control)

> This document was written by AI and has been manually reviewed.

Prism records security-relevant actions in an append-only audit log split across three scopes. Each scope is visible only to the people responsible for it, and each has its own real-time webhooks.

| Scope                            | Who can view                           | What it records                                                                                                                                                                                                                                                                                                       |
| -------------------------------- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Transparent User Control**     | the user, and site admins              | registrations, sign-ins (and failed sign-ins), logouts, 2FA/TOTP/passkeys/GPG/email verification, social connections, profile/settings/tokens/notifications, personal apps and domains, OAuth/SAML authorizations/tokens/step-up 2FA, team membership changes affecting the account, and admin actions on the account |
| **Transparent Team Control**     | team owner / co-owner, and site admins | team and sub-team lifecycle, invites (including invite-based registrations), membership/role/group changes, team apps (including webhooks, scope definitions, access rules, SAML, and OAuth grants), team domains, and admin actions on the team                                                                      |
| **Transparent Platform Control** | platform admins                        | instance setup, user registrations (and failed registrations), account deletions, site configuration, OAuth sources, site invites, notices, legal pages, mass revocations, D1/KV console operations, maintenance jobs, secret migrations, and instance reset events                                                   |

## Where to find it

- **User** — sidebar → **Audit log**.
- **Team** — the team page → **Audit log** tab.
- **Platform** — Admin panel → **Audit log**.
- **Any user, as an admin** — Admin → Users → Manage → **Audit**.

A site administrator can read every scope. When an admin acts on a team, user account, app, or domain, the entry is mirrored into the affected user or team scope and marked `site_admin: true`, so the people affected can see what was done.

## Export

Every scope can be exported, in CSV or JSON, with the same filters and sort order as the table you're looking at: `GET /api/audit/<scope>/export?format=csv|json`. Exports are capped at 10,000 events and are themselves recorded as `audit.export` events (including the format, count, and active filters; admin exports of another user's log are mirrored to platform scope).

Paging uses `GET /api/audit/<scope>/events?page=<n>`: `limit` sets the page size (1–100, 50 by default, returned as `page_size`), and `sort=asc` returns the oldest events first.

## What each event shows

- **Time** — when it happened.
- **Actor** — who did it (username, or OAuth `client_id` for app-authenticated actions). Hover to see the ID.
- **Action** — a stable identifier such as `user.register`, `user.login`, `oauth.token.issue`, or `team.member.add`.
- **Resource** — what it affected, by name. Hover for the type and ID.
- **Request IP** — redacted to the first two IPv4 octets (`203.0.*`) or IPv6 groups (`2001:db8:*`) everywhere (table, inspect dialog, exports, and webhooks).
- **Client** — the client type; hover for the full User-Agent.
- **Inspect** — opens the full event, including its Event ID, structured captcha and before/after diff views when present, and raw JSON metadata (with copy buttons and IP fields redacted).

### Detailed metadata

Events carry structured context tailored to each operation:

- **Captcha verification** — registration (`user.register` / `user.register.failed`), sign-in (`user.login` / `user.login.failed`), email verification resends, and step-up 2FA (`oauth.2fa.authorize` / `oauth.2fa.failed`) record a `captcha` object detailing the configured providers, the provider used (or `none` when disabled), whether it passed, and provider-specific non-secret telemetry:
  - **Turnstile** — endpoint variant (`global` or `china`), hostname, action, challenge timestamp, and error codes on failure.
  - **Cap** — mode (`embedded` or `external`), PoW protocol (`sha256`, `hashwx`, or `rsw`), difficulty/count parameters, instrumentation and automated-browser blocking flags, and external endpoint origin.
  - **GeeTest** — `lot_number`, `gen_time`, fail-open policy, whether the check failed open, and reason.
  - **reCAPTCHA / hCaptcha** — hostname, action, score (reCAPTCHA), credit flag (hCaptcha), challenge timestamp, and error codes.
- **Before/after diffs** — profile, team, app, invite, notice, OAuth source, and site-config updates record changed field names and previous/new values, with secret fields masked as `***` (or `""` when cleared).
- **Authentication provenance** — requests record `auth_via` (`session`, `pat`, `oauth_jwt`, `oauth_opaque`, `app_self`, or `registration_access_token`) along with token/PAT/client identifiers so browser sessions, API tokens, and OAuth apps are clearly distinguishable.
- **Secrets are never logged** — passwords, password hashes, client secrets, plaintext access/refresh/PAT tokens, invite link tokens, backup codes, and unredacted IP addresses are never written to audit events.

## Filtering and sorting

Every audit panel supports:

- **Search** (`q`) — full-text search across action, actor, resource, redacted IP prefix, User-Agent, and metadata.
- **Time range** (`from`, `to`) — preset ranges (`24h`, `7d`, `30d`) or a custom window.
- **Action** (`action`) — exact match or `*` / `?` wildcards (for example `oauth.*` or `*.failed`), with group suggestions in the combobox.
- **Actor / resource / auth filters** (`actor`, `actor_id`, `resource`, `resource_type`, `resource_id`, `auth_via`, `site_admin=1`) — also available as one-click buttons inside the event inspector.
- **Structured `filters`** — optional JSON array of `{ field, operator, values }` conditions. Supported fields are `actor`, `resource`, `action`, `resource_type` (operators: `eq`, `ne`, `contains`, `notContains`, `prefix`, `wildcard`, `in`, `notIn`, `empty`, `notEmpty`) and `ip` (clamped prefix-only: `prefix`, `empty`, `notEmpty`).
- **Sorting & page size** — click the **Time** header to switch between newest first and oldest first (`sort=asc|desc`), and choose 25, 50, or 100 rows per page (`limit`).

**Clear filters** resets all active filters.

## Webhooks

Each panel has a **Webhooks** button that opens the webhook manager. Webhooks push that scope's events to an outside destination in real time. Each has an **Events** field: a comma-separated list of action names, prefix wildcards such as `app.*` or `team.member.*`, or `*` for everything in the scope, plus a searchable event picker, an **Active** switch, and a **Send test** button (`POST /api/audit/<scope>/webhooks/:id/test`) that delivers a `webhook.test` event immediately and updates the last-delivery status.

### Discord

Fill in a **Webhook URL**. Events arrive as color-coded embed cards (red for failures/alerts, amber for deletions/revocations/admin overrides, green for creations/verifications/tests) including location, auth context, and summary details when available.

### Telegram

Fill in a **Bot Token**, and optionally a **Chat ID** and **Thread ID**. Messages are sent as formatted HTML including location, auth context, and summary details when available.

### General Webhook

Fill in a **URL**, **Method** (`GET` or `POST`), **Headers** (a JSON object) and a **Body** (for `POST`). Any of them can include these placeholders:

| Placeholder       | Value                                          |
| ----------------- | ---------------------------------------------- |
| `{id}`            | event ID                                       |
| `{scope}`         | audit scope (`user`, `team`, or `platform`)    |
| `{scope_id}`      | scope owner ID (empty for `platform`)          |
| `{action}`        | action identifier                              |
| `{actor_id}`      | acting user or app ID                          |
| `{actor_name}`    | acting username (or client ID for app actions) |
| `{resource_type}` | resource type                                  |
| `{resource_id}`   | resource ID                                    |
| `{resource_name}` | resource name                                  |
| `{ip}`            | redacted request IP                            |
| `{ip_geo}`        | raw Cloudflare geolocation JSON (if available) |
| `{location}`      | formatted `City, Region, Country` location     |
| `{user_agent}`    | full request User-Agent                        |
| `{timestamp}`     | Unix timestamp                                 |
| `{metadata}`      | JSON-encoded metadata                          |
| `{summary}`       | a one-line summary                             |

## Moving from the old webhook system

The earlier instance and user webhooks were replaced by this system. Admins can import them from **Admin → Maintenance → Danger zone → Migrate legacy webhooks**; each becomes a General Webhook in the matching scope. It's safe to run more than once.
