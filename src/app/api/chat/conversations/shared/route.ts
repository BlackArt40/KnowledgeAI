import { listSharedConversations } from "@/lib/chat/store";
import { getKb } from "@/lib/kb/store";
import { canAccessKb } from "@/lib/team/store";
import { getUserById } from "@/lib/auth/store";
import { getRequestUser } from "@/lib/auth/guard";
import { withRoute } from "@/lib/http/route";
import { apiUnauthorized } from "@/lib/http/errors";

export const dynamic = "force-dynamic";

// GET /api/chat/conversations/shared - team-shared conversations (P4-1).
// Returns conversations marked shared by their owners; each carries the
// owner's display name. Only conversations whose KB the caller can view are
// included (private KBs keep their conversations private).
export const GET = withRoute("GET /api/chat/conversations/shared", handleGET);
async function handleGET(req: Request) {
  const u = await getRequestUser(req);
  if (!u) return apiUnauthorized();

  const convs = listSharedConversations().filter((c) => {
    const kb = getKb(c.kbId);
    return kb && canAccessKb(u, kb);
  });

  return Response.json({
    conversations: convs.map((c) => {
      const owner = c.userId ? getUserById(c.userId) : null;
      return {
        id: c.id,
        kbId: c.kbId,
        title: c.title,
        updatedAt: c.updatedAt,
        shared: true,
        ownerName: owner?.name ?? "未知成员",
      };
    }),
  });
}
