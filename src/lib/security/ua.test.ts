import { describe, expect, it } from "vitest";
import { clientInfoFromRequest } from "./ua";

function req(headers: Record<string, string>): Request {
  return new Request("http://localhost/api/auth/login", { headers });
}

describe("clientInfoFromRequest", () => {
  it("忽略客户端伪造的最左 XFF，取代理追加的地址", () => {
    // 攻击者自带 "1.2.3.4"，代理追加真实来源 10.0.0.8。
    const info = clientInfoFromRequest(
      req({
        "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)",
        "x-forwarded-for": "1.2.3.4, 10.0.0.8",
      })
    );
    expect(info.ip).toBe("10.0.0.8");
    expect(info.location).toBe("本地网络");
  });

  it("没有代理头时回落为本地", () => {
    const info = clientInfoFromRequest(req({ "user-agent": "curl/8.0" }));
    expect(info.ip).toBe("本地");
    expect(info.location).toBe("本地网络");
  });

  it("只有 X-Real-IP 时使用它", () => {
    const info = clientInfoFromRequest(req({ "x-real-ip": "198.51.100.7" }));
    expect(info.ip).toBe("198.51.100.7");
    expect(info.location).toBe("未知地区");
  });
});
