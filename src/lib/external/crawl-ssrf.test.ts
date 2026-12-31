// SSRF regression for crawlUrl: search-result URLs (and their redirect chains)
// are untrusted input and must never reach loopback / RFC1918 / link-local
// metadata / IPv6 internal targets. Follows the mock style of ssrf.test.ts
// (stub node:dns/promises lookup + stubGlobal fetch; zero real network calls).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_SSRF_REDIRECTS } from "@/lib/security/ssrf";
import { crawlUrl } from "./provider";

const lookup = vi.fn();
vi.mock("node:dns/promises", () => ({
  default: { lookup: (...args: unknown[]) => lookup(...args) },
}));

const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("SSRF_ALLOW_PRIVATE_HOSTS", "false");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("crawlUrl SSRF 防护", () => {
  it.each([
    "http://127.0.0.1:8080/admin",
    "http://localhost:3000/api/health",
    "http://169.254.169.254/latest/meta-data/",
    "http://10.1.2.3/internal",
    "http://172.16.0.5/internal",
    "http://192.168.1.1/router",
    "http://[::1]:3000/",
    "http://[fd00::1]/",
    "http://[fe80::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:169.254.169.254]/latest/meta-data/",
  ])("拒绝直接抓取内网/回环/metadata 目标 %s 且不发起请求", async (target) => {
    // localhost resolves via mocked dns.lookup only for non-literal hosts;
    // make it loopback so DNS check would block it too.
    lookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    expect(await crawlUrl(target)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("拒绝非 http/https 协议", async () => {
    expect(await crawlUrl("file:///etc/passwd")).toBeNull();
    expect(await crawlUrl("gopher://127.0.0.1/")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("拒绝解析到任一私网 A 记录的公网域名（含混合解析结果）", async () => {
    lookup.mockResolvedValue([
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.8", family: 4 },
    ]);
    expect(await crawlUrl("https://rebind.example.com/page")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("公网 URL 302 跳转到云元数据被逐跳拦截（只请求第一跳）", async () => {
    fetchMock.mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      })
    );
    expect(await crawlUrl("https://public.example.com/page")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: "manual" });
  });

  it("公网 URL 302 跳转到回环地址（相对/绝对 Location）被拦截", async () => {
    fetchMock.mockResolvedValue(
      new Response(null, { status: 301, headers: { location: "//127.0.0.1:3000/secret" } })
    );
    expect(await crawlUrl("https://public.example.com/page")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("正常跟随公网重定向（相对 Location）并返回提取文本", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: "/final" } })
      )
      .mockResolvedValueOnce(
        new Response("<html><body><script>bad()</script><p>重定向正文</p></body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        })
      );
    const text = await crawlUrl("https://example.com/start");
    expect(text).toBe("重定向正文");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toBe("https://example.com/final");
  });

  it("重定向缺少 Location 或超过最大跳数时返回 null", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302 }));
    expect(await crawlUrl("https://example.com/no-loc")).toBeNull();

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "https://example.com/loop" } })
    );
    expect(await crawlUrl("https://example.com/loop")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(MAX_SSRF_REDIRECTS + 1);
  });

  it("正常公开 HTML 与 text/plain URL 返回清洗后的文本", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        "<html><head><style>.a{color:red}</style><script>x=1</script></head><body><h1>公开标题</h1><p>正文&nbsp;内容</p></body></html>",
        { status: 200, headers: { "content-type": "text/html" } }
      )
    );
    expect(await crawlUrl("https://example.com/public")).toBe("公开标题 正文 内容");

    fetchMock.mockResolvedValueOnce(
      new Response("纯文本公开内容", { status: 200, headers: { "content-type": "text/plain" } })
    );
    expect(await crawlUrl("https://example.com/plain.txt")).toBe("纯文本公开内容");
  });

  it("非 HTML/文本内容、HTTP 错误与请求超时/异常均返回 null", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('{"secret":true}', { status: 200, headers: { "content-type": "application/json" } })
    );
    expect(await crawlUrl("https://example.com/data.json")).toBeNull();

    fetchMock.mockResolvedValueOnce(new Response("forbidden", { status: 403 }));
    expect(await crawlUrl("https://example.com/403")).toBeNull();

    fetchMock.mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
    expect(await crawlUrl("https://example.com/slow")).toBeNull();

    fetchMock.mockRejectedValueOnce(new Error("socket hang up"));
    expect(await crawlUrl("https://example.com/reset")).toBeNull();
  });

  it("超过响应体大小上限（Content-Length 声明或流式超限）时拒绝读取并返回 null", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response("x".repeat(64), {
        status: 200,
        headers: { "content-type": "text/html", "content-length": String(5 * 1024 * 1024) },
      })
    );
    expect(await crawlUrl("https://example.com/huge-declared")).toBeNull();

    // 3 MiB of streamed chunks without a Content-Length header.
    const chunk = new Uint8Array(1024 * 1024).fill(65);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 3; i++) controller.enqueue(chunk);
        controller.close();
      },
    });
    fetchMock.mockResolvedValueOnce(
      new Response(stream, { status: 200, headers: { "content-type": "text/html" } })
    );
    expect(await crawlUrl("https://example.com/huge-stream")).toBeNull();
  });

  it("空响应体（res.body 为 null）安全返回空文本或 null 不抛异常", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 200, headers: { "content-type": "text/html" } })
    );
    await expect(crawlUrl("https://example.com/empty")).resolves.toBe("");
  });
});
