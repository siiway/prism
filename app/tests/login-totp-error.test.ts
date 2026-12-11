import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import authRoutes from "../src/worker/routes/auth";
import { hashPassword } from "../src/worker/lib/crypto";
import { matchTotpCounter } from "../src/worker/lib/totp";
import {
  isTwoFactorCode,
  TWO_FACTOR_CODE_MAX_LENGTH,
} from "../src/shared/limits";
import { d1, executionCtx, MemoryKv, migratedDatabase } from "./setup/d1";

const SECRET = "JBSWY3DPEHPK3PXP";

let sqlite: Database;
let app: Hono;

/** A six-digit code the authenticator's current window does not produce.
 *  Chosen at test time rather than hardcoded, so a clock-dependent match
 *  cannot turn the wrong-code test into a successful login. */
async function wrongCode(): Promise<string> {
  for (let i = 0; i < 20; i++) {
    const candidate = String(i).padStart(6, "0");
    if ((await matchTotpCounter(candidate, SECRET)) === null) return candidate;
  }
  throw new Error("every candidate matched the current window");
}

beforeEach(async () => {
  sqlite = migratedDatabase();
  const now = Math.floor(Date.now() / 1000);
  sqlite.run(
    `INSERT INTO users (id, username, email, password_hash, created_at, updated_at)
     VALUES ('alice', 'alice', 'alice@example.com', ?, ?, ?)`,
    [await hashPassword("correct-horse"), now, now],
  );
  sqlite.run(
    "INSERT INTO totp_authenticators (id, user_id, secret, enabled, created_at) VALUES ('t1', 'alice', ?, 1, 0)",
    [SECRET],
  );
  app = new Hono();
  app.route("/api/auth", authRoutes);
});

afterEach(() => sqlite.close());

function login(body: Record<string, unknown>) {
  return app.fetch(
    new Request("https://prism.example/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifier: "alice", ...body }),
    }),
    {
      DB: d1(sqlite),
      APP_URL: "https://prism.example",
      KV_CACHE: new MemoryKv() as unknown as KVNamespace,
      KV_SESSIONS: new MemoryKv() as unknown as KVNamespace,
    } as unknown as Env,
    executionCtx,
  );
}

describe("login TOTP errors", () => {
  test("asks for a code first, without signing anyone in", async () => {
    const res = await login({ password: "correct-horse" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      error: "totp_required",
      totp_required: true,
    });
    expect(sqlite.query("SELECT id FROM sessions").get()).toBeNull();
  });

  test("a wrong code reports totp_invalid, not invalid_credentials", async () => {
    const res = await login({
      password: "correct-horse",
      totp_code: await wrongCode(),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "totp_invalid" });
    expect(sqlite.query("SELECT id FROM sessions").get()).toBeNull();
  });
});

describe("isTwoFactorCode", () => {
  test("accepts a six-digit code and an eight-digit backup code", () => {
    expect(isTwoFactorCode("123456")).toBe(true);
    expect(isTwoFactorCode("123 456")).toBe(true);
    expect(isTwoFactorCode("abcd-ef12")).toBe(true);
    expect(isTwoFactorCode("ABCD EF12")).toBe(true);
    // Character-by-character spacing must fit TWO_FACTOR_CODE_MAX_LENGTH.
    expect(isTwoFactorCode("a b c d e f 1 2")).toBe(true);
    expect("a b c d e f 1 2".length).toBeLessThanOrEqual(
      TWO_FACTOR_CODE_MAX_LENGTH,
    );
  });

  test("refuses input neither shape matches", () => {
    expect(isTwoFactorCode("")).toBe(false);
    expect(isTwoFactorCode("12345")).toBe(false);
    expect(isTwoFactorCode("1234567")).toBe(false);
    expect(isTwoFactorCode("aaaa-bbbb c")).toBe(false);
    expect(isTwoFactorCode("not-a-code")).toBe(false);
    expect(isTwoFactorCode("abcd-efg")).toBe(false);
  });
});

describe("matchTotpCounter", () => {
  test("accepts a code grouped with a space or hyphen", async () => {
    // RFC 4226 test vector: secret "12345678901234567890", counter 0 → 755224.
    const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    expect(await matchTotpCounter("755224", secret, 1, 0)).toBe(0n);
    expect(await matchTotpCounter("755 224", secret, 1, 0)).toBe(0n);
    expect(await matchTotpCounter("755-224", secret, 1, 0)).toBe(0n);
    // A six-digit token that is not the code for this secret and window must
    // not match, or a matcher that accepts anything would pass the above.
    expect(await matchTotpCounter("755225", secret, 1, 0)).toBeNull();
  });
});
