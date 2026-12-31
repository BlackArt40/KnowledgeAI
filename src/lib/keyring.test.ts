import { afterEach, describe, expect, it, vi } from "vitest";
import {
  derivePurposeKey,
  findSecretByKid,
  getMasterKeyring,
  kidForSecret,
  type KeyPurpose,
} from "./keyring";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("keyring HKDF purpose separation & rotation keyring", () => {
  it("derives distinct 256-bit keys per purpose, separated from the raw secret", () => {
    const secret = "master-secret-for-domain-separation";
    const purposes: KeyPurpose[] = ["enc", "jwt", "audit-hmac"];
    const keys = purposes.map((p) => derivePurposeKey(secret, p));

    for (const k of keys) {
      expect(k.length).toBe(32);
      expect(k.toString("utf8")).not.toBe(secret);
    }
    expect(keys[0].equals(keys[1])).toBe(false);
    expect(keys[0].equals(keys[2])).toBe(false);
    expect(keys[1].equals(keys[2])).toBe(false);
  });

  it("is deterministic per (secret, purpose) and keyed by secret value in cache", () => {
    const a1 = derivePurposeKey("secret-A", "enc");
    const b1 = derivePurposeKey("secret-B", "enc");
    expect(a1.equals(b1)).toBe(false);
    // Re-fetch original secret -> cache must return the key for secret-A, not B.
    expect(derivePurposeKey("secret-A", "enc").equals(a1)).toBe(true);
    expect(derivePurposeKey("secret-B", "enc").equals(b1)).toBe(true);
  });

  it("kidForSecret is deterministic, 16 hex chars and collision-free across secrets", () => {
    const kidA = kidForSecret("secret-A");
    const kidB = kidForSecret("secret-B");
    expect(kidA).toMatch(/^[0-9a-f]{16}$/);
    expect(kidA).toBe(kidForSecret("secret-A"));
    expect(kidA).not.toBe(kidB);
  });

  it("getMasterKeyring parses AUTH_SECRET_PREVIOUS (trim, dedupe, drop current)", () => {
    vi.stubEnv("AUTH_SECRET_PREVIOUS", " old-one , ,old-two,old-one,current, old-two ");
    expect(getMasterKeyring("current")).toEqual(["current", "old-one", "old-two"]);

    vi.stubEnv("AUTH_SECRET_PREVIOUS", "");
    expect(getMasterKeyring("current")).toEqual(["current"]);
    delete process.env.AUTH_SECRET_PREVIOUS;
    expect(getMasterKeyring("current")).toEqual(["current"]);
  });

  it("findSecretByKid matches current and previous secrets and rejects unknown kids", () => {
    const ring = ["cur-secret", "prev-secret"];
    expect(findSecretByKid(ring, kidForSecret("prev-secret"))).toBe("prev-secret");
    expect(findSecretByKid(ring, kidForSecret("cur-secret"))).toBe("cur-secret");
    expect(findSecretByKid(ring, "0000000000000000")).toBeUndefined();
  });
});
