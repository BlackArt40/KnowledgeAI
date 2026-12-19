// Queue backpressure error — split out of queue/interface.ts (P1-3) so the KB
// store, which maps backpressure to a user-facing "busy" state, does not
// statically depend on the whole queue module. queue/interface re-exports it
// for compatibility.

/** Thrown by enqueue() when a queue's backlog is at (or above) the cap.
 *  Callers map it to a retryable 503-style response, or skip best-effort
 *  work (webhooks) rather than failing the user's request. */
export class QueueBackpressureError extends Error {
  readonly code = "queue_full";
  readonly depth: number;
  readonly maxDepth: number;

  constructor(depth: number, maxDepth: number) {
    super(`队列积压已达上限（${depth}/${maxDepth}），拒绝新任务`);
    this.name = "QueueBackpressureError";
    this.depth = depth;
    this.maxDepth = maxDepth;
  }
}
