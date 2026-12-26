import { NextResponse } from "next/server";
import { listModelsSafe, createModel, getProvider, sanitize, PROVIDERS } from "@/lib/models/store";
import { getRequestUser } from "@/lib/auth/guard";
import { resolveSafeModelBaseUrl } from "@/lib/security/ssrf";
import { CreateModelRequest } from "@kai/shared/contracts/admin";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiBadRequest, apiUnauthorized } from "@/lib/http/errors";
export const dynamic = "force-dynamic";

// GET /api/models - list THIS USER's configured models + provider presets
export const GET = withRoute("GET /api/models", handleGET);
async function handleGET(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  return NextResponse.json({
    models: listModelsSafe(u.id),
    providers: PROVIDERS,
  });
}

// POST /api/models - create a new model config for THIS USER
export const POST = withRoute("POST /api/models", handlePOST);
async function handlePOST(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();

  const parsed = await parseBody(req, CreateModelRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  const preset = body.provider ? getProvider(body.provider) : undefined;
  const baseUrl = body.baseUrl ?? preset?.baseUrl ?? "";

  // The baseUrl is an outbound request target - reject private / loopback
  // / link-local / cloud-metadata hosts before persisting it.
  if (baseUrl.trim()) {
    try {
      await resolveSafeModelBaseUrl(baseUrl.trim());
    } catch (err) {
      return apiBadRequest(err instanceof Error ? err.message : "模型地址不被允许");
    }
  }

  const result = createModel(u.id, {
    name: body.name ?? "",
    provider: body.provider ?? "custom",
    apiKey: body.apiKey,
    baseUrl,
    chatModel: body.chatModel ?? "",
    embeddingModel: body.embeddingModel,
  });

  if ("error" in result) return apiBadRequest(result.error);
  // 与 GET / PATCH 一致：永不向客户端回传明文 apiKey，仅返回掩码形状。
  return NextResponse.json({ model: sanitize(result) }, { status: 201 });
}
