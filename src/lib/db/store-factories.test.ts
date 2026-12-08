// 持久化接线守卫（健康检查 Warning：新增实体要同步改 5 处）。
//
// 五处里最容易漏的是「新加了一个 store 空形状工厂，但忘了在 hydrate 的
// ensureStores 里初始化」——它只会在 DB 模式重启后暴露（store 读不到数据）。
// 这里用静态断言把它变成提交即红的测试。
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as storeFactories from "./store-factories";

/**
 * 明确不参与水合的 store：上传会话是瞬时状态（不落库、不回灌），由
 * upload/store.ts 自己懒初始化。新增豁免必须在这里显式登记。
 */
const NOT_HYDRATED = new Set(["createEmptyUploadStore"]);

describe("store 工厂接线", () => {
  it("每个 createEmpty*Store 都在 hydrate.ensureStores 里初始化", () => {
    const hydrateSource = readFileSync(
      fileURLToPath(new URL("./hydrate.ts", import.meta.url)),
      "utf8"
    );
    const start = hydrateSource.indexOf("function ensureStores");
    expect(start).toBeGreaterThan(-1);
    // ensureStores 体内没有嵌套大括号块，第一个行首 } 就是函数结尾。
    const body = hydrateSource.slice(start, hydrateSource.indexOf("\n}", start));

    const factoryNames = Object.keys(storeFactories).filter((name) =>
      /^createEmpty\w+Store$/.test(name)
    );
    expect(factoryNames.length).toBeGreaterThan(10);

    const missing = factoryNames.filter(
      (name) => !NOT_HYDRATED.has(name) && !body.includes(name)
    );
    expect(missing).toEqual([]);
  });
});
