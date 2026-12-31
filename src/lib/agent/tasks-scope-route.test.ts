import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestUser } from "@/lib/auth/guard";

const { session } = vi.hoisted(() => ({
  session: { user: null as RequestUser | null },
}));

vi.mock("@/lib/auth/guard", () => ({
  getRequestUser: async () => session.user,
}));
vi.mock("@/lib/db/hydrate", () => ({
  loadTaskFromDb: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/auth/store", () => ({
  getUserById: (id: string) =>
    ({
      "u-a": { id: "u-a", name: "甲同学" },
      "u-b": { id: "u-b", name: "乙同学" },
      "u-c": { id: "u-c", name: "外部租户" },
    })[id] ?? null,
}));

import { GET } from "@/app/api/agent/tasks/route";
import { createTask } from "@/lib/agent/store";

function asUser(id: string, workspaceId: string): RequestUser {
  return {
    id,
    email: `${id}@example.test`,
    name: id,
    role: "editor",
    workspaceId,
  } as RequestUser;
}

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__KAI_AGENT_STORE__;
  createTask({ topic: "甲的调研", outputFormat: "report", agents: ["searcher"], maxSteps: 3 }, "u-a", "ws_1");
  createTask({ topic: "乙的调研", outputFormat: "report", agents: ["searcher"], maxSteps: 3 }, "u-b", "ws_1");
  createTask({ topic: "别的租户调研", outputFormat: "report", agents: ["searcher"], maxSteps: 3 }, "u-c", "ws_2");
  session.user = asUser("u-a", "ws_1");
});

describe("GET /api/agent/tasks scope=workspace", () => {
  it("默认只返回本人任务，并附发起人姓名", async () => {
    const res = await GET(new Request("http://localhost/api/agent/tasks"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tasks: { topic: string; userName?: string }[] };
    expect(body.tasks.map((t) => t.topic)).toEqual(["甲的调研"]);
    expect(body.tasks[0]?.userName).toBe("甲同学");
  });

  it("scope=workspace 返回本工作区所有成员任务但排除其它租户", async () => {
    const res = await GET(new Request("http://localhost/api/agent/tasks?scope=workspace"));
    const body = (await res.json()) as { tasks: { topic: string; userName?: string }[] };
    expect(body.tasks.map((t) => t.topic).sort()).toEqual(["乙的调研", "甲的调研"].sort());
    expect(body.tasks.map((t) => t.userName).sort()).toEqual(["乙同学", "甲同学"].sort());
  });

  it("匿名请求仍拒绝（401）", async () => {
    session.user = null;
    const res = await GET(new Request("http://localhost/api/agent/tasks?scope=workspace"));
    expect(res.status).toBe(401);
  });
});
