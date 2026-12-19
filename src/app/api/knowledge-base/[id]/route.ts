import { NextResponse } from "next/server";
import { getKb, listDocuments, updateKbSettings, deleteKb, canViewDoc } from "@/lib/kb/store";
import { canAccessKb } from "@/lib/team/store";
import { getRequestUser } from "@/lib/auth/guard";
import { kbRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { recordAudit } from "@/lib/security/audit";
import { UpdateKbRequest } from "@kai/shared/contracts/kb";
import { parseBody } from "@/lib/http/body";
import {
  apiError,
  apiForbidden,
  apiInternalError,
  apiNotFound,
  apiUnauthorized,
} from "@/lib/http/errors";
import { log } from "@/lib/obs/log";
import { withRoute } from "@/lib/http/route";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

// A KB is viewable by its owner OR by team members when shared (not private),
// and only within the SAME workspace (P4-3 tenant isolation).
async function loadAccessible(req: Request, id: string) {
  const u = await getRequestUser(req);
  if (!u) return { error: apiUnauthorized() };
  const kb = getKb(id);
  if (!kb) return { error: apiNotFound("知识库不存在") };
  if (kb.workspaceId !== u.workspaceId)
    return { error: apiForbidden("无权访问") };
  if (!canAccessKb(u, kb))
    return { error: apiForbidden("无权访问") };
  // P3-3: per-KB tier (proxy can't see path params) - covers GET/PATCH/DELETE/upload.
  const rl = await kbRateLimit(id);
  if (!rl.allowed) return { error: rateLimitResponse(rl, "kb") };
  return { kb, u };
}

// GET /api/knowledge-base/[id] - kb detail + documents + aggregate stats
export const GET = withRoute("GET /api/knowledge-base/[id]", handleGET);
async function handleGET(req: Request, { params }: Params) {
  const { id } = await params;
  const r = await loadAccessible(req, id);
  if ("error" in r) return r.error;
  // Cross-process: with a separate queue worker (BullMQ), processing happens
  // in another process that persists stage/status to the DB; this process's
  // store snapshot may be stale, so reload non-terminal docs before reading.
  // 回源按文档退避（1s 起、翻倍、上限 10s）并复用并发请求的在途查询，避免
  // 详情页 3s 轮询把一个卡住的文档放大成每秒一次 DB 查询。
  const { refreshDocsWithBackoff } = await import("@/lib/db/hydrate/refresh");
  const staleDocs = listDocuments(id).filter((d) =>
    ["queued", "parsing", "chunking", "vectorizing"].includes(d.status)
  );
  if (staleDocs.length > 0) {
    await refreshDocsWithBackoff(staleDocs.map((d) => d.id));
  }
  // P4-2: document-level permissions - hide private docs from non-owners and
  // carry each doc's access override so the UI can render per-doc controls.
  const visible = listDocuments(id).filter((d) => canViewDoc(r.kb, d, r.u.id, r.u.workspaceId));
  const docs = visible.map((d) => ({ ...d, access: d.access ?? null }));
  const stats = {
    total: docs.length,
    ready: docs.filter((d) => d.status === "ready").length,
    processing: docs.filter((d) =>
      ["queued", "parsing", "chunking", "vectorizing"].includes(d.status)
    ).length,
    chunks: docs.reduce((s, d) => s + d.chunks, 0),
    size: docs.reduce((s, d) => s + Math.max(0, d.size), 0),
  };
  // 共享与分发：canEdit 决定前端是否展示分享入口（编辑权限才能建链接）。
  const canEdit = canAccessKb(r.u, r.kb, "edit");
  return NextResponse.json({ kb: r.kb, docs, stats, permissions: { canEdit } });
}

// PATCH /api/knowledge-base/[id] - update settings (owner or edit-level share)
// P4-1 optimistic concurrency: the client sends `baseVersion` (the version it
// last saw); a stale version returns 409 instead of silently overwriting.
export const PATCH = withRoute("PATCH /api/knowledge-base/[id]", handlePATCH);
async function handlePATCH(req: Request, { params }: Params) {
  const { id } = await params;
  const r = await loadAccessible(req, id);
  if ("error" in r) return r.error;
  if (!canAccessKb(r.u, r.kb, "edit"))
    return apiForbidden("无编辑权限");
  const parsed = await parseBody(req, UpdateKbRequest);
  if (!parsed.ok) return parsed.response;
  const { baseVersion, ...settings } = parsed.data;
  const result = updateKbSettings(id, settings, { baseVersion, actor: r.u.name });
  if (!result) return apiNotFound("知识库不存在");
  if (result.conflict) {
    return apiError(
      409,
      "conflict",
      "该知识库设置已被其他成员修改，请刷新后重试",
      { currentVersion: result.kb.version }
    );
  }
  return NextResponse.json({ kb: result.kb });
}

// DELETE /api/knowledge-base/[id] - owner only
export const DELETE = withRoute("DELETE /api/knowledge-base/[id]", handleDELETE);
async function handleDELETE(req: Request, { params }: Params) {
  const { id } = await params;
  const r = await loadAccessible(req, id);
  if ("error" in r) return r.error;
  if (r.kb.ownerId !== r.u.id)
    return apiForbidden("仅拥有者可删除");
  let ok: boolean;
  try {
    ok = await deleteKb(id);
  } catch (err) {
    // P1-2：DB 删除失败时内存未动，明确返回 5xx 让客户端重试（幂等）。
    log.error({ err, kbId: id }, "[kb] deleteKb failed");
    return apiInternalError("删除失败，请稍后重试");
  }
  if (!ok) return apiNotFound("知识库不存在");
  recordAudit({
    actorId: r.u.id,
    actor: r.u.name,
    action: "kb.delete",
    target: r.kb.name,
    detail: `删除知识库（含全部文档）`,
  });
  return NextResponse.json({ ok: true });
}
