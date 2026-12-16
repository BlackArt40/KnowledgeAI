// external provider 的单测：源开关（env 门控）、四类搜索的映射与降级、抓取清洗、
// 统一检索的去重与深抓。之前 0% 覆盖（92 行），全靠 smoke 真打外网。
//
// 所有网络调用用 stubGlobal("fetch") 拦掉；env 用 stubEnv 控制「走真实实现 / 走演示」。
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  crawlUrl,
  deepCrawl,
  externalLabel,
  getSourceConfig,
  isExternalEnabled,
  searchExternal,
} from "./provider";

function stubFetch(impl: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => impl(String(input), init));
  vi.stubGlobal("fetch", fn);
  return fn;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const WEB_ONLY = { web: true, arxiv: false, github: false };
const ARXIV_ONLY = { web: false, arxiv: true, github: false };
const GITHUB_ONLY = { web: false, arxiv: false, github: true };
const NONE = { web: false, arxiv: false, github: false };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("源开关与标签", () => {
  it("没有 key 时只有 ArXiv 可用（免费），GitHub 需要 token", () => {
    expect(getSourceConfig()).toEqual({ web: false, arxiv: true, github: false });
    expect(isExternalEnabled()).toBe(true); // ArXiv 常开，所以永远至少有一个源
    expect(externalLabel()).toBe("ArXiv");
  });

  it("按 Tavily > SerpAPI > Brave 的优先级取标签", () => {
    vi.stubEnv("TAVILY_API_KEY", "t");
    expect(getSourceConfig().web).toBe(true);
    expect(externalLabel()).toBe("Tavily + ArXiv");

    vi.unstubAllEnvs();
    vi.stubEnv("SERPAPI_KEY", "s");
    expect(externalLabel()).toBe("SerpAPI + ArXiv");

    vi.unstubAllEnvs();
    vi.stubEnv("BRAVE_SEARCH_KEY", "b");
    expect(externalLabel()).toBe("Brave + ArXiv");
  });

  it("GitHub token 打开 github 源并进入标签", () => {
    vi.stubEnv("GITHUB_TOKEN", "ghp_x");
    expect(getSourceConfig()).toEqual({ web: false, arxiv: true, github: true });
    expect(externalLabel()).toBe("ArXiv + GitHub");
  });
});

describe("Web 搜索：三家实现 + 演示降级", () => {
  it("Tavily 结果映射为 web 结果（snippet 截 300 字，权威域加权）", async () => {
    vi.stubEnv("TAVILY_API_KEY", "t");
    stubFetch(() =>
      json({
        results: [
          { title: "结果 A", url: "https://arxiv.org/abs/1", content: "长".repeat(400), score: 0.8 },
        ],
      })
    );

    const [r] = await searchExternal("知识库", { config: WEB_ONLY });

    expect(r.id).toBe("web:https://arxiv.org/abs/1");
    expect(r.sourceType).toBe("web");
    expect(r.title).toBe("结果 A");
    expect(r.snippet).toHaveLength(300);
    expect(r.score).toBeCloseTo(0.9); // qualityScore：基础 0.8 + arxiv.org 权威加权 0.1
  });

  it("Tavily 报错时降级为演示结果", async () => {
    vi.stubEnv("TAVILY_API_KEY", "t");
    stubFetch(() => json({ error: "boom" }, 500));

    const results = await searchExternal("知识库", { config: WEB_ONLY });

    expect(results).toHaveLength(4); // demoWebResults 固定 4 条
    expect(results[0].id).toBe("web:demo-0");
    expect(results[0].title).toContain("知识库");
    expect(results[0].score).toBeGreaterThan(results[3].score); // 分数递减
  });

  it("SerpAPI 映射 organic_results 并按 maxPerSource 截断", async () => {
    vi.stubEnv("SERPAPI_KEY", "s");
    stubFetch(() =>
      json({
        organic_results: [
          { title: "A", link: "https://a.example/1", snippet: "摘要 A" },
          { title: "B", link: "https://b.example/2" }, // 没有 snippet
        ],
      })
    );

    const results = await searchExternal("q", { config: WEB_ONLY, maxPerSource: 1 });

    expect(results).toHaveLength(1);
    expect(results[0].url).toBe("https://a.example/1");
    expect(results[0].snippet).toBe("摘要 A");
  });

  it("Brave 映射 web.results 并对 description 截断", async () => {
    vi.stubEnv("BRAVE_SEARCH_KEY", "b");
    const fetchMock = stubFetch(() =>
      json({ web: { results: [{ title: "C", url: "https://c.example/3", description: "d".repeat(500) }] } })
    );

    const [r] = await searchExternal("q", { config: WEB_ONLY });

    expect(r.title).toBe("C");
    expect(r.snippet).toHaveLength(300);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("search.brave.com");
    expect((init?.headers as Record<string, string>)["X-Subscription-Token"]).toBe("b");
  });

  it("Brave 报错时同样降级为演示结果", async () => {
    vi.stubEnv("BRAVE_SEARCH_KEY", "b");
    stubFetch(() => json({}, 429));

    const results = await searchExternal("q", { config: WEB_ONLY });

    expect(results).toHaveLength(4);
    expect(results[0].sourceType).toBe("web");
  });
});

describe("ArXiv", () => {
  const FEED = `<feed>
    <entry>
      <id>http://arxiv.org/abs/2026.00001v1</id>
      <title>  A Study of\n Things </title>
      <summary>  Abstract text  </summary>
      <published>2026-12-01T00:00:00Z</published>
      <author><name>Zhang, Y.</name></author>
    </entry>
    <entry>
      <id>http://arxiv.org/abs/2026.00002v1</id>
      <title>Second</title>
      <summary>Second abstract</summary>
    </entry>
    <entry>
      <summary>no id -> skipped</summary>
    </entry>
  </feed>`;

  it("解析 Atom feed：abs→pdf、标题换行折叠、作者与日期透传", async () => {
    stubFetch(() => new Response(FEED, { status: 200 }));

    const results = await searchExternal("q", { config: ARXIV_ONLY });

    expect(results).toHaveLength(2); // 第三条没有 <id>，跳过
    const byUrl = Object.fromEntries(results.map((r) => [r.url, r]));
    expect(byUrl["http://arxiv.org/pdf/2026.00001v1"]).toBeDefined();
    const first = byUrl["http://arxiv.org/pdf/2026.00001v1"];
    // 只把换行替换成空格、不折叠连续空白，所以是双空格（记录现状，不是 bug 修复）
    expect(first.title).toBe("A Study of  Things");
    expect(first.snippet).toBe("Abstract text");
    expect(first.author).toBe("Zhang, Y.");
    expect(first.publishedAt).toBe("2026-12-01T00:00:00Z");
    expect(first.id.startsWith("arxiv:")).toBe(true);
  });

  it("请求失败时降级为演示论文（最多 3 条）", async () => {
    stubFetch(() => Promise.reject(new Error("offline")));

    const results = await searchExternal("知识库", { config: ARXIV_ONLY, maxPerSource: 10 });

    expect(results).toHaveLength(3);
    expect(results[0].sourceType).toBe("arxiv");
    expect(results[0].title).toContain("知识库");
    expect(results[0].author).toBe("Zhang, Y.");
    expect(results[0].publishedAt).toBeDefined();
  });

  it("非 2xx 也算失败并降级", async () => {
    stubFetch(() => new Response("nope", { status: 503 }));

    const results = await searchExternal("q", { config: ARXIV_ONLY });

    expect(results).toHaveLength(3);
  });
});

describe("GitHub", () => {
  it("仓库结果映射：star 影响分数、author 取 owner.login", async () => {
    stubFetch(() =>
      json({
        items: [
          {
            full_name: "acme/kb",
            html_url: "https://github.com/acme/kb",
            description: null, // 没有描述走兜底文案
            stargazers_count: 500,
            updated_at: "2026-12-01T00:00:00Z",
            owner: { login: "acme" },
          },
        ],
      })
    );

    const [r] = await searchExternal("kb", { config: GITHUB_ONLY });

    expect(r.title).toBe("acme/kb");
    expect(r.author).toBe("acme");
    expect(r.snippet).toContain("★500");
    expect(r.publishedAt).toBe("2026-12-01T00:00:00Z");
    expect(r.score).toBeLessThanOrEqual(1);
  });

  it("配了 token 时带 Authorization 头", async () => {
    vi.stubEnv("GITHUB_TOKEN", "ghp_x");
    const fetchMock = stubFetch(() => json({ items: [] }));

    await searchExternal("kb", { config: GITHUB_ONLY });

    const [, init] = fetchMock.mock.calls[0];
    expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer ghp_x");
  });

  it("请求失败时降级为演示仓库（最多 3 条）", async () => {
    stubFetch(() => json({}, 403));

    const results = await searchExternal("Know ledge", { config: GITHUB_ONLY, maxPerSource: 9 });

    expect(results).toHaveLength(3);
    expect(results[0].title).toBe("know-ledge-tool-1"); // 空白转连字符并小写
    expect(results[0].sourceType).toBe("github");
  });
});

describe("演示来源标记", () => {
  it("web 失败降级的结果带 demo:true", async () => {
    vi.stubEnv("TAVILY_API_KEY", "t");
    stubFetch(() => json({ error: "boom" }, 500));

    const results = await searchExternal("q", { config: WEB_ONLY });

    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.demo === true)).toBe(true);
  });

  it("arxiv 失败降级的结果带 demo:true", async () => {
    stubFetch(() => new Response("nope", { status: 503 }));

    const results = await searchExternal("q", { config: ARXIV_ONLY });

    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.demo === true)).toBe(true);
  });

  it("github 失败降级与「没有任何源」的演示结果同样带 demo:true", async () => {
    stubFetch(() => json({}, 403));
    const gh = await searchExternal("q", { config: GITHUB_ONLY });
    expect(gh.length).toBeGreaterThan(0);
    expect(gh.every((r) => r.demo === true)).toBe(true);

    const none = await searchExternal("q", { config: NONE });
    expect(none.length).toBeGreaterThan(0);
    expect(none.every((r) => r.demo === true)).toBe(true);
  });

  it("真实检索结果不带 demo 标记", async () => {
    vi.stubEnv("TAVILY_API_KEY", "t");
    stubFetch(() =>
      json({ results: [{ title: "真实结果", url: "https://real.example/a", content: "摘要", score: 0.8 }] })
    );

    const [r] = await searchExternal("q", { config: WEB_ONLY });

    expect(r.title).toBe("真实结果");
    expect(r.demo).toBeUndefined();
  });
});

describe("crawlUrl / deepCrawl", () => {
  it("抓取后剥掉 script/style/标签/实体并压缩空白", async () => {
    stubFetch(
      () =>
        new Response(
          "<html><head><style>.a{}</style><script>alert(1)</script></head><body><h1>标题</h1>\n\n<p>&nbsp;正文 &amp; 内容</p></body></html>",
          { status: 200 }
        )
    );

    const text = await crawlUrl("https://example.com/page");

    expect(text).toBe("标题 正文 内容");
    expect(text).not.toMatch(/<|>/);
  });

  it("非 2xx 与网络异常都返回 null", async () => {
    stubFetch(() => new Response("no", { status: 404 }));
    await expect(crawlUrl("https://example.com/404")).resolves.toBeNull();

    stubFetch(() => Promise.reject(new Error("dns")));
    await expect(crawlUrl("https://example.com/err")).resolves.toBeNull();
  });

  it("超长正文截到 2000 字", async () => {
    stubFetch(() => new Response("x".repeat(5000), { status: 200 }));
    const text = await crawlUrl("https://example.com/long");
    expect(text).toHaveLength(2000);
  });

  it("deepCrawl 只抓前 topN 条，其余原样保留", async () => {
    stubFetch(() => new Response("<p>全文</p>", { status: 200 }));
    const results = [
      { id: "a", sourceType: "web" as const, title: "A", url: "https://a.example", snippet: "s", score: 0.9 },
      { id: "b", sourceType: "web" as const, title: "B", url: "https://b.example", snippet: "s", score: 0.8 },
      { id: "c", sourceType: "web" as const, title: "C", url: "https://c.example", snippet: "s", score: 0.7 },
    ];

    const out = await deepCrawl(results, 2);

    expect(out[0].fullText).toBe("全文");
    expect(out[1].fullText).toBe("全文");
    expect(out[2].fullText).toBeUndefined();
    expect(out.map((r) => r.id)).toEqual(["a", "b", "c"]); // 顺序保持
  });

  it("deepCrawl 抓取失败时保留原条目", async () => {
    stubFetch(() => new Response("", { status: 500 }));
    const out = await deepCrawl(
      [{ id: "a", sourceType: "web" as const, title: "A", url: "https://a.example", snippet: "s", score: 0.9 }],
      1
    );
    expect(out[0].fullText).toBeUndefined();
  });
});

describe("searchExternal 聚合", () => {
  it("没有任何源时返回演示 web 结果", async () => {
    const results = await searchExternal("q", { config: NONE, maxPerSource: 2 });
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.sourceType === "web")).toBe(true);
  });

  it("多源结果按 URL 归一化去重，保留较高分", async () => {
    vi.stubEnv("TAVILY_API_KEY", "t");
    stubFetch((url) => {
      if (String(url).includes("tavily")) {
        return json({ results: [{ title: "网页", url: "https://dup.example/a/", content: "短", score: 0.5 }] });
      }
      return json({
        items: [
          {
            full_name: "dup/repo",
            html_url: "https://dup.example/a",
            description: "更长的描述文本",
            stargazers_count: 90000,
            updated_at: "2026-12-01T00:00:00Z",
            owner: { login: "dup" },
          },
        ],
      });
    });

    const results = await searchExternal("q", { config: { web: true, arxiv: false, github: true } });

    expect(results).toHaveLength(1);
    expect(results[0].score).toBeGreaterThan(0.5); // 合并后取较高分
    expect(results[0].snippet).toContain("更长的描述");
  });

  it("deepCrawlTopN > 0 且 web 开启时抓取前 N 条的全文", async () => {
    vi.stubEnv("TAVILY_API_KEY", "t");
    const fetchMock = stubFetch((url) => {
      if (String(url).includes("tavily")) {
        return json({
          results: [
            { title: "A", url: "https://a.example/1", content: "摘要", score: 0.9 },
            { title: "B", url: "https://b.example/2", content: "摘要", score: 0.8 },
          ],
        });
      }
      return new Response("<p>爬到的全文</p>", { status: 200 });
    });

    const results = await searchExternal("q", { config: WEB_ONLY, deepCrawlTopN: 1 });

    expect(results[0].fullText).toBe("爬到的全文");
    expect(results[1].fullText).toBeUndefined();
    // 1 次搜索 + 1 次抓取
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
