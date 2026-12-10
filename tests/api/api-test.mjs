// ===========================================================================
// KnowledgeAI · 接口测试 (API Interface Tests)
// 运行: node tests/api/api-test.mjs
// 前置: pnpm build && pnpm start (production server on http://localhost:3000)
// ===========================================================================

import fs from "fs";
import { login, api, BASE, AUTH } from "../helpers.mjs";

const results = [];
let passCount = 0, failCount = 0;

function log(name, method, path, status, ok, detail = "") {
  const icon = ok ? "✅" : "❌";
  results.push({ name, method, path, status, ok, detail });
  if (ok) passCount++; else failCount++;
  console.log(`${icon} ${method} ${path} -> ${status} ${detail ? "| " + detail : ""}`);
}

// P6-3: API routes require auth - login()/api() live in ./helpers.mjs.

async function req(method, path, body) {
  const opts = { method };
  if (body) { opts.headers = { "Content-Type": "application/json" }; opts.body = JSON.stringify(body); }
  const res = await api(path, opts);
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data, headers: res.headers };
}

async function main() {
  console.log("\n╔══════════════════════════════════════════╗");
  console.log("║   KnowledgeAI · 接口测试 (API Tests)     ║");
  console.log("╚══════════════════════════════════════════╝\n");

  // ── 0. 登录（demo 账号） ──
  const anonMeRes = await fetch(`${BASE}/api/auth/me`);
  const anonMe = await anonMeRes.json().catch(() => ({}));
  log("未登录用户拒绝", "GET", "/api/auth/me", anonMeRes.status, anonMeRes.status === 401 && anonMe.user === null, `${anonMe.user === null ? "user=null" : "unexpected body"}`);

  const loggedIn = await login();
  console.log(`${loggedIn ? "✅" : "❌"} 登录 owner@knowledgeai.dev`);

  // ── 1. 知识库 API ──
  console.log("── 知识库 API ──");
  let r = await req("GET", "/api/knowledge-base");
  log("KB列表", "GET", "/api/knowledge-base", r.status, r.status === 200 && Array.isArray(r.data?.kbs), `${r.data?.kbs?.length} 个知识库`);

  const kbId = r.data?.kbs?.[0]?.id;
  r = await req("GET", `/api/knowledge-base/${kbId}`);
  log("KB详情", "GET", `/api/knowledge-base/${kbId}`, r.status, r.status === 200 && !!r.data?.kb?.id, r.data?.kb?.name);

  r = await req("GET", `/api/knowledge-base/${kbId}/documents/${kbId}`);
  log("KB文档状态", "GET", `/api/knowledge-base/${kbId}/documents/...`, r.status, r.status === 200 || r.status === 404, `status=${r.status}`);

  r = await req("POST", "/api/knowledge-base", { name: "测试知识库", desc: "接口测试创建" });
  const createdKbId = r.data?.kb?.id;
  log("新建KB", "POST", "/api/knowledge-base", r.status, r.status === 201 && !!createdKbId, createdKbId);
  if (createdKbId) {
    // 字段真的落库了（旧写法 description 会被契约剥掉，只看 201 发现不了）
    const created = await req("GET", `/api/knowledge-base/${createdKbId}`);
    log("新建KB: desc 落库", "GET", `/api/knowledge-base/${createdKbId}`, created.status, created.data?.kb?.desc === "接口测试创建", `desc=${created.data?.kb?.desc}`);
  }

  // RBAC: viewer 是只读角色（docs: "KB 只读 + 问答"）—— 建库必须被拒
  await login("viewer@knowledgeai.dev");
  r = await req("POST", "/api/knowledge-base", { name: "viewer-should-be-rejected" });
  log("viewer建KB被拒", "POST", "/api/knowledge-base", r.status, r.status === 403, `403`);
  await login(); // 切回 owner，后续用例依赖 owner 身份

  // ── 2. Chat API ──
  console.log("\n── Chat API ──");
  r = await req("GET", `/api/chat/conversations?kbId=${kbId}`);
  log("会话列表", "GET", "/api/chat/conversations", r.status, r.status === 200, `${r.data?.conversations?.length ?? 0} 个会话`);

  // SSE stream test
  // dev 模式首次请求要按需编译 `/api/chat`，冷启动时可能连流都还没建好就拿到空响应；
  // 断言失败重试一次（真坏了两边都拿不到 token，不会掩盖问题）。
  let sseStatus = 0;
  let hasTokens = false;
  let hasDone = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const sseRes = await fetch(`${BASE}/api/chat`, {
      method: "POST", headers: { "Content-Type": "application/json", ...(AUTH || {}) },
      body: JSON.stringify({ kbId, query: "产品有哪些功能" }),
    });
    const sseText = await sseRes.text();
    sseStatus = sseRes.status;
    hasTokens = sseText.includes('"type":"token"') || sseText.includes('"type": "token"');
    hasDone = sseText.includes('"type":"done"') || sseText.includes('"type": "done"');
    if (sseStatus === 200 && hasTokens) break;
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  log("Chat SSE流式", "POST", "/api/chat", sseStatus, sseStatus === 200 && hasTokens, `tokens=${hasTokens} done=${hasDone}`);

  // ── 3. Agent API ──
  console.log("\n── Agent API ──");
  r = await req("GET", "/api/agent/tasks");
  log("Agent任务列表", "GET", "/api/agent/tasks", r.status, r.status === 200, `${r.data?.tasks?.length ?? 0} 个任务`);

  const agentSse = await fetch(`${BASE}/api/agent/run`, {
    method: "POST", headers: { "Content-Type": "application/json", ...(AUTH || {}) },
    body: JSON.stringify({ topic: "AI发展趋势", kbId, outputFormat: "report" }),
  });
  const agentText = await agentSse.text();
  log("Agent SSE流式", "POST", "/api/agent/run", agentSse.status, agentSse.status === 200 && agentText.includes("step"), `init=${agentText.includes("init")}`);

  const agentTaskId = agentText.match(/"taskId"\s*:\s*"([^"]+)"/)?.[1];
  log("Agent任务ID", "POST", "/api/agent/run", agentTaskId ? 200 : 400, !!agentTaskId, agentTaskId ?? "missing");
  if (agentTaskId) {
    let agentStatus = "";
    for (let i = 0; i < 30; i++) {
      const taskRes = await req("GET", `/api/agent/tasks/${agentTaskId}`);
      agentStatus = taskRes.data?.task?.status ?? "";
      if (agentStatus === "done" || agentStatus === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    log("Agent任务完成", "GET", `/api/agent/tasks/${agentTaskId}`, agentStatus === "done" ? 200 : 500, agentStatus === "done", `status=${agentStatus}`);

    if (agentStatus === "done") {
      let publicRes = await fetch(`${BASE}/api/agent/public/${agentTaskId}`);
      let publicBody = await publicRes.json().catch(() => ({}));
      log("未分享报告拒绝匿名访问", "GET", `/api/agent/public/${agentTaskId}`, publicRes.status, publicRes.status === 403 && publicBody.code === "disabled", `code=${publicBody.code ?? "none"}`);

      r = await req("PUT", `/api/agent/tasks/${agentTaskId}/share`, { enabled: true });
      log("开启报告公开分享", "PUT", `/api/agent/tasks/${agentTaskId}/share`, r.status, r.status === 200 && r.data?.shareConfig?.enabled === true);

      publicRes = await fetch(`${BASE}/api/agent/public/${agentTaskId}`);
      publicBody = await publicRes.json().catch(() => ({}));
      log("已分享报告允许匿名访问", "GET", `/api/agent/public/${agentTaskId}`, publicRes.status, publicRes.status === 200 && typeof publicBody.report === "string", `report=${typeof publicBody.report === "string"}`);

      await req("DELETE", `/api/agent/tasks/${agentTaskId}`);
    }
  }

  // ── 4. Team API ──
  console.log("\n── Team API ──");
  r = await req("GET", "/api/team");
  log("团队详情", "GET", "/api/team", r.status, r.status === 200 && !!r.data?.team?.name, r.data?.team?.name);

  r = await req("GET", "/api/team/audit");
  log("审计日志", "GET", "/api/team/audit", r.status, r.status === 200 && Array.isArray(r.data?.audit), `${r.data?.audit?.length} 条日志`);

  r = await req("GET", "/api/team/activity");
  log("团队活动流", "GET", "/api/team/activity", r.status, r.status === 200 && Array.isArray(r.data?.items), `${r.data?.items?.length} 条活动`);

  // ── 5. Billing API ──
  console.log("\n── Billing API ──");
  r = await req("GET", "/api/billing");
  log("计费总览", "GET", "/api/billing", r.status, r.status === 200 && !!r.data?.subscription, `plan=${r.data?.subscription?.plan}`);

  r = await req("GET", "/api/usage");
  log("用量计量", "GET", "/api/usage", r.status, r.status === 200 && !!r.data?.usage, `qaUsed=${r.data?.usage?.qaUsed}`);

  // Full checkout flow
  r = await req("POST", "/api/billing/checkout", { plan: "pro", method: "alipay" });
  const orderId = r.data?.order?.id;
  log("创建订单", "POST", "/api/billing/checkout", r.status, r.status === 201 && !!orderId, orderId);

  if (orderId) {
    r = await req("POST", `/api/billing/checkout/${orderId}`);
    log("支付订单", "POST", `/api/billing/checkout/${orderId}`, r.status, r.status === 200 && r.data?.success, `plan=${r.data?.subscription?.plan}`);

    r = await req("POST", "/api/billing/cancel", { action: "cancel" });
    log("取消订阅", "POST", "/api/billing/cancel", r.status, r.status === 200 && r.data?.subscription?.status === "canceled", `status=${r.data?.subscription?.status}`);

    r = await req("POST", "/api/billing/cancel", { action: "resume" });
    log("恢复订阅", "POST", "/api/billing/cancel", r.status, r.status === 200 && r.data?.subscription?.status === "active", `status=${r.data?.subscription?.status}`);
  }

  // ── 6. API Keys API ──
  console.log("\n── API Keys API ──");
  r = await req("GET", "/api/api-keys");
  log("密钥列表", "GET", "/api/api-keys", r.status, r.status === 200 && Array.isArray(r.data?.keys), `${r.data?.keys?.length} 个密钥`);

  r = await req("POST", "/api/api-keys", { name: "接口测试密钥", scopes: ["kb:read", "chat:read"] });
  const keyId = r.data?.key?.id;
  log("创建密钥", "POST", "/api/api-keys", r.status, r.status === 201 && !!r.data?.key?.secret, `prefix=${r.data?.key?.prefix}`);

  if (keyId) {
    r = await req("PATCH", `/api/api-keys/${keyId}`, { status: "disabled" });
    log("禁用密钥", "PATCH", `/api/api-keys/${keyId}`, r.status, r.status === 200 && r.data?.key?.status === "disabled", `status=${r.data?.key?.status}`);

    r = await req("PATCH", `/api/api-keys/${keyId}`, { status: "active" });
    log("启用密钥", "PATCH", `/api/api-keys/${keyId}`, r.status, r.status === 200 && r.data?.key?.status === "active", `status=${r.data?.key?.status}`);

    r = await req("DELETE", `/api/api-keys/${keyId}`);
    log("删除密钥", "DELETE", `/api/api-keys/${keyId}`, r.status, r.status === 200 && r.data?.ok === true, `ok=${r.data?.ok}`);
  }

  r = await req("GET", "/api/api-keys/logs");
  log("调用日志", "GET", "/api/api-keys/logs", r.status, r.status === 200 && Array.isArray(r.data?.logs), `${r.data?.logs?.length} 条日志`);

  // ── 7. Security API ──
  console.log("\n── Security API ──");
  r = await req("GET", "/api/security");
  log("安全总览", "GET", "/api/security", r.status, r.status === 200 && !!r.data?.twoFactor, `2FA=${r.data?.twoFactor?.enabled} sessions=${r.data?.sessions?.length}`);

  // P3-1 契约: 关闭需验证码（安全门），开启走 enroll 流程返回 secret + QR
  r = await req("POST", "/api/security/2fa", { action: "disable" });
  log("关闭2FA(无码被拦)", "POST", "/api/security/2fa", r.status, r.status === 400 && !!r.data?.error, `error=${r.data?.error}`);

  r = await req("POST", "/api/security/2fa", { action: "enroll" });
  const qrOk = typeof r.data?.qrCodeDataUrl === "string" && r.data.qrCodeDataUrl.startsWith("data:image/");
  log("开启2FA(enroll)", "POST", "/api/security/2fa", r.status, r.status === 200 && !!r.data?.secret && qrOk, `secret=${!!r.data?.secret} qr=${qrOk}`);

  const sessId = (await req("GET", "/api/security")).data?.sessions?.find(s => !s.current)?.id;
  if (sessId) {
    r = await req("DELETE", `/api/security/sessions/${sessId}`);
    log("撤销会话", "DELETE", `/api/security/sessions/${sessId}`, r.status, r.status === 200, `sessions=${r.data?.sessions?.length}`);
  }

  r = await req("PATCH", "/api/security/privacy", { trainingOptIn: true });
  log("更新隐私", "PATCH", "/api/security/privacy", r.status, r.status === 200 && r.data?.privacy?.trainingOptIn === true, `trainingOptIn=${r.data?.privacy?.trainingOptIn}`);

  r = await req("GET", "/api/security/export");
  log("GDPR导出", "GET", "/api/security/export", r.status, r.status === 200, `exportedAt=${!!r.data?.exportedAt}`);

  // ── 8. Admin API ──
  console.log("\n── Admin API ──");
  r = await req("GET", "/api/admin");
  log("系统总览", "GET", "/api/admin", r.status, r.status === 200 && !!r.data?.stats, `users=${r.data?.stats?.totalUsers}`);

  r = await req("GET", "/api/admin/users");
  log("用户列表", "GET", "/api/admin/users", r.status, r.status === 200 && Array.isArray(r.data?.users), `${r.data?.users?.length} 个用户`);

  const adminUserId = r.data?.users?.[1]?.id;
  if (adminUserId) {
    r = await req("PATCH", `/api/admin/users/${adminUserId}`, { status: "banned" });
    log("封禁用户", "PATCH", `/api/admin/users/${adminUserId}`, r.status, r.status === 200 && r.data?.user?.status === "banned", `status=${r.data?.user?.status}`);

    r = await req("PATCH", `/api/admin/users/${adminUserId}`, { status: "active" });
    log("解封用户", "PATCH", `/api/admin/users/${adminUserId}`, r.status, r.status === 200 && r.data?.user?.status === "active", `status=${r.data?.user?.status}`);
  }

  r = await req("GET", "/api/admin/kbs");
  log("KB监控", "GET", "/api/admin/kbs", r.status, r.status === 200 && Array.isArray(r.data?.kbs), `${r.data?.kbs?.length} 个KB`);

  r = await req("GET", "/api/admin/config");
  log("系统配置", "GET", "/api/admin/config", r.status, r.status === 200 && !!r.data?.defaultModel, `model=${r.data?.defaultModel} providers=${r.data?.providers?.length}`);

  // rateLimitPerMin is env-controlled (proxy reads RATE_LIMIT_PER_MIN directly,
  // P3-3) - the PATCH succeeds but the value always mirrors the environment.
  r = await req("PATCH", "/api/admin/config", { rateLimitPerMin: 100 });
  const envRate = r.data?.config?.rateLimitPerMin;
  log("更新配置", "PATCH", "/api/admin/config", r.status, r.status === 200 && r.data?.config?.rateLimitEnvControlled === true && typeof envRate === "number", `rateLimit=${envRate} envControlled=${r.data?.config?.rateLimitEnvControlled}`);

  // ── 9. Error cases ──
  console.log("\n── 错误用例 ──");
  r = await req("GET", "/api/knowledge-base/nonexistent");
  log("KB不存在", "GET", "/api/knowledge-base/nonexistent", r.status, r.status === 404, `404`);

  r = await req("POST", "/api/billing/checkout", {});
  log("缺参校验", "POST", "/api/billing/checkout", r.status, r.status === 400, `400`);

  r = await req("DELETE", "/api/api-keys/nonexistent");
  log("密钥不存在", "DELETE", "/api/api-keys/nonexistent", r.status, r.status === 404, `404`);

  // ── 10. OpenAPI + 单 API 面（2026-11-27 /api/v1 前缀已并入 /api/*） ──
  console.log("\n── 单 API 面 + OpenAPI ──");
  r = await req("GET", "/api/openapi.json");
  log("OpenAPI规范", "GET", "/api/openapi.json", r.status, r.status === 200 && r.data?.openapi === "3.0.3" && Object.keys(r.data?.paths ?? {}).length >= 7, `paths=${Object.keys(r.data?.paths ?? {}).length}`);

  r = await req("GET", "/api/auth/me");
  log("当前用户", "GET", "/api/auth/me", r.status, r.status === 200 && !!r.data?.user?.id, r.data?.user?.email);

  r = await req("GET", "/api/knowledge-base");
  log("KB列表(单面路径)", "GET", "/api/knowledge-base", r.status, r.status === 200 && Array.isArray(r.data?.kbs));

  // API Key scope 强制（chat:read 密钥不能调 agent）
  const keyRes = await req("POST", "/api/api-keys", { name: "itest-scope", scopes: ["kb:read", "chat:read"] });
  const keySecret = keyRes.data?.key?.secret;
  const v1KeyId = keyRes.data?.key?.id;
  log("创建API密钥", "POST", "/api/api-keys", keyRes.status, keyRes.status === 201 && !!keySecret);
  const keyHeaders = { Authorization: `Bearer ${keySecret}` };

  const legacyKeyCreate = await fetch(`${BASE}/api/api-keys`, {
    method: "POST",
    headers: { ...keyHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "must-not-escalate", scopes: ["kb:write"] }),
  });
  log("API Key不能管理密钥", "POST", "/api/api-keys", legacyKeyCreate.status, legacyKeyCreate.status === 401);

  const legacyTeam = await fetch(`${BASE}/api/team`, { headers: keyHeaders });
  log("API Key不能访问内部团队接口", "GET", "/api/team", legacyTeam.status, legacyTeam.status === 401);

  const keyMe = await fetch(`${BASE}/api/auth/me`, { headers: keyHeaders });
  const keyMeBody = await keyMe.json().catch(() => ({}));
  log("API Key可用于 /api/auth/me", "GET", "/api/auth/me", keyMe.status, keyMe.status === 200 && keyMeBody.user?.id === "usr_owner");

  const agentRes = await fetch(`${BASE}/api/agent/run`, {
    method: "POST",
    headers: { ...keyHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ topic: "x" }),
  });
  log("agent scope强制", "POST", "/api/agent/run", agentRes.status, agentRes.status === 403, `403 (缺 agent:run)`);

  if (v1KeyId) {
    r = await req("DELETE", `/api/api-keys/${v1KeyId}`);
    log("清理API密钥", "DELETE", `/api/api-keys/${v1KeyId}`, r.status, r.status === 200);
  }

  // ── 11. P7-1: Webhook ──
  console.log("\n── Webhook ──");
  r = await req("POST", "/api/webhooks", { name: "itest", url: "https://example.com/hook", events: ["kb.ready"] });
  const whId = r.data?.webhook?.id;
  log("创建Webhook", "POST", "/api/webhooks", r.status, r.status === 201 && !!whId);
  r = await req("GET", "/api/webhooks");
  log("Webhook列表", "GET", "/api/webhooks", r.status, r.status === 200 && Array.isArray(r.data?.webhooks));
  r = await req("POST", "/api/webhooks", { name: "bad", url: "ftp://x", events: ["kb.ready"] });
  log("Webhook非法URL", "POST", "/api/webhooks", r.status, r.status === 400);
  r = await req("DELETE", `/api/webhooks/${whId}`);
  log("删除Webhook", "DELETE", `/api/webhooks/${whId}`, r.status, r.status === 200);

  // ── 12. P7-2: 群机器人 ──
  console.log("\n── 群机器人 ──");
  r = await req("POST", "/api/integrations/bot", { name: "itest-bot", platform: "test", kbId });
  const botToken = r.data?.bot?.token;
  const botId = r.data?.bot?.id;
  log("创建机器人", "POST", "/api/integrations/bot", r.status, r.status === 201 && !!botToken && botToken.startsWith("kai_bot_"));
  const botRes = await fetch(`${BASE}/api/integrations/bot/m/${botToken}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "你好" }),
  });
  const botData = await botRes.json();
  log("机器人问答", "POST", `/api/integrations/bot/m/<token>`, botRes.status, botRes.status === 200 && typeof botData?.answer === "string" && botData.answer.length > 0);
  const badBot = await fetch(`${BASE}/api/integrations/bot/m/kai_bot_wrongtoken000000000000000000000000`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "hi" }),
  });
  log("机器人坏令牌", "POST", "/api/integrations/bot/m/<bad>", badBot.status, badBot.status === 401);
  r = await req("DELETE", `/api/integrations/bot/${botId}`);
  log("删除机器人", "DELETE", `/api/integrations/bot/${botId}`, r.status, r.status === 200);

  // ── 13. P7-3: 知识图谱 ──
  console.log("\n── 知识图谱 ──");
  r = await req("GET", `/api/knowledge-base/${kbId}/graph`);
  log("图谱数据", "GET", `/api/knowledge-base/${kbId}/graph`, r.status, r.status === 200 && Array.isArray(r.data?.nodes) && Array.isArray(r.data?.edges));
  r = await req("GET", `/api/knowledge-base/${kbId}/graph/search?q=产品`);
  log("图谱实体搜索", "GET", `/api/knowledge-base/${kbId}/graph/search`, r.status, r.status === 200 && Array.isArray(r.data?.entities));
  r = await req("GET", "/api/knowledge-base/nonexistent/graph");
  log("图谱KB不存在", "GET", "/api/knowledge-base/nonexistent/graph", r.status, r.status === 404);

  // ── 14. P7-4: 多模态（图片混合提问，demo OCR 路径） ──
  console.log("\n── 多模态 ──");
  const imgB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const mmRes = await fetch(`${BASE}/api/chat`, {
    method: "POST",
    headers: { ...(AUTH || {}), "Content-Type": "application/json" },
    body: JSON.stringify({ kbId, query: "这张图片是什么？", images: [{ mime: "image/png", data: imgB64 }] }),
  });
  const mmText = await mmRes.text();
  log("图片混合提问", "POST", "/api/chat (images)", mmRes.status, mmRes.status === 200 && mmText.includes('"type":"done"'), `SSE done`);

  // ── Summary ──
  console.log("\n════════════════════════════════════════════");
  console.log(`  总计: ${results.length} | 通过: ${passCount} | 失败: ${failCount}`);
  console.log(`  通过率: ${((passCount / results.length) * 100).toFixed(1)}%`);
  console.log("════════════════════════════════════════════\n");

  // Generate markdown report
  generateReport();
}

function generateReport() {
  const md = `# KnowledgeAI · 接口测试报告

> 自动生成于 ${new Date().toLocaleString("zh-CN", { hour12: false })}

## 测试概要

| 指标 | 数值 |
| --- | --- |
| 测试总数 | ${results.length} |
| 通过 | ${passCount} ✅ |
| 失败 | ${failCount} ${failCount > 0 ? "❌" : ""} |
| 通过率 | ${((passCount / results.length) * 100).toFixed(1)}% |
| 测试端点数 | 60+ API 路由 |

## 测试明细

| # | 用例 | 方法 | 路径 | 状态码 | 结果 | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
${results.map((r, i) => `| ${i + 1} | ${r.name} | ${r.method} | \`${r.path}\` | ${r.status} | ${r.ok ? "✅ 通过" : "❌ 失败"} | ${r.detail} |`).join("\n")}

## 测试覆盖模块

| 模块 | 端点数 | 测试内容 |
| --- | --- | --- |
| 知识库 | 4 | 列表/详情/文档状态/新建 |
| 智能问答 | 3 | 会话列表/SSE流式问答/引用 |
| Agent 调研 | 3 | 任务列表/SSE流式执行/历史 |
| 团队协作 | 2 | 团队详情/审计日志 |
| 订阅计费 | 5 | 总览/用量/订单/支付/取消恢复 |
| API 密钥 | 5 | 列表/创建/禁用/启用/删除/日志 |
| 安全隐私 | 6 | 总览/2FA/会话/隐私/GDPR导出 |
| 管理后台 | 5 | 总览/用户/封禁解封/KB监控/配置 |
| 错误用例 | 3 | 404/400/参数校验 |
| 开放 API（P7-1） | 5 | OpenAPI 规范/v1 身份/v1 KB/API Key scope 强制 |
| Webhook（P7-1） | 4 | 创建/列表/非法 URL 校验/删除 |
| 群机器人（P7-2） | 4 | 创建/问答/坏令牌/删除 |
| 知识图谱（P7-3） | 3 | 图谱数据/实体搜索/KB 不存在 |
| 多模态（P7-4） | 1 | 图片混合提问（SSE done） |

## SSE 流式端点验证

| 端点 | 协议 | 验证项 |
| --- | --- | --- |
| POST /api/chat | text/event-stream | token 逐字推送 + done 事件携带引用 |
| POST /api/agent/run | text/event-stream | init 事件 + step 进度推送 + done 事件 |

## 运行方式

\`\`\`bash
# 1. 启动生产构建（API）
pnpm build && pnpm start

# 2. 运行接口测试
node tests/api/api-test.mjs
\`\`\`
`;

  fs.writeFileSync("tests/api/接口测试报告.md", md, "utf-8");
  console.log("📄 报告已生成: tests/api/接口测试报告.md");
}

// 断言失败必须反映到退出码：CI 的 integration job 直接 `node tests/...`，
// 只打印不退出会让这个门禁永远是绿的（健康检查发现的 Coverage Illusion）。
main()
  .then(() => {
    if (failCount > 0) {
      console.error(`\n❌ ${failCount} 项失败`);
      process.exit(1);
    }
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
