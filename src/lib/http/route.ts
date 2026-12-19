// ---------------------------------------------------------------------------
// P1-7: `withRoute` — route-handler wrapper that applies `withApiTrace`
// without changing the handler signature.
//
//   async function handleGET(req: Request, ctx: Ctx) { ... }
//   export const GET = withRoute("GET /api/example", handleGET);
//
// New route handlers should go through `withRoute` (or `withApiTrace`
// directly) so tracing + request SLI cover them; `route-coverage.test.ts`
// ratchets the traced-route count so coverage cannot silently regress.
// SSE routes that finalize after the response is returned pass
// `{ autoEnd: false }` and call `handle.end(status)` in the stream's finally
// (see src/lib/obs/trace.ts).
// ---------------------------------------------------------------------------
import { withApiTrace } from "@/lib/obs/trace";

/** Extract the handler's context parameter type (defaults to unknown when the
 *  handler declares no context, e.g. static routes). */
type HandlerContext<H> = H extends (req: Request, ctx: infer C) => unknown ? C : unknown;

export function withRoute<H extends (req: Request, ...args: never[]) => unknown>(
  name: string,
  handler: H,
  opts: { autoEnd?: boolean } = {}
): (req: Request, ctx?: HandlerContext<H>) => Promise<Response> {
  // P1-7 fix: infer from the whole handler type instead of a bare `Ctx`
  // type parameter (avoids inference falling back to `unknown` for handlers
  // whose context parameter is a named `Params` alias), and make the returned
  // wrapper's ctx optional so unit tests can invoke no-context handlers with
  // `(req)` alone while Next still passes the route context.
  return (req: Request, ctx?: HandlerContext<H>) =>
    withApiTrace(
      req,
      name,
      () => Promise.resolve(handler(req, ctx as unknown as never) as Response),
      { autoEnd: opts.autoEnd }
    );
}
