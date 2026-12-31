// ---------------------------------------------------------------------------
// Shared agent-run SSE handler (used by /api/agent/run + /api/agent/run).
//
// Creates the task, enqueues an agent-run job, then opens an SSE stream that
// relays events from the background worker (via the agent event bus) to the
// client. The request thread is NOT blocked by runTask -- it runs in the
// queue worker. Events: init -> step* -> done|error -> (stream closes).
// ---------------------------------------------------------------------------

import { createTask, saveTask, getTask } from "@/lib/agent/store";
import { cancelTaskRun } from "@/lib/agent/cancellation";
import { recordAgentTask } from "@/lib/usage/store";
import { getKb } from "@/lib/kb/store";
import { canAccessKb } from "@/lib/team/store";
import { getRequestUser, type RequestUser } from "@/lib/auth/guard";
import { can } from "@/lib/team/rbac";
import { runWithUser } from "@/lib/models/context";
import { enqueue, subscribeAgentEvents, QueueBackpressureError } from "@/lib/queue";
import { agentRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { reportError } from "@/lib/observability/errors";
import { log } from "@/lib/observability/log";
import { createSseResponse } from "@/lib/sse-produce";
import { AgentRunRequest } from "@kai/shared/contracts/agent";
import { parseBody } from "@/lib/http/body";
import { apiForbidden, apiUnauthorized } from "@/lib/http/errors";
import { readRequestCookie } from "@/lib/http/cookies";

/** SSE keep-alive interval; matches the split business service's 25s ping. */
const SSE_PING_INTERVAL_MS = 25_000;
const DEFAULT_STREAM_TIMEOUT_SECONDS = 300;

/** Server-side hard timeout for a run; blank/invalid falls back to 300s. */
function streamTimeoutMs(): number {
  const raw = Number(process.env.AGENT_STREAM_TIMEOUT_SECONDS);
  const seconds = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STREAM_TIMEOUT_SECONDS;
  return seconds * 1000;
}

/** POST /api/agent/run -> text/event-stream (JWT sessions and API keys alike). */
export async function handleAgentRun(
  req: Request,
  opts?: { allowApiKey?: boolean; user?: RequestUser }
): Promise<Response> {
  const authUser = opts?.user ?? (await getRequestUser(req, { allowApiKey: opts?.allowApiKey === true }));
  if (!authUser) return apiUnauthorized();
  // RBAC: agent.run is editor+ (viewer is read-only and must not trigger
  // expensive multi-step LLM pipelines).
  if (!can(authUser.role, "agent.run")) {
    return apiForbidden("权限不足：只读角色不能发起调研");
  }

  // Agent runs enqueue expensive multi-step LLM tasks. The proxy skips
  // /api/agent/run (SSE), so enforce a dedicated per-user quota here before
  // any task is created or charged - otherwise any logged-in user could
  // trigger unlimited cost DoS. Checked after auth, before body parsing /
  // task creation so rejected requests don't burn queue or metering state.
  const rl = await agentRateLimit(authUser.id);
  if (!rl.allowed) return rateLimitResponse(rl, "agent");

  const parsed = await parseBody(req, AgentRunRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  // Any team member with KB view permission (same workspace) can run an
  // Agent against a shared KB - the old owner-only check blocked members from
  // using Agent on shared knowledge bases.
  const kb = body.kbId ? getKb(body.kbId) : undefined;
  if (body.kbId && (!kb || !canAccessKb(authUser, kb)))
    return apiForbidden("无权访问该知识库");

  const task = createTask(
    {
      topic: body.topic.trim(),
      kbId: body.kbId,
      kbName: kb?.name,
      outputFormat: body.outputFormat ?? "report",
      agents: body.agents ?? ["planner", "searcher", "analyzer", "writer"],
      maxSteps: body.maxSteps ?? 5,
      template: body.template ?? "default",
    },
    authUser.id,
    authUser.workspaceId
  );
  return runWithUser(authUser.id, () =>
    createSseResponse(
      req,
      async (sse) => {
        // Subscribe to the event bus BEFORE enqueuing so we never miss the
        // first event (avoids a race where the worker publishes before we
        // attach the listener).
        let unsubscribe: (() => void) | null = null;

        // 只有真正进了队列的任务才计配额 —— 背压/入队失败时用户并没有
        // 消耗算力，之前在建 task 后就 +1，等于让被拒绝的请求也扣一次额度。
        let queued = false;
        try {
          unsubscribe = await subscribeAgentEvents(task.id, (event) => {
            if (sse.closed) return;
            if (event.type === "step") {
              sse.send({ type: "step", step: event.step });
            } else if (event.type === "done") {
              // Cross-process (BullMQ worker): this process's in-memory copy is
              // still the queued snapshot - report / duration / versions are
              // produced by the worker and travel only in the event payload.
              sse.send({ type: "done", task: event.task ?? getTask(task.id) });
            } else if (event.type === "error") {
              sse.send({ type: "error", message: event.message });
            } else if (event.type === "end") {
              sse.close();
            }
          });

          sse.send({ type: "init", taskId: task.id });

          // Forward the request's traceId so the queue stage continues
          // The same trace. forward the UI locale (kai-locale cookie) so
          // the worker names agents / formats dates in the user's language.
          const locale = readRequestCookie(req, "kai-locale");
          await enqueue("agent-run", {
            taskId: task.id,
            userId: authUser.id,
            traceId: traceIdOf(req),
            ...(locale ? { locale } : {}),
          });
          queued = true;
        } catch (err) {
          log.error({ err }, "[agent/run] stream error");
          reportError(err, { source: "/api/agent/run", context: `task ${task.id}` });
          // Distinguish queue backpressure from a real failure so the
          // client knows it can simply retry in a moment.
          sse.send({
            type: "error",
            code: err instanceof QueueBackpressureError ? "queue_busy" : "queue_failed",
            message:
              err instanceof QueueBackpressureError
                ? "系统繁忙（任务队列已满），请稍后重试"
                : "排队或执行失败",
          });
          task.status = "failed";
          saveTask(task);
          sse.close();
        }

        if (queued) recordAgentTask(authUser.workspaceId, authUser.id);
        return () => {
          unsubscribe?.();
          // SSE close/disconnect/stream cancel all run cleanup: request
          // cancellation of the task's in-process execution as well.
          cancelTaskRun(task.id);
        };
      },
      {
        heartbeatMs: SSE_PING_INTERVAL_MS,
        timeoutMs: streamTimeoutMs(),
        onTimeout: (sse) => {
          // 超时不仅关流，还中止本进程内正在执行的图与 LLM 调用
          // （跨进程 BullMQ worker 只能做本地请求，详见 agent-orchestration.md）。
          log.warn({ taskId: task.id }, "[agent/run] stream timeout");
          cancelTaskRun(task.id);
          sse.send({
            type: "error",
            code: "stream_timeout",
            message: "等待超时，已请求取消任务，可稍后在任务列表查看结果",
          });
          sse.send({ type: "end" });
        },
      }
    )
  );
}

/** The trace id assigned by the proxy (or minted by withApiTrace). */
function traceIdOf(req: Request): string | undefined {
  return req.headers.get("x-trace-id") ?? req.headers.get("x-middleware-request-x-trace-id") ?? undefined;
}
