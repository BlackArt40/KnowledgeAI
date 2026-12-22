import { beforeEach, describe, expect, it } from "vitest";
import { createKb, getKb, updateKb } from "@/lib/kb/store";

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__KAI_KB_STORE__;
});

describe("updateKb", () => {
  it("applies metadata (name/desc) to the KB and settings to kb.settings", () => {
    const kb = createKb({ name: "旧名称", desc: "旧描述" }, "usr_owner");
    const initialVersion = kb.version;
    const result = updateKb(kb.id, {
      name: "新名称",
      desc: "新描述",
      topK: 8,
      graphRag: false,
    });
    expect(result?.conflict).toBe(false);
    const updated = getKb(kb.id);
    expect(updated?.name).toBe("新名称");
    expect(updated?.desc).toBe("新描述");
    expect(updated?.settings.topK).toBe(8);
    expect(updated?.settings.graphRag).toBe(false);
    expect(updated?.settings).not.toHaveProperty("name");
    expect(updated?.settings).not.toHaveProperty("desc");
    expect(updated?.version).toBe(initialVersion + 1);
  });

  it("rejects a stale baseVersion without mutating the KB", () => {
    const kb = createKb({ name: "原名称", desc: "" }, "usr_owner");
    const result = updateKb(kb.id, { name: "不应写入" }, { baseVersion: kb.version + 1 });
    expect(result?.conflict).toBe(true);
    expect(getKb(kb.id)?.name).toBe("原名称");
  });
});
