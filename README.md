# Prism

[中文](./README.zh-CN.md)

A self-hosted identity platform built on Cloudflare Workers, for apps that use OAuth 2.0, OpenID Connect or SAML 2.0. Deploy globally in minutes with zero servers.

## Features

- **OAuth 2.0 + OpenID Connect** — authorization code + PKCE, RS256 ID tokens, introspection / revocation, UserInfo, Discovery, JWKS
- **SAML 2.0 identity provider** — sign in to apps that only speak SAML: metadata, signed assertions, per-app ACS URLs and NameID
- **Step-up 2FA** — server-initiated, action-pinned re-confirmation with sudo grace windows for sensitive operations
- **Social & federated login** — GitHub, Google, Microsoft, Discord, Telegram, X, Cloudflare, Generic OIDC, Generic OAuth 2 — multiple sources of the same type
- **Multi-factor auth** — multiple TOTP authenticators per account, passkeys (WebAuthn), GPG keys (incl. ML-DSA), backup codes
- **Teams** — shared ownership of apps and domains, roles, invites, transfer-ownership, site-floor join requirements
- **App registry** — users register and manage their own apps (OAuth and SAML); admins can verify; cross-app permission scopes
- **Domain verification** — DNS TXT, HTML meta, or `.well-known` — pick per domain, auto re-verify
- **Bot protection** — Cloudflare Turnstile, hCaptcha, reCAPTCHA v3, GeeTest or Cap (proof-of-work); also gates 2FA confirmations
- **Webhooks & notifications** — user + admin webhooks, app event streams (webhook / SSE / WebSocket), email + Telegram notifications with a rule engine
- **Public profiles** — opt-in `/u/<username>` and `/t/<team-id>` pages with per-field visibility, GPG keys, GitHub README sync
- **Encrypted at rest** — AES-GCM envelope + keyed HMAC, rooted in a Cloudflare Secrets Store binding
- **Admin panel** — user/app/team moderation, audit log, login errors, full site config
- **Customizable** — site name, icon, accent color, custom CSS, email provider, captcha provider
- **Edge-native + SSR** — Cloudflare Workers + D1 + KV + R2, server-side rendered React 19, no servers

## Stack

| Layer            | Technology                     |
| ---------------- | ------------------------------ |
| Runtime          | Cloudflare Workers             |
| Router           | Hono v4                        |
| Database         | Cloudflare D1 (SQLite)         |
| Cache / Sessions | Cloudflare KV                  |
| File storage     | Cloudflare R2                  |
| Frontend         | React 19 + FluentUI v9         |
| Routing          | React Router v7                |
| State            | Zustand v5 + TanStack Query v5 |

## Quick Start

You need [Bun](https://bun.sh) and a Cloudflare account (the free tier is enough).

```bash
git clone https://github.com/siiway/prism
cd prism/app
bun install
bun run setup
```

Setup signs you in to Cloudflare, asks for your URL, creates the database and storage, and deploys. Open your URL to create the admin account. See [Getting Started](https://docs.siiway.org/prism/getting-started) for details.

To update, in `app/`: `git pull`, `bun install`, `bun run deploy`.

To work on Prism itself, see [CONTRIBUTING.md](./.github/CONTRIBUTING.md).

## Documentation

- [Getting Started](https://docs.siiway.org/prism/getting-started) — full setup walkthrough
- [Configuration](https://docs.siiway.org/prism/configuration) — all site config keys + Wrangler bindings
- [Admin Guide](https://docs.siiway.org/prism/admin) — managing users, apps, teams, and settings
- [API Reference](https://docs.siiway.org/prism/api) — REST API documentation
- [OAuth / OIDC Guide](https://docs.siiway.org/prism/oauth) — integrating Prism as an identity provider
- [SAML Guide](https://docs.siiway.org/prism/saml) — signing in to apps that use SAML 2.0
- [Teams](https://docs.siiway.org/prism/teams) — shared ownership of apps and domains
- [Notifications](https://docs.siiway.org/prism/notifications) — email and Telegram notification rules
- [Audit Logs](https://docs.siiway.org/prism/audit-logs) and [App Notifications](https://docs.siiway.org/prism/app-notifications) — audit webhooks and app event streams
- [Cross-App Permissions](https://docs.siiway.org/prism/app-permissions) — exposing scopes to other apps
- [Personal Access Tokens](https://docs.siiway.org/prism/personal-access-tokens) and [Public Profiles](https://docs.siiway.org/prism/public-profile)

## License

GNU General Public License 3.0, see [LICENSE](./LICENSE). Third-party licenses are in [NOTICE.md](./NOTICE.md).
