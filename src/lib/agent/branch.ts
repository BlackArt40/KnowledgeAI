// Explicit, sandbox-safe branch condition schema + evaluator for StateGraph
// conditional edges. Path lookup only reads own/inherited data properties by
// dot segment (supports array indices and `.length`); never evaluates code.
import { z } from "zod";

const ConditionValueSchema = z.union([z.string(), z.number(), z.boolean()]);

export const BranchConditionSchema = z
  .object({
    /** Dot-separated state path, e.g. `citations.length` or `findings.0.nums`. */
    path: z.string().min(1),
    op: z.enum(["equals", "notEquals", "gt", "lt", "contains", "exists"]),
    value: ConditionValueSchema.optional(),
  })
  .superRefine((cond, ctx) => {
    if (cond.op !== "exists" && cond.value === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["value"],
        message: `operator "${cond.op}" requires a value`,
      });
    }
  });

export type BranchCondition = z.infer<typeof BranchConditionSchema>;

function readPath(root: Record<string, unknown>, path: string): unknown {
  let current: unknown = root;
  for (const segment of path.split(".")) {
    if (current === null || current === undefined) return undefined;
    if (typeof current !== "object" && typeof current !== "string") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

export function evaluateCondition(
  condition: BranchCondition,
  state: Record<string, unknown>
): boolean {
  const actual = readPath(state, condition.path);
  const expected = condition.value;
  switch (condition.op) {
    case "equals":
      return actual === expected;
    case "notEquals":
      return actual !== expected;
    case "gt":
      return typeof actual === "number" && typeof expected === "number" && actual > expected;
    case "lt":
      return typeof actual === "number" && typeof expected === "number" && actual < expected;
    case "contains":
      if (typeof actual === "string") {
        return expected !== undefined && actual.includes(String(expected));
      }
      if (Array.isArray(actual)) {
        return actual.some((item) => item === expected);
      }
      return false;
    case "exists":
      return actual !== undefined && actual !== null;
  }
}

/** Map a condition to two mutually exclusive graph targets (true / false arm). */
export function conditionRouter(
  condition: BranchCondition,
  thenTarget: string,
  elseTarget: string
): (state: Record<string, unknown>) => string {
  const parsed = BranchConditionSchema.parse(condition);
  return (state) => (evaluateCondition(parsed, state) ? thenTarget : elseTarget);
}
