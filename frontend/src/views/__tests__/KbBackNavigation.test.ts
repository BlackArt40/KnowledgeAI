// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { nextTick } from "vue";

vi.mock("i18next-vue", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("vue-router", () => ({
  useRoute: () => ({ params: { id: "kb1" } }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("@/lib/infra/event-stream", () => ({
  subscribeEvents: () => ({ stop: vi.fn() }),
}));
vi.mock("@/lib/domain/collab-session", () => ({
  createCollabSession: vi.fn().mockRejectedValue(new Error("no collab")),
}));
vi.mock("@/api/kb", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/kb")>();
  return {
    ...actual,
    fetchKbDetail: vi.fn().mockResolvedValue({
      kb: { id: "kb1", name: "研发知识库", color: "indigo" },
      docs: [],
      stats: { total: 0, ready: 0, processing: 0, chunks: 0 },
      permissions: { canEdit: true },
    }),
  };
});

import KbDetailView from "../KbDetailView.vue";
import KbContentEditor from "../../components/kb/KbContentEditor.vue";
import type { KbDoc } from "@/api/kb";
import zhCN from "../../../../packages/shared/src/i18n/messages/zh-CN.json";
import en from "../../../../packages/shared/src/i18n/messages/en.json";

const buttonStub = {
  emits: ["click"],
  template: '<button type="button" @click="$emit(\'click\')"><slot /></button>',
};

describe("知识库返回入口", () => {
  it("知识库详情页顶部提供返回知识库列表链接", async () => {
    const wrapper = mount(KbDetailView, {
      global: {
        stubs: {
          "router-link": {
            props: ["to"],
            template: '<a :href="to"><slot /></a>',
          },
          "el-button": buttonStub,
          "el-icon": true,
          "el-tooltip": { template: "<span><slot /></span>" },
          KbUploadPanel: true,
          KbDocumentTable: true,
          KbSettingsDialog: true,
          KbShareDialog: true,
          KbContentEditor: true,
        },
      },
    });
    await flushPromises();

    const back = wrapper.find(".back-link");
    expect(back.exists()).toBe(true);
    expect(back.attributes("href")).toBe("/knowledge-base");
    expect(back.text()).toContain("page.knowledge-base-[id].backToKnowledgeBases");
  });

  it("文档正文抽屉头部提供返回知识库按钮并关闭抽屉", async () => {
    const wrapper = mount(KbContentEditor, {
      props: { kbId: "kb1", canEdit: true },
      global: {
        stubs: {
          "el-drawer": {
            props: ["modelValue"],
            template:
              '<div v-if="modelValue" class="drawer"><div class="drawer-header"><slot name="header" /></div><slot /></div>',
          },
          "el-button": buttonStub,
          "el-radio-group": { template: "<div><slot /></div>" },
          "el-radio-button": { template: "<span><slot /></span>" },
          "el-input": true,
          "el-alert": true,
        },
      },
    });

    const doc = {
      id: "d1",
      name: "架构设计.md",
      type: "markdown",
      status: "ready",
      chunks: 2,
      size: 120,
      content: "# hi",
      uploadedAt: Date.now(),
    } as KbDoc;

    (wrapper.vm as unknown as { open: (d: KbDoc) => void }).open(doc);
    await nextTick();
    expect(wrapper.find(".drawer").exists()).toBe(true);
    expect(wrapper.find(".de-doc-title").text()).toBe("架构设计.md");
    expect(wrapper.find(".de-back").text()).toContain("page.knowledge-graph.backToKb");

    await wrapper.find(".de-back").trigger("click");
    await nextTick();
    expect(wrapper.find(".drawer").exists()).toBe(false);
  });

  it("返回文案区分文档列表与知识库列表两个层级", () => {
    expect(zhCN.page["knowledge-graph"].backToKb).toBe("返回文档列表");
    expect(zhCN.page["knowledge-base-[id]"].backToKnowledgeBases).toBe("返回知识库列表");
    expect(zhCN.page["document-list"].editBody).toBe("编辑");
    expect(zhCN.page["document-list"].view).toBe("查看");
    expect(en.page["knowledge-graph"].backToKb).toBe("Back to documents");
    expect(en.page["document-list"].editBody).toBe("Edit");
  });
});
