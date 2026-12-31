// AES-256-GCM 静态加密单测（原 scripts/smoke/test-audit-encrypt.ts 的直接函数级断言迁入）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { encrypt, decrypt, encryptToString, decryptFromString, isEncrypted } from "./crypto";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("crypto.ts (AES-256-GCM + HKDF)", () => {
  it("encrypt/decrypt round-trip：随机 IV 产生不同密文但解出同一明文", () => {
    const plaintext = "kai_sk_test_secret_123";
    const a = encrypt(plaintext);
    const b = encrypt(plaintext);

    expect(a.iv).toHaveLength(16); // 12 bytes base64
    expect(a.tag.length).toBeGreaterThan(0);
    expect(a.data).not.toBe(b.data); // random IV
    expect(decrypt(a)).toBe(plaintext);
    expect(decrypt(b)).toBe(plaintext);
  });

  it("encryptToString / decryptFromString / isEncrypted 往返与旧明文透传", () => {
    const s = encryptToString("totp-secret-base32");
    expect(isEncrypted(s)).toBeTruthy();
    expect(decryptFromString(s)).toBe("totp-secret-base32");

    expect(decryptFromString("legacy-plaintext")).toBe("legacy-plaintext");
    expect(isEncrypted("legacy-plaintext")).toBeFalsy();
    expect(isEncrypted('{"foo":1}')).toBeFalsy();
    expect(isEncrypted("not json")).toBeFalsy();
  });

  it("密文被篡改时 GCM auth tag 校验失败抛错，不静默返回明文", () => {
    vi.stubEnv("AUTH_SECRET", "crypto-unit-test-secret-0123456789abcdef");
    const stored = encryptToString("sensitive-value");
    const parts = stored.split(".");
    parts[4] = "AAAA" + parts[4].slice(4);

    expect(() => decryptFromString(parts.join("."))).toThrow();

    // Legacy JSON format tamper also throws
    const enc = encrypt("sensitive-value");
    const legacy = JSON.stringify({ iv: enc.iv, data: "AAAA" + enc.data.slice(4), tag: enc.tag });
    expect(() => decryptFromString(legacy)).toThrow();
  });

  it("AUTH_SECRET 轮换后旧密文解密失败抛错", () => {
    vi.stubEnv("AUTH_SECRET", "first-secret-0123456789abcdef012345");
    const stored = encryptToString("model-api-key");

    vi.stubEnv("AUTH_SECRET", "rotated-secret-9876543210fedcba9876");
    expect(() => decryptFromString(stored)).toThrow();
  });
});
