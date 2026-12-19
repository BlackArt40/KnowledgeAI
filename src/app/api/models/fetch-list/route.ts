import { NextResponse } from "next/server";
import { getRequestUser } from "@/lib/auth/guard";
import { resolveSafeModelBaseUrl } from "@/lib/security/ssrf";
import { FetchModelListRequest } from "@kai/shared/contracts/admin";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiBadRequest, apiError, apiUnauthorized } from "@/lib/http/errors";
export const dynamic = "force-dynamic";

// POST /api/models/fetch-list  { apiKey, baseUrl }
export const POST = withRoute("POST /api/models/fetch-list", handlePOST);
async function handlePOST(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();

  const parsed = await parseBody(req, FetchModelListRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  const baseUrl = body.baseUrl.replace(/\/$/, "");
  const apiKey = body.apiKey ?? "";

  // F1: GET {baseUrl}/models is server-side and user-controlled - SSRF guard.
  // The validated URL object is what we actually request (never the raw input).
  let target: string;
  try {
    target = (await resolveSafeModelBaseUrl(baseUrl)).toString().replace(/\/$/, "");
  } catch (err) {
    return apiBadRequest(err instanceof Error ? err.message : "模型地址不被允许");
  }

  const start = Date.now();

  try {
    // Security review P0: a public host can 302 to the cloud metadata service,
    // so redirects MUST be followed manually and every hop re-validated with
    // the same SSRF policy (see src/lib/security/ssrf.ts).
    const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
    const MAX_REDIRECTS = 3;
    let requestUrl = `${target}/models`;
    let res: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      res = await fetch(requestUrl, {
        method: "GET",
        headers: { ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
      });
      if (!REDIRECT_STATUS.has(res.status)) break;
      const location = res.headers.get("location");
      if (!location) {
        return apiError(502, "upstream_error", `HTTP ${res.status}（重定向缺少 Location）`, { latency: Date.now() - start });
      }
      // Follow the Location as-is (RFC 7231), but validate the hop first.
      const next = new URL(location, requestUrl).toString();
      try {
        await resolveSafeModelBaseUrl(next);
      } catch (err) {
        return apiBadRequest(err instanceof Error ? err.message : "重定向目标不被允许");
      }
      requestUrl = next;
      if (hop === MAX_REDIRECTS) {
        return apiError(502, "upstream_error", "重定向次数过多", { latency: Date.now() - start });
      }
    }
    if (!res) {
      return apiError(502, "upstream_error", "连接失败", { latency: Date.now() - start });
    }
    const latency = Date.now() - start;
    if (!res.ok) {
      // Never echo the upstream body: it can contain internal host names or
      // metadata responses (the original SSRF leak channel).
      return apiError(502, "upstream_error", `HTTP ${res.status}`, { latency });
    }

    const data = await res.json();
    let rawModels: { id?: string; model?: string }[] = [];
    if (Array.isArray(data?.data)) rawModels = data.data;
    else if (Array.isArray(data?.models)) rawModels = data.models;
    else if (Array.isArray(data)) rawModels = data;

    const models = rawModels
      .map((m) => m.id ?? m.model)
      .filter((id): id is string => typeof id === "string" && id.length > 0)
      .sort();

    if (models.length === 0)
      return apiError(502, "upstream_error", "提供商返回了空的模型列表", { latency });

    const EMBED_PATTERNS = /embed|bge|e5|voyage|nomic|gte|jina|sentence/;
    const embedding = models.filter((m) => EMBED_PATTERNS.test(m.toLowerCase()));
    const chat = models.filter((m) => !EMBED_PATTERNS.test(m.toLowerCase()));

    return NextResponse.json({ ok: true, models, chat, embedding, count: models.length, latency });
  } catch {
    const latency = Date.now() - start;
    // Generic message: err.message can leak internal hostnames / DNS details.
    return apiError(502, "upstream_error", "连接失败", { latency });
  }
}
