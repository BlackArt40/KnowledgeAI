import { withRoute } from "@/lib/http/route";
import { NextResponse } from "next/server";
import { listAllKbs, createKb, listDocuments } from "@/lib/kb/store";
import { persistKb } from "@/lib/db/persist";
import { canAccessKb } from "@/lib/team/store";
import { authorize } from "@/lib/auth/guard";
import { getUserById } from "@/lib/auth/store";
import { CreateKbRequest } from "@kai/shared/contracts/kb";
import { parseBody } from "@/lib/http/body";

export const dynamic = "force-dynamic";

// GET /api/knowledge-base - list the user's own KBs PLUS KBs shared by
// other team members (access != "private"), scoped to the current workspace
// (tenant isolation). Each KB includes a `shared` flag and `ownerName`.
//
// Single API surface: API-key callers must hold `kb:read`.
// `desc` is the only field name - SDKs (js/py/go) and the OpenAPI response
// schemas all read `desc`.
async function handleGET(req: Request) {
  const auth = await authorize(req, { allowApiKey: true, apiKeyScope: "kb:read" });
  if (auth.error) return auth.error;
  const u = auth.user;
  const kbs = listAllKbs(u.workspaceId)
    .filter((kb) => canAccessKb(u, kb))
    .map((kb) => {
      const docs = listDocuments(kb.id);
      const owner = getUserById(kb.ownerId);
      return {
        ...kb,
        shared: kb.ownerId !== u.id,
        ownerName: owner?.name ?? "未知",
        stats: {
          total: docs.length,
          ready: docs.filter((d) => d.status === "ready").length,
          processing: docs.filter((d) =>
            ["queued", "parsing", "chunking", "vectorizing"].includes(d.status)
          ).length,
          chunks: docs.reduce((s, d) => s + d.chunks, 0),
        },
      };
    });
  return NextResponse.json({ kbs });
}

// POST /api/knowledge-base - create a knowledge base owned by the current user.
// RBAC: viewer is read-only ("KB 只读 + 问答"), so creating requires EDITOR+.
async function handlePOST(req: Request) {
  const auth = await authorize(req, {
    allowApiKey: true,
    apiKeyScope: "kb:write",
    permission: "kb.create",
  });
  if (auth.error) return auth.error;
  const u = auth.user;
  const parsed = await parseBody(req, CreateKbRequest);
  if (!parsed.ok) return parsed.response;
  const body = parsed.data;
  const kb = createKb(
    {
      name: body.name,
      desc: body.desc ?? "",
      color: body.color,
      initial: body.initial,
    },
    u.id,
    u.workspaceId
  );
  // Make the parent row durable before returning: createKb persists
  // fire-and-forget, while the upload path persists documents immediately -
  // a doc insert that wins the race would violate KbDocument_kbId_fkey.
  await persistKb(kb).catch(() => {});
  return NextResponse.json({ kb }, { status: 201 });
}

// Request tracing + SLI metrics.
export const GET = withRoute("api /api/knowledge-base GET", handleGET);
export const POST = withRoute("api /api/knowledge-base POST", handlePOST);
