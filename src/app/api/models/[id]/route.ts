import { NextResponse } from "next/server";
import { updateModel, deleteModel, sanitize } from "@/lib/models/store";
import { getRequestUser } from "@/lib/auth/guard";
import { resolveSafeModelBaseUrl } from "@/lib/security/ssrf";
import { UpdateModelRequest } from "@kai/shared/contracts/admin";
import { parseBody } from "@/lib/http/body";
export const dynamic = "force-dynamic";

// PATCH /api/models/[id] - update THIS USER's model config
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const u = await getRequestUser(req);
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const { id } = await params;

  const parsed = await parseBody(req, UpdateModelRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;

  // F1: re-validate whenever the update carries a baseUrl - PATCH was the
  // second way to plant an internal target after the create-path check.
  const nextBaseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
  if (nextBaseUrl) {
    try {
      await resolveSafeModelBaseUrl(nextBaseUrl);
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "模型地址不被允许" },
        { status: 400 }
      );
    }
  }

  const result = updateModel(u.id, id, body);
  if ("error" in result) return NextResponse.json({ error: result.error }, { status: 404 });
  return NextResponse.json({ model: sanitize(result) });
}

// DELETE /api/models/[id] - remove THIS USER's model config
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const u = await getRequestUser(req);
  if (!u) return NextResponse.json({ error: "未登录" }, { status: 401 });
  const { id } = await params;
  const ok = deleteModel(u.id, id);
  if (!ok) return NextResponse.json({ error: "模型配置不存在" }, { status: 404 });
  return NextResponse.json({ ok: true });
}
