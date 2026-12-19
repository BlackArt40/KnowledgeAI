import { NextResponse } from "next/server";
import { markRead } from "@/lib/notifications/store";
import { getRequestUser } from "@/lib/auth/guard";
import { withRoute } from "@/lib/http/route";
import { apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

// PATCH /api/notifications/[id]/read - mark a single notification as read
export const PATCH = withRoute("PATCH /api/notifications/[id]/read", handlePATCH);
async function handlePATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const { id } = await params;
  markRead(u.id, id);
  return NextResponse.json({ ok: true });
}
