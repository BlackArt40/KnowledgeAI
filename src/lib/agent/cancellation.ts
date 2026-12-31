// In-process run cancellation registry (module-local Map, no globalThis slot).
// Maps an active agent taskId to its AbortController so SSE disconnect/timeout
// or an explicit cancel request can abort runGraph + in-flight LLM calls.
//
// Scope: process-local only. With MemoryQueue in the web process this reaches
// the running pipeline directly; with a separate BullMQ worker process the
// worker owns its own registry and cross-process cancel is NOT propagated here.

const controllers = new Map<string, AbortController>();

/** Register (or replace) the controller for a task run and return it. */
export function registerTaskRun(
  taskId: string,
  controller: AbortController = new AbortController()
): AbortController {
  controllers.set(taskId, controller);
  return controller;
}

/**
 * Remove a task's registration on run completion. When `controller` is given,
 * only clears if it is still the registered one (never clears a newer run).
 */
export function clearTaskRun(taskId: string, controller?: AbortController): void {
  if (controller === undefined || controllers.get(taskId) === controller) {
    controllers.delete(taskId);
  }
}

/** Idempotently abort an active run. Returns true only if a live run was aborted. */
export function cancelTaskRun(taskId: string): boolean {
  const controller = controllers.get(taskId);
  if (!controller || controller.signal.aborted) return false;
  controller.abort(new Error("Agent run cancelled"));
  return true;
}
