// Unit tests: auth/session (jose JWT + Web Crypto PBKDF2).
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  createToken,
  verifyToken,
  createPreAuthToken,
  verifyPreAuthToken,
  hashPassword,
  verifyPassword,
  revokeJti,
  type AuthUser,
} from "./session";
import { __setJtiRedisForTest, __resetJtiStateForTest } from "./jti-shared";
import { hashPasswordSync } from "./password-format";

const user: AuthUser = { id: "usr_1", email: "a@b.dev", name: "A", role: "editor" };

beforeEach(() => {
  // Fresh revocation blacklist per test.
  delete (globalThis as Record<string, unknown>).__KAI_REVOKED_JTI__;
  // Isolate from any developer-machine Redis; tests inject fakes on demand.
  vi.stubEnv("REDIS_URL", "");
  __resetJtiStateForTest();
});

afterEach(() => {
  __resetJtiStateForTest();
  vi.unstubAllEnvs();
});

describe("session JWT", () => {
  it("round-trips a signed token", async () => {
    const token = await createToken(user);
    expect(token.split(".")).toHaveLength(3);
    const payload = await verifyToken(token);
    expect(payload).toMatchObject({ id: "usr_1", email: "a@b.dev", role: "editor" });
  });

  it("carries a jti tied to the session and revokes it on demand", async () => {
    // login flow: session id -> jti
    const token = await createToken(user, 7 * 86400, { jti: "ses_abc123" });
    expect(await verifyToken(token)).toMatchObject({ id: "usr_1" });
    // settings -> 注销设备: jti blacklisted -> token rejected immediately
    revokeJti("ses_abc123");
    expect(await verifyToken(token)).toBeNull();
    // other tokens (different jti) remain valid
    const other = await createToken(user, 7 * 86400, { jti: "ses_other" });
    expect(await verifyToken(other)).toMatchObject({ id: "usr_1" });
  });

  it("rejects a token revoked on another instance via the shared store", async () => {
    __setJtiRedisForTest({
      set: vi.fn(async () => "OK"),
      get: vi.fn(async () => "1"),
    });
    const token = await createToken(user, 7 * 86400, { jti: "ses_remote" });
    expect(await verifyToken(token)).toBeNull();
    // The shared hit warms the local cache - it stays rejected even if Redis
    // then flaps (no flip-flop on the same instance).
    __setJtiRedisForTest({
      set: vi.fn(async () => "OK"),
      get: vi.fn(async () => {
        throw new Error("down");
      }),
    });
    expect(await verifyToken(token)).toBeNull();
  });

  it("keeps enforcing local revokes and fails open cross-instance while the shared store is down", async () => {
    __setJtiRedisForTest({
      set: vi.fn(async () => {
        throw new Error("down");
      }),
      get: vi.fn(async () => {
        throw new Error("down");
      }),
    });
    revokeJti("ses_local_only");
    const revoked = await createToken(user, 7 * 86400, { jti: "ses_local_only" });
    // Same-instance revoke is still enforced from the local Map.
    expect(await verifyToken(revoked)).toBeNull();
    // An unrevoked token must stay valid - an outage must not lock everyone out.
    const live = await createToken(user, 7 * 86400, { jti: "ses_live" });
    expect(await verifyToken(live)).toMatchObject({ id: "usr_1" });
  });

  it("verifies tokens signed by the pre-jose implementation (wire compat)", async () => {
    // Rebuild the old hand-rolled HS256 JWT (same AUTH_SECRET) and assert
    // jose still accepts it - sessions minted before the swap keep working.
    const secret = process.env.AUTH_SECRET || "dev-secret-change-in-production";
    const b64url = (buf: Uint8Array) =>
      btoa(String.fromCharCode(...buf)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const header = b64url(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
    const payload = b64url(
      enc.encode(JSON.stringify({ ...user, exp: Math.floor(Date.now() / 1000) + 3600 }))
    );
    const data = `${header}.${payload}`;
    const sig = b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data))));
    expect(await verifyToken(`${data}.${sig}`)).toMatchObject({ id: "usr_1", role: "editor" });
    // a legacy pre-auth token is still rejected as a session credential
    const prePayload = b64url(
      enc.encode(JSON.stringify({ ...user, purpose: "2fa-enroll", exp: Math.floor(Date.now() / 1000) + 300 }))
    );
    const preData = `${header}.${prePayload}`;
    const preSig = b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(preData))));
    expect(await verifyToken(`${preData}.${preSig}`)).toBeNull();
    expect(await verifyPreAuthToken(`${preData}.${preSig}`)).toMatchObject({ purpose: "2fa-enroll" });
  });

  it("rejects tampered tokens", async () => {
    const token = await createToken(user);
    const parts = token.split(".");
    parts[1] = parts[1].slice(0, -1) + (parts[1].endsWith("A") ? "B" : "A"); // flip payload
    expect(await verifyToken(parts.join("."))).toBeNull();
  });

  it("rejects expired tokens", async () => {
    const token = await createToken(user, -10);
    expect(await verifyToken(token)).toBeNull();
  });

  it("rejects garbage / wrong-shape tokens", async () => {
    expect(await verifyToken("not-a-jwt")).toBeNull();
    expect(await verifyToken("a.b")).toBeNull();
  });

  it("rejects pre-auth tokens as session credentials (2FA bypass guard)", async () => {
    const pre = await createPreAuthToken(user);
    expect(await verifyToken(pre)).toBeNull();
    const payload = await verifyPreAuthToken(pre);
    expect(payload?.purpose).toBe("2fa-enroll");
  });
});

describe("pre-auth tokens", () => {
  it("rejects wrong purpose and tampered pre-auth tokens", async () => {
    const token = await createPreAuthToken(user);
    const bad = token.slice(0, -2) + "xx";
    expect(await verifyPreAuthToken(bad)).toBeNull();
  });

  it("issues a 3-part JWT carrying the user id and rejects a session token", async () => {
    const pre = await createPreAuthToken(user);
    expect(pre.split(".")).toHaveLength(3);
    expect(await verifyPreAuthToken(pre)).toMatchObject({ id: user.id, purpose: "2fa-enroll" });
    const session = await createToken(user);
    expect(await verifyPreAuthToken(session)).toBeNull();
  });
});

describe("password hashing", () => {
  it("round-trips pbkdf2 hashes", async () => {
    const hash = await hashPassword("s3cret-pass");
    expect(hash.startsWith("pbkdf2$100000$")).toBe(true);
    expect(await verifyPassword("s3cret-pass", hash)).toBe(true);
    expect(await verifyPassword("wrong-pass", hash)).toBe(false);
  });

  it("rejects malformed stored hashes", async () => {
    expect(await verifyPassword("x", "not-a-hash")).toBe(false);
    expect(await verifyPassword("x", "sha1$abc")).toBe(false);
  });

  // seed / 演示账号走同步实现（auth/password-format.ts）：格式必须与异步版本
  // 完全一致，避免新写入的哈希被误判成非 pbkdf2$ 的 legacy 旧行。
  it("accepts hashes produced by the sync seed helper", async () => {
    const hash = hashPasswordSync("s3cret-pass");
    expect(hash.startsWith("pbkdf2$100000$")).toBe(true);
    expect(await verifyPassword("s3cret-pass", hash)).toBe(true);
    expect(await verifyPassword("wrong-pass", hash)).toBe(false);
  });
});

describe("session JWT HKDF key separation & kid rotation", () => {
  it("signs with a kid header and verifies old-kid tokens during AUTH_SECRET_PREVIOUS grace", async () => {
    const { decodeProtectedHeader } = await import("jose");
    const { kidForSecret } = await import("@/lib/keyring");
    vi.stubEnv("AUTH_SECRET", "jwt-master-A-0123456789abcdef012345");
    vi.stubEnv("AUTH_SECRET_PREVIOUS", "");
    const tokenA = await createToken(user, 3600, { jti: "ses_rot_a" });
    const headerA = decodeProtectedHeader(tokenA);
    expect(headerA.kid).toBe(kidForSecret("jwt-master-A-0123456789abcdef012345"));

    // Rotate master to B without keyring -> A-kid token rejected
    vi.stubEnv("AUTH_SECRET", "jwt-master-B-9876543210fedcba987654");
    expect(await verifyToken(tokenA)).toBeNull();

    // With AUTH_SECRET_PREVIOUS -> old token accepted, new tokens minted with B's kid
    vi.stubEnv("AUTH_SECRET_PREVIOUS", "jwt-master-A-0123456789abcdef012345");
    expect(await verifyToken(tokenA)).toMatchObject({ id: user.id, email: user.email });
    const tokenB = await createToken(user, 3600, { jti: "ses_rot_b" });
    expect(decodeProtectedHeader(tokenB).kid).toBe(kidForSecret("jwt-master-B-9876543210fedcba987654"));
    expect(await verifyToken(tokenB)).toMatchObject({ id: user.id });
  });

  it("verifies pre-auth tokens and legacy raw-secret tokens across rotation grace", async () => {
    vi.stubEnv("AUTH_SECRET", "jwt-master-A-0123456789abcdef012345");
    vi.stubEnv("AUTH_SECRET_PREVIOUS", "");
    const preA = await createPreAuthToken(user);
    expect(await verifyPreAuthToken(preA)).toMatchObject({ purpose: "2fa-enroll" });

    // Legacy raw-secret token minted under A (no kid header)
    const { SignJWT } = await import("jose");
    const legacyRawToken = await new SignJWT({ ...user })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
      .sign(new TextEncoder().encode("jwt-master-A-0123456789abcdef012345"));

    vi.stubEnv("AUTH_SECRET", "jwt-master-B-9876543210fedcba987654");
    vi.stubEnv("AUTH_SECRET_PREVIOUS", "jwt-master-A-0123456789abcdef012345");
    expect(await verifyPreAuthToken(preA)).toMatchObject({ id: user.id, purpose: "2fa-enroll" });
    expect(await verifyToken(legacyRawToken)).toMatchObject({ id: user.id });

    // Unknown kid header is rejected outright
    const forgedKid = await new SignJWT({ ...user })
      .setProtectedHeader({ alg: "HS256", kid: "0000000000000000" })
      .setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
      .sign(new TextEncoder().encode("jwt-master-B-9876543210fedcba987654"));
    expect(await verifyToken(forgedKid)).toBeNull();
  });
});
