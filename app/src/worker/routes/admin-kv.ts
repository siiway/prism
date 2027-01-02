// Direct KV access for site administrators.
//
// The companion to the D1 console. Most of what makes an instance behave the
// way it does on a given day is not in the database at all — the debug
// switches, pending social-confirmation and 2FA handoffs, the sudo grants, the
// pending site reset — it is in KV, where nothing renders it and no endpoint
// lists it.
//
// Two things differ from the D1 side.
//
// First, KV has no schema, so there is nothing to resolve a key against.
// Keys are opaque strings and are only ever passed to the KV binding, never
// interpolated into anything that parses them.
//
// Second, and the reason this file is more careful than its size suggests:
// KV_SESSIONS holds the JWT signing key. Reading it is equivalent to being
// able to mint a session for any account on the instance — which is the one
// power this admin surface deliberately does not offer, because a forged
// session launders an operator's actions into someone else's history and no
// amount of logging at the point of issue fixes what the rest of the system
// then records. So the values of key-material entries are withheld and
// writing to them is refused. Deleting one is allowed: that is rotation, it
// is loud, and the next request regenerates the key.
//
// Mounted under /api/admin, which already sits behind requireAdmin.

import { Hono, type Context } from "hono";
import { auditRequestAction } from "../lib/audit";
import { kvConsoleMode, readOnlyRefusal } from "../lib/consoleMode";
import type { KvNamespaceKey } from "../../shared/codes";
import type { Variables } from "../types";

type AppEnv = { Bindings: Env; Variables: Variables };
const app = new Hono<AppEnv>();

// ─── Availability ─────────────────────────────────────────────────────────────

// Registered above the gate so the admin UI can still ask whether this exists
// — it decides from the answer whether to render the tab at all. Off is the
// default, so this is the common case rather than an edge one.
app.get("/status", (c) => {
  const mode = kvConsoleMode(c.env);
  return c.json({
    mode,
    writable: mode === "full",
    namespaces: (Object.keys(NAMESPACES) as NamespaceKey[])
      .filter((key) => resolveNamespace(c.env, key) !== null)
      .map((key) => ({ key })),
  });
});

app.use("*", async (c, next) => {
  if (kvConsoleMode(c.env) === "off")
    return c.json({ error: "not_found" }, 404);
  await next();
});

const refuseIfReadOnly = (c: Context<AppEnv>) =>
  readOnlyRefusal(c, kvConsoleMode(c.env));

// ─── Namespaces ───────────────────────────────────────────────────────────────

const NAMESPACES = {
  sessions: {
    binding: "KV_SESSIONS",
  },
  cache: { binding: "KV_CACHE" },
} as const satisfies Record<KvNamespaceKey, { binding: string }>;

type NamespaceKey = keyof typeof NAMESPACES;

function resolveNamespace(
  env: Env,
  requested: string,
): { key: NamespaceKey; kv: KVNamespace } | null {
  if (!(requested in NAMESPACES)) return null;
  const key = requested as NamespaceKey;
  const kv = env[NAMESPACES[key].binding] as KVNamespace | undefined;
  return kv ? { key, kv } : null;
}

// ─── Key material ─────────────────────────────────────────────────────────────

/** Keys whose value is a secret the rest of the system's integrity rests on.
 *
 *  Matched exactly, not by prefix: a new `system:*` key should default to
 *  being readable, and anything that genuinely holds key material belongs on
 *  this list deliberately rather than by accident of naming. */
const PROTECTED_KEYS = new Set([
  "system:jwt_secret",
  "system:rsa_keypair",
  "system:mldsa_keypair",
  "system:ml_dsa65_v1_seed",
  "system:cap_rsw_keypair",
]);

function isProtected(key: string): boolean {
  return PROTECTED_KEYS.has(key);
}

// ─── Audit ────────────────────────────────────────────────────────────────────

const SENSITIVE_KV_PREFIXES = [
  "social:pending:",
  "social:2fa:",
  "connect:intent:",
  "par:",
  "passkey_site_verify:",
  "passkey:auth:",
  "passkey:verify:",
  "2fa-sudo:",
  "gpg:challenge:",
  "email-receive-test:",
];

const REDACT_FULL_SUFFIX_PREFIXES = new Set([
  "2fa-sudo:",
  "passkey:auth:",
  "passkey:verify:",
]);

function sanitizeKvKey(key: string): string {
  for (const prefix of SENSITIVE_KV_PREFIXES) {
    if (!key.startsWith(prefix)) continue;
    if (REDACT_FULL_SUFFIX_PREFIXES.has(prefix)) {
      return `${prefix}[redacted]`;
    }
    const rest = key.slice(prefix.length);
    const lastColon = rest.lastIndexOf(":");
    if (lastColon !== -1) {
      return `${prefix}${rest.slice(0, lastColon + 1)}[redacted]`;
    }
    return `${prefix}[redacted]`;
  }
  return key;
}

function auditKv(
  c: import("hono").Context<AppEnv>,
  action: string,
  metadata: Record<string, unknown>,
): void {
  const safeMetadata: Record<string, unknown> = { ...metadata };
  if (typeof metadata.key === "string") {
    safeMetadata.key = sanitizeKvKey(metadata.key);
  }
  if (typeof metadata.prefix === "string") {
    safeMetadata.prefix = sanitizeKvKey(metadata.prefix);
  }
  const resourceId =
    typeof safeMetadata.key === "string"
      ? safeMetadata.key
      : typeof safeMetadata.prefix === "string"
        ? safeMetadata.prefix
        : null;
  const resourceName =
    typeof safeMetadata.namespace === "string" ? safeMetadata.namespace : null;
  auditRequestAction(c, {
    action,
    resourceType: "kv",
    resourceId,
    resourceName,
    metadata: { ...safeMetadata, site_admin: true },
  });
}

// ─── Routes ───────────────────────────────────────────────────────────────────

/** List keys, optionally under a prefix.
 *
 *  KV paginates with an opaque cursor rather than an offset, so this passes
 *  the cursor straight through instead of pretending to be page-numbered. */
app.get("/:ns/keys", async (c) => {
  const ns = resolveNamespace(c.env, c.req.param("ns"));
  if (!ns) return c.json({ error: "namespace_not_found" }, 404);

  const limit = Math.min(
    1000,
    Math.max(1, Number(c.req.query("limit")) || 100),
  );
  const listed = await ns.kv.list({
    prefix: c.req.query("prefix") || undefined,
    cursor: c.req.query("cursor") || undefined,
    limit,
  });

  return c.json({
    keys: listed.keys.map((k) => ({
      name: k.name,
      expiration: k.expiration ?? null,
      metadata: k.metadata ?? null,
      protected: isProtected(k.name),
    })),
    // `list_complete` is how KV says "that was the last page"; a cursor may
    // still be present alongside it, so the flag is what callers check.
    list_complete: listed.list_complete,
    cursor: listed.list_complete ? null : (listed.cursor ?? null),
  });
});

/** Read one value.
 *
 *  The key travels in the path, so it must be URL-encoded by the caller —
 *  KV keys routinely contain `:` and `/`. */
app.get("/:ns/keys/:key{.+}", async (c) => {
  const ns = resolveNamespace(c.env, c.req.param("ns"));
  if (!ns) return c.json({ error: "namespace_not_found" }, 404);

  const key = decodeURIComponent(c.req.param("key"));
  if (isProtected(key)) {
    // Existence and shape, never the bytes. See the note at the top.
    const present = (await ns.kv.get(key)) !== null;
    return c.json({
      key,
      protected: true,
      exists: present,
      value: null,
      metadata: null,
    });
  }

  const res = await ns.kv.getWithMetadata(key, { type: "text" });
  if (res.value === null) return c.json({ error: "key_not_found" }, 404);

  auditKv(c, "admin.kv.read", { namespace: ns.key, key });
  return c.json({
    key,
    protected: false,
    exists: true,
    value: res.value,
    metadata: res.metadata ?? null,
  });
});

/** Write one value. `expiration_ttl` is seconds; KV's own floor is 60. */
app.put("/:ns/keys/:key{.+}", async (c) => {
  const refusal = refuseIfReadOnly(c);
  if (refusal) return refusal;

  const ns = resolveNamespace(c.env, c.req.param("ns"));
  if (!ns) return c.json({ error: "namespace_not_found" }, 404);

  const key = decodeURIComponent(c.req.param("key"));
  if (isProtected(key))
    return c.json(
      {
        error: "signing_key_protected",
      },
      403,
    );

  const body = await c.req.json<{
    value: string;
    expiration_ttl?: number | null;
  }>();
  if (typeof body.value !== "string")
    return c.json(
      { error: "field_must_be_string", params: { field: "value" } },
      400,
    );

  const ttl = body.expiration_ttl;
  if (ttl !== undefined && ttl !== null) {
    if (!Number.isInteger(ttl) || ttl < 60)
      return c.json(
        { error: "field_min", params: { field: "expiration_ttl", min: 60 } },
        400,
      );
  }

  await ns.kv.put(key, body.value, ttl ? { expirationTtl: ttl } : undefined);
  auditKv(c, "admin.kv.write", {
    namespace: ns.key,
    key,
    bytes: new TextEncoder().encode(body.value).byteLength,
    expiration_ttl: ttl ?? null,
  });
  return c.json({ ok: true });
});

app.delete("/:ns/keys/:key{.+}", async (c) => {
  const refusal = refuseIfReadOnly(c);
  if (refusal) return refusal;

  const ns = resolveNamespace(c.env, c.req.param("ns"));
  if (!ns) return c.json({ error: "namespace_not_found" }, 404);

  const key = decodeURIComponent(c.req.param("key"));
  await ns.kv.delete(key);
  auditKv(c, "admin.kv.delete", {
    namespace: ns.key,
    key,
    // Worth its own field: deleting one of these rotates a signing key and
    // invalidates every session or token that depended on it.
    rotated_key_material: isProtected(key),
  });
  return c.json({ ok: true });
});

/** Delete everything under a prefix.
 *
 *  Bounded per call and never prefix-free: `?prefix=` is required, because a
 *  bulk delete over an unbounded namespace is not an operation with a sensible
 *  outcome — it is just a slower version of losing the data. */
app.post("/:ns/purge", async (c) => {
  const refusal = refuseIfReadOnly(c);
  if (refusal) return refusal;

  const ns = resolveNamespace(c.env, c.req.param("ns"));
  if (!ns) return c.json({ error: "namespace_not_found" }, 404);

  const prefix = c.req.query("prefix")?.trim();
  if (!prefix)
    return c.json(
      { error: "field_required", params: { field: "prefix" } },
      400,
    );

  const listed = await ns.kv.list({ prefix, limit: 1000 });
  const deletable = listed.keys.filter((k) => !isProtected(k.name));
  await Promise.all(deletable.map((k) => ns.kv.delete(k.name)));

  auditKv(c, "admin.kv.purge", {
    namespace: ns.key,
    prefix,
    deleted: deletable.length,
    skipped_protected: listed.keys.length - deletable.length,
  });
  return c.json({
    deleted: deletable.length,
    skipped_protected: listed.keys.length - deletable.length,
    // KV lists lazily; a namespace with more than one page under this prefix
    // needs the call repeating, and saying so beats silently under-deleting.
    more: !listed.list_complete,
  });
});

export default app;
