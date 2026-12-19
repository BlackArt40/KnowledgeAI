import { NextResponse } from "next/server";
import { listKeys, createKey } from "@/lib/apikeys/store";
import { SCOPES } from "@/lib/apikeys/types";
import { getRequestUser } from "@/lib/auth/guard";
import { CreateApiKeyRequest } from "@kai/shared/contracts/admin";
import { parseBody } from "@/lib/http/body";
import { withRoute } from "@/lib/http/route";
import { apiBadRequest, apiUnauthorized } from "@/lib/http/errors";
export const dynamic = "force-dynamic";

// GET /api/api-keys - list the CURRENT user's keys only.
// P3-4: secrets are stored encrypted and must never leave the server again -
// list responses return sanitized keys (prefix + mask), the full secret is
// only visible once in the POST /api/api-keys creation response.
export const GET = withRoute("GET /api/api-keys", handleGET);
async function handleGET(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const keys = listKeys(u.id).map((k) => {
    const { secret, ...rest } = k;
    return rest;
  });
  return NextResponse.json({ keys });
}

// POST /api/api-keys - create a new key for the current user
export const POST = withRoute("POST /api/api-keys", handlePOST);
async function handlePOST(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const parsed = await parseBody(req, CreateApiKeyRequest);
  if (!parsed.ok) return parsed.response;
  // P1-7: only whitelisted scopes may be granted - an arbitrary string was
  // previously stored verbatim, letting a user self-sign any scope (e.g.
  // webhooks:write) and widen their own attack surface.
  const validScopes = new Set<string>(SCOPES.map((s) => s.id));
  const scopes = parsed.data.scopes ?? [];
  if (scopes.some((s) => !validScopes.has(s))) {
    return apiBadRequest(`非法 scope，可选值: ${Array.from(validScopes).join(", ")}`);
  }
  const key = createKey(parsed.data.name, scopes, u.id);
  return NextResponse.json({ key }, { status: 201 });
}
