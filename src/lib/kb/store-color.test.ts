// KB.color 历史包袱收口：服务端只接受能直接用于 CSS `background` 的颜色字面量，
// 其余（尤其是 Next 版遗留的 Tailwind 类片段）一律留空，由前端 kb-color.ts
// 回退到哈希调色板。列本身保留读兼容，删列另议。
import { beforeEach, describe, expect, it } from "vitest";
import { createKb, listAllKbs } from "@/lib/kb/store";

beforeEach(() => {
  delete (globalThis as Record<string, unknown>).__KAI_KB_STORE__;
});

describe("createKb 的 color 归一化", () => {
  it("保留合法 CSS 颜色字面量（hex / hsl）", () => {
    expect(createKb({ name: "十六进制", desc: "", color: "#6366f1" }, "usr_owner").color).toBe(
      "#6366f1"
    );
    expect(
      createKb({ name: "HSL", desc: "", color: "hsl(239 84% 67%)" }, "usr_owner").color
    ).toBe("hsl(239 84% 67%)");
  });

  it("丢弃 Tailwind 类片段与纯空白，不再写入历史格式", () => {
    expect(
      createKb({ name: "类名", desc: "", color: "from-indigo-500/15" }, "usr_owner").color
    ).toBe("");
    expect(createKb({ name: "空白", desc: "", color: "   " }, "usr_owner").color).toBe("");
  });

  it("不传 color 时留空，种子库也不含 from-* 片段", () => {
    expect(createKb({ name: "默认", desc: "" }, "usr_owner").color).toBe("");
    expect(listAllKbs().every((kb) => !kb.color.startsWith("from-"))).toBe(true);
  });
});
