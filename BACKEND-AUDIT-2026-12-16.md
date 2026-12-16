# KnowledgeAI 后端存量审查报告

- 仓库 / 分支：KnowledgeAI / main（工作副本当前在 `trae/agent-dd2bf73520e869be`，审查全程只读，未改任何代码）
- 审查范围：`src/app/api/**`（110 个 Route Handler 文件）、`src/lib/db/**`、`src/lib/team/**`、`src/lib/obs/**`
- 关注维度：SSE 错误处理与断连、鉴权中间层遗漏、Prisma N+1 与事务边界、zod 入参校验、类型断言、异常吞噬
- 方法：全量通读上述文件 + 交叉核对 `src/lib/auth`、`src/lib/realtime`、`packages/shared/contracts` 等被调用方；未执行任何写操作

## 结论概览

| 级别 | 数量 | 主要风险 |
| --- | --- | --- |
| 严重 | 5 | 跨租户成员管理越权、计费 Webhook 丢单、DB 初始化静默降级、封禁账号仍可操作账号、在线状态跨租户泄露 |
| 中等 | 16 | SSE 断连/代理缓冲治理缺失、通知跨租户群发、Hydration N+1、删除无事务、角色闸门不一致等 |
| 轻微 | 11 | 空 catch、NaN 分页、SLI 覆盖不全、类型断言、路径参数语义等 |

整体判断：zod 入参校验覆盖率较高（除 webhook/query 类外基本走 `parseBody`），鉴权绝大多数路由走 `getRequestUser` / `requireRoleJwt`；**主要系统性风险集中在"团队/成员/通知/在线状态"仍按全局（非租户）建模**、以及**写穿层的失败只记日志不阻断**。

---

## 一、严重

### S1. 团队成员管理接口缺租户边界，可跨租户降级/移除成员

- 位置：`src/app/api/team/members/[id]/route.ts:25`（PATCH）、`:73`、`:89`（DELETE）；`src/lib/team/store.ts:107`（`getMember`）、`:199`（`updateMemberRole`）、`:229`（`removeMember`）、`:247`、`:113`（`findMemberByEmail`）、`:148`（`activateMemberByEmail`）
- 问题：`getMember(id)` 从全局 `members` Map 取记录，路由只做 `can(u.role,"member.manage")` + `outranks` 层级判断，**没有校验目标成员是否属于 `u.workspaceId`**。`updateMemberRole` / `removeMember` 还会调用全局 `setUserRole(m.email, role)` 改账号角色。
- 影响：A 租户的 admin 遍历 member id 即可把 B 租户的 admin/editor 降级或移除，并同步改写其全局账号角色（`users.role`），造成跨租户权限破坏且无审计隔离。同一根因还导致：邀请接口的重复邮箱判断（`team/invite/route.ts:39`）与接邀请角色改写（`store.ts:162`）都跨租户耦合——加入 B 租户会顺带改变其在 A 租户的角色。

### S2. Stripe Webhook 先登记 event、后执行副作用，失败即永久丢单

- 位置：`src/app/api/billing/webhook/route.ts:54-68`（去重与处理顺序）、`:44`（事件仅手写类型标注）
- 问题：`alreadyProcessed(event.id)` 在 `loadOrderFromDb` / `payOrder` 之前就把 event 记入 seen 集合；若后续 DB 查询/P器件写入抛错（返回 500，Stripe 会重试）或订单行尚未落库（`if (order)` 直接跳过），Stripe 的重试全部被判定为 duplicate 并返回 200。
- 影响：已付款订单永久不生效，且没有任何告警或补偿入口；同时 `event` 未用 zod 校验，`data.object.metadata.order_id` 完全信任外部结构。

### S3. 数据库初始化失败被静默降级为内存 demo 数据

- 位置：`src/lib/db/prisma.ts:46-60`（`getDb` 的 `catch { log.warn(...) }`）、`:25-40`（`withRetryProxy` 断言）
- 问题：`DATABASE_URL` 已配置但 `@prisma/client` 动态导入或 `createPgAdapter` 失败时，异常对象被丢弃（只打一句 warn），`getDb()` 返回 null，全站写穿层变成 no-op、读走内存 seed 数据。
- 影响：生产环境表现为"数据重启后消失/出现演示数据"，而 `/api/health/ready` 仍可能报 ok；错误栈没进日志，排障基本靠猜。建议：初始化失败至少 `log.error({ err })` 并在 readiness 中标记 degraded。

### S4. `/api/auth/me` 自行实现鉴权，不复核账号状态，且新 token 不可撤销

- 位置：`src/app/api/auth/me/route.ts:31-36`（`authId`）、`:59`（GET）、`:84`（PATCH）、`:133`（DELETE）、`:110-115`（重签 token）
- 问题：`authId()` 只做 `verifyToken`，不像 `getRequestUser`（`src/lib/auth/guard.ts:99-100`）那样回查 `user.status === "active"`。被封禁账号持未过期 JWT 仍可读取资料、修改密码、删除账号。另外 PATCH 重签 token 时未传 `jti`（对比 `login/route.ts:150`），新 token 与 session 记录脱钩。
- 影响：封禁策略可被绕过（改密码后继续使用其它会话），且资料更新后的 token 无法通过"注销设备"（`revokeAllSessions`）撤销，只能等 7 天自然过期。

### S5. 在线状态（presence）跨租户泄露

- 位置：`src/app/api/team/presence/events/route.ts:27-32`（订阅全局 `PRESENCE_CHANNEL`、返回 `getOnlineUsers()`）；`src/lib/realtime/presence.ts:42-59`（registry 只有 `"team"` 一个维度，无 workspace）
- 问题：在线用户集合和 presence 广播都是进程级全局，没有按 `workspaceId` 分区。
- 影响：任意登录用户能拿到**所有租户**在线成员的姓名 + 邮箱，并持续接收其他租户的上下线事件；与仓库反复强调的 P4-3 租户隔离不变量直接冲突。

---

## 二、中等

### M1. SSE 流缺代理缓冲禁用头，且全部未配置空闲超时

- 位置：`src/lib/sse-produce.ts:35-39`（响应头）、`:126-148`（心跳/超时逻辑）；使用方 `src/app/api/chat/conversations/[id]/events/route.ts:27`、`knowledge-base/[id]/events/route.ts:36`、`notifications/events/route.ts:22`、`team/presence/events/route.ts:22`、`agent/run`（`src/lib/agent/run-handler.ts:82`）
- 问题：响应头只有 `Content-Type/Cache-Control/Connection`，没有 `X-Accel-Buffering: no`；5 条 SSE 路由均未传 `timeoutMs`。
- 影响：nginx 等反代默认开启 buffering，token/事件会被攒批延迟下发；无空闲硬超时时，半开连接只能依赖心跳写失败被动回收（`:96-105`），长尾连接会占住内存与订阅。

### M2. 通知 / presence / 会话三条 SSE 无速率限制

- 位置：`src/app/api/notifications/events/route.ts:18-36`、`src/app/api/team/presence/events/route.ts:18-43`、`src/app/api/chat/conversations/[id]/events/route.ts:16-33`
- 问题：只有 KB 事件流做了 `kbRateLimit`（`knowledge-base/[id]/events/route.ts:33`），其余三条登录即可无限开流。
- 影响：单账号可低成本占用连接数/订阅器内存（每条流一个 listener + interval），构成资源耗尽面。

### M3. 团队通知按全局成员群发，跨租户泄露知识库名与操作者

- 位置：`src/lib/team/notify.ts:60-68`（`notifyTeam` 调 `listMembers()` 无参）、`:71-84`（`notifyManagers` 同样无参）；`src/lib/team/store.ts:97-105`（注释明确"不传 workspaceId = 全平台"）；触发点 `src/app/api/team/kb-access/route.ts:108-116`
- 问题：KB 共享权限变更走 `notifyTeam`，会把 KB 名称、操作者姓名推送给**所有租户**的成员。
- 影响：租户数据（知识库名、成员姓名、权限变更行为）跨租户泄露；通知渠道本身也会被无关租户噪音污染。

### M4. `/api/chat/feedback` 返回同工作区他人的私有问答反馈

- 位置：`src/app/api/chat/feedback/route.ts:15-20`
- 问题：只按 `conv.workspaceId` 过滤，未判断会话归属/共享状态，与注释"caller's conversations"不符；`listFeedbackMessages()` 本身全量扫描（`src/lib/chat/store.ts:188-196`）。
- 影响：同一工作区内，普通成员可读取他人未共享私有会话中的问题内容与反馈备注（`note`）。

### M5. Hydration 存在两处 N+1（冷启动首请求阻塞）

- 位置：`src/lib/db/hydrate/feeds.ts:35-50`（先取 500 个会话，再对每个会话 `message.findMany`，且无 `take` 上限）；`src/lib/db/hydrate/admin-team.ts:76-93`（先取全部 teamMember，再逐个 `user.findUnique`）
- 问题：典型 1+N 查询；会话消息查询没有分页/上限。
- 影响：DB 模式冷启动最坏 500+ 次往返，而部分路由（`auth/login`、`auth/2fa-enroll`、`security/2fa`）会 `await ensureHydrated()`，首个请求延迟被放大；消息量大的租户还会把整个历史灌进内存。建议改为 `include`/`in` 批量查询 + `take` 限制。

### M6. 账号删除不是事务，失败只记日志

- 位置：`src/lib/db/persist.ts:12-42`
- 问题：`Promise.all` 并发 `deleteMany` 10 张表 + `user.delete`，每个失败只走 `bestEffort`（`src/lib/db/persist/core.ts:24-27`）。
- 影响：中途失败会留下孤儿 PII / token / 会话记录，删除接口却返回成功，与 GDPR 删除语义（`auth/me DELETE`、`admin/users DELETE`）冲突。

### M7. `/api/agent/tasks` 轮询对每个非终态任务逐个回源

- 位置：`src/app/api/agent/tasks/route.ts:18-23`
- 问题：每次 GET 对 `queued/running` 任务逐个 `loadTaskFromDb`（每个 1~2 条 SQL），无去重窗口（对比文档侧已有 `refreshDocsWithBackoff` 退避实现 `src/lib/db/hydrate/refresh.ts`）。
- 影响：前端轮询 + 多标签页时查询量随"处理中任务数 × 轮询频率"线性放大。

### M8. 移除成员时权限回收未 await，成功率不可保证

- 位置：`src/lib/team/store.ts:229-249`（`removeMember` 同步函数内 `setUserRole(...)` 未 await，`:247`）；调用点 `src/app/api/team/members/[id]/route.ts:89`
- 问题：`updateMemberRole` 已改为 `await setUserRole`（`store.ts:214`，注释强调必须落盘），但 `removeMember` 仍遗留 fire-and-forget。
- 影响：接口返回成功时降权可能尚未落盘（`persistUser` 失败只记日志），被移除的 admin 在重启/回滚后仍保有原角色。

### M9. OAuth 登录绕过"关闭注册"开关

- 位置：`src/app/api/auth/oauth/bridge/route.ts:96` → `src/lib/auth/oauth-link.ts:77-92`
- 问题：`upsertOauthUser` 对新身份直接 `createOAuthUser` + 建个人租户，未像密码注册那样检查 `getConfig().allowSignup`（对比 `src/app/api/auth/register/route.ts:20-22`）。
- 影响：管理员关闭注册后，任何人仍可通过 Google/GitHub 自助建号并进入系统。

### M10. 管理员封禁接口无层级校验，可封禁 Owner

- 位置：`src/app/api/admin/users/[id]/route.ts:10-27`（`setUserStatus` 无保护，`src/lib/auth/store.ts:301` 起）
- 问题：`requireRole(["owner","admin"])` 之后直接封禁目标，无 `outranks` 判断，也不禁止封禁自己。
- 影响：admin 可封禁租户唯一 owner，导致租户失去 owner（无法转移所有权、无法管理套餐），且该操作只写审计不阻断。

### M11. 机器人/Webhook 子资源缺少角色闸门（viewer 可写）

- 位置：`src/app/api/integrations/bot/[id]/route.ts:16-47`（PATCH/DELETE 仅校验同 workspace，无角色检查）；`src/app/api/webhooks/[id]/test/route.ts:11-22`（无角色检查）
- 问题：同一资源的创建接口要求 editor+（`integrations/bot/route.ts:37`、`webhooks/route.ts:31`），但改名/停用/删除/测试投递对 viewer 开放，也不校验资源属主。
- 影响：只读角色可破坏集成配置、触发服务器外呼（结合 SSRF 白名单内的地址），与 RBAC 矩阵（`src/lib/team/rbac.ts:21-24`）不一致。

### M12. Bot 回调绕过成员与知识库权限校验

- 位置：`src/app/api/integrations/bot/m/[token]/route.ts:74-93`（owner 身份 + `:82-85` 直接覆盖 workspaceId）、`:87-90`（只判 KB 是否存在）
- 问题：用属主身份构造 `RequestUser` 后把 `workspaceId` 强制替换为 binding 的 workspace，既不复核属主是否仍在该工作区，也不调用 `canAccessKb(owner, kb)`。
- 影响：属主被移出工作区、或 KB 被改为 private/删除后，持有机器人 token 的外部平台仍可持续读出该库内容（token 长效，权限变更不生效）。

### M13. `/api/health/db` 对匿名调用暴露依赖详情

- 位置：`src/app/api/health/db/route.ts:11-16`
- 问题：无条件返回完整 `check`（含 driver 错误/内部地址），而 `/api/health/ready` 专门为匿名探针裁剪了 `detail`（`health/ready/route.ts:37-42`）。
- 影响：同一份内部拓扑信息从公开端点泄露，口径不一致。

### M14. 分享链接仍接受 query 传密码

- 位置：`src/app/api/share/kb/[token]/route.ts:28-29`、`src/app/api/share/doc/[token]/route.ts:21-24`
- 问题：`?password=` 回退仍保留；Agent 报告分享已经因为日志/Referer/浏览器历史泄露移除了该通道（`src/app/api/agent/public/[id]/route.ts:30-37` 的 F13 注释）。
- 影响：密码会进入访问日志、Referer 与历史记录；同类公开分享接口的安全口径不一致，审计时难以自证。

### M15. `models/test` 非空断言可触发 500

- 位置：`src/app/api/models/test/route.ts:63`
- 问题：`sanitize(getModel(u.id, modelId)!)`，而 `getModel` 返回可能为 undefined（并发 DELETE 同一配置、或 store 被重置）。
- 影响：`sanitize(undefined)` 抛 TypeError → 未捕获 500，且错误不会写入 obs（该路由未接 trace）。

### M16. mock 支付接口允许非 owner 升级工作区套餐

- 位置：`src/app/api/billing/checkout/[id]/route.ts:22-26`
- 问题：任何登录成员都能 `payOrder` 后 `setWorkspacePlan(user.workspaceId, ...)`，而套餐权限在 RBAC 中只给 owner（`billing.manage`，`src/lib/team/rbac.ts:24`）。
- 影响：未配置真实网关（mock 模式）的部署里，普通成员可自助把租户升到 enterprise；与权限矩阵不一致。

---

## 三、轻微

### L1. 空 catch 吞掉错误（无日志）

- `src/app/api/models/fetch-list/route.ts:98-102`：整个 fetch/解析分支 `catch {}`，只回"连接失败"，排障无任何线索（同文件其它分支刻意做了脱敏但仍有日志）。
- `src/app/api/knowledge-base/route.ts:74`：`await persistKb(kb).catch(() => {})` 冗余（`persistKb` 内部已 catch），且会掩盖未来 persist 改成会抛错的行为。
- `src/app/api/upload/chunk/[uploadId]/complete/route.ts:103,109,110`、`src/app/api/knowledge-base/[id]/upload/route.ts:117`：清理/改名失败静默，S3 残留对象无法观测。

### L2. 数字参数缺 NaN 防护

- `src/app/api/notifications/route.ts:17-19`：`parseInt(limit)` 为 NaN 时 `listNotifications` 拿到 NaN → 返回空列表（客户端表现为"通知消失"）。
- `src/app/api/chat/feedback/route.ts:14-20`：`Math.min(NaN,100)` → `slice(0, NaN)` → 空数组。
- `src/app/api/admin/audit/route.ts:20`、`src/app/api/admin/monitoring/traces/route.ts:19`：非法 `limit` 返回空列表而非 400，前端无法区分"无数据"和"参数错"。

### L3. SLI / 追踪覆盖不足

- 位置：`src/lib/obs/trace.ts:162-203`（`withApiTrace` 是唯一 `recordRequest` 入口）；110 个 route 文件中 79 个未使用它（`admin/*`、`auth/*`、`billing/*`、`team/*`、`upload/*`、多数 `agent/tasks/*` 等）。
- 影响：`/api/admin/monitoring` 的 QPS / 错误率 / 延迟分位只反映约 1/3 路由，告警阈值失真；核心登录、计费、管理操作没有 requestId 关联的 span。

### L4. 类型断言滥用

- `src/lib/auth/session.ts:181`：`payload.role as AuthUser["role"]`，未校验是否属于四个合法角色（当前 `guard` 用库内角色兜底，未造成越权，但断言本身危险）。
- `src/app/api/auth/2fa-enroll/route.ts:95`：`preAuth.role as "owner" | "admin" | "editor" | "viewer"`；`verifyPreAuthToken` 在 role 缺失时给空串（`session.ts:89`），断言后进入 `createToken`。
- `src/app/api/auth/oauth/bridge/route.ts:54`：`authJsToken.oauthProvider as OAuthProfile["provider"]`，仅由 `isOAuthProvider` 兜底（`oauth-link.ts:61`）。
- `src/lib/db/persist/kb.ts:159-172`：`db as unknown as { $transaction?: ... }` 运行时探测事务能力，失败静默退化为 `Promise.all`；同一文件 `:137-178` 的批量写没有类型层面保证。
- `src/app/api/integrations/bot/m/[token]/route.ts:54-56`：`BOT_PLATFORMS.includes(override as never)` + `override as BotPlatform`。
- `src/lib/team/notify.ts:23-25`：`roleLabel(role: Role | string)` 内部 `role as Role`。

### L5. Hydration 局部吞错导致"半水合但标记完成"

- 位置：`src/lib/db/hydrate/admin-team.ts:112-115`（catch 后返回 `{0,0,0}`）、`src/lib/db/hydrate/admin-billing.ts:133-136`（`hydrateInviteReservations` 返回 0）
- 问题：其它 hydrator 失败都 `throw` 让 `hydrateFromDb` 不置位（`hydrate.ts:154-158` 注释即此约定），这两处吞掉后 `hydrate.ts:125` 仍会 `state.hydrated = true`。
- 影响：团队/成员/审计或邀请席位数据缺失，但进程认为水合完成，后续请求不会重试，表现为"成员列表为空 / 席位可超卖"。

### L6. GET 中执行写操作

- 位置：`src/app/api/security/route.ts:11-14`：GET 里调用 `ensureCurrentSession` 与 `runRetentionCleanup`。
- 影响：只读语义被破坏（可能触发持久化写与数据删除），代理/浏览器重试或预取都会重复执行清理。

### L7. 路径参数未与文档归属比对

- 位置：`src/app/api/knowledge-base/[id]/documents/[docId]/route.ts:16-25`（`loadDoc` 只用 `docId`，不校验 `doc.kbId === params.id`）
- 影响：目前权限仍按文档实际所属 KB 判定，不构成越权；但 URL 语义与实际资源不一致，后续若在此处补 KB 级判断容易引入漏洞。同文件 `:29-34` GET 未用 `id` 参数。

### L8. OAuth 登录只改内存 `lastLoginAt`，不落库

- 位置：`src/app/api/auth/oauth/bridge/route.ts:109`
- 影响：重启后 OAuth 用户的最后登录时间为空（hydration 从 `users.lastLoginAt` 读取，`hydrate/identity.ts:101`），与密码登录路径（`login/route.ts:126`）不一致。

### L9. traceId 直接采信客户端请求头

- 位置：`src/lib/obs/trace.ts:169`
- 影响：任意长度的 `x-trace-id` 会成为 `requestId` 写入每一行日志/追踪环（`log.ts:229-232`），可被用做日志污染或把不同请求的追踪串到一起。

### L10. 创建会话不校验 kbId 可访问性

- 位置：`src/app/api/chat/conversations/route.ts:35-37`（`createConversation(kbId, ...)` 无 `canAccessKb`）
- 影响：可建出指向任意（含跨租户）KB 的空会话；`/api/chat` 侧有二次校验（`src/lib/chat/ask.ts:92-94`），因此不构成读取越权，但会留下脏数据并使"会话-知识库"关系不可信。

### L11. 上游错误原文回传客户端

- 位置：`src/app/api/upload/chunk/[uploadId]/complete/route.ts:123-127`、`src/app/api/integrations/sync/notion/route.ts:39-41`、`src/app/api/integrations/sync/confluence/route.ts:42-44`
- 影响：内部路径、S3/SDK 错误、上游状态细节直接进响应体（对比 `models/fetch-list` 已刻意脱敏），属信息泄露面。

---

## 四、值得肯定的既有防线（避免重复整改）

- 入参校验：除 query/文件流类接口外，写操作基本统一走 `parseBody` / `validateJsonBody`（`src/lib/http/body.ts`），错误统一 400 + issues。
- 公开分享与上传：`agent/public/[id]` 的过期/密码/次数/默认拒绝逻辑完整（`:23-42`）；分片上传在 init 与 chunk 两侧都做了实际大小校验（`upload/chunk/[id]/route.ts:42-72`）。
- SSRF：模型地址、Webhook 地址均有 `resolveSafeModelBaseUrl` / `resolveSafeUrl`，重定向逐跳复验（`models/fetch-list/route.ts:38-68`）。
- 管理端：`admin/*` 统一用 `requireRoleJwt`（禁 API key），写操作均落审计。
- SSE 基础设施：`createSseResponse` 的关闭幂等、abort 监听、cleanup 单次执行、心跳不重置空闲计时（`sse-produce.ts:69-176`）设计正确，问题集中在各路由的"参数没传/资源没限"。

## 五、建议的整改顺序（仅建议，未改动代码）

1. 先修 S1 / S5 / M3：给 `Member` 引入 `workspaceId`（或在所有入口按 `workspace.members` 过滤），让成员、通知、presence 全部按租户收敛。
2. 修 S2：把 `alreadyProcessed` 挪到副作用成功之后（或引入"处理中/已处理"两态 + 失败回滚）。
3. 修 S3 / S4：`getDb` 失败改为 error 级日志 + readiness degraded；`auth/me` 改用 `getRequestUser`，重签 token 带上原 `jti`。
4. 批量处理中等项：SSE 响应头 + `timeoutMs` + 三条流的限流；Hydration 改批量查询；删除类操作补 `$transaction`。
