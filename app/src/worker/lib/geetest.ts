// GeeTest v4 (行为验证第四代 / SenseBot v4) server-side verification.
//
// The browser widget (initGeetest4) yields four fields after the user passes:
// lot_number, captcha_output, pass_token, gen_time. The server re-signs
// lot_number with HMAC-SHA256 keyed by the private CAPTCHA key and POSTs the
// bundle to GeeTest's validate endpoint, which returns { result: "success" }
// only when the signature matches and the token is genuine and unused.
//
// ─── Failover ────────────────────────────────────────────────────────────────
//
// GeeTest ships a documented "bypass" mode: if GeeTest's own service is down,
// the widget emits placeholder values and validation cannot be performed. The
// posture is a policy choice, so it is left to the caller via `failOpen`:
//   failOpen = false (default) → reject (fail closed). An identity platform
//     should not silently drop bot protection because a third party is down.
//   failOpen = true → accept, trading protection for availability.
// A GeeTest bypass token is recognisable because the validate call itself
// fails to reach a verdict; we treat any transport or non-success outcome as
// governed by `failOpen`.

import { hmacSha256Hex } from "./crypto";

import type { GeetestOutput } from "../../shared/api";

export type { GeetestOutput };

const GEETEST_VALIDATE_URL = "https://gcaptcha4.geetest.com/validate";

export interface GeetestVerifyDetail {
  ok: boolean;
  failedOpen: boolean;
  lotNumber?: string;
  genTime?: string;
  reason?: string;
  status?: number;
}

/**
 * Verify a GeeTest v4 submission and return detailed verification metadata
 * (never secrets) for audit logging.
 */
export async function verifyGeetestDetailed(
  output: GeetestOutput,
  captchaId: string,
  captchaKey: string,
  failOpen: boolean,
): Promise<GeetestVerifyDetail> {
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    return { ok: false, failedOpen: false, reason: "invalid_fields" };
  }
  const { lot_number, captcha_output, pass_token, gen_time } = output;
  if (
    typeof lot_number !== "string" ||
    typeof captcha_output !== "string" ||
    typeof pass_token !== "string" ||
    typeof gen_time !== "string" ||
    !lot_number ||
    !captcha_output ||
    !pass_token ||
    !gen_time
  ) {
    // Structurally invalid or missing output is ALWAYS rejected — fail-open
    // covers a GeeTest outage, not a client that simply sent nothing. Accepting
    // an empty `geetest` object here would let anyone bypass the captcha
    // whenever the operator enabled fail-open.
    return { ok: false, failedOpen: false, reason: "missing_fields" };
  }
  if (
    lot_number.length > 128 ||
    gen_time.length > 32 ||
    captcha_output.length > 4096 ||
    pass_token.length > 1024
  ) {
    return { ok: false, failedOpen: false, reason: "invalid_fields" };
  }

  let signToken: string;
  try {
    signToken = await hmacSha256Hex(captchaKey, lot_number);
  } catch {
    // A signing failure is a server-side error (e.g. a bad key), not a GeeTest
    // outage. Reject rather than fail open.
    return {
      ok: false,
      failedOpen: false,
      lotNumber: lot_number,
      genTime: gen_time,
      reason: "sign_error",
    };
  }

  const body = new URLSearchParams({
    lot_number,
    captcha_output,
    pass_token,
    gen_time,
    sign_token: signToken,
    captcha_id: captchaId,
  });

  try {
    const res = await fetch(`${GEETEST_VALIDATE_URL}?captcha_id=${captchaId}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    // A non-2xx from GeeTest is an outage/failover situation, not a user
    // failure — apply the configured posture.
    if (!res.ok) {
      return {
        ok: failOpen,
        failedOpen: failOpen,
        lotNumber: lot_number,
        genTime: gen_time,
        status: res.status,
        reason: failOpen ? "upstream_error_fail_open" : "upstream_error",
      };
    }
    const data = (await res.json()) as { result?: string; reason?: string };
    return {
      ok: data.result === "success",
      failedOpen: false,
      lotNumber: lot_number,
      genTime: gen_time,
      status: res.status,
      reason: data.reason || data.result || undefined,
    };
  } catch {
    // Network failure reaching GeeTest — outage posture.
    return {
      ok: failOpen,
      failedOpen: failOpen,
      lotNumber: lot_number,
      genTime: gen_time,
      reason: failOpen ? "network_error_fail_open" : "network_error",
    };
  }
}

/**
 * Verify a GeeTest v4 submission. `captchaId` is the public id, `captchaKey`
 * the private HMAC key. `failOpen` decides the outcome when GeeTest cannot be
 * reached or returns a non-success verdict due to its own failover.
 */
export async function verifyGeetest(
  output: GeetestOutput,
  captchaId: string,
  captchaKey: string,
  failOpen: boolean,
): Promise<boolean> {
  const detail = await verifyGeetestDetailed(
    output,
    captchaId,
    captchaKey,
    failOpen,
  );
  return detail.ok;
}
