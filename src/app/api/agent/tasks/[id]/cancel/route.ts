import { NextResponse } from "next/server";
import { authorize } from "@/lib/auth/guard";
import { withRoute } from "@/lib/http/route";
import { apiForbidden, apiNotFound } from "@/lib/http/errors";
import { getTask, canAccessTask } from "@/lib/agent/store";
import { cancelTaskRun } from "@/lib/agent/cancellation";

export const dynamic = "force-dynamic";
type Params = { params: Promise<{ id: string }> };

// POST /api/agent/tasks/[id]/cancel -> request cancellation of an active run.
// Uses the existing TaskStatus terminal state ("failed") rather than adding a
// new status enum value; in-process runs observe the AbortSignal immediately.
// Cross-process BullMQ workers are outside this in-process registry's reach.
export const POST = withRoute("POST /api/agent/tasks/[id]/cancel", async (req: Request, { params }: Params) => {
  const auth = await authorize(req, {
    allowApiKey: true,
    apiKeyScope: "agent:run",
    permission: "agent.run",
  });
  if (auth.error) return auth.error;
  const { id } = await params;
  const task = getTask(id);
  if (!task) return apiNotFound("任务不存在");
  if (!canAccessTask(task, auth.user)) return apiForbidden("无权访问该任务");
  const cancelled = cancelTaskRun(id);
  return NextResponse.json({ ok: true, cancelled, task: getTask(id) ?? task });
});
