import { NextResponse } from "next/server";
import { toggleKey, deleteKey, listKeys } from "@/lib/apikeys/store";
import { getRequestUser } from "@/lib/auth/guard";
import { recordAudit } from "@/lib/security/audit";
import { ApiKeyStatusRequest } from "@kai/shared/contracts/admin";
import { parseBody } from "@/lib/http/body";
export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };

// PATCH /api/api-keys/[id] - toggle status (owner only)
export async function PATCH(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const { id } = await params;
  const parsed = await parseBody(req, ApiKeyStatusRequest);
  if (!parsed.ok) return parsed.response;
  const key = toggleKey(id, parsed.data.status, u.id);
  if (!key) return NextResponse.json({ error: "密钥不存在" }, { status: 404 });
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
export async function DELETE(req: Request, { params }: Params) {
  const u = await getRequestUser(req);
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const { id } = await params;
  const key = listKeys(u.id).find((k) => k.id === id);
  const ok = deleteKey(id, u.id);
  if (!ok) return NextResponse.json({ error: "密钥不存在" }, { status: 404 });
  recordAudit({
    actorId: u.id,
    actor: u.name,
    action: "apikey.delete",
    target: key?.name ?? id,
    detail: "删除 API 密钥",
  });
  return NextResponse.json({ ok: true });
}
