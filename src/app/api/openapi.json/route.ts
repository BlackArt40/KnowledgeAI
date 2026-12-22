import { NextResponse } from "next/server";
import { OPENAPI_SPEC } from "@/lib/openapi/spec";
import { withRoute } from "@/lib/http/route";

export const dynamic = "force-dynamic";

// GET /api/openapi.json - the OpenAPI 3.0.3 spec for the v1 public API.
// Public (no auth) - it describes a public surface; the /docs page
// fetches it. Exempt in proxy rules (src/lib/http/proxy-rules.ts, GET only)
// so docs browsing is never rate-limited.
export const GET = withRoute("api /api/openapi.json", () =>
  NextResponse.json(OPENAPI_SPEC, {
    headers: { "Cache-Control": "no-store" },
  })
);
