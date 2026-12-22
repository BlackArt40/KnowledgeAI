// ---------------------------------------------------------------------------
// Shared KB access gate for route handlers.
//
// One place for the standard sequence: authenticate -> load KB -> enforce
// workspace + KB permission (policy decides both) -> KB-tier rate limit.
// Error text is stable so existing clients/tests keep seeing the same codes.
// ---------------------------------------------------------------------------
import type { KnowledgeBase } from "./types";
import { getKb } from "./store";
import { getRequestUser, type RequestUser } from "@/lib/auth/guard";
import { canAccessKb } from "@/lib/team/store";
import { kbRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { apiForbidden, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export interface LoadKbOptions {
  /** Required access level (default "view"). Tenant boundary is enforced by policy. */
  mode?: "view" | "edit";
  /** Apply the per-KB rate-limit tier (default true; set false for routes that
   *  deliberately skip it, e.g. upload/share). */
  rateLimit?: boolean;
  /** Pre-authenticated user (callers that already ran `authorize()` for API-key
   *  scope handling); when omitted the request session is resolved normally. */
  user?: RequestUser;
  /** Custom 403 message when access is denied. */
  forbiddenMessage?: string;
}

export type LoadKbResult =
  | { ok: true; user: RequestUser; kb: KnowledgeBase }
  | { ok: false; error: Response };

export async function loadKb(
  req: Request,
  id: string,
  opts: LoadKbOptions = {}
): Promise<LoadKbResult> {
  const user = opts.user ?? (await getRequestUser(req));
  if (!user) return { ok: false, error: apiUnauthorized() };

  const kb = getKb(id);
  if (!kb) return { ok: false, error: apiNotFound("知识库不存在") };

  const mode = opts.mode ?? "view";
  if (!canAccessKb(user, kb, mode)) {
    const message =
      opts.forbiddenMessage ?? (mode === "edit" ? "无编辑权限" : "无权访问");
    return { ok: false, error: apiForbidden(message) };
  }

  if (opts.rateLimit !== false) {
    const rl = await kbRateLimit(id);
    if (!rl.allowed) return { ok: false, error: rateLimitResponse(rl, "kb") };
  }

  return { ok: true, user, kb };
}
