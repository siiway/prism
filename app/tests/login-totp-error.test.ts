import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { Hono } from "hono";
import authRoutes from "../src/worker/routes/auth";
import { hashPassword } from "../src/worker/lib/crypto";
import { isTwoFactorCode } from "../src/shared/limits";
import { d1, executionCtx, MemoryKv, migratedDatabase } from "./setup/d1";

let sqlite: Database;
let app: Hono;

beforeEach(async () => {
  sqlite = migratedDatabase();
  const now = Math.floor(Date.now() / 1000);
  sqlite.run(
    `INSERT INTO users (id, username, email, password_hash, created_at, updated_at)
     VALUES ('alice', 'alice', 'alice@example.com', ?, ?, ?)`,
    [await hashPassword("correct-horse"), now, now],
  );
  sqlite.run(
    "INSERT INTO totp_authenticators (id, user_id, secret, enabled, created_at) VALUES ('t1', 'alice', 'JBSWY3DPEHPK3PXP', 1, 0)",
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
  test("asks for a code first", async () => {
    const res = await login({ password: "correct-horse" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ totp_required: true });
  });

  test("a wrong code reports totp_invalid, not invalid_credentials", async () => {
    const res = await login({ password: "correct-horse", totp_code: "000000" });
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
