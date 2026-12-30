// External data source provider: Web search, web crawler, ArXiv, GitHub.
// Sources use real HTTP APIs only; unconfigured or failed sources return [] (never
// fabricate citations). Registered in src/lib/providers/status.ts via getProviderStatus().

import type { ExternalResult, SourceConfig } from "./types";
import { qualityScore, deduplicateResults } from "./types";
import { log } from "@/lib/observability/log";

// ── Source config (env-gated) ────────────────────────────────────────────
export function getSourceConfig(): SourceConfig {
  return {
    web: !!(process.env.TAVILY_API_KEY || process.env.SERPAPI_KEY || process.env.BRAVE_SEARCH_KEY),
    arxiv: true, // ArXiv API is free, no key needed
    github: !!process.env.GITHUB_TOKEN, // optional token for higher rate limit
  };
}

export function isExternalEnabled(): boolean {
  const cfg = getSourceConfig();
  return cfg.web || cfg.arxiv || cfg.github;
}

export function externalLabel(): string {
  const cfg = getSourceConfig();
  const parts: string[] = [];
  if (cfg.web) {
    if (process.env.TAVILY_API_KEY) parts.push("Tavily");
    else if (process.env.SERPAPI_KEY) parts.push("SerpAPI");
    else if (process.env.BRAVE_SEARCH_KEY) parts.push("Brave");
  }
  if (cfg.arxiv) parts.push("ArXiv");
  if (cfg.github) parts.push("GitHub");
  return parts.length > 0 ? parts.join(" + ") : "未配置外部数据源";
}

// ── Web search (Tavily / SerpAPI / Brave) ────────────────────────────────
async function webSearch(query: string, maxResults = 5): Promise<ExternalResult[]> {
  if (process.env.TAVILY_API_KEY) {
    try { return await tavilySearch(query, maxResults); }
    catch (e) { log.error({ err: e }, "[external] Tavily search failed"); }
  }
  if (process.env.SERPAPI_KEY) {
    try { return await serpApiSearch(query, maxResults); }
    catch (e) { log.error({ err: e }, "[external] SerpAPI search failed"); }
  }
  if (process.env.BRAVE_SEARCH_KEY) {
    try { return await braveSearch(query, maxResults); }
    catch (e) { log.error({ err: e }, "[external] Brave search failed"); }
  }
  return [];
}

async function tavilySearch(query: string, maxResults: number): Promise<ExternalResult[]> {
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: process.env.TAVILY_API_KEY,
      query, max_results: maxResults, include_raw_content: false,
    }),
  });
  if (!res.ok) throw new Error(`Tavily ${res.status}`);
  const data = await res.json() as { results: { title: string; url: string; content: string; score: number }[] };
  return (data.results ?? []).map((r) => ({
    id: `web:${r.url}`, sourceType: "web" as const,
    title: r.title, url: r.url, snippet: r.content.slice(0, 300),
    score: qualityScore(r.score ?? 0.5, r.url),
  }));
}

async function serpApiSearch(query: string, maxResults: number): Promise<ExternalResult[]> {
  const res = await fetch(
    `https://serpapi.com/search.json?api_key=${process.env.SERPAPI_KEY}&q=${encodeURIComponent(query)}&num=${maxResults}`
  );
  if (!res.ok) throw new Error(`SerpAPI ${res.status}`);
  const data = await res.json() as { organic_results?: { title: string; link: string; snippet: string }[] };
  return (data.organic_results ?? []).slice(0, maxResults).map((r) => ({
    id: `web:${r.link}`, sourceType: "web" as const,
    title: r.title, url: r.link, snippet: r.snippet ?? "",
    score: qualityScore(0.6, r.link),
  }));
}

async function braveSearch(query: string, maxResults: number): Promise<ExternalResult[]> {
  const res = await fetch(
    `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${maxResults}`,
    { headers: { "X-Subscription-Token": process.env.BRAVE_SEARCH_KEY! } }
  );
  if (!res.ok) throw new Error(`Brave ${res.status}`);
  const data = await res.json() as { web?: { results?: { title: string; url: string; description: string }[] } };
  return (data.web?.results ?? []).slice(0, maxResults).map((r) => ({
    id: `web:${r.url}`, sourceType: "web" as const,
    title: r.title, url: r.url, snippet: (r.description ?? "").slice(0, 300),
    score: qualityScore(0.55, r.url),
  }));
}

// ── Web crawler ───────────────────────────────────────────────────────────
export async function crawlUrl(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "KnowledgeAI-Bot/1.0" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    return html
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&[a-z]+;/gi, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 2000);
  } catch { return null; }
}

export async function deepCrawl(results: ExternalResult[], topN = 3): Promise<ExternalResult[]> {
  const top = results.slice(0, topN);
  const crawled = await Promise.all(
    top.map(async (r) => {
      const fullText = await crawlUrl(r.url);
      return fullText ? { ...r, fullText } : r;
    })
  );
  return results.map((r) => crawled.find((c) => c.id === r.id) ?? r);
}

// ── ArXiv search ──────────────────────────────────────────────────────────
async function arxivSearch(query: string, maxResults = 5): Promise<ExternalResult[]> {
  try {
    const res = await fetch(
      `http://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(query)}&max_results=${maxResults}`,
      { signal: AbortSignal.timeout(10_000) }
    );
    if (!res.ok) throw new Error(`ArXiv ${res.status}`);
    const xml = await res.text();
    return parseArxivXml(xml);
  } catch (e) {
    log.error({ err: e }, "[external] ArXiv search failed");
    return [];
  }
}

function parseArxivXml(xml: string): ExternalResult[] {
  const results: ExternalResult[] = [];
  // Split-based parse (no stateful regex exec over the raw feed).
  for (const chunk of xml.split("<entry>").slice(1)) {
    const entry = chunk.split("</entry>")[0] ?? "";
    const title = entry.match(/<title>([\s\S]*?)<\/title>/)?.[1]?.trim() ?? "";
    const url = entry.match(/<id>([\s\S]*?)<\/id>/)?.[1]?.trim() ?? "";
    const summary = entry.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]?.trim() ?? "";
    const published = entry.match(/<published>([\s\S]*?)<\/published>/)?.[1]?.trim();
    const authorMatch = entry.match(/<name>([\s\S]*?)<\/name>/);
    if (url) {
      results.push({
        id: `arxiv:${url}`, sourceType: "arxiv",
        title: title.replace(/\n/g, " ").trim(),
        url: url.replace("abs", "pdf"),
        snippet: summary.replace(/\n/g, " ").slice(0, 300),
        score: qualityScore(0.65, url, published),
        publishedAt: published, author: authorMatch?.[1]?.trim(),
      });
    }
  }
  return results;
}

// ── GitHub search ─────────────────────────────────────────────────────────
async function githubSearch(query: string, maxResults = 5): Promise<ExternalResult[]> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github.v3+json",
    "User-Agent": "KnowledgeAI-Bot/1.0",
  };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  try {
    const res = await fetch(
      `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=${maxResults}&sort=stars`,
      { headers, signal: AbortSignal.timeout(10_000) }
    );
    if (!res.ok) throw new Error(`GitHub ${res.status}`);
    const data = await res.json() as { items?: { full_name: string; html_url: string; description: string; stargazers_count: number; updated_at: string; owner: { login: string } }[] };
    return (data.items ?? []).slice(0, maxResults).map((repo) => ({
      id: `github:${repo.html_url}`, sourceType: "github" as const,
      title: repo.full_name, url: repo.html_url,
      snippet: (repo.description ?? `GitHub repository: ${repo.full_name} (★${repo.stargazers_count})`).slice(0, 300),
      score: qualityScore(Math.min(0.95, 0.4 + repo.stargazers_count / 100000), repo.html_url, repo.updated_at),
      publishedAt: repo.updated_at, author: repo.owner?.login,
    }));
  } catch (e) {
    log.error({ err: e }, "[external] GitHub search failed");
    return [];
  }
}

// ── Unified search: query all enabled sources, deduplicate, score ────────
export async function searchExternal(
  query: string,
  options?: { config?: SourceConfig; maxPerSource?: number; deepCrawlTopN?: number }
): Promise<ExternalResult[]> {
  const cfg = options?.config ?? getSourceConfig();
  const maxPerSource = options?.maxPerSource ?? 5;
  const all: ExternalResult[] = [];

  const tasks: Promise<ExternalResult[]>[] = [];
  if (cfg.web) tasks.push(webSearch(query, maxPerSource));
  if (cfg.arxiv) tasks.push(arxivSearch(query, maxPerSource));
  if (cfg.github) tasks.push(githubSearch(query, maxPerSource));

  const results = await Promise.all(tasks);
  for (const r of results) all.push(...r);

  // Deduplicate by normalized URL (criterion #3).
  let deduped = deduplicateResults(all);

  // Deep crawl top-N web results for full text.
  const crawlN = options?.deepCrawlTopN ?? 0;
  if (crawlN > 0 && cfg.web) {
    deduped = await deepCrawl(deduped, crawlN);
  }

  return deduped;
}
