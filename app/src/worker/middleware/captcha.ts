// Captcha verification middleware.
//
// The site enables an *ordered set* of providers (config.captcha_providers).
// Element 0 is the default the browser renders first; the rest are alternates a
// visitor may switch to. A submission therefore names which provider produced
// it (`provider`); this middleware confirms that provider is a member of the
// enabled set and dispatches to its verifier. A token for a provider that is
// not enabled is rejected — the client cannot smuggle in a provider the mod
// never turned on.

import type { CapMode, CapProtocol, CaptchaProvider } from "../../shared/types";
import { getConfig } from "../lib/config";
import { getIp } from "../lib/clientIp";
import { verifyGeetestDetailed, type GeetestOutput } from "../lib/geetest";
import { verifyCapToken } from "../lib/cap";
import { decryptSecret } from "../lib/secretCrypto";
import type { TurnstileVariant } from "../lib/turnstile";

/** Structured, non-secret telemetry recorded into audit logs whenever a
 *  captcha gate runs (pass or fail). Never contains secrets or raw tokens. */
export interface CaptchaAuditDetail {
  enabled: boolean;
  provider: CaptchaProvider;
  declared_provider?: CaptchaProvider | null;
  used_default?: boolean;
  enabled_providers?: CaptchaProvider[];
  passed: boolean;
  error?: string;
  // Turnstile
  variant?: TurnstileVariant;
  hostname?: string;
  action?: string;
  cdata?: string;
  challenge_ts?: string;
  error_codes?: string[];
  // Cap
  mode?: CapMode;
  protocol?: CapProtocol;
  challenge_count?: number;
  difficulty?: number;
  rsw_t?: number;
  instrumentation?: boolean;
  block_automated_browsers?: boolean;
  api_endpoint?: string;
  // GeeTest
  lot_number?: string;
  gen_time?: string;
  fail_open?: boolean;
  failed_open?: boolean;
  reason?: string;
  status?: number;
  // reCAPTCHA
  score?: number;
  // hCaptcha
  credit?: boolean;
}

interface CaptchaResult {
  success: boolean;
  error?: string;
  audit: CaptchaAuditDetail;
}

export interface CaptchaVerification {
  error: string | null;
  audit: CaptchaAuditDetail;
}

function compactAudit(detail: CaptchaAuditDetail): CaptchaAuditDetail {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(detail)) {
    if (v !== undefined) out[k] = v;
  }
  return out as unknown as CaptchaAuditDetail;
}

function safeOrigin(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** Everything a gated route may carry to prove a captcha was solved. The
 *  `provider` discriminator says which widget minted the proof; the remaining
 *  fields are provider-specific and only the ones for `provider` are read. */
export interface CaptchaSubmission {
  provider?: CaptchaProvider;
  captcha_token?: string;
  captcha_variant?: TurnstileVariant;
  geetest?: GeetestOutput;
  cap_token?: string;
}

const KNOWN_CAPTCHA_PROVIDERS = new Set<string>([
  "none",
  "turnstile",
  "hcaptcha",
  "recaptcha",
  "geetest",
  "cap",
]);
const CAPTCHA_VERIFY_TIMEOUT_MS = 10_000;

function sanitizeDeclaredProvider(raw: unknown): CaptchaProvider | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw !== "string") return "invalid" as CaptchaProvider;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (KNOWN_CAPTCHA_PROVIDERS.has(trimmed)) return trimmed as CaptchaProvider;
  const safe = trimmed.slice(0, 32).replace(/[^a-zA-Z0-9._-]/g, "_");
  return (safe || "invalid") as CaptchaProvider;
}

/** Pull the captcha fields out of a parsed request body. Keeps the route
 *  handlers from re-listing the field set at every callsite. */
function extractCaptchaSubmission(body: unknown): CaptchaSubmission {
  const b =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  return {
    provider: sanitizeDeclaredProvider(b.provider),
    captcha_token:
      typeof b.captcha_token === "string" ? b.captcha_token : undefined,
    captcha_variant:
      b.captcha_variant === "china" || b.captcha_variant === "global"
        ? b.captcha_variant
        : undefined,
    geetest:
      b.geetest && typeof b.geetest === "object" && !Array.isArray(b.geetest)
        ? (b.geetest as GeetestOutput)
        : undefined,
    cap_token: typeof b.cap_token === "string" ? b.cap_token : undefined,
  };
}

async function verifyTurnstile(
  token: string,
  secretKey: string,
  ip: string,
  base: Omit<CaptchaAuditDetail, "passed">,
): Promise<CaptchaResult> {
  let res: Response;
  let data: {
    success?: boolean;
    hostname?: string;
    action?: string;
    cdata?: string;
    challenge_ts?: string;
    "error-codes"?: string[];
  };
  try {
    res = await fetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          secret: secretKey,
          response: token,
          remoteip: ip,
        }),
        signal: AbortSignal.timeout(CAPTCHA_VERIFY_TIMEOUT_MS),
      },
    );
    if (!res.ok) {
      return {
        success: false,
        error: "captcha_failed",
        audit: compactAudit({
          ...base,
          passed: false,
          error: "captcha_failed",
          status: res.status,
          reason: "upstream_error",
        }),
      };
    }
    data = await res.json();
  } catch {
    return {
      success: false,
      error: "captcha_failed",
      audit: compactAudit({
        ...base,
        passed: false,
        error: "captcha_failed",
        reason: "network_error",
      }),
    };
  }
  const ok = data.success === true;
  const errorCodes =
    Array.isArray(data["error-codes"]) && data["error-codes"].length
      ? data["error-codes"]
      : undefined;
  return {
    success: ok,
    error: ok ? undefined : "captcha_failed",
    audit: compactAudit({
      ...base,
      passed: ok,
      error: ok ? undefined : "captcha_failed",
      hostname: data.hostname || undefined,
      action: data.action || undefined,
      cdata: data.cdata || undefined,
      challenge_ts: data.challenge_ts || undefined,
      error_codes: errorCodes,
    }),
  };
}

async function verifyHCaptcha(
  token: string,
  secretKey: string,
  ip: string,
  base: Omit<CaptchaAuditDetail, "passed">,
): Promise<CaptchaResult> {
  const body = new URLSearchParams({
    secret: secretKey,
    response: token,
    remoteip: ip,
  });
  let res: Response;
  let data: {
    success?: boolean;
    hostname?: string;
    challenge_ts?: string;
    credit?: boolean;
    "error-codes"?: string[];
  };
  try {
    res = await fetch("https://hcaptcha.com/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(CAPTCHA_VERIFY_TIMEOUT_MS),
    });
    if (!res.ok) {
      return {
        success: false,
        error: "captcha_failed",
        audit: compactAudit({
          ...base,
          passed: false,
          error: "captcha_failed",
          status: res.status,
          reason: "upstream_error",
        }),
      };
    }
    data = await res.json();
  } catch {
    return {
      success: false,
      error: "captcha_failed",
      audit: compactAudit({
        ...base,
        passed: false,
        error: "captcha_failed",
        reason: "network_error",
      }),
    };
  }
  const ok = data.success === true;
  const errorCodes =
    Array.isArray(data["error-codes"]) && data["error-codes"].length
      ? data["error-codes"]
      : undefined;
  return {
    success: ok,
    error: ok ? undefined : "captcha_failed",
    audit: compactAudit({
      ...base,
      passed: ok,
      error: ok ? undefined : "captcha_failed",
      hostname: data.hostname || undefined,
      challenge_ts: data.challenge_ts || undefined,
      credit: typeof data.credit === "boolean" ? data.credit : undefined,
      error_codes: errorCodes,
    }),
  };
}

async function verifyRecaptcha(
  token: string,
  secretKey: string,
  ip: string,
  base: Omit<CaptchaAuditDetail, "passed">,
): Promise<CaptchaResult> {
  const body = new URLSearchParams({
    secret: secretKey,
    response: token,
    remoteip: ip,
  });
  let res: Response;
  let data: {
    success?: boolean;
    score?: number;
    action?: string;
    hostname?: string;
    challenge_ts?: string;
    "error-codes"?: string[];
  };
  try {
    res = await fetch("https://www.google.com/recaptcha/api/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(CAPTCHA_VERIFY_TIMEOUT_MS),
    });
    if (!res.ok) {
      return {
        success: false,
        error: "captcha_failed",
        audit: compactAudit({
          ...base,
          passed: false,
          error: "captcha_failed",
          status: res.status,
          reason: "upstream_error",
        }),
      };
    }
    data = await res.json();
  } catch {
    return {
      success: false,
      error: "captcha_failed",
      audit: compactAudit({
        ...base,
        passed: false,
        error: "captcha_failed",
        reason: "network_error",
      }),
    };
  }
  // For reCAPTCHA v3, require score >= 0.5
  const ok =
    data.success === true && (data.score === undefined || data.score >= 0.5);
  const errorCodes =
    Array.isArray(data["error-codes"]) && data["error-codes"].length
      ? data["error-codes"]
      : undefined;
  return {
    success: ok,
    error: ok ? undefined : "captcha_failed",
    audit: compactAudit({
      ...base,
      passed: ok,
      error: ok ? undefined : "captcha_failed",
      score: typeof data.score === "number" ? data.score : undefined,
      action: data.action || undefined,
      hostname: data.hostname || undefined,
      challenge_ts: data.challenge_ts || undefined,
      error_codes: errorCodes,
    }),
  };
}

/**
 * Verify a captcha submission against the site's enabled provider set.
 *
 * The provider is chosen as follows: the client's declared `provider` if it is
 * a member of the enabled set, otherwise the default (element 0) — which keeps
 * older clients that don't send the field working as long as they used the
 * default provider. A declared provider that is *not* enabled is rejected
 * outright rather than silently downgraded, so a stale/forged field cannot pick
 * a provider the site turned off.
 */
async function verifyCaptchaToken(
  db: D1Database,
  submission: CaptchaSubmission,
  ip: string,
  env?: Env,
): Promise<CaptchaResult> {
  const config = await getConfig(db);

  // Enabled set with "none" filtered out. Empty means captcha is off.
  const enabled: CaptchaProvider[] = config.captcha_providers.filter(
    (p) => p !== "none",
  );
  if (enabled.length === 0) {
    return {
      success: true,
      audit: { enabled: false, provider: "none", passed: true },
    };
  }

  const declared = submission.provider;
  const provider: CaptchaProvider =
    declared && enabled.includes(declared) ? declared : enabled[0];

  // A declared provider outside the enabled set is a hard failure.
  if (declared && !enabled.includes(declared)) {
    return {
      success: false,
      error: "captcha_provider_disabled",
      audit: compactAudit({
        enabled: true,
        provider: declared,
        declared_provider: declared,
        used_default: false,
        enabled_providers: enabled,
        passed: false,
        error: "captcha_provider_disabled",
      }),
    };
  }

  const base: Omit<CaptchaAuditDetail, "passed"> = {
    enabled: true,
    provider,
    declared_provider: declared ?? null,
    used_default: !declared,
    enabled_providers: enabled,
  };

  // Decrypt an at-rest secret; no-op when SECRETS_KEY isn't bound or the value
  // is already plaintext.
  const decrypt = async (v: string): Promise<string> =>
    env ? ((await decryptSecret(env, v)) ?? "") : v;

  switch (provider) {
    case "cap": {
      const capMeta: Partial<CaptchaAuditDetail> =
        config.cap_mode === "embedded"
          ? {
              mode: "embedded",
              protocol: config.cap_protocol,
              ...(config.cap_protocol === "rsw"
                ? { rsw_t: config.cap_rsw_t }
                : config.cap_protocol === "hashwx"
                  ? {
                      challenge_count: config.cap_hashwx_challenge_count,
                      difficulty: config.cap_hashwx_difficulty,
                    }
                  : {
                      challenge_count: config.cap_challenge_count,
                      difficulty: config.cap_challenge_difficulty,
                    }),
              instrumentation: config.cap_instrumentation,
              block_automated_browsers: config.cap_block_automated_browsers,
            }
          : {
              mode: "external",
              api_endpoint: safeOrigin(config.cap_api_endpoint),
            };
      if (!env) {
        return {
          success: false,
          error: "captcha_unavailable",
          audit: compactAudit({
            ...base,
            ...capMeta,
            passed: false,
            error: "captcha_unavailable",
          }),
        };
      }
      if (!submission.cap_token) {
        return {
          success: false,
          error: "captcha_required",
          audit: compactAudit({
            ...base,
            ...capMeta,
            passed: false,
            error: "captcha_required",
          }),
        };
      }
      const ok = await verifyCapToken(
        env,
        submission.cap_token,
        config.cap_mode,
        {
          apiEndpoint: config.cap_api_endpoint,
          siteKey: config.cap_site_key,
          secretKey: await decrypt(config.cap_secret_key),
        },
      );
      return ok
        ? {
            success: true,
            audit: compactAudit({ ...base, ...capMeta, passed: true }),
          }
        : {
            success: false,
            error: "captcha_failed",
            audit: compactAudit({
              ...base,
              ...capMeta,
              passed: false,
              error: "captcha_failed",
            }),
          };
    }

    case "geetest": {
      if (!submission.geetest) {
        return {
          success: false,
          error: "captcha_required",
          audit: compactAudit({
            ...base,
            fail_open: config.geetest_fail_open,
            passed: false,
            error: "captcha_required",
          }),
        };
      }
      const detail = await verifyGeetestDetailed(
        submission.geetest,
        config.geetest_captcha_id,
        await decrypt(config.geetest_captcha_key),
        config.geetest_fail_open,
      );
      const geetestAudit = compactAudit({
        ...base,
        lot_number: detail.lotNumber,
        gen_time: detail.genTime,
        fail_open: config.geetest_fail_open,
        failed_open: detail.failedOpen,
        reason: detail.reason,
        status: detail.status,
        passed: detail.ok,
        error: detail.ok ? undefined : "captcha_failed",
      });
      return detail.ok
        ? { success: true, audit: geetestAudit }
        : { success: false, error: "captcha_failed", audit: geetestAudit };
    }

    case "turnstile": {
      // Two Turnstile widgets can be configured — the global one and a
      // region:"china" one for visitors on challenges.cloudflare-cn.com — and a
      // token only verifies against the secret of the widget that minted it.
      // The browser reports which one via captcha_variant; anything else falls
      // back to the global secret, where a mismatched token simply fails.
      const useChinaSecret =
        submission.captcha_variant === "china" &&
        config.turnstile_china_site_key.trim() !== "" &&
        config.turnstile_china_secret_key !== "";
      const variant: TurnstileVariant = useChinaSecret ? "china" : "global";
      if (!submission.captcha_token) {
        return {
          success: false,
          error: "captcha_required",
          audit: compactAudit({
            ...base,
            variant,
            passed: false,
            error: "captcha_required",
          }),
        };
      }
      const secret = await decrypt(
        useChinaSecret
          ? config.turnstile_china_secret_key
          : config.turnstile_secret_key,
      );
      return verifyTurnstile(submission.captcha_token, secret, ip, {
        ...base,
        variant,
      });
    }

    case "hcaptcha": {
      if (!submission.captcha_token) {
        return {
          success: false,
          error: "captcha_required",
          audit: compactAudit({
            ...base,
            passed: false,
            error: "captcha_required",
          }),
        };
      }
      return verifyHCaptcha(
        submission.captcha_token,
        await decrypt(config.hcaptcha_secret_key),
        ip,
        base,
      );
    }

    case "recaptcha": {
      if (!submission.captcha_token) {
        return {
          success: false,
          error: "captcha_required",
          audit: compactAudit({
            ...base,
            passed: false,
            error: "captcha_required",
          }),
        };
      }
      return verifyRecaptcha(
        submission.captcha_token,
        await decrypt(config.recaptcha_secret_key),
        ip,
        base,
      );
    }

    default:
      // Fail closed on an unrecognised provider name (e.g. a stale config row
      // left behind if a migration removing an old provider was not applied).
      return {
        success: false,
        error: "captcha_provider_disabled",
        audit: compactAudit({
          ...base,
          passed: false,
          error: "captcha_provider_disabled",
        }),
      };
  }
}

/**
 * Verify the captcha fields of a request body and return both the refusal error
 * code (null on pass / disabled) and rich non-secret audit telemetry describing
 * which provider and parameters were used.
 */
export async function verifyCaptcha(
  c: { env: Env; req: { header: (h: string) => string | undefined } },
  body: unknown,
): Promise<CaptchaVerification> {
  const result = await verifyCaptchaToken(
    c.env.DB,
    extractCaptchaSubmission(body),
    getIp(c),
    c.env,
  );
  return {
    error: result.success ? null : (result.error ?? "captcha_failed"),
    audit: result.audit,
  };
}

/**
 * Check the captcha fields of a request body. Returns null when they pass
 * (or no captcha is enabled), otherwise the error code to answer with.
 */
export async function captchaRefusal(
  c: { env: Env; req: { header: (h: string) => string | undefined } },
  body: unknown,
): Promise<string | null> {
  return (await verifyCaptcha(c, body)).error;
}
