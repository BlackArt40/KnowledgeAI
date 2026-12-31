import { describe, expect, it } from "vitest";
import { registerTaskRun, clearTaskRun, cancelTaskRun } from "./cancellation";

describe("cancellation registry", () => {
  it("register → cancel 中止信号，重复 cancel 幂等返回 false，clear 后不再可取消", () => {
    const id = "task_cancel_1";
    const controller = registerTaskRun(id);
    expect(controller.signal.aborted).toBe(false);

    expect(cancelTaskRun(id)).toBe(true);
    expect(controller.signal.aborted).toBe(true);
    expect(cancelTaskRun(id)).toBe(false); // idempotent

    clearTaskRun(id);
    expect(cancelTaskRun(id)).toBe(false);
  });

  it("clearTaskRun 校验 controller 身份，避免旧 run 清理掉新 run 的注册", () => {
    const id = "task_cancel_2";
    const oldController = new AbortController();
    const newController = new AbortController();
    registerTaskRun(id, oldController);
    registerTaskRun(id, newController); // replacement

    clearTaskRun(id, oldController); // stale cleanup -> must be a no-op
    expect(cancelTaskRun(id)).toBe(true);
    expect(oldController.signal.aborted).toBe(false);
    expect(newController.signal.aborted).toBe(true);

    clearTaskRun(id, newController);
    expect(cancelTaskRun(id)).toBe(false);
  });

  it("clearTaskRun 不传 controller 时直接删除；外部已 aborted 的 controller 不会被重复 abort", () => {
    const id = "task_cancel_3";
    registerTaskRun(id);
    clearTaskRun(id, new AbortController()); // mismatched -> keeps entry
    clearTaskRun(id);
    expect(cancelTaskRun(id)).toBe(false);
    expect(cancelTaskRun("task_never_registered")).toBe(false);

    const externalAborted = registerTaskRun(id);
    externalAborted.abort(new Error("external"));
    expect(cancelTaskRun(id)).toBe(false);
    clearTaskRun(id);
    expect(cancelTaskRun(id)).toBe(false);
  });
});
