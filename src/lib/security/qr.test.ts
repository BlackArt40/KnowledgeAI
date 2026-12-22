// Unit tests: security/qr (otpauth URI -> scannable image data URL).
import { describe, it, expect } from "vitest";
import { renderOtpAuthQR } from "./qr";
import { generateSecret, generateOTPAuthURI } from "./totp";

describe("renderOtpAuthQR", () => {
  it("renders an otpauth URI as a base64 image data URL and echoes the URI", async () => {
    const uri = generateOTPAuthURI(generateSecret(), "user@example.com", "KnowledgeAI");
    const qr = await renderOtpAuthQR(uri);
    expect(qr.dataUrl.startsWith("data:image/")).toBe(true);
    expect(qr.dataUrl.length).toBeGreaterThan(200);
    expect(qr.uri).toBe(uri);
  });
});
