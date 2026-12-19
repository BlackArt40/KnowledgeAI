// P1-6 守卫：i18n 消息包键卫生。
//
// 存量有 1244 个位置式键（`s50`/`s79` 这类按行号生成的名字，删一行模板就断
// 一条 key）。新代码必须用语义键（`page.admin.deleteUserConfirm`），并有
// `apiError.*` 这类已完成的语义命名空间。这里用「只减不增」基线做门禁：
//   - zh-CN 与 en 叶子键集合必须完全一致（防漏译/多余键）；
//   - 位置式键总数不得超过基线（当前 1244）——新增 sNN 会失败，直到旧键被迁移；
//   - apiError 命名空间不得出现位置式键。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

type Messages = Record<string, unknown>;

function load(file: string): Messages {
  const path = fileURLToPath(new URL(`./${file}`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as Messages;
}

function collect(obj: unknown, prefix: string, out: { all: string[]; positional: string[] }): void {
  if (!obj || typeof obj !== "object") return;
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      collect(value, path, out);
    } else {
      out.all.push(path);
      if (/^s\d+$/.test(key)) out.positional.push(path);
    }
  }
}

const zhKeys = { all: [] as string[], positional: [] as string[] };
const enKeys = { all: [] as string[], positional: [] as string[] };
collect(load("zh-CN.json"), "", zhKeys);
collect(load("en.json"), "", enKeys);

/** 存量位置式键基线（2026-12-18：zh/en 各 1244）。只允许下降，不允许上升。 */
const POSITIONAL_KEY_BASELINE = 1244;

describe("i18n message pack key hygiene (P1-6)", () => {
  it("zh-CN 与 en 的键树完全一致", () => {
    expect(zhKeys.all.slice().sort()).toEqual(enKeys.all.slice().sort());
  });

  it("不得新增 sNN 位置式键（存量基线 1244，只减不增）", () => {
    expect(zhKeys.positional.length).toBe(enKeys.positional.length);
    expect(zhKeys.positional.length).toBeLessThanOrEqual(POSITIONAL_KEY_BASELINE);
  });

  it("apiError 命名空间不允许出现位置式键", () => {
    expect(zhKeys.positional.filter((k) => k.startsWith("apiError."))).toEqual([]);
  });

  it("agentNames 命名空间使用语义键（orchestrator locale 化）", () => {
    for (const role of ["planner", "searcher", "analyzer", "writer"]) {
      expect(zhKeys.all).toContain(`common.agentNames.${role}`);
      expect(enKeys.all).toContain(`common.agentNames.${role}`);
    }
  });
});
