---
title: "ADR-0013：用户身份写入 DB-first、乐观并发控制与 RPO 边界"
description: 用户注册、资料/密码、角色/封禁、重置与验证令牌、OAuth 绑定及 UserSecurity（2FA/会话/隐私）改为先 DB 后内存并以 version 做 OCC；明确仅 lastLoginAt 保留 RPO≠0 边界
type: explanation
category: architecture
level: L1
version: 1.0.0
authors:
  - tech-lead
owner: 技术负责人
reviewed_at: 2026-12-31
review_interval: 180
status: published
applies_to: ">=1.5.0"
related:
  - adr-0001-in-memory-store-write-through-db.md
  - adr-0011-single-replica-boundary.md
  - adr-0012-web-worker-consistency.md
  - ../current-state.md
---

# ADR-0013：用户身份写入 DB-first、乐观并发控制与 RPO 边界

## 状态

已接受（accepted）

## 背景

ADR-0001 确立了「内存是读真源，DB 是恢复副本」与多数业务写「先改内存、异步 `persistX()` 写穿」的默认模式。
但用户身份与凭证相关写入与普通业务数据不同：一旦 DB 写失败而接口仍返回成功，重启或重新水合后账号、密码、
角色、封禁状态、令牌或 OAuth 绑定都会回滚，出现「密码改了重启又变回旧密码」「封禁重启后失效」等安全与一致性问题。

修复前存在三个具体缺陷：

1. `persistUser`（`src/lib/db/persist/identity.ts`）内部 `catch` 住 DB 错误只记日志不抛出，调用方 `await` 后仍返回成功；
2. `updateUser` / `setUserRole` / `setUserStatus` / 密码重置 / 邮箱验证 / OAuth 绑定先原地改内存对象，再 `await persistUser`，DB 失败时内存已被污染；
3. 写路径不带版本条件，并发写后写覆盖先写（last-write-wins）；并发消费同一重置/验证令牌在内存先改后写模式下可能重放成功。

## 决策

### 1. 用户身份关键写入一律 DB-first

`persistUser(user, mode)` 不再捕获吞掉 DB 异常；`DATABASE_URL` 已配置但 Prisma 客户端不可用（`null`）同样视为失败抛错。
`mode` 显式区分两种语义：

- `{ create: true }`：走 `db.user.create({ data: { ..., version: 1 } })`；邮箱唯一约束冲突（Prisma `P2002`）映射为业务错误
  `{ error: "该邮箱已被注册" }`，不写内存 `emailIndex`。
- `{ expectedVersion }`：走 DB OCC 条件更新 `db.user.updateMany({ where: { id, version: expectedVersion }, data: { ..., version: expectedVersion + 1 } })`。
  `count !== 1` 时抛 `UserVersionConflictError(userId)`，调用方据此判定并发冲突。

业务层统一经 `updateUserPersisted(user, mutate)` 完成更新：

1. 在进程内按 `userId` 串行化写锁（模块级 `userWriteLocks` Promise 链，完成即清理，不占 `globalThis` 槽位）内重新读取最新已提交用户；
2. 在隔离 `draft` 副本上执行校验与修改（校验失败抛 `UserValidationError`，由调用方映射回原有 `{ error: message }` 业务返回，绝不写 DB 或改内存）；
3. `await persistUser(draft, { expectedVersion })` 成功后，才同步 `Map.set` 替换内存条目并递增 `version`。

覆盖范围：`createUser`、`createOAuthUser`、`updateUser`（资料与改密）、`setUserRole`、`setUserStatus`、
`issuePasswordReset` / `resetPassword`、`issueEmailVerification` / `verifyEmail`、`upsertOauthUser` 邮箱匹配自动绑定、
`linkOauthToUser`、`unlinkOauthProvider`。`deleteUser` 原本就是先 DB 后内存，现在也纳入同一把按用户写锁，避免删除与在途更新交错导致「已删用户复活」。

### 2. 三层并发保护

- **进程内按用户串行锁**（`withUserWriteLock`）：串行化同一进程内对同一用户的更新与删除，杜绝「读-改-写」交错和删除后内存覆盖复活。
- **在途令牌认领集合**（`inFlightResetTokens` / `inFlightVerifyTokens`，模块级 Set，在首个 `await` 前同步认领、`finally` 释放）：
  并发重放同一重置/验证链接时只有一个请求进入哈希与写库，其余立即返回令牌无效；DB 写失败时释放认领，原令牌仍可重试。
- **数据库 `User.version` OCC**：新增 `User.version Int @default(1)` 列（迁移 `20261231090000_add_user_version`），
  `updateMany` 的 `where` 条件带版本号，从数据库层面保证跨连接的条件写入不互相覆盖。

### 3. 接口错误契约

关键身份写入 DB 失败时返回规范 JSON 错误，绝不返回 200/201 假成功，也不把 DB 故障伪装成 400 用户输入错误：

- `POST /api/auth/register` → `503 service_unavailable`（账号本身未建；随后邮箱验证令牌签发失败只记日志、不回收已建账号）；
- `PATCH /api/auth/me`、`PATCH /api/admin/users/[id]` → DB 故障 `503 service_unavailable`，OCC 冲突 `409 conflict`；
- `POST /api/auth/reset-password`、`POST /api/auth/verify-email` → DB 故障 `503 service_unavailable`，令牌未消费可重试；
  若 OCC 冲突说明令牌已被并发消费，则按令牌无效返回原有业务错误（400）；
- `POST /api/auth/forgot-password` 与 `POST /api/auth/verify-email/resend` → 保持反枚举契约，无论邮箱是否存在或签发令牌 DB 是否失败，
  一律返回统一 `{ ok: true }`，且失败时不发送未落盘链接、只记服务端日志；
- OAuth bridge / 解绑：解绑 DB 失败返回 `503`；OAuth bridge 内绑定/建号 DB 失败重定向回登录错误页（`oauth_link_failed` / `login`），不带着未落盘的绑定继续登录；
- API 响应继续经 `sanitize()` 脱敏，剥离 `passwordHash`、令牌哈希与内部 `version` 字段，对外 JSON 结构不变。

### 4. RPO ≠ 0 边界收敛（UserSecurity 已治理）

以下字段仍**明确不保证零数据丢失（RPO ≠ 0）**（`UserSecurity` 已于后续批次移出该边界）：

1. **`lastLoginAt` 登录时间戳（本 ADR 内接受 RPO ≠ 0）**：属于非关键遥测字段。`verifyCredentials` 密码校验通过后调用
   `touchUserLastLogin(userId, lastLoginAt)` 仅更新 `lastLoginAt` 单列，不递增 `version`、不覆盖并发的角色/密码/令牌修改；
   采用有限重试（最多 3 次，退避 20ms / 40ms），连续 3 次失败只记 `log.error`，不阻断已完成密码验证的登录。DB 长故障期间该字段内存与 DB 可能有短暂偏差。
2. **`UserSecurity`（2FA、会话列表、隐私设置等 `persistSecurityState`）——已由后续批次解决，不再是 RPO ≠ 0 边界**：
   新增 `UserSecurity.version Int @default(1)` 列（迁移 `20261231140000_add_user_security_version`）；`persistSecurityState(userId, state, { expectedVersion })`
   不再吞掉 DB 异常，`expectedVersion: 0` 走 `create`（P2002 映射为 `UserVersionConflictError`），`expectedVersion >= 1` 走 `updateMany` OCC 条件更新。
   `security/store.ts` 的 10 个导出写入口与内部登录历史裁剪改为 `async` DB-first，在模块级按用户 Promise 链写锁（不占 `globalThis` 槽位）内深拷贝 draft、先落库成功再提交内存并递增版本；
   TOTP `lastUsedStep` 重放校验与恢复码消费在同一写锁内完成，同一验证码/恢复码并发登录严格只有一个成功；错误码/锁定/已有当前会话等 NO-OP 路径不写库也不递增版本。
   会话撤销的 `revokeJti` 与 2FA 失败计数清零只在 DB 提交后执行。DB 写失败路由返回 `503 service_unavailable`、OCC 冲突返回 `409 conflict`（`UserSecurity.version` 不向 API 响应暴露）。

### 5. 与单副本约束的关系

读路径仍以进程内内存为准（ADR-0001）。OCC 能阻止 DB 行被并发覆盖、串行锁与令牌认领能解决单进程内并发竞态，但跨副本的内存读一致性仍依赖 ADR-0011 的
`replicas: 1` 约束；本 ADR 不宣称解锁多副本。

## 备选方案

- **维持 best-effort 写穿 + 后台补偿对账**：身份/封禁/令牌属于安全敏感状态，补偿窗口内重启或鉴权读到旧值即产生安全后果，且实现补偿队列与幂等状态机成本远高于 DB-first，否决。
- **用 `db.user.update` 捕获 P2025 替代 `updateMany`**：Prisma 无法把版本条件写进 `update` 的唯一键 `where`，仍需先查版本，存在 TOCTOU，否决。
- **在 `User` 内存对象上原地改字段、`persistUser` 失败再回滚**：异步哈希/并发交错时回滚会覆盖后到的成功写入，改为 draft 副本 + 成功后原子替换 Map 条目。

## 后果

- 正面：身份/密码/封禁/令牌/OAuth 绑定写入失败对调用方可见且可安全重试，内存不再出现 DB 未落盘的脏状态；重置与验证令牌在单进程内严格单次消费。
- 代价：所有关键身份写路径都增加一次 RTT（原本已 `await` 但内部吞错）和一次 `version` 字段读写；DB 故障期间这些写接口按 503 快速失败而非降级假成功。
- 运维：`prisma migrate deploy` 需先于新代码就绪（部署脚本 `migrate` 阶段已保证）；滚动/回滚旧镜像到带 `version` 列的库兼容（旧代码不读写该列，默认 1）。

## 相关 ADR

- [ADR-0001](adr-0001-in-memory-store-write-through-db.md)：内存存储 + 写穿数据库（本 ADR 为用户身份域收窄其写穿默认值）
- [ADR-0011](adr-0011-single-replica-boundary.md)：单副本部署边界与多副本前置条件
- [ADR-0012](adr-0012-web-worker-consistency.md)：Web↔Worker 一致性边界与删除持久化顺序
