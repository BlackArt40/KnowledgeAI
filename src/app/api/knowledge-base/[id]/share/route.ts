import { NextResponse } from "next/server";
import { getKb } from "@/lib/kb/store";
import { canAccessKb } from "@/lib/team/store";
import {
  createKbShare,
  getKbShareByKb,
  revokeKbShareByKb,
  sanitizeKbShare,
} from "@/lib/kb/kb-share";
import { getRequestUser } from "@/lib/auth/guard";
import { recordAudit } from "@/lib/security/audit";
import { notifyManagers } from "@/lib/team/notify";
import { KbShareRequest } from "@kai/shared/contracts/kb";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiForbidden, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

// 共享与分发：整库只读公开链接（GET 查询 / POST 创建或替换 / DELETE 撤销）。
// 与文档分享同权限口径：能编辑该库即可分享（KB owner / editor / edit 权限），
// 跨租户一律 403（canEditKb 内含 workspace 边界）。

async function loadKb(req: Request, id: string) {
  const u = await getRequestUser(req);
  if (!u) return { error: apiUnauthorized() };
  const kb = getKb(id);
  if (!kb) return { error: apiNotFound("知识库不存在") };
  const allowed = canAccessKb(u, kb, "edit");
  if (!allowed) return { error: apiForbidden("无编辑权限") };
  return { u, kb };
}

// GET /api/knowledge-base/[id]/share — active link config (token + settings)
export const GET = withRoute("GET /api/knowledge-base/[id]/share", handleGET);
async function handleGET(req: Request, { params }: Params) {
  const { id } = await params;
  const r = await loadKb(req, id);
  if ("error" in r) return r.error;
  const share = getKbShareByKb(id);
  return NextResponse.json({ share: share ? sanitizeKbShare(share) : null });
}

// POST /api/knowledge-base/[id]/share
// { expiresAt?: number | null, password?: string | null, maxViews?: number | null }
export const POST = withRoute("POST /api/knowledge-base/[id]/share", handlePOST);
async function handlePOST(req: Request, { params }: Params) {
  const { id } = await params;
  const r = await loadKb(req, id);
  if ("error" in r) return r.error;

  const parsed = await parseBody(req, KbShareRequest, { lenient: true });
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  // expiresAt: epoch ms, or null/absent for "never"
  const expiresAt = body.expiresAt ?? undefined;

  // password: empty string clears it
  const password = body.password?.trim() || undefined;

  // maxViews: positive integer, null/absent = unlimited
  const maxViews = body.maxViews ?? undefined;

  const share = createKbShare({ kbId: id, createdBy: r.u.id, expiresAt, password, maxViews });
  recordAudit({
    actorId: r.u.id,
    actor: r.u.name,
    action: "sharelink.create",
    target: r.kb.name,
    detail: `创建知识库分享链接（${share.expiresAt ? "限时" : "永久"}${share.passwordHash ? " + 密码" : ""}${share.maxViews !== undefined ? `，最多 ${share.maxViews} 次` : ""}）`,
  });
  notifyManagers(
    {
      title: "知识库公开分享链接已创建",
      body: `${r.u.name} 为「${r.kb.name}」创建了公开分享链接`,
      link: "/team",
    },
    { exceptUserId: r.u.id }
  );
  return NextResponse.json({ share: sanitizeKbShare(share) }, { status: 201 });
}

// DELETE /api/knowledge-base/[id]/share — revoke the active link
export const DELETE = withRoute("DELETE /api/knowledge-base/[id]/share", handleDELETE);
async function handleDELETE(req: Request, { params }: Params) {
  const { id } = await params;
  const r = await loadKb(req, id);
  if ("error" in r) return r.error;
  const ok = revokeKbShareByKb(id);
  if (ok) {
    recordAudit({
      actorId: r.u.id,
      actor: r.u.name,
      action: "sharelink.revoke",
      target: r.kb.name,
      detail: "撤销知识库分享链接",
    });
    notifyManagers(
      {
        title: "知识库公开分享链接已撤销",
        body: `${r.u.name} 撤销了「${r.kb.name}」的公开分享链接`,
        link: "/team",
      },
      { exceptUserId: r.u.id }
    );
  }
  return NextResponse.json({ ok });
}
