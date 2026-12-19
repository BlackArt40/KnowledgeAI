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

  // F1: this endpoint performs a real outbound POST to {baseUrl}/{...} and
  // echoes the first 200 chars of a non-2xx body - an unvalidated baseUrl is
  // both an SSRF probe and a potential credential-leak channel.
  try {
    await resolveSafeModelBaseUrl(baseUrl);
  } catch (err) {
    if (modelId) setTestResult(u.id, modelId, false);
    return apiError(400, "bad_request", err instanceof Error ? err.message : "模型地址不被允许", { ok: false });
  }

  const start = Date.now();

  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
      body: JSON.stringify({ model: chatModel, messages: [{ role: "user", content: "Hi" }], max_tokens: 8, stream: false }),
      signal: AbortSignal.timeout(15000),
    });
    const latency = Date.now() - start;
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      if (modelId) setTestResult(u.id, modelId, false);
      return apiError(502, "upstream_error", `HTTP ${res.status}${text ? `: ${text.slice(0, 200)}` : ""}`, { ok: false, latency });
    }
    const data = await res.json();
    const reply = data.choices?.[0]?.message?.content ?? "";
    if (modelId) {
      setTestResult(u.id, modelId, true);
      return NextResponse.json({ ok: true, reply: String(reply).slice(0, 100), latency, model: sanitize(getModel(u.id, modelId)!) });
    }
    return NextResponse.json({ ok: true, reply: String(reply).slice(0, 100), latency });
  } catch (err) {
    const latency = Date.now() - start;
    if (modelId) setTestResult(u.id, modelId, false);
    return apiError(502, "upstream_error", err instanceof Error ? err.message : "连接失败", { ok: false, latency });
  }
}
