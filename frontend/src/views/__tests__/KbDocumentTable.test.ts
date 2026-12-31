// @vitest-environment jsdom
// 文档表要暴露「向量缺失」——跨 embedding 空间（或向量后端故障）时
// 切片与 BM25 已写入、向量写入被跳过，检索退化为纯关键词。这一状态只在 UI 上
// 以徽标呈现，语义容易被后续重构丢掉，因此单独断言。
import { describe, it, expect, vi } from "vitest";
import { mount } from "@vue/test-utils";

vi.mock("i18next-vue", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import KbDocumentTable from "../../components/kb/KbDocumentTable.vue";
import type { KbDoc } from "@/api/kb";

function doc(over: Partial<KbDoc> = {}): KbDoc {
  return {
    id: "d1",
    name: "a.md",
    type: "markdown",
    status: "ready",
    chunks: 3,
    size: 10,
    uploadedAt: Date.now(),
    ...over,
  };
}

// Element Plus 组件在单测里没有自动注册，按标签名给个最薄的替身
const stubs = {
  "el-tooltip": { template: "<div><slot /></div>" },
  "el-button": { template: "<button><slot /></button>" },
  "el-icon": { template: "<span><slot /></span>" },
};

function mountTable(docs: KbDoc[]) {
  return mount(KbDocumentTable, {
    props: {
      docs,
      canEdit: true,
      hasProcessing: false,
      stats: null,
      reindexMsg: null,
      kbLive: false,
    },
    global: { stubs },
  });
}

describe("KbDocumentTable", () => {
  it("shows the vectors-missing badge when the document has no vector index", () => {
    const w = mountTable([doc({ vectorMissing: true })]);
    expect(w.text()).toContain("page.document-list.vectorsMissing");
  });

  it("keeps the badge out of documents with a healthy vector index", () => {
    const w = mountTable([doc()]);
    expect(w.text()).not.toContain("page.document-list.vectorsMissing");
  });

  it("only trusts an explicit true, not a loose truthy value", () => {
    const explicitFalse = mountTable([doc({ vectorMissing: false })]);
    expect(explicitFalse.text()).not.toContain("page.document-list.vectorsMissing");

    // 服务端字段本该是 boolean，但 KbDoc 对未知键是开放的；非 boolean 的真值
    // （例如字符串 "false"）不能把徽标带出来。
    const loose = mountTable([{ ...doc(), vectorMissing: "false" } as unknown as KbDoc]);
    expect(loose.text()).not.toContain("page.document-list.vectorsMissing");
  });

  it("offers a bordered add-documents action in the empty state for editors only", async () => {
    const editor = mountTable([]);
    expect(editor.find(".docs-empty").exists()).toBe(true);
    const btn = editor.find(".docs-empty button");
    expect(btn.exists()).toBe(true);
    await btn.trigger("click");
    expect(editor.emitted("upload")).toHaveLength(1);

    const viewer = mount(KbDocumentTable, {
      props: {
        docs: [], canEdit: false, hasProcessing: false, stats: null,
        reindexMsg: null, kbLive: false,
      },
      global: { stubs },
    });
    expect(viewer.find(".docs-empty").exists()).toBe(true);
    expect(viewer.find(".docs-empty button").exists()).toBe(false);
  });
});
