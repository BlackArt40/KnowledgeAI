import { beforeEach, describe, expect, it } from "vitest";
import { PATCH } from "@/app/api/admin/users/[id]/route";
import { createToken } from "@/lib/auth/session";
import { createUser, getUserById, seed as seedUsers } from "@/lib/auth/store";
import type { Role } from "@/lib/roles";

async function cookieFor(user: { id: string; email: string; name: string; role: Role }): Promise<string> {
  return `kai-token=${await createToken(user, 60)}`;
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

function patchRequest(id: string, cookie: string, status: "active" | "banned"): Request {
  return new Request(`http://localhost/api/admin/users/${id}`, {
    method: "PATCH",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ status }),
  });
}

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__KAI_USER_STORE__;
  seedUsers();
});

describe("PATCH /api/admin/users/[id] 角色层级", () => {
  it("admin 不能封禁 Owner 或同级 admin", async () => {
    const adminTokenUser = {
      id: "usr_admin",
      email: "admin@knowledgeai.dev",
      name: "李芳（Admin）",
      role: "admin" as Role,
    };
    const otherAdmin = await createUser("另一管理员", "admin2@test.local", "password123", "admin");
    if ("error" in otherAdmin) throw new Error(otherAdmin.error);
    const cookie = await cookieFor(adminTokenUser);

    const ownerRes = await PATCH(patchRequest("usr_owner", cookie, "banned"), params("usr_owner"));
    expect(ownerRes.status).toBe(403);
    expect(getUserById("usr_owner")?.status).toBe("active");

    const peerRes = await PATCH(patchRequest(otherAdmin.id, cookie, "banned"), params(otherAdmin.id));
    expect(peerRes.status).toBe(403);
    expect(getUserById(otherAdmin.id)?.status).toBe("active");
  });

  it("admin 可封禁低于自己的 editor；不能操作自己", async () => {
    const cookie = await cookieFor({
      id: "usr_admin",
      email: "admin@knowledgeai.dev",
      name: "李芳（Admin）",
      role: "admin",
    });

    const selfRes = await PATCH(patchRequest("usr_admin", cookie, "banned"), params("usr_admin"));
    expect(selfRes.status).toBe(400);
    expect(getUserById("usr_admin")?.status).toBe("active");

    const editorRes = await PATCH(patchRequest("usr_editor", cookie, "banned"), params("usr_editor"));
    expect(editorRes.status).toBe(200);
    expect(getUserById("usr_editor")?.status).toBe("banned");
  });

  it("owner 不能修改自己的状态（包含封禁自己）", async () => {
    const cookie = await cookieFor({
      id: "usr_owner",
      email: "owner@knowledgeai.dev",
      name: "张明（Owner）",
      role: "owner",
    });

    const res = await PATCH(patchRequest("usr_owner", cookie, "banned"), params("usr_owner"));
    expect(res.status).toBe(400);
    expect(getUserById("usr_owner")?.status).toBe("active");
  });
});
