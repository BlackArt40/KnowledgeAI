// ---------------------------------------------------------------------------
// `withRoute` — the single route-handler wrapper (tracing + request SLI).
//
//   async function handleGET(req: Request, ctx: Ctx) { ... }
//   export const GET = withRoute("GET /api/example", handleGET);
//
// Handlers receive `(req, ctx, trace)`; existing 1-2 arg handlers ignore the
// third argument. SSE routes that finalize after the response is returned use
// `{ autoEnd: false }` and call `trace.end(status)` in the stream's finally.
// `route-coverage.test.ts` ratchets traced-route coverage and forbids direct
// `withApiTrace` usage inside `route.ts`.
// ---------------------------------------------------------------------------
import { withApiTrace, type ApiTraceHandle } from "@/lib/observability/trace";

/** Extract the handler's context parameter type (defaults to unknown when the
 *  handler declares no context, e.g. static routes). */
type HandlerContext<H> = H extends (req: Request, ...args: infer A) => unknown
  ? A extends [infer C, ...unknown[]]
    ? C
    : unknown
  : unknown;

type AnyHandler = (req: Request, ...args: never[]) => unknown;
type TraceHandler = (req: Request, ctx: unknown, trace: ApiTraceHandle) => unknown;

export function withRoute<H extends AnyHandler>(
  name: string,
  handler: H,
  opts: { autoEnd?: boolean } = {}
): (req: Request, ctx?: HandlerContext<H>) => Promise<Response> {
  return (req: Request, ctx?: HandlerContext<H>) =>
    withApiTrace(
      req,
      name,
      (trace) => {
        const call = handler as unknown as TraceHandler;
        return Promise.resolve(call(req, ctx, trace) as Response);
      },
      { autoEnd: opts.autoEnd }
    );
}
