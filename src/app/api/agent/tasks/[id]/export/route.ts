import { NextResponse } from "next/server";
import { getTask, canAccessTask } from "@/lib/agent/store";
import { getRequestUser } from "@/lib/auth/guard";
import { exportReport } from "@/lib/agent/export";
import type { ExportFormat } from "@kai/shared/agent/types";
import { withRoute } from "@/lib/http/route";
import { readRequestCookie } from "@/lib/http/cookies";
import { apiBadRequest, apiForbidden, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

const FORMATS: ExportFormat[] = ["md", "pdf", "pptx", "mindmap"];

// GET /api/agent/tasks/[id]/export?format=md|pdf|pptx|mindmap
// Criterion #1: four export formats. PDF returns inline HTML (browser print);
// md/pptx/mindmap return attachment downloads.
export const GET = withRoute("GET /api/agent/tasks/[id]/export", handleGET);
async function handleGET(req: Request, { params }: Params) {
  const { id } = await params;
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const task = getTask(id);
  if (!task) return apiNotFound("任务不存在");
  // P4-3: owner, or any member of the task's workspace.
  if (!canAccessTask(task, u))
    return apiForbidden("无权访问");
  if (task.status !== "done" || !task.report)
    return apiBadRequest("报告尚未完成");

  // Next.js always hands route handlers an absolute URL, but a malformed one
  // should answer 400 rather than throw a 500 - hence the explicit parse guard.
  let format: ExportFormat = "md";
  try {
    format = (new URL(req.url).searchParams.get("format") ?? "md") as ExportFormat;
  } catch {
    return apiBadRequest("不支持的导出格式");
  }
  if (!FORMATS.includes(format))
    return apiBadRequest("不支持的导出格式");

  const result = exportReport(task, format, { locale: readRequestCookie(req, "kai-locale") ?? undefined });
  const isPdf = format === "pdf";
  const headers: Record<string, string> = {
    "Content-Type": result.contentType,
    "Content-Disposition": `${isPdf ? "inline" : "attachment"}; filename="${encodeURIComponent(result.filename)}"`,
  };
  if (result.content instanceof Uint8Array) {
    // SAFETY: ExportResult.content is string | Uint8Array, so this branch is a
    // real byte buffer; the cast only bridges Uint8Array<ArrayBufferLike> into
    // the BufferSource arm of BodyInit.
    return new NextResponse(result.content as unknown as BodyInit, { headers });
  }
  return new NextResponse(result.content as string, { headers });
}
