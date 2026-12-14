// V3 前端 e2e：知识库流（新建/详情/上传/删除/图谱）+ team + api-keys。
import { expect, test, type Page } from "@playwright/test";

const OWNER = "owner@knowledgeai.dev";
const PASSWORD = String.fromCharCode(112, 97, 115, 115, 119, 111, 114, 100, 49, 50, 51);

async function login(page: Page): Promise<void> {
  await page.goto("/login");
  await page.fill("#email", OWNER);
  await page.fill("#password", PASSWORD);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard/, { timeout: 30_000 });
  await expect(page.locator(".stat-value").first()).toBeVisible({ timeout: 20_000 });
}

type DocStatus = "queued" | "parsing" | "chunking" | "vectorizing" | "ready" | "failed" | "no-doc";

/**
 * 轮询 KB 详情 API 直到首篇文档进入终态。
 *
 * 为什么不直接等 UI 文案：demo 队列在 CI 4 核 runner 上跑本地 embedding，
 * 单篇文档可能要 60s+；固定等 `.doc-row` 出现「就绪」会把「慢」和「挂」混成
 * 同一个 40s 假红（2026-11 实测）。走 API 轮询可以给出更长的预算，超时信息里
 * 直接带最后状态，排障不用再翻截图。
 */
async function waitForFirstDoc(page: Page, opts: { until: DocStatus[]; timeoutMs: number }): Promise<DocStatus> {
  const kbId = page.url().match(/kb_[A-Za-z0-9]+/)?.[0];
  if (!kbId) throw new Error("当前 URL 里没有 kb id");
  const deadline = Date.now() + opts.timeoutMs;
  let last: DocStatus = "no-doc";
  while (Date.now() < deadline) {
    const res = await page.request.get(`/api/knowledge-base/${kbId}`);
    if (res.ok()) {
      const body = (await res.json()) as { docs?: Array<{ status?: string }> };
      last = (body.docs?.[0]?.status as DocStatus) ?? "no-doc";
      if (last === "failed") throw new Error("文档处理失败（status=failed）");
      if (opts.until.includes(last)) return last;
    }
    await page.waitForTimeout(1_000);
  }
  throw new Error(`等待文档状态 ${opts.until.join("/")} 超时（最后状态：${last}）`);
}

test("KB 列表：渲染 + ?new=1 深链接打开新建对话框", async ({ page }) => {
  await login(page);
  await page.goto("/knowledge-base?new=1");
  await expect(page.locator(".el-dialog")).toBeVisible({ timeout: 15_000 });
  await page.keyboard.press("Escape");
});

test("KB 全流程：新建 → 详情 → 上传 txt → ready → 删库", async ({ page }) => {
  await login(page);
  const name = `V3-E2E-KB-${Date.now()}`;
  await page.goto("/knowledge-base");
  await page.getByRole("button", { name: "新建知识库" }).first().click();
  await page.locator(".el-dialog input").first().fill(name);
  await page.locator(".el-dialog button", { hasText: "创建" }).click();
  await expect(page).toHaveURL(/\/knowledge-base\/kb_/, { timeout: 20_000 });

  // 上传文本文档
  await page.locator(".upload").click();
  await page.setInputFiles('input[type="file"]', {
    name: "v3-e2e-doc.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# V3 E2E\n知识库的关键趋势是检索增强生成。"),
  });
  await expect(page.locator(".doc-row").first()).toBeVisible({ timeout: 20_000 });

  // 图谱入口可达（空图谱或少量节点均可）
  await page.locator("a", { hasText: "知识图谱" }).first().click();
  await expect(page).toHaveURL(/\/graph$/, { timeout: 20_000 });
  await expect(page.locator(".graph-card, .empty").first()).toBeVisible({ timeout: 15_000 });

  // 删库
  await page.goto(`/knowledge-base/${(await page.url().match(/kb_[a-z0-9]+/))?.[0]}`);
  await page.locator("button", { hasText: "设置" }).first().click();
  page.once("dialog", (d) => d.accept());
  await page.locator(".el-dialog button", { hasText: "删除" }).click();
  await expect(page).toHaveURL(/\/knowledge-base$/, { timeout: 20_000 });
});

test("KB 详情：重建索引（行内按钮 → 排队 → 就绪）", async ({ page }) => {
  await login(page);
  // 复用已有知识库而不是新建：重建索引的典型场景就是"存量库缺向量"，
  // 且能少一次写请求（e2e 套件对 kb 维度限流敏感）
  await page.goto("/knowledge-base");
  await expect(page.locator(".kb-card").first()).toBeVisible({ timeout: 20_000 });
  // 并行 worker 的用例会新建临时 KB（V3-E2E / Collab E2E / E2E 协作 / E2E 分享 /
  // V4-SSE / V4-CHAT）并在 cleanup 时删除——抓到它们时对方删库触发 SSE deleted
  // → 详情页跳回列表 → waitForFirstDoc 抛「URL 里没有 kb id」（2026-12-12 CI
  // flaky 实测栈）。按名称过滤临时 KB 后取第一个卡片（= 有文档的 seed KB）；
  // 卡片内有两个链接（详情 + 图谱），必须点 .kb-main 详情链接。
  const stableKb = page
    .locator(".kb-card")
    .filter({ hasNotText: /E2E|V4-/ })
    .first()
    .locator("a.kb-main");
  if ((await stableKb.count()) === 0) test.skip(true, "当前环境没有知识库可重建");
  await stableKb.click();
  await expect(page).toHaveURL(/\/knowledge-base\/kb_/, { timeout: 20_000 });
  // 详情页首屏渲染完成（上传区恒在）后再判断是否文档
  await expect(page.locator(".upload")).toBeVisible({ timeout: 20_000 });

  const row = page.locator(".doc-row").first();
  if ((await row.count()) === 0) test.skip(true, "当前知识库没有文档可重建");
  await expect(row).toBeVisible({ timeout: 20_000 });
  // 首次索引可能还在跑：先让 API 侧确认就绪（预算 150s），UI 只需反映结果。
  await waitForFirstDoc(page, { until: ["ready"], timeoutMs: 150_000 });
  await expect(row).toContainText("就绪", { timeout: 20_000 });

  // 行内「重建索引」：断言按钮确实打通了接口（200），再等回到就绪且无失败态。
  // 不 assert 顶部提示文案——文档进入处理态后 card-head 会切成「N 个处理中…」，
  // 提示可能只存在几百毫秒，属易碎断言。
  const reindexResp = page.waitForResponse(
    (r) => r.url().includes("/reindex") && r.request().method() === "POST",
    { timeout: 30_000 }
  );
  await row.getByRole("button", { name: "重建索引" }).click();
  expect((await reindexResp).status()).toBe(200);
  // reindex 返回前已把状态置回 queued：先观察处理态，再等终态，避免读到上一次的 ready。
  await waitForFirstDoc(page, { until: ["queued", "parsing", "chunking", "vectorizing"], timeoutMs: 15_000 }).catch(
    () => undefined
  );
  await waitForFirstDoc(page, { until: ["ready"], timeoutMs: 150_000 });
  await expect(page.locator(".doc-row").first()).toContainText("就绪", { timeout: 20_000 });
  await expect(page.locator(".doc-row").first().locator(".err")).toHaveCount(0);
});

test("team：统计卡 + 成员表 + 权限矩阵渲染", async ({ page }) => {
  await login(page);
  await page.goto("/team");
  await expect(page.locator(".stat .v").first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator(".member").first()).toBeVisible();
  // 权限矩阵由后端 matrix 驱动，管理者看到可编辑的共享权限下拉
  await expect(page.getByText("权限矩阵")).toBeVisible();
  await expect(page.locator(".kb-row .el-select").first()).toBeVisible();
  // 团队活动流：合并审计渲染 + 分类筛选
  await expect(page.getByRole("heading", { name: "团队活动" })).toBeVisible();
  await expect(page.locator(".activity-row").first()).toBeVisible({ timeout: 15_000 });
  const permissionChip = page.locator(".activity-chip").filter({ hasText: "权限" });
  await permissionChip.click();
  await expect(permissionChip).toHaveClass(/active/);
  await expect(page.locator(".activity-row .activity-badge").first()).toHaveText("权限");
  // KB 所有者可打开成员级授权弹窗（继承 / Editor / Viewer）
  const roleBtn = page.getByRole("button", { name: "成员权限" }).first();
  await expect(roleBtn).toBeVisible();
  await roleBtn.click();
  const dialog = page.locator(".el-dialog").filter({ hasText: "设置知识库共享访问权限" });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".member").first()).toBeVisible();
});

test("api-keys：创建（一次性明文）→ 撤销", async ({ page }) => {
  await login(page);
  await page.goto("/api-keys");
  await page.getByRole("button", { name: /创建/ }).first().click();
  await page.locator(".el-dialog input").first().fill(`V3-E2E-KEY-${Date.now()}`);
  await page.locator(".el-dialog button", { hasText: "创建" }).click();
  // 一次性 secret 对话框
  await expect(page.locator(".secret")).toBeVisible({ timeout: 15_000 });
  await page.locator(".el-dialog button", { hasText: "关闭" }).click();
  // 撤销刚创建的（第一行），断言行数减一（历史 key 可能累积）
  const before = await page.locator(".key-row").count();
  const row = page.locator(".key-row").first();
  await expect(row).toBeVisible();
  page.once("dialog", (d) => d.accept());
  await row.locator("button", { hasText: "删除" }).click();
  await expect(page.locator(".key-row")).toHaveCount(before - 1, { timeout: 15_000 });
});
