/// <reference types="@cloudflare/workers-types" />

// The Worker's bindings and vars. Kept by hand: when you add a binding or var
// to wrangler.jsonc, add it here too.

interface Env {
  // D1 Database
  DB: D1Database;
  // KV Namespaces
  KV_SESSIONS: KVNamespace;
  KV_CACHE: KVNamespace;
  // R2 Bucket (optional — omit binding to disable file uploads)
  R2_ASSETS?: R2Bucket;
  // Optional Cloudflare Images binding used to normalize raster avatars.
  IMAGES?: ImagesBinding;
  // Static assets (auto-provided by CF when `assets` dir is configured)
  ASSETS?: Fetcher;
  // Vars
  APP_URL: string;
  // When set to "true" / "1" / "yes" / "on", attach `X-Robots-Tag: noindex` to
  // Worker-handled responses (SSR pages and API endpoints). Static assets
  // served directly by Workers Assets need a `_headers` rule.
  NOINDEX?: string;
  // Gate the Admin Panel "Reset everything" command. Disabled by default
  // (irreversibly destructive). Set to "true" / "1" / "yes" in
  // wrangler.jsonc vars to expose the button in the admin UI.
  ENABLE_RESET?: string;
  // When set to "true" / "1" / "yes", skip the one-week cooldown between
  // requesting a reset and being allowed to confirm it. 2FA is still
  // required even when this is set.
  NO_RESET_COOLDOWN?: string;
  // Comma / semicolon / whitespace separated list of usernames
  // that cannot be deleted.
  LOCKDOWN_USERS?: string;
  // Comma / semicolon / whitespace separated list of team names
  // that cannot be deleted.
  LOCKDOWN_TEAMS?: string;
  // Availability of Admin Panel → Database (direct D1 access).
  // OFF by default: unset, "off" (or "false" / "0" / "no" / "disabled" /
  // "none") and anything unrecognised all remove the surface entirely — the
  // endpoints 404 and the tab disappears. "read-only" (or "readonly" /
  // "read") allows browsing and SELECT but refuses every write. "full" (or
  // "on" / "true" / "1") is unrestricted, except that the audit log is
  // append-only from this console at every setting.
  D1_CONSOLE?: string;
  // Availability of the key-value browser inside Admin Panel → Database.
  // Same values as D1_CONSOLE. Unset follows D1_CONSOLE — the two are windows
  // onto the same instance's storage, so a setting for one is a statement
  // about both unless this one says otherwise. With neither set, both are off.
  KV_CONSOLE?: string;
  // Cloudflare Secrets Store binding for the master encryption key used to
  // wrap OAuth client secrets, OAuth source credentials, and other
  // sensitive site_config fields at rest in D1. Optional — when unset the
  // worker stores those fields in plaintext (legacy behaviour). The
  // stored secret value must be a 32-byte AES-GCM key encoded as
  // base64url. See Admin Panel → Settings → Danger Zone → "Migrate
  // secrets to Secret Store" for the migration flow.
  SECRETS_KEY?: SecretsStoreSecret;
}
