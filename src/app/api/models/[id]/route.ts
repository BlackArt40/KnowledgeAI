import { NextResponse } from "next/server";
import { updateModel, deleteModel, sanitize } from "@/lib/models/store";
import { getRequestUser } from "@/lib/auth/guard";
import { resolveSafeModelBaseUrl } from "@/lib/security/ssrf";
import { UpdateModelRequest } from "@kai/shared/contracts/admin";
import { parseBody } from "@/lib/http/body";
import { apiBadRequest, apiInternalError, apiNotFound, apiUnauthorized } from "@/lib/http/errors";
import { withRoute } from "@/lib/http/route";
export const dynamic = "force-dynamic";

// PATCH /api/models/[id] - update THIS USER's model config
export const PATCH = withRoute("PATCH /api/models/[id]", handlePATCH);
async function handlePATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const { id } = await params;

  const parsed = await parseBody(req, UpdateModelRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  // F1: re-validate whenever the update carries a baseUrl - PATCH was the
  // second way to plant an internal target after the create-path check.
  const nextBaseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
  if (nextBaseUrl) {
    try {
      await resolveSafeModelBaseUrl(nextBaseUrl);
    } catch (err) {
      return apiBadRequest(err instanceof Error ? err.message : "模型地址不被允许");
    }
  }

  const result = updateModel(u.id, id, body);
  if ("error" in result) return apiNotFound(result.error);
  return NextResponse.json({ model: sanitize(result) });
}

// DELETE /api/models/[id] - remove THIS USER's model config
export const DELETE = withRoute("DELETE /api/models/[id]", handleDELETE);
async function handleDELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const { id } = await params;
  let ok: boolean;
  try {
    ok = await deleteModel(u.id, id);
  } catch {
    // P1-2：DB 删除失败时模型配置仍在，返回 5xx 可重试。
    return apiInternalError("删除失败，请稍后重试");
  }
  if (!ok) return apiNotFound("模型配置不存在");
  return NextResponse.json({ ok: true });
}
