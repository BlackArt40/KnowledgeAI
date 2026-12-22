import { NextResponse } from "next/server";
import { getModel, setTestResult, sanitize } from "@/lib/models/store";
import { getRequestUser } from "@/lib/auth/guard";
import { resolveSafeModelBaseUrl } from "@/lib/security/ssrf";
import { TestModelRequest } from "@kai/shared/contracts/admin";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiBadRequest, apiError, apiNotFound, apiUnauthorized } from "@/lib/http/errors";
export const dynamic = "force-dynamic";

// POST /api/models/test  { id }  or  { provider, apiKey, baseUrl, chatModel }
export const POST = withRoute("POST /api/models/test", handlePOST);
async function handlePOST(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();

  const parsed = await parseBody(req, TestModelRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  let baseUrl: string, apiKey: string, chatModel: string, modelId: string | null = null;

  if (body.id) {
    const m = getModel(u.id, body.id);
    if (!m) return apiNotFound("模型配置不存在");
    baseUrl = m.baseUrl; apiKey = m.apiKey; chatModel = m.chatModel; modelId = m.id;
  } else {
    baseUrl = (body.baseUrl ?? "").replace(/\/$/, "");
    apiKey = body.apiKey ?? ""; chatModel = body.chatModel ?? "";
    if (!baseUrl || !chatModel)
      return apiBadRequest("baseUrl 和 chatModel 必填");
  }

  // F1: this endpoint performs a real outbound POST to {baseUrl}/{...} - an
  // unvalidated baseUrl is both an SSRF probe and a credential-leak channel.
  // The validated URL object is what we actually request (never the raw input).
  let target: string;
  try {
    target = (await resolveSafeModelBaseUrl(baseUrl)).toString().replace(/\/$/, "");
  } catch (err) {
    if (modelId) setTestResult(u.id, modelId, false);
    return apiError(400, "bad_request", err instanceof Error ? err.message : "模型地址不被允许", { ok: false });
  }

  const start = Date.now();

  try {
    // Security review: a public host can 302/307 to the cloud metadata
    // service, so redirects MUST be followed manually and every hop
    // re-validated with the same SSRF policy (see src/lib/security/ssrf.ts).
    const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
    const MAX_REDIRECTS = 3;
    let requestUrl = `${target}/chat/completions`;
    let method = "POST";
    let requestBody: string | undefined = JSON.stringify({
      model: chatModel,
      messages: [{ role: "user", content: "Hi" }],
      max_tokens: 8,
      stream: false,
    });
    let res: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      res = await fetch(requestUrl, {
        method,
        headers: {
          ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: requestBody,
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
      });
      if (!REDIRECT_STATUS.has(res.status)) break;
      const location = res.headers.get("location");
      if (!location) {
        if (modelId) setTestResult(u.id, modelId, false);
        return apiError(502, "upstream_error", `HTTP ${res.status}（重定向缺少 Location）`, {
          ok: false,
          latency: Date.now() - start,
        });
      }
      const next = new URL(location, requestUrl).toString();
      try {
        await resolveSafeModelBaseUrl(next);
      } catch (err) {
        if (modelId) setTestResult(u.id, modelId, false);
        return apiError(400, "bad_request", err instanceof Error ? err.message : "重定向目标不被允许", {
          ok: false,
        });
      }
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        requestBody = undefined;
      }
      requestUrl = next;
      if (hop === MAX_REDIRECTS) {
        if (modelId) setTestResult(u.id, modelId, false);
        return apiError(502, "upstream_error", "重定向次数过多", { ok: false, latency: Date.now() - start });
      }
    }
    const latency = Date.now() - start;
    if (!res) {
      return apiError(502, "upstream_error", "连接失败", { ok: false, latency });
    }
    if (!res.ok) {
      // Never echo the upstream body: it can contain internal host names or
      // metadata responses (the original SSRF leak channel).
      if (modelId) setTestResult(u.id, modelId, false);
      return apiError(502, "upstream_error", `HTTP ${res.status}`, { ok: false, latency });
    }
    const data = await res.json();
    const reply = data.choices?.[0]?.message?.content ?? "";
    if (modelId) {
      setTestResult(u.id, modelId, true);
      return NextResponse.json({ ok: true, reply: String(reply).slice(0, 100), latency, model: sanitize(getModel(u.id, modelId)!) });
    }
    return NextResponse.json({ ok: true, reply: String(reply).slice(0, 100), latency });
  } catch {
    const latency = Date.now() - start;
    if (modelId) setTestResult(u.id, modelId, false);
    // Generic message: err.message can leak internal hostnames / DNS details.
    return apiError(502, "upstream_error", "连接失败", { ok: false, latency });
  }
}
