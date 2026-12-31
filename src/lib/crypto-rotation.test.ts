import crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decrypt, decryptFromString, encrypt, encryptToString, isEncrypted } from "./crypto";
import { kidForSecret } from "./keyring";

const SECRET_A = "rotation-secret-A-0123456789abcdef";
const SECRET_B = "rotation-secret-B-9876543210fedcba";

/** Reproduce pre-upgrade ciphertext JSON (HKDF salt="knowledgeai", info="encryption-key"). */
function legacyEncrypt(plaintext: string, masterSecret: string): string {
  const key = crypto.hkdfSync(
    "sha256",
    Buffer.from(masterSecret, "utf8"),
    Buffer.from("knowledgeai"),
    "encryption-key",
    32
  ) as unknown as Buffer;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return JSON.stringify({ iv: iv.toString("base64"), data: data.toString("base64"), tag: cipher.getAuthTag().toString("base64") });
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("crypto v2 envelope & AUTH_SECRET_PREVIOUS rotation", () => {
  it("emits a v2.<kid> prefixed envelope that isEncrypted recognizes", () => {
    vi.stubEnv("AUTH_SECRET", SECRET_A);
    const s = encryptToString("totp-base32-secret");
    const parts = s.split(".");
    expect(parts[0]).toBe("v2");
    expect(parts[1]).toBe(kidForSecret(SECRET_A));
    expect(parts).toHaveLength(5);
    expect(isEncrypted(s)).toBe(true);
    expect(decryptFromString(s)).toBe("totp-base32-secret");

    // encrypt()/decrypt() object roundtrip carries kid too
    const enc = encrypt("payload");
    expect(enc.kid).toBe(kidForSecret(SECRET_A));
    expect(decrypt(enc)).toBe("payload");
  });

  it("decrypts legacy plaintext passthrough and rejects malformed v2 strings", () => {
    vi.stubEnv("AUTH_SECRET", SECRET_A);
    expect(decryptFromString("plain-totp-secret")).toBe("plain-totp-secret");
    expect(isEncrypted("v2.only-two-parts")).toBe(false);
    expect(() => decryptFromString("v2.only-two-parts")).toThrow(/Malformed v2/);
    expect(() => decrypt({ iv: "AA==", data: "AA==", tag: "AA==", kid: "ffffffffffffffff" })).toThrow(/Unknown encryption kid/);
  });

  it("decrypts legacy JSON and old v2 ciphertexts after rotation with AUTH_SECRET_PREVIOUS", () => {
    vi.stubEnv("AUTH_SECRET", SECRET_A);
    const legacyStored = legacyEncrypt("legacy-totp-secret", SECRET_A);
    const v2Stored = encryptToString("v2-totp-secret");

    // Rotate master secret WITHOUT AUTH_SECRET_PREVIOUS -> old data must fail closed
    vi.stubEnv("AUTH_SECRET", SECRET_B);
    expect(() => decryptFromString(legacyStored)).toThrow();
    expect(() => decryptFromString(v2Stored)).toThrow();

    // Provide AUTH_SECRET_PREVIOUS -> both legacy and old v2 decrypt; new writes use B
    vi.stubEnv("AUTH_SECRET_PREVIOUS", `${SECRET_A}, ${SECRET_B}`);
    expect(decryptFromString(legacyStored)).toBe("legacy-totp-secret");
    expect(decryptFromString(v2Stored)).toBe("v2-totp-secret");

    const newStored = encryptToString("post-rotation-secret");
    expect(newStored.split(".")[1]).toBe(kidForSecret(SECRET_B));
    expect(decryptFromString(newStored)).toBe("post-rotation-secret");

    // Unknown v2 kid fails closed even when some previous secrets exist
    const fakeKid = "0123456789abcdef";
    expect(() => decryptFromString(`v2.${fakeKid}.${Buffer.from("iv").toString("base64")}.${Buffer.from("tag").toString("base64")}.`)).toThrow(/Unknown encryption kid/);
  });

  it("legacy JSON ciphertext encrypted with a previous secret also decrypts post-rotation", () => {
    vi.stubEnv("AUTH_SECRET", SECRET_B);
    vi.stubEnv("AUTH_SECRET_PREVIOUS", SECRET_A);
    const legacyStored = legacyEncrypt("totp-via-previous", SECRET_A);
    expect(decryptFromString(legacyStored)).toBe("totp-via-previous");
  });
});
