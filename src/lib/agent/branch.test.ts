import { describe, expect, it } from "vitest";
import { BranchConditionSchema, evaluateCondition, conditionRouter } from "./branch";

describe("BranchConditionSchema", () => {
  it("非 exists 操作符必须提供 value（允许 0 / false / 空字符串）", () => {
    expect(BranchConditionSchema.safeParse({ path: "a", op: "equals" }).success).toBe(false);
    expect(BranchConditionSchema.safeParse({ path: "a", op: "contains" }).success).toBe(false);
    for (const value of [0, false, ""] as const) {
      expect(BranchConditionSchema.safeParse({ path: "a", op: "equals", value }).success).toBe(true);
    }
  });

  it("exists 可省略 value；空 path 与未知操作符被拒绝", () => {
    expect(BranchConditionSchema.safeParse({ path: "a.b", op: "exists" }).success).toBe(true);
    expect(BranchConditionSchema.safeParse({ path: "", op: "exists" }).success).toBe(false);
    expect(BranchConditionSchema.safeParse({ path: "a", op: "eval", value: 1 }).success).toBe(false);
  });
});

describe("evaluateCondition", () => {
  const state: Record<string, unknown> = {
    topic: "AI 知识库调研",
    count: 3,
    zero: 0,
    flag: false,
    nil: null,
    list: ["alpha", "beta", { id: 1 }],
    nested: { items: [{ title: "竞品A" }] },
  };

  it("equals / notEquals 严格比较", () => {
    expect(evaluateCondition({ path: "count", op: "equals", value: 3 }, state)).toBe(true);
    expect(evaluateCondition({ path: "count", op: "equals", value: "3" }, state)).toBe(false);
    expect(evaluateCondition({ path: "flag", op: "equals", value: false }, state)).toBe(true);
    expect(evaluateCondition({ path: "zero", op: "notEquals", value: 0 }, state)).toBe(false);
    expect(evaluateCondition({ path: "missing", op: "notEquals", value: 1 }, state)).toBe(true);
  });

  it("gt / lt 仅在两边都是数字时比较", () => {
    expect(evaluateCondition({ path: "count", op: "gt", value: 2 }, state)).toBe(true);
    expect(evaluateCondition({ path: "count", op: "gt", value: 5 }, state)).toBe(false);
    expect(evaluateCondition({ path: "count", op: "lt", value: 4 }, state)).toBe(true);
    expect(evaluateCondition({ path: "count", op: "lt", value: 2 }, state)).toBe(false);
    expect(evaluateCondition({ path: "topic", op: "gt", value: 1 }, state)).toBe(false);
    expect(evaluateCondition({ path: "count", op: "lt", value: "4" as never }, state)).toBe(false);
  });

  it("contains 支持字符串子串与数组元素；其他类型或不支持的值返回 false", () => {
    expect(evaluateCondition({ path: "topic", op: "contains", value: "知识库" }, state)).toBe(true);
    expect(evaluateCondition({ path: "topic", op: "contains", value: 123 }, state)).toBe(false);
    expect(evaluateCondition({ path: "topic", op: "contains", value: undefined }, state)).toBe(false);
    expect(evaluateCondition({ path: "list", op: "contains", value: "beta" }, state)).toBe(true);
    expect(evaluateCondition({ path: "list", op: "contains", value: "gamma" }, state)).toBe(false);
    expect(evaluateCondition({ path: "count", op: "contains", value: 3 }, state)).toBe(false);
  });

  it("exists 区分 undefined/null 与 falsy 值，支持 .length 和数组索引路径", () => {
    expect(evaluateCondition({ path: "nil", op: "exists" }, state)).toBe(false);
    expect(evaluateCondition({ path: "missing", op: "exists" }, state)).toBe(false);
    expect(evaluateCondition({ path: "zero", op: "exists" }, state)).toBe(true);
    expect(evaluateCondition({ path: "flag", op: "exists" }, state)).toBe(true);
    expect(evaluateCondition({ path: "list.length", op: "gt", value: 2 }, state)).toBe(true);
    expect(evaluateCondition({ path: "nested.items.0.title", op: "equals", value: "竞品A" }, state)).toBe(true);
    expect(evaluateCondition({ path: "list.99.foo", op: "exists" }, state)).toBe(false);
    expect(evaluateCondition({ path: "count.toString", op: "exists" }, state)).toBe(false);
    // 字符串本身也支持属性读取（如 .length），其他原始类型段之后返回 undefined
    expect(evaluateCondition({ path: "topic.length", op: "gt", value: 5 }, state)).toBe(true);
  });
});

describe("conditionRouter", () => {
  it("根据条件真/假返回对应目标节点 id，并在构建时校验条件 schema", () => {
    const router = conditionRouter({ path: "count", op: "gt", value: 1 }, "then_node", "else_node");
    expect(router({ count: 2 })).toBe("then_node");
    expect(router({ count: 0 })).toBe("else_node");
    expect(() => conditionRouter({ path: "count", op: "equals" }, "a", "b")).toThrow();
  });
});
