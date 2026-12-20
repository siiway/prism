import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createDecipheriv, createHmac } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { Hono } from "hono";
import {
  hashwxHash,
  hashwxReady,
  hashwxSeed,
  hashwxTarget,
  type Format1ChallengeResult,
  type Format2ChallengeResult,
  type ProbeVector,
} from "capjs-core";
import authRoutes from "../src/worker/routes/auth";
import adminKvRoutes from "../src/worker/routes/admin-kv";
import {
  issueCapChallenge,
  redeemCapChallenge,
  verifyCapToken,
} from "../src/worker/lib/cap";
import { prepareConfigUpdates } from "../src/worker/lib/adminConfig";
import { setConfigValues } from "../src/worker/lib/config";
import { sha256Hex } from "../src/worker/lib/crypto";
import { captchaRefusal } from "../src/worker/middleware/captcha";
import { d1, executionCtx, MemoryKv, migratedDatabase } from "./setup/d1";

const JWT_SECRET = "test-jwt-secret-cap-captcha-hardening";

let sqlite: Database;
let kvSessions: MemoryKv;
let env: Env;

beforeEach(() => {
  sqlite = migratedDatabase();
  kvSessions = new MemoryKv({ "system:jwt_secret": JWT_SECRET });
  env = {
    DB: d1(sqlite),
    APP_URL: "https://prism.example",
    KV_CACHE: new MemoryKv() as unknown as KVNamespace,
    KV_SESSIONS: kvSessions as unknown as KVNamespace,
  } as unknown as Env;
});

afterEach(() => sqlite.close());

function fnv1a(str: string): number {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash +=
      (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  return hash >>> 0;
}

function prng(seed: string, length: number): string {
  let state = fnv1a(seed);
  let out = "";
  while (out.length < length) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out += (state >>> 0).toString(16).padStart(8, "0");
  }
  return out.slice(0, length);
}

async function solveSha256Format1(
  ch: Format1ChallengeResult,
): Promise<number[]> {
  const solutions: number[] = [];
  for (let i = 1; i <= ch.challenge.c; i++) {
    const salt = prng(`${ch.token}${i}`, ch.challenge.s);
    const target = prng(`${ch.token}${i}d`, ch.challenge.d);
    let nonce = 0;
    while (true) {
      const hex = await sha256Hex(`${salt}${nonce}`);
      if (hex.startsWith(target)) {
        solutions.push(nonce);
        break;
      }
      nonce++;
    }
  }
  return solutions;
}

function decryptCapGcm<T>(
  blob: string,
  secret: string,
  info = "cap:enc-v1",
): T {
  const buf = Buffer.from(blob, "base64url");
  const key = createHmac("sha256", secret).update(info).digest();
  const decipher = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  const plain = Buffer.concat([
    decipher.update(buf.subarray(28)),
    decipher.final(),
  ]);
  return JSON.parse(plain.toString("utf8")) as T;
}

/** Decrypt the server-encrypted `ei`/`ev` payload so unit tests can exercise
 *  server-side probe/automation verification without a real browser DOM. */
async function extractExpectedInstrumentationState(
  challengeJwt: string,
): Promise<{
  id: string;
  state: Record<string, number>;
  blockAutomatedBrowsers: boolean;
}> {
  const capSecret = await sha256Hex(`${JWT_SECRET}\0cap-v1`);
  const payload = JSON.parse(
    Buffer.from(challengeJwt.split(".")[1], "base64url").toString("utf8"),
  ) as { ei?: string; ev?: string };

  interface InstrMeta {
    id: string;
    vars: string[];
    expectedVals: number[];
    blockAutomatedBrowsers: boolean;
  }

  let meta: InstrMeta;
  if (payload.ei) {
    meta = decryptCapGcm<InstrMeta>(payload.ei, capSecret);
  } else if (payload.ev) {
    const dec = decryptCapGcm<{
      expected: Array<{ protocol: string; instrMeta?: InstrMeta }>;
    }>(payload.ev, capSecret, "cap:fmt2-v1");
    const entry = dec.expected.find((e) => e.protocol === "instrumentation");
    if (!entry?.instrMeta) throw new Error("missing instrumentation metadata");
    meta = entry.instrMeta;
  } else {
    throw new Error("challenge has no instrumentation");
  }

  const state: Record<string, number> = {};
  meta.vars.forEach((v, i) => {
    state[v] = meta.expectedVals[i];
  });
  return {
    id: meta.id,
    state,
    blockAutomatedBrowsers: meta.blockAutomatedBrowsers,
  };
}

function realisticBrowserProbe(): ProbeVector {
  // 17 sub-pixel font widths matching PROBE_FONT_STACKS.length in capjs-core
  const fontWidths = Array.from({ length: 17 }, (_, i) =>
    Number((712.13 + i * 11.37).toFixed(2)),
  );
  return {
    ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36",
    productSub: "20030107",
    webdriver: false,
    oscpu: "__undefined",
    deviceMemory: 8,
    uaDataPresent: true,
    uaData: {
      mobile: false,
      brands: ["Chromium/135", "Google Chrome/135"],
    },
    plugins: { length: 5 },
    pdfViewerEnabled: true,
    engine: { hasMozInnerScreenX: false, hasChrome: true },
    screen: { width: 1920, height: 1080 },
    outerWH: [1440, 900],
    isExtended: false,
    fontWidths,
    tamper: {
      getParameterWebGL: true,
      toDataURL: true,
      getImageData: true,
      permissionsQuery: true,
      fnToString: true,
    },
  };
}

function makeAuthApp() {
  const app = new Hono<{ Bindings: Env }>();
  app.route("/api/auth", authRoutes);
  return app;
}

describe("embedded Cap hardening", () => {
  test("enables blockAutomatedBrowsers and string obfuscation by default and rejects bots", async () => {
    // Only enable Cap (and lower PoW work for fast tests); leave cap_mode,
    // cap_protocol, cap_instrumentation, and cap_block_automated_browsers at
    // their production defaults and exercise the HTTP routes end-to-end.
    await setConfigValues(env.DB, {
      captcha_providers: ["cap"],
      cap_challenge_count: 2,
      cap_challenge_difficulty: 1,
    });
    const app = makeAuthApp();
    const headers = {
      "Content-Type": "application/json",
      "CF-Connecting-IP": "198.51.100.10",
    };

    const chRes = await app.fetch(
      new Request("https://prism.example/api/auth/cap/challenge", {
        method: "POST",
        headers,
      }),
      env,
      executionCtx,
    );
    expect(chRes.status).toBe(200);
    const ch = (await chRes.json()) as Format1ChallengeResult;

    expect(ch.instrumentation).toBeTruthy();
    const inflated = inflateRawSync(
      Buffer.from(ch.instrumentation!, "base64"),
    ).toString("utf8");
    // Level 4 produces a randomized string lookup table (`_T<hex>`).
    expect(inflated).toMatch(/_T[0-9a-f]{6}/);

    const { id, state, blockAutomatedBrowsers } =
      await extractExpectedInstrumentationState(ch.token);
    expect(blockAutomatedBrowsers).toBe(true);

    const solutions = await solveSha256Format1(ch);
    const postRedeem = async (body: Record<string, unknown>) => {
      const res = await app.fetch(
        new Request("https://prism.example/api/auth/cap/redeem", {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
        env,
        executionCtx,
      );
      expect(res.status).toBe(200);
      return (await res.json()) as {
        success: boolean;
        token?: string;
        expires?: number;
      };
    };

    // 1. Omitting the browser probe `p` must fail (pure HTTP solver).
    const missingProbe = await postRedeem({
      token: ch.token,
      solutions,
      instr: { i: id, state },
    });
    expect(missingProbe.success).toBe(false);

    // 2. Headless / WebDriver probe must fail.
    const headlessProbe = await postRedeem({
      token: ch.token,
      solutions,
      instr: {
        i: id,
        state,
        p: {
          ...realisticBrowserProbe(),
          webdriver: true,
          ua: "Mozilla/5.0 HeadlessChrome/135.0.0.0",
        },
        vp: [1280, 720],
      },
    });
    expect(headlessProbe.success).toBe(false);

    // 3. Realistic browser probe succeeds and yields a single-use token.
    const ok = await postRedeem({
      token: ch.token,
      solutions,
      instr: {
        i: id,
        state,
        p: realisticBrowserProbe(),
        vp: [1420, 820],
      },
    });
    expect(ok.success).toBe(true);
    expect(ok.token).toBeTruthy();
    if (!ok.token) return;

    // Seed expired replay rows so the cleanup trigger runs alongside the claim.
    const now = Math.floor(Date.now() / 1000);
    sqlite.run(
      "INSERT INTO security_replay_claims (claim_hash, claim_type, expires_at, created_at) VALUES ('stale-1', 'cap-token', ?, ?)",
      [now - 10, now - 60],
    );

    const ext = { apiEndpoint: "", siteKey: "", secretKey: "" };
    expect(await verifyCapToken(env, ok.token, "embedded", ext)).toBe(true);
    // Replay of the same token must be rejected.
    expect(await verifyCapToken(env, ok.token, "embedded", ext)).toBe(false);
  });

  test("issues and verifies embedded HashWX (format 2) challenges", async () => {
    const ch = (await issueCapChallenge(env, {
      protocol: "hashwx",
      challengeCount: 50,
      challengeDifficulty: 4,
      hashwxChallengeCount: 2,
      hashwxDifficulty: 4,
      rswT: 75_000,
      instrumentation: false,
      blockAutomatedBrowsers: true,
    })) as Format2ChallengeResult;

    expect(ch.format).toBe(2);
    expect(ch.challenges.map((c) => c.protocol)).toEqual(["hashwx", "hashwx"]);

    const state = await hashwxReady();
    const solutions = ch.challenges.map((entry) => {
      const { c, d, n } = entry.payload as { c: string; d: number; n: number };
      const challengeBytes = new Uint8Array(Buffer.from(c, "hex"));
      const target = hashwxTarget(d);
      for (let nonce = 0n; nonce < 10_000n; nonce++) {
        const block = nonce / BigInt(n);
        const seed = hashwxSeed(challengeBytes, block);
        if (hashwxHash(state, seed, nonce) <= target) {
          return { nonce: nonce.toString() };
        }
      }
      throw new Error("failed to find hashwx nonce");
    });

    const redeemed = await redeemCapChallenge(env, {
      token: ch.token,
      solutions,
    });
    expect(redeemed.success).toBe(true);
    if (!redeemed.success) return;

    const ext = { apiEndpoint: "", siteKey: "", secretKey: "" };
    expect(await verifyCapToken(env, redeemed.token, "embedded", ext)).toBe(
      true,
    );
    expect(await verifyCapToken(env, redeemed.token, "embedded", ext)).toBe(
      false,
    );
  });

  test("issues and verifies embedded RSW time-lock (format 2) challenges with persisted KV keypair", async () => {
    const ch = (await issueCapChallenge(env, {
      protocol: "rsw",
      challengeCount: 50,
      challengeDifficulty: 4,
      hashwxChallengeCount: 4,
      hashwxDifficulty: 1_000_000,
      rswT: 1_000,
      instrumentation: true,
      blockAutomatedBrowsers: true,
    })) as Format2ChallengeResult;

    expect(ch.format).toBe(2);
    expect(ch.challenges.map((c) => c.protocol)).toEqual([
      "rsw",
      "instrumentation",
    ]);
    // Keypair is stored under its own KV key, separate from OIDC RSA keys.
    const persistedKeypair = await kvSessions.get("system:cap_rsw_keypair");
    expect(persistedKeypair).toBeTruthy();
    expect(await kvSessions.get("system:rsa_keypair")).toBeNull();

    const rsw = ch.challenges[0].payload as { N: string; x: string; t: number };
    const N = BigInt(`0x${rsw.N}`);
    let y = BigInt(`0x${rsw.x}`);
    for (let i = 0; i < rsw.t; i++) y = (y * y) % N;

    const { id, state } = await extractExpectedInstrumentationState(ch.token);

    // Wrong squaring output is rejected.
    const bad = await redeemCapChallenge(env, {
      token: ch.token,
      solutions: [
        { y: ((y + 1n) % N).toString(16) },
        {
          instr: { i: id, state, p: realisticBrowserProbe(), vp: [1420, 820] },
        },
      ],
    });
    expect(bad.success).toBe(false);

    // Correct squaring output + realistic browser probe succeeds.
    const ok = await redeemCapChallenge(env, {
      token: ch.token,
      solutions: [
        { y: y.toString(16) },
        {
          instr: { i: id, state, p: realisticBrowserProbe(), vp: [1420, 820] },
        },
      ],
    });
    expect(ok.success).toBe(true);
    if (!ok.success) return;

    const ext = { apiEndpoint: "", siteKey: "", secretKey: "" };
    expect(await verifyCapToken(env, ok.token, "embedded", ext)).toBe(true);

    // Evict the in-memory RSW keypair cache by issuing a challenge against a
    // separate KV store, then issue a second challenge against the original KV
    // store to verify the cold KV read + deserialization path reuses the exact
    // persisted modulus without overwriting KV.
    const otherKv = new MemoryKv({ "system:jwt_secret": JWT_SECRET });
    const otherEnv = {
      ...env,
      KV_SESSIONS: otherKv as unknown as KVNamespace,
    } as Env;
    const otherCh = (await issueCapChallenge(otherEnv, {
      protocol: "rsw",
      challengeCount: 50,
      challengeDifficulty: 4,
      hashwxChallengeCount: 4,
      hashwxDifficulty: 1_000_000,
      rswT: 1_000,
      instrumentation: false,
      blockAutomatedBrowsers: true,
    })) as Format2ChallengeResult;
    const otherN = (otherCh.challenges[0].payload as { N: string }).N;
    expect(otherN).not.toBe(rsw.N);

    const reloadedCh = (await issueCapChallenge(env, {
      protocol: "rsw",
      challengeCount: 50,
      challengeDifficulty: 4,
      hashwxChallengeCount: 4,
      hashwxDifficulty: 1_000_000,
      rswT: 1_000,
      instrumentation: false,
      blockAutomatedBrowsers: true,
    })) as Format2ChallengeResult;
    const reloadedRsw = reloadedCh.challenges[0].payload as {
      N: string;
      x: string;
      t: number;
    };
    expect(reloadedRsw.N).toBe(rsw.N);
    expect(await kvSessions.get("system:cap_rsw_keypair")).toBe(
      persistedKeypair,
    );

    let y2 = BigInt(`0x${reloadedRsw.x}`);
    for (let i = 0; i < reloadedRsw.t; i++) y2 = (y2 * y2) % N;
    const reloadedOk = await redeemCapChallenge(env, {
      token: reloadedCh.token,
      solutions: [{ y: y2.toString(16) }],
    });
    expect(reloadedOk.success).toBe(true);
  });

  test("rate limits /cap/challenge, /cap/redeem, and /register per IP", async () => {
    await setConfigValues(env.DB, {
      captcha_providers: ["cap"],
      cap_mode: "embedded",
      cap_protocol: "sha256",
      cap_challenge_count: 1,
      cap_challenge_difficulty: 1,
      cap_instrumentation: false,
    });
    const app = makeAuthApp();
    const headers = {
      "Content-Type": "application/json",
      "CF-Connecting-IP": "198.51.100.42",
    };
    const otherIpHeaders = {
      "Content-Type": "application/json",
      "CF-Connecting-IP": "198.51.100.99",
    };

    // /cap/challenge: 30 allowed per 60s, 31st is 429; another IP is unaffected.
    for (let i = 0; i < 30; i++) {
      const res = await app.fetch(
        new Request("https://prism.example/api/auth/cap/challenge", {
          method: "POST",
          headers,
        }),
        env,
        executionCtx,
      );
      expect(res.status).toBe(200);
    }
    const blockedChallenge = await app.fetch(
      new Request("https://prism.example/api/auth/cap/challenge", {
        method: "POST",
        headers,
      }),
      env,
      executionCtx,
    );
    expect(blockedChallenge.status).toBe(429);
    const otherIpChallenge = await app.fetch(
      new Request("https://prism.example/api/auth/cap/challenge", {
        method: "POST",
        headers: otherIpHeaders,
      }),
      env,
      executionCtx,
    );
    expect(otherIpChallenge.status).toBe(200);

    // /cap/redeem: 60 allowed per 60s, 61st is 429; another IP is unaffected.
    for (let i = 0; i < 60; i++) {
      const res = await app.fetch(
        new Request("https://prism.example/api/auth/cap/redeem", {
          method: "POST",
          headers,
          body: JSON.stringify({ token: "bad", solutions: [] }),
        }),
        env,
        executionCtx,
      );
      expect(res.status).toBe(200);
    }
    const blockedRedeem = await app.fetch(
      new Request("https://prism.example/api/auth/cap/redeem", {
        method: "POST",
        headers,
        body: JSON.stringify({ token: "bad", solutions: [] }),
      }),
      env,
      executionCtx,
    );
    expect(blockedRedeem.status).toBe(429);
    const otherIpRedeem = await app.fetch(
      new Request("https://prism.example/api/auth/cap/redeem", {
        method: "POST",
        headers: otherIpHeaders,
        body: JSON.stringify({ token: "bad", solutions: [] }),
      }),
      env,
      executionCtx,
    );
    expect(otherIpRedeem.status).toBe(200);

    // /register: 5 allowed per 300s, 6th is 429; another IP is unaffected.
    for (let i = 0; i < 5; i++) {
      const res = await app.fetch(
        new Request("https://prism.example/api/auth/register", {
          method: "POST",
          headers,
          body: JSON.stringify({
            email: `u${i}@example.com`,
            username: `user${i}`,
            password: "password1234",
          }),
        }),
        env,
        executionCtx,
      );
      expect(res.status).toBe(400); // fails captcha, still counts toward IP budget
    }
    const blockedRegister = await app.fetch(
      new Request("https://prism.example/api/auth/register", {
        method: "POST",
        headers,
        body: JSON.stringify({
          email: "u5@example.com",
          username: "user5",
          password: "password1234",
        }),
      }),
      env,
      executionCtx,
    );
    expect(blockedRegister.status).toBe(429);
    const otherIpRegister = await app.fetch(
      new Request("https://prism.example/api/auth/register", {
        method: "POST",
        headers: otherIpHeaders,
        body: JSON.stringify({
          email: "u6@example.com",
          username: "user6",
          password: "password1234",
        }),
      }),
      env,
      executionCtx,
    );
    expect(otherIpRegister.status).toBe(400);
  });

  test("captchaRefusal fails closed on unrecognised provider values", async () => {
    await setConfigValues(env.DB, {
      captcha_providers: ["pow"],
    });
    const refusal = await captchaRefusal(
      {
        env,
        req: { header: () => "198.51.100.7" },
      },
      {},
    );
    expect(refusal).toBe("captcha_provider_disabled");
  });

  test("validates embedded Cap config updates", async () => {
    const allowAll = () => true;

    const valid = await prepareConfigUpdates(
      {
        cap_mode: "embedded",
        cap_protocol: "rsw",
        cap_challenge_count: 50,
        cap_challenge_difficulty: 4,
        cap_hashwx_challenge_count: 4,
        cap_hashwx_difficulty: 1_000_000,
        cap_rsw_t: 75_000,
        cap_instrumentation: true,
        cap_block_automated_browsers: true,
      },
      allowAll,
    );
    expect("updates" in valid).toBe(true);

    const badProtocol = await prepareConfigUpdates(
      { cap_protocol: "invalid" },
      allowAll,
    );
    expect("refused" in badProtocol).toBe(true);

    const badRswT = await prepareConfigUpdates({ cap_rsw_t: 10 }, allowAll);
    expect("refused" in badRswT).toBe(true);

    const badBool = await prepareConfigUpdates(
      { cap_block_automated_browsers: "yes" },
      allowAll,
    );
    expect("refused" in badBool).toBe(true);
  });

  test("admin KV console protects system:cap_rsw_keypair from read, overwrite, and purge", async () => {
    const store = new Map<string, string>([
      ["system:cap_rsw_keypair", '{"N":"123","p":"11","q":"13"}'],
      ["system:temp", "ok"],
    ]);
    const listableKv = {
      get: async (k: string) => store.get(k) ?? null,
      getWithMetadata: async (k: string) => ({
        value: store.get(k) ?? null,
        metadata: null,
      }),
      put: async (k: string, v: string) => {
        store.set(k, v);
      },
      delete: async (k: string) => {
        store.delete(k);
      },
      list: async ({ prefix = "" }: { prefix?: string } = {}) => ({
        keys: [...store.keys()]
          .filter((name) => name.startsWith(prefix))
          .map((name) => ({ name })),
        list_complete: true,
      }),
    } as unknown as KVNamespace;

    const kvApp = new Hono<{
      Bindings: Env;
      Variables: { user: { id: string; username: string; role: string } };
    }>();
    kvApp.use("*", async (c, next) => {
      c.set("user", { id: "admin-1", username: "admin", role: "admin" });
      await next();
    });
    kvApp.route("/kv", adminKvRoutes);

    const kvEnv = {
      ...env,
      KV_CONSOLE: "full",
      KV_SESSIONS: listableKv,
    } as unknown as Env;

    // Reading returns protected metadata only, never the RSA factors.
    const readRes = await kvApp.fetch(
      new Request(
        "https://prism.example/kv/sessions/keys/system%3Acap_rsw_keypair",
      ),
      kvEnv,
      executionCtx,
    );
    expect(readRes.status).toBe(200);
    expect(await readRes.json()).toEqual({
      key: "system:cap_rsw_keypair",
      protected: true,
      exists: true,
      value: null,
      metadata: null,
    });

    // Overwriting is refused.
    const writeRes = await kvApp.fetch(
      new Request(
        "https://prism.example/kv/sessions/keys/system%3Acap_rsw_keypair",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ value: "tampered" }),
        },
      ),
      kvEnv,
      executionCtx,
    );
    expect(writeRes.status).toBe(403);
    expect(await writeRes.json()).toEqual({ error: "signing_key_protected" });

    // Prefix purge skips protected keys while deleting unprotected siblings.
    const purgeRes = await kvApp.fetch(
      new Request("https://prism.example/kv/sessions/purge?prefix=system%3A", {
        method: "POST",
      }),
      kvEnv,
      executionCtx,
    );
    expect(purgeRes.status).toBe(200);
    expect(await purgeRes.json()).toEqual({
      deleted: 1,
      skipped_protected: 1,
      more: false,
    });
    expect(store.has("system:cap_rsw_keypair")).toBe(true);
    expect(store.has("system:temp")).toBe(false);
  });
});
