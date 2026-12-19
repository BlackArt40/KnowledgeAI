// agent store 的单测：任务 CRUD、租户可见性、分享链接、版本快照、评论。
// 之前这个文件只有 56% 分支覆盖，且完全靠路由测试顺带覆盖。
//
// store 是 globalThis 单例（跨测试文件共享），所以每个用例用独立的 userId 隔离，
// 断言只用「包含」而不是全量相等。持久化写穿全部 mock 掉（fire-and-forget）。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const persist = vi.hoisted(() => ({
  persist: vi.fn(),
  deleteOne: vi.fn(),
  deleteByUser: vi.fn(),
}));

vi.mock("@/lib/db/persist", () => ({
  persistTask: persist.persist,
  deleteAgentTaskFromDb: persist.deleteOne,
  deleteAgentTasksByUserFromDb: persist.deleteByUser,
}));

import {
  addComment,
  canAccessTask,
  createTask,
  deleteAllTasks,
  deleteComment,
  deleteTask,
  editReport,
  getShareConfig,
  getTask,
  getVersion,
  listAllTasksForAdmin,
  listTasks,
  listWorkspaceTasks,
  recordShareView,
  restoreVersion,
  saveTask,
  saveVersion,
  setShareConfig,
} from "./store";
import type { AgentTask } from "@kai/shared/agent/types";

let seq = 0;
/** 每个用例一个独立 user，避免 globalThis 单例互相干扰。 */
function newUser(): string {
  seq += 1;
  return `usr_store_${seq}`;
}

function makeTask(userId: string, patch: Partial<Parameters<typeof createTask>[0]> = {}): AgentTask {
  return createTask(
    {
      topic: "测试主题",
      outputFormat: "report",
      agents: ["planner", "searcher", "analyzer", "writer"],
      maxSteps: 5,
      ...patch,
    },
    userId,
    "ws_default"
  );
}

beforeEach(() => {
  persist.persist.mockClear();
  persist.deleteOne.mockClear();
  persist.deleteByUser.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("createTask / getTask / saveTask", () => {
  it("创建任务时给出 queued 状态、空进度与默认分享配置，并写穿持久化", () => {
    const userId = newUser();
    const task = makeTask(userId, { kbId: "kb_1", kbName: "产品文档", template: "competitive" });

    expect(task.status).toBe("queued");
    expect(task.steps).toEqual([]);
    expect(task.citations).toEqual([]);
    expect(task.outline).toEqual([]);
    expect(task.shareConfig).toEqual({ enabled: false, views: 0 });
    expect(task.template).toBe("competitive");
    expect(task.kbName).toBe("产品文档");
    expect(getTask(task.id)?.id).toBe(task.id);
    expect(persist.persist).toHaveBeenCalledTimes(1);
  });

  it("saveTask 更新 updatedAt 并再次写穿", () => {
    const userId = newUser();
    const task = makeTask(userId);
    const before = task.updatedAt;

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(before + 5_000));
      saveTask({ ...task, status: "done" });
    } finally {
      vi.useRealTimers();
    }

    const saved = getTask(task.id);
    expect(saved?.status).toBe("done");
    expect(saved?.updatedAt).toBe(before + 5_000);
    expect(persist.persist).toHaveBeenCalledTimes(2);
  });

  it("getTask 对不存在的 id 返回 undefined", () => {
    expect(getTask("task_missing")).toBeUndefined();
  });
});

describe("列表与租户范围", () => {
  it("listTasks 只返回同一 user + workspace 的任务，并按 updatedAt 倒序", () => {
    const userId = newUser();
    const older = makeTask(userId, { topic: "旧任务" });
    const newer = makeTask(userId, { topic: "新任务" });
    // saveTask 会把 updatedAt 改写成 now，所以直接改内存对象来制造先后
    getTask(newer.id)!.updatedAt = Date.now() + 10_000;

    const list = listTasks(userId, "ws_default");

    expect(list.map((t) => t.topic)).toEqual(["新任务", "旧任务"]);
    expect(list.some((t) => t.id === older.id)).toBe(true);
    // 同一 user 换 workspace 不该出现
    expect(listTasks(userId, "ws_other")).toEqual([]);
  });

  it("listWorkspaceTasks 覆盖同 workspace 的所有用户", () => {
    const a = newUser();
    const b = newUser();
    const ta = makeTask(a);
    const tb = makeTask(b);

    const ids = listWorkspaceTasks("ws_default").map((t) => t.id);

    expect(ids).toContain(ta.id);
    expect(ids).toContain(tb.id);
    expect(listWorkspaceTasks("ws_missing")).toEqual([]);
  });

  it("listAllTasksForAdmin 跨租户返回", () => {
    const task = makeTask(newUser());
    expect(listAllTasksForAdmin().some((t) => t.id === task.id)).toBe(true);
  });

  it("canAccessTask：同 workspace 或本人可见，其余不可见", () => {
    const task = { userId: "usr_a", workspaceId: "ws_1" };

    expect(canAccessTask(task, { id: "usr_a", workspaceId: "ws_9" })).toBe(true); // 本人
    expect(canAccessTask(task, { id: "usr_b", workspaceId: "ws_1" })).toBe(true); // 同租户
    expect(canAccessTask(task, { id: "usr_b", workspaceId: "ws_2" })).toBe(false);
    // userId 缺失的历史任务只能靠租户判定，不能泄漏给所有登录用户
    expect(canAccessTask({ workspaceId: "ws_1" }, { id: "usr_x", workspaceId: "ws_2" })).toBe(false);
  });
});

describe("删除", () => {
  it("deleteTask 同步删库并返回是否存在", async () => {
    const task = makeTask(newUser());

    await expect(deleteTask(task.id)).resolves.toBe(true);
    expect(getTask(task.id)).toBeUndefined();
    expect(persist.deleteOne).toHaveBeenCalledWith(task.id);
    await expect(deleteTask(task.id)).resolves.toBe(false);
  });

  it("deleteAllTasks 只清该用户的任务并返回条数", async () => {
    const userId = newUser();
    const other = newUser();
    makeTask(userId);
    makeTask(userId);
    const keep = makeTask(other);

    await expect(deleteAllTasks(userId)).resolves.toBe(2);
    expect(getTask(keep.id)?.id).toBe(keep.id);
    expect(persist.deleteByUser).toHaveBeenCalledWith(userId);
  });

  it("DB 删除失败时抛错且保留内存任务（P1-2）", async () => {
    const task = makeTask(newUser());
    persist.deleteOne.mockResolvedValueOnce(false);
    await expect(deleteTask(task.id)).rejects.toThrow(/DB delete failed/);
    expect(getTask(task.id)?.id).toBe(task.id);
  });
});

describe("分享配置", () => {
  it("setShareConfig 合并补丁，null 表示清除该字段", () => {
    const task = makeTask(newUser());

    const first = setShareConfig(task.id, { enabled: true, expiresAt: 123, maxViews: 3 });
    expect(first).toMatchObject({ enabled: true, expiresAt: 123, maxViews: 3, views: 0 });

    const cleared = setShareConfig(task.id, { expiresAt: null, maxViews: null, passwordHash: null });
    expect(cleared?.expiresAt).toBeUndefined();
    expect(cleared?.maxViews).toBeUndefined();
    expect(cleared?.passwordHash).toBeUndefined();
    expect(cleared?.enabled).toBe(true); // 未传 → 保留原值
  });

  it("setShareConfig 对不存在的任务返回 undefined", () => {
    expect(setShareConfig("task_missing", { enabled: true })).toBeUndefined();
  });

  it("getShareConfig 无配置时返回默认关闭", () => {
    const task = makeTask(newUser());
    // createTask 会带一个默认配置；手动清掉以覆盖兜底分支
    const raw = getTask(task.id)!;
    delete raw.shareConfig;

    expect(getShareConfig(task.id)).toEqual({ enabled: false, views: 0 });
    expect(getShareConfig("task_missing")).toEqual({ enabled: false, views: 0 });
  });

  it("recordShareView 累加访问次数，达到上限后返回 false", () => {
    const task = makeTask(newUser());

    // 没有 shareConfig：不计数，直接放行
    const raw = getTask(task.id)!;
    delete raw.shareConfig;
    expect(recordShareView(task.id)).toBe(true);
    expect(getTask(task.id)?.shareConfig).toBeUndefined();

    setShareConfig(task.id, { enabled: true, maxViews: 2 });
    expect(recordShareView(task.id)).toBe(true);
    expect(recordShareView(task.id)).toBe(true);
    expect(getTask(task.id)?.shareConfig?.views).toBe(2);
    expect(recordShareView(task.id)).toBe(false); // 超限
    expect(recordShareView("task_missing")).toBe(true); // 任务不存在也算放行
  });
});

describe("版本快照", () => {
  it("saveVersion 跳过没有报告的任务，首次生成 v1", () => {
    const userId = newUser();
    const task = makeTask(userId);

    expect(saveVersion("task_missing")).toBeUndefined();
    expect(saveVersion(task.id)).toBeUndefined(); // 还没有报告

    const raw = getTask(task.id)!;
    raw.report = "# 初版";
    const v1 = saveVersion(task.id);
    expect(v1).toMatchObject({ label: "v1", content: "# 初版" });

    // 内容相同 → 复用上一条，不新增
    expect(saveVersion(task.id)?.id).toBe(v1?.id);
    expect(getTask(task.id)?.versions).toHaveLength(1);

    raw.report = "# 第二版";
    expect(saveVersion(task.id, "手动节点", "usr_owner")).toMatchObject({
      label: "手动节点",
      author: "usr_owner",
    });
    expect(getTask(task.id)?.versions).toHaveLength(2);
  });

  it("版本数量上限 50，超出后丢弃最旧的", () => {
    const task = makeTask(newUser());
    const raw = getTask(task.id)!;

    for (let i = 1; i <= 51; i++) {
      raw.report = `# 第 ${i} 版`;
      saveVersion(task.id, `v${i}`);
    }

    const versions = getTask(task.id)!.versions!;
    expect(versions).toHaveLength(50);
    expect(versions[0].label).toBe("v2");
    expect(versions[49].label).toBe("v51");
  });

  it("getVersion 查单条快照，任务或快照不存在时 undefined", () => {
    const task = makeTask(newUser());
    const raw = getTask(task.id)!;
    raw.report = "# 内容";
    const v = saveVersion(task.id)!;

    expect(getVersion(task.id, v.id)?.content).toBe("# 内容");
    expect(getVersion(task.id, "ver_missing")).toBeUndefined();
    expect(getVersion("task_missing", v.id)).toBeUndefined();
    expect(getVersion(makeTask(newUser()).id, v.id)).toBeUndefined(); // 没有 versions
  });

  it("restoreVersion 恢复内容，并先把当前内容快照成「恢复前快照」", () => {
    const userId = newUser();
    const task = makeTask(userId);
    const raw = getTask(task.id)!;
    raw.report = "# 原始";
    const v = saveVersion(task.id)!;
    raw.report = "# 当前";

    expect(restoreVersion(task.id, v.id)).toBe(true);
    expect(getTask(task.id)?.report).toBe("# 原始");
    const labels = getTask(task.id)!.versions!.map((x) => x.label);
    expect(labels).toContain("恢复前快照");

    expect(restoreVersion("task_missing", v.id)).toBe(false);
    expect(restoreVersion(task.id, "ver_missing")).toBe(false);
  });

  it("restoreVersion 在当前无报告时不做恢复前快照", () => {
    const task = makeTask(newUser());
    const raw = getTask(task.id)!;
    raw.report = "# 原始";
    const v = saveVersion(task.id)!;
    raw.report = "";

    expect(restoreVersion(task.id, v.id)).toBe(true);
    expect(getTask(task.id)?.report).toBe("# 原始");
    expect(getTask(task.id)!.versions!.map((x) => x.label)).toEqual(["v1"]);
  });

  it("editReport 改正文时记录编辑前快照，内容相同时不记", () => {
    const task = makeTask(newUser());
    const raw = getTask(task.id)!;
    raw.report = "# 初稿";

    expect(editReport("task_missing", "x")).toBeUndefined();

    editReport(task.id, "# 二稿");
    expect(getTask(task.id)?.report).toBe("# 二稿");
    expect(getTask(task.id)!.versions!.map((v) => v.label)).toEqual(["编辑前快照"]);

    // 内容相同 → 不新增快照
    editReport(task.id, "# 二稿");
    expect(getTask(task.id)!.versions).toHaveLength(1);

    // 原本没有报告 → 也不记快照
    const empty = makeTask(newUser());
    editReport(empty.id, "# 首稿");
    expect(getTask(empty.id)?.versions).toBeUndefined();
  });

  it("editReport 的快照同样受 50 条上限约束", () => {
    const task = makeTask(newUser());
    const raw = getTask(task.id)!;
    raw.versions = Array.from({ length: 50 }, (_, i) => ({
      id: `ver_${i}`,
      label: `v${i + 1}`,
      content: `# ${i}`,
      createdAt: 0,
    }));
    raw.report = "# 旧正文";

    editReport(task.id, "# 新正文");

    const versions = getTask(task.id)!.versions!;
    expect(versions).toHaveLength(50);
    expect(versions[versions.length - 1].label).toBe("编辑前快照");
  });
});

describe("评论", () => {
  it("addComment 落到任务上并带上锚点信息", () => {
    const task = makeTask(newUser());

    const c = addComment(task.id, { userName: "王工", text: "这里要补数据", citeN: 2, userId: "usr_owner" });
    expect(c).toMatchObject({ userName: "王工", text: "这里要补数据", citeN: 2, userId: "usr_owner" });
    expect(getTask(task.id)?.comments).toHaveLength(1);

    addComment(task.id, { userName: "李工", text: "同意", parentId: c!.id });
    expect(getTask(task.id)?.comments).toHaveLength(2);

    expect(addComment("task_missing", { userName: "x", text: "y" })).toBeUndefined();
  });

  it("deleteComment 删除命中返回 true，未命中/无评论返回 false", () => {
    const task = makeTask(newUser());
    const c = addComment(task.id, { userName: "王工", text: "要改" })!;

    expect(deleteComment(task.id, c.id)).toBe(true);
    expect(getTask(task.id)?.comments).toHaveLength(0);
    expect(deleteComment(task.id, c.id)).toBe(false); // 已删除

    // 任务从未有评论
    const bare = makeTask(newUser());
    expect(deleteComment(bare.id, "cmt_x")).toBe(false);
    expect(deleteComment("task_missing", "cmt_x")).toBe(false);
  });
});
