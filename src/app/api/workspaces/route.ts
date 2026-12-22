import { withRoute } from "@/lib/http/route";
import { NextResponse } from "next/server";
import {
  listWorkspaces,
  getWorkspace,
  createWorkspace,
  updateWorkspace,
} from "@/lib/workspace/store";
import { getRequestIdentity, getRequestUser } from "@/lib/auth/guard";
import { findUserByEmail } from "@/lib/auth/store";
import { isValidBrandColor, DEFAULT_BRAND_COLOR } from "@kai/shared/theme/brand-colors";
import { recordAudit } from "@/lib/security/audit";
import { CreateWorkspaceRequest, UpdateWorkspaceRequest } from "@kai/shared/contracts/team";
import { parseBody } from "@/lib/http/body";
import { apiBadRequest, apiForbidden, apiNotFound, apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

// GET /api/workspaces - workspaces the current user is a member of.
// Returns each workspace with its plan + member count, and flags which one
// is currently active (the `kai-workspace` cookie).
async function handleGET(req: Request) {
  // Identity-only: an account removed from every workspace must still be able
  // to see (and recover via POST) its own workspace list instead of a 401.
  const u = await getRequestIdentity(req);
  if (!u) return apiUnauthorized();
  const workspaces = listWorkspaces(u.id).map((w) => ({
    id: w.id,
    name: w.name,
    plan: w.plan,
    memberCount: w.memberIds.length,
    isOwner: w.ownerId === u.id,
    active: w.id === u.workspaceId,
    // Theme brand color (drives the workspace-level CSS variables).
    brandColor: w.brandColor ?? DEFAULT_BRAND_COLOR,
  }));
  const current = u.workspaceId ? getWorkspace(u.workspaceId) : undefined;
  return NextResponse.json({
    workspaces,
    currentWorkspace: u.workspaceId,
    currentName: current?.name ?? "",
    currentBrandColor: current?.brandColor ?? DEFAULT_BRAND_COLOR,
  });
}

// POST /api/workspaces  { name, memberEmails? } - create a new workspace.
// The creator becomes the owner; optional member emails join immediately.
async function handlePOST(req: Request) {
  // Identity-only: creating the FIRST workspace is exactly what an account
  // with no tenant needs to do; requiring a resolved tenant would deadlock it.
  const u = await getRequestIdentity(req);
  if (!u) return apiUnauthorized();
  const parsed = await parseBody(req, CreateWorkspaceRequest);
  if (!parsed.ok) return parsed.response;
  const memberIds: string[] = [];
  for (const email of parsed.data.memberEmails ?? []) {
    const account = findUserByEmail(email);
    if (!account) return apiBadRequest(`成员邮箱尚未注册账号：${email}`);
    memberIds.push(account.id);
  }
  const ws = createWorkspace({
    name: parsed.data.name,
    ownerId: u.id,
    ownerName: u.name,
    memberIds,
  });
  return NextResponse.json({ workspace: ws }, { status: 201 });
}

// PATCH /api/workspaces  { brandColor } - workspace-level theme settings.
// Only the workspace owner may change them (403 otherwise); the value must be
// one of the curated palette (400 otherwise). Audited as `workspace.update`.
async function handlePATCH(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();
  const parsed = await parseBody(req, UpdateWorkspaceRequest);
  if (!parsed.ok) return parsed.response;
  const { brandColor } = parsed.data;
  if (!isValidBrandColor(brandColor)) {
    return apiBadRequest("无效的品牌色");
  }
  const ws = getWorkspace(u.workspaceId);
  if (!ws) return apiNotFound("工作区不存在");
  if (ws.ownerId !== u.id) {
    return apiForbidden("仅工作区所有者可修改主题设置");
  }
  const prev = ws.brandColor ?? DEFAULT_BRAND_COLOR;
  const updated = updateWorkspace(ws.id, { brandColor });
  recordAudit({
    actorId: u.id,
    actor: u.name,
    action: "workspace.update",
    target: ws.name,
    detail: `工作区品牌色由 ${prev} 调整为 ${brandColor}`,
  });
  return NextResponse.json({ workspace: updated });
}

// Request tracing + SLI metrics.
export const GET = withRoute("api /api/workspaces GET", handleGET);
export const POST = withRoute("api /api/workspaces POST", handlePOST);
export const PATCH = withRoute("api /api/workspaces PATCH", handlePATCH);
