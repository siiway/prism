# Audit Logs (Transparent Control)

> This document was written by AI and has been manually reviewed.

Prism records security-relevant actions in an append-only audit log split across three scopes. Each scope is visible only to the people responsible for it, and each has its own real-time webhooks.

| Scope                            | Who can view                           | What it records                                                                                       |
| -------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| **Transparent User Control**     | the user, and site admins              | their own sign-ins, authorizations, revokes and account changes, plus authorizations of apps they own |
| **Transparent Team Control**     | team owner / co-owner, and site admins | every edit and membership change in the team, plus authorizations of apps the team owns               |
| **Transparent Platform Control** | platform admins                        | every admin operation                                                                                 |

## Where to find it

- **User** — Dashboard → **Notifications → Audit log**.
- **Team** — the team page → **Audit log** tab.
- **Platform** — Admin panel → **Audit log**.
- **Any user, as an admin** — Admin → Users → Manage → **Audit**.

A site administrator can read every scope. When an admin acts on a team or an account, the entry is written into _that_ scope's log, marked `site_admin: true`, so the people affected can see what was done.

## Export

Every scope can be exported, in CSV or JSON, with the same filters as the table you're looking at: `GET /api/audit/<scope>/export?format=csv|json`. Exports are capped at 10,000 events.

Paging uses `GET /api/audit/<scope>/events?page=<n>`: `limit` sets the page
size (1–100, 50 by default), `sort=asc` returns the oldest events first, and
the response reports the size it used as `page_size`.

## What each event shows

- **Time** — when it happened.
- **Actor** — who did it. Hover to see the ID.
- **Action** — a stable identifier such as `user.login` or `team.member.add`.
- **Resource** — what it affected, by name. Hover for the type and ID.
- **Request IP** — a shortened prefix; hover for the full address.
- **Client** — the client type; hover for the full User-Agent.
- **Inspect** — opens the full event, including its raw metadata.

## Filtering

Every audit panel has a **time-range** filter and an **action** filter. Clicking the actor, action or resource in a row sets that filter. **Clear filters** resets them.

### The platform log

**Admin → Audit log** (Transparent Platform Control) behaves like the rest of the
platform's lists:

- **Filters** start with one **Add filter** button. Add as many conditions as
  you need — time range, action, actor or resource — each a
  `field operator value` row you can edit or remove. Conditions combine with
  **and**; every one can be cleared at once.
- The endpoint matches actor, resource and action **exactly**, so a condition
  it can't apply (such as "actor contains") is named under the toolbar and left
  off rather than returning rows that don't match. Time ranges and the
  **action** and **time range** pickers next to the filter button narrow it the
  same way.
- Wildcards match the entire text field: `*` matches any number of characters, `?` matches one. You can also filter for missing actors or resources.
- **Columns** can be moved by dragging a header or pressing Alt + Left or Right on it. Use **Display options** to hide or reset columns;
  dragging a divider resizes only the column on its left and shifts the following columns together. Scroll horizontally on narrow screens. Double-click to restore the default width. Time and action always stay.
- **Sort** by the **time** heading: newest first, oldest first, then the
  default. The other columns show no sort arrow because the endpoint orders by
  time only.
- **Paging** shows the range and page you're on, lets you pick 25, 50 or 100
  rows, jump to the first or last page, and type a page number.
- Your column layout, rows per page and sort order are remembered in this
  browser only.
- A row opens the full event in a drawer from the right; its buttons narrow the
  log to the same action, actor or resource.

The user, team and per-user logs keep the simpler filter row and dialog.

## Webhooks

Each panel has an **Edit webhooks** button that opens the webhook manager. Webhooks push that scope's events to an outside destination in real time. Each has an **Events** field: a comma-separated list of action names, or `*` for everything in the scope.

### Discord

Fill in a **Webhook URL**. Events arrive as embed cards.

### Telegram

Fill in a **Bot Token**, and optionally a **Chat ID** and **Thread ID**. Messages are sent as formatted HTML.

### General Webhook

Fill in a **URL**, **Method** (`GET` or `POST`), **Headers** (a JSON object) and a **Body** (for `POST`). Any of them can include these placeholders:

| Placeholder       | Value                      |
| ----------------- | -------------------------- |
| `{id}`            | event ID                   |
| `{action}`        | action identifier          |
| `{actor_id}`      | acting user ID             |
| `{actor_name}`    | acting user's display name |
| `{resource_type}` | resource type              |
| `{resource_id}`   | resource ID                |
| `{resource_name}` | resource name              |
| `{ip}`            | full request IP            |
| `{user_agent}`    | full request User-Agent    |
| `{timestamp}`     | Unix timestamp             |
| `{metadata}`      | JSON-encoded metadata      |
| `{summary}`       | a one-line summary         |

## Moving from the old webhook system

The earlier instance and user webhooks were replaced by this system. Admins can import them from **Admin → Maintenance → Danger zone → Migrate legacy webhooks**; each becomes a General Webhook in the matching scope. It's safe to run more than once.
