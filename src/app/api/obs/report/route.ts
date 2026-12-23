import { NextResponse } from "next/server";
import { reportError, buildSentryEvent } from "@/lib/observability/errors";
import { sendToSentry } from "@/lib/observability/errors";
import { ReportErrorRequest } from "@kai/shared/contracts/admin";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";

export const dynamic = "force-dynamic";

// POST /api/obs/report - client-side error intake.
// Body: { message, stack?, source?, url?, tags? }
// Records the error in the in-memory ring and forwards it to Sentry when
// SENTRY_DSN is configured. Anonymous by design (errors are telemetry); the
// proxy rate limit still applies (best-effort - the client reporter throttles).
export const POST = withRoute("POST /api/obs/report", handlePOST);
async function handlePOST(req: Request) {
  const parsed = await parseBody(req, ReportErrorRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  const err = new Error(body.message.slice(0, 2000));
  if (body.stack) err.stack = body.stack.slice(0, 8000);
  // Bound every client-controlled field before it enters the error ring /
  // Sentry (log-injection and quota-exhaustion surface).
  const tags = Object.fromEntries(
    Object.entries(body.tags ?? {})
      .slice(0, 20)
      .map(([k, v]) => [k.slice(0, 50), v.slice(0, 200)])
  );
  const record = reportError(err, {
    source: "client",
    context: typeof body.url === "string" ? `url: ${body.url.slice(0, 2000)}` : undefined,
    tags,
  });
  // Forward to Sentry with a browser platform tag (reportError defaulted to
  // "node" for server-side source strings; client events must say javascript).
  void sendToSentry({ ...buildSentryEvent(record), platform: "javascript" });
  return NextResponse.json({ ok: true, id: record.id });
}
