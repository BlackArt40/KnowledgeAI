// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { reactive } from "vue";
import type { AgentTask } from "@kai/shared/agent/types";

vi.mock("i18next-vue", () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (params?.count !== undefined) return `${key}:${params.count}`;
      if (params?.name !== undefined) return `${key}:${params.name}`;
      return key;
    },
  }),
}));

const route = reactive({ path: "/agent/tasks", query: {} as Record<string, string> });
const routerReplace = vi.fn();
const routerPush = vi.fn();
vi.mock("vue-router", () => ({
  useRoute: () => route,
  useRouter: () => ({ replace: routerReplace, push: routerPush }),
}));

vi.mock("@/api/auth", () => ({
  fetchCurrentUser: vi.fn().mockResolvedValue({ id: "u1", role: "owner" }),
}));

const tasks: AgentTask[] = Array.from({ length: 12 }, (_, i) => ({
  id: `t${i + 1}`,
  topic: i < 3 ? `失败任务 ${i + 1}` : `历史任务 ${i + 1}`,
  kbName: "产品库",
  workspaceId: "ws1",
  userId: "u1",
  outputFormat: i % 3 === 0 ? "ppt" : "report",
  agents: [],
  maxSteps: 5,
  status: i < 3 ? "failed" : i % 4 === 0 ? "running" : "done",
  steps: [{ role: "writer", name: "撰写", status: "done", progress: 100, detail: "done" }],
  report: `第 ${i + 1} 篇报告正文内容`,
  citations: [],
  outline: [],
  createdAt: 1000 + i,
  updatedAt: 2000 + i,
})) as AgentTask[];

const teammateTask = {
  ...tasks[0], id: "mate1", userId: "u2", userName: "李工", topic: "同事的市场调研",
  updatedAt: 9999, report: "同事报告正文",
} as AgentTask;
const fetchTasksMock = vi.fn().mockImplementation(async (scope?: string) =>
  (scope === "workspace" ? [teammateTask, ...tasks] : tasks).map((x) => ({ ...x }))
);
vi.mock("@/api/agent", () => ({
  fetchAgentTasks: (scope?: string) => fetchTasksMock(scope),
  fetchAgentTask: vi.fn().mockImplementation(async (id: string) => {
    const found = [teammateTask, ...tasks].find((x) => x.id === id);
    return found ? { ...found } : null;
  }),
  deleteAgentTask: vi.fn().mockResolvedValue({ ok: true }),
}));

import AgentTasksView from "../AgentTasksView.vue";

const stubs = {
  "router-link": {
    props: ["to"],
    template: '<a :href="typeof to === \'string\' ? to : (to.path || \'#\')"><slot /></a>',
  },
  "el-button": {
    emits: ["click"],
    template: '<button type="button" @click="$emit(\'click\')"><slot /></button>',
  },
  "el-icon": { template: "<span><slot /></span>" },
  "el-input": {
    props: ["modelValue"],
    emits: ["update:modelValue"],
    template:
      '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
  "el-select": {
    props: ["modelValue"],
    emits: ["update:modelValue"],
    template:
      '<select :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><slot /></select>',
  },
  "el-option": {
    props: ["value", "label"],
    template: '<option :value="value">{{ label }}</option>',
  },
  "el-pagination": { template: '<div class="pager-stub" />' },
  "el-radio-group": {
    emits: ["update:modelValue"],
    template:
      '<div><button type="button" class="switch-ws-scope" @click="$emit(\'update:modelValue\', \'workspace\')"><slot /></button></div>',
  },
  "el-radio-button": { template: "<span><slot /></span>" },
  "el-dropdown": { template: "<div><slot /><slot name='dropdown' /></div>" },
  "el-dropdown-menu": { template: "<div><slot /></div>" },
  "el-dropdown-item": { template: "<span><slot /></span>" },
};

function mountPage() {
  route.query = {};
  return mount(AgentTasksView, { global: { stubs } });
}

describe("AgentTasksView 全部历史任务页", () => {
  it("加载全部任务（不截断为 5 条），分页展示并自动打开第一条报告内容", async () => {
    const w = mountPage();
    await flushPromises();

    expect(w.text()).toContain("page.agent-tasks.totalTasks:12");
    expect(w.findAll(".task-item")).toHaveLength(10);
    expect(w.find(".pager-stub").exists()).toBe(true);
    expect(w.find(".detail-title").text()).toBe("历史任务 12");
    expect(w.find(".report-body").text()).toContain("第 12 篇报告正文内容");
  });

  it("按状态筛选后只显示匹配任务并自动切换选中详情", async () => {
    const w = mountPage();
    await flushPromises();

    await w.find("select").setValue("failed");
    await flushPromises();

    expect(w.findAll(".task-item")).toHaveLength(3);
    expect(w.find(".detail-title").text()).toBe("失败任务 3");
  });

  it("点击列表任务切换右侧报告正文，并支持打开非本人列表深链任务", async () => {
    route.query = { task: "t5" };
    const w = mount(AgentTasksView, { global: { stubs } });
    await flushPromises();
    expect(w.find(".detail-title").text()).toBe("历史任务 5");
    expect(w.find(".report-body").text()).toContain("第 5 篇报告正文内容");

    await w.findAll(".task-item")[1].trigger("click");
    await flushPromises();
    expect(w.find(".report-body").text()).toContain("第 11 篇报告正文内容");
  });

  it("切换工作区全部任务范围后拉取 scope=workspace 并显示发起人", async () => {
    fetchTasksMock.mockClear();
    const w = mountPage();
    await flushPromises();
    expect(fetchTasksMock).toHaveBeenLastCalledWith(undefined);
    expect(w.text()).toContain("page.agent-tasks.totalTasks:12");

    await w.find(".scope-switch .switch-ws-scope").trigger("click");
    await flushPromises();

    expect(fetchTasksMock).toHaveBeenLastCalledWith("workspace");
    expect(w.text()).toContain("page.agent-tasks.totalTasks:13");
    expect(w.find(".task-item").text()).toContain("李工");
    await w.find(".task-item").trigger("click");
    await flushPromises();
    expect(w.find(".owner-badge").text()).toContain("李工");
  });
});
