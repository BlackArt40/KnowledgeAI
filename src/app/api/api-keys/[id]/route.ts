import { NextResponse } from "next/server";
import { toggleKey, deleteKey, listKeys } from "@/lib/apikeys/store";
import { getRequestUser } from "@/lib/auth/guard";
import { recordAudit } from "@/lib/security/audit";
import { ApiKeyStatusRequest } from "@kai/shared/contracts/admin";
import { parseBody } from "@/lib/http/body";
import { apiInternalError, apiNotFound, apiUnauthorized } from "@/lib/http/errors";
import { withRoute } from "@/lib/http/route";
export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };

// PATCH /api/api-keys/[id] - toggle status (owner only)
export const PATCH = withRoute("PATCH /api/api-keys/[id]", handlePATCH);
async function handlePATCH(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const { id } = await params;
  const parsed = await parseBody(req, ApiKeyStatusRequest);
  if (!parsed.ok) return parsed.response;
  const key = toggleKey(id, parsed.data.status, u.id);
  if (!key) return apiNotFound("密钥不存在");
  recordAudit({
    actorId: u.id,
    actor: u.name,
    action: "apikey.toggle",
    target: key.name,
    detail: parsed.data.status === "active" ? "启用 API 密钥" : "停用 API 密钥",
  });
  return NextResponse.json({ key });
}

// DELETE /api/api-keys/[id] - delete key (owner only)
export const DELETE = withRoute("DELETE /api/api-keys/[id]", handleDELETE);
async function handleDELETE(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const { id } = await params;
  const key = listKeys(u.id).find((k) => k.id === id);
  let ok: boolean;
  try {
    ok = await deleteKey(id, u.id);
  } catch {
    // P1-2：DB 删除失败时密钥仍在内存，返回 5xx 可重试。
    return apiInternalError("删除失败，请稍后重试");
  }
  if (!ok) return apiNotFound("密钥不存在");
  recordAudit({
    actorId: u.id,
    actor: u.name,
    action: "apikey.delete",
    target: key?.name ?? id,
    detail: "删除 API 密钥",
  });
  return NextResponse.json({ ok: true });
}
