import { withRoute } from "@/lib/http/route";
import { NextResponse } from "next/server";
import { listTasks, listWorkspaceTasks } from "@/lib/agent/store";
import { getRequestUser } from "@/lib/auth/guard";
import { getUserById } from "@/lib/auth/store";
import { apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

// GET /api/agent/tasks (?kbId= optional, ?scope=workspace 查看本工作区全部成员任务)
// 默认仅返回本人任务；scope=workspace 时 workspaceId 仍只取登录态租户（租户隔离）。
async function handleGET(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const url = new URL(req.url);
  const kbId = url.searchParams.get("kbId");
  const getBaseTasks = () =>
    url.searchParams.get("scope") === "workspace"
      ? listWorkspaceTasks(u.workspaceId)
      : listTasks(u.id, u.workspaceId);
  // Cross-process: with a separate worker, task status is persisted to the
  // DB by the worker process - reload non-terminal tasks so this process's
  // snapshot reflects queue progress.
  const { loadTaskFromDb } = await import("@/lib/db/hydrate");
  const stale = getBaseTasks().filter((t) =>
    ["queued", "running"].includes(t.status)
  );
  if (stale.length > 0) {
    await Promise.allSettled(stale.map((t) => loadTaskFromDb(t.id)));
  }
  const tasks = getBaseTasks()
    .filter((t) => (kbId ? t.kbId === kbId : true))
    .map((t) => ({
      ...t,
      userName: (t.userId ? getUserById(t.userId)?.name : undefined) ?? undefined,
      versions: undefined,
      comments: undefined,
      versionCount: t.versions?.length ?? 0,
      commentCount: t.comments?.length ?? 0,
    }));
  return NextResponse.json({ tasks });
}

// Request tracing + SLI metrics.
export const GET = withRoute("GET /api/agent/tasks", handleGET);
