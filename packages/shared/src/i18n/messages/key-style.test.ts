// P1-6 守卫：i18n 消息包键卫生。
//
// 2026-12-21：存量 1244 个位置式键（`s50`/`s79` 这类按行号生成的名字）已全量
// 迁移为语义键（`page.login.welcomeBack` 等），基线归零。新代码必须用语义键，
// 出现任何 sNN 位置式键都会失败：
//   - zh-CN 与 en 叶子键集合必须完全一致（防漏译/多余键）；
//   - 不允许任何 sNN 位置式键；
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

/** 位置式键基线归零（2026-12-21：1244 个存量 sNN 已全部迁移为语义键）。 */
const POSITIONAL_KEY_BASELINE = 0;

describe("i18n message pack key hygiene (P1-6)", () => {
  it("zh-CN 与 en 的键树完全一致", () => {
    expect(zhKeys.all.slice().sort()).toEqual(enKeys.all.slice().sort());
  });

  it("不得出现 sNN 位置式键（存量 1244 已迁移，基线归零）", () => {
    expect(zhKeys.positional.length).toBe(enKeys.positional.length);
    expect(zhKeys.positional.length).toBeLessThanOrEqual(POSITIONAL_KEY_BASELINE);
    expect(zhKeys.positional).toEqual([]);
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
