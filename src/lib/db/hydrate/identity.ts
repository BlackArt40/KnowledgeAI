// ---------------------------------------------------------------------------
// Hydration - loads data from PostgreSQL into in-memory stores on startup.
//
// This enables a "write-through cache" pattern:
//   - On boot: hydrate memory stores from DB (data survives restarts)
//   - On write: persist mutations to DB (see persist.ts)
//   - On read: always use fast in-memory stores (no async needed)
//
// When DB is not configured, hydration is a no-op (stores use seed data).
// ---------------------------------------------------------------------------

import { getDb } from "../prisma";
import { decryptFromString } from "@/lib/crypto";



import type { SecurityState } from "@/lib/security/types";
import type { User, UserSecurity, KnowledgeBase, KbDocument, AgentTask } from "@prisma/client";
import { getGlobalSlot } from "../global-slot";
import { fetchAllByKeyset } from "./paginate";

interface UserStoreSlot {
  users: Map<string, unknown>;
  emailIndex: Map<string, string>;
  seeded: boolean;
}

interface KbStoreSlot {
  kbs: Map<string, unknown>;
  docs: Map<string, unknown>;
  seeded: boolean;
}

interface AgentStoreSlot {
  tasks: Map<string, unknown>;
}




// Coalesce concurrent first-request calls (the proxy fires
// ensureHydrated() fire-and-forget on every request) into a single in-flight
// hydration promise - the old code ran hydrateFromDb() N times in parallel,
// duplicating rows in the in-memory stores. Reset on settle so a failed
// hydration retries on the next request.

/** Whether hydration has been completed. */
export async function hydrateSecurityStates(): Promise<number> {
  const db = await getDb();
  if (!db) return 0;
  // 拆环：db 层不静态依赖领域 store（否则 store → db/persist 的回边成环）。
  // 水合只在 boot 期跑一次，动态 import 与 hydrateFromDb 里 kb/rag 同模式。
  const { hydrateSecurityState } = await import("@/lib/security/store");
  return fetchAllByKeyset(
    (args) => db.userSecurity.findMany(args as Parameters<typeof db.userSecurity.findMany>[0]),
    {
      keyField: "userId",
      onBatch: (rows) => {
        for (const row of rows) hydrateSecurityRow(row, hydrateSecurityState);
      },
    }
  );
}

/** Decrypt a stored secret. A rotated AUTH_SECRET must not silently disable
 *  2FA - we return null instead of throwing, and `enabled` stays true. */

function hydrateSecurityRow(
  row: Omit<UserSecurity, "sessions" | "loginHistory"> & { sessions: unknown; loginHistory: unknown },
  hydrateSecurityState: (userId: string, state: SecurityState, version?: number) => void
): void {
  const tf = (row.twoFactor ?? {}) as Record<string, unknown>;
  const backupCodes = Array.isArray(tf.backupCodes)
    ? tf.backupCodes.filter((c): c is string => typeof c === "string")
    : [];
  const pendingBackupCodes = Array.isArray(tf.pendingBackupCodes)
    ? tf.pendingBackupCodes.filter((c): c is string => typeof c === "string")
    : [];
  const privacy = (row.privacy ?? {}) as Record<string, unknown>;
  const method = tf.method === "app" || tf.method === "sms" ? tf.method : null;
  hydrateSecurityState(row.userId, {
    twoFactor: {
      enabled: tf.enabled === true,
      method,
      secret: decryptOrNull(tf.secret),
      backupCodes,
      backupCodesRemaining: backupCodes.length,
      enrolledAt: typeof tf.enrolledAt === "number" ? tf.enrolledAt : null,
      pendingSecret: decryptOrNull(tf.pendingSecret),
      pendingBackupCodes,
      lastUsedStep: typeof tf.lastUsedStep === "number" ? tf.lastUsedStep : null,
    },
    sessions: Array.isArray(row.sessions) ? (row.sessions as SecurityState["sessions"]) : [],
    loginHistory: Array.isArray(row.loginHistory)
      ? (row.loginHistory as SecurityState["loginHistory"])
      : [],
    privacy: {
      analytics: privacy.analytics !== false,
      crashReports: privacy.crashReports !== false,
      trainingOptIn: privacy.trainingOptIn === true,
      dataRetentionDays: typeof privacy.dataRetentionDays === "number" ? privacy.dataRetentionDays : 90,
    },
  }, row.version ?? 1);
}


function decryptOrNull(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  try {
    return decryptFromString(value);
  } catch {
    return null;
  }
}


export function hydrateUser(u: User): void {
  const store = getGlobalSlot<UserStoreSlot>("__KAI_USER_STORE__");
  if (!store) return;
  const user = {
    id: u.id,
    email: u.email,
    name: u.name,
    passwordHash: u.passwordHash || "",
    role: u.role.toLowerCase(),
    // Users.plan 列已删除（套餐只在 Workspace 上），不再水合该字段。
    status: u.status.toLowerCase(),
    createdAt: u.createdAt.getTime(),
    lastLoginAt: u.lastLoginAt?.getTime() ?? null,
    // UI language preference.
    locale: u.locale ?? "zh-CN",
    // OAuth provider links (provider -> providerAccountId).
    oauthLinks: u.oauthLinks ?? undefined,
    // Password reset state (hash + expiry). Absent on legacy rows.
    passwordResetTokenHash: u.passwordResetTokenHash ?? undefined,
    passwordResetExpires: u.passwordResetExpires ? u.passwordResetExpires.getTime() : undefined,
    // Email verification state. Absent on legacy rows.
    emailVerifiedAt: u.emailVerifiedAt ? u.emailVerifiedAt.getTime() : undefined,
    verificationTokenHash: u.verificationTokenHash ?? undefined,
    verificationExpires: u.verificationExpires ? u.verificationExpires.getTime() : undefined,
    version: u.version ?? 1,
  };
  store.users.set(u.id, user);
  store.emailIndex.set(u.email.toLowerCase(), u.id);
}


export function hydrateKb(kb: KnowledgeBase): void {
  const store = getGlobalSlot<KbStoreSlot>("__KAI_KB_STORE__");
  if (!store) return;
  const settings = (kb.settings as Record<string, number>) ?? {};
  store.kbs.set(kb.id, {
    id: kb.id,
    name: kb.name,
    desc: kb.description ?? "",
    // 历史列：旧行是 Tailwind 类片段（如 "from-primary/15"），读取侧不解析也不用，
    // 统一留空由前端 kb-color.ts 回退哈希调色板。
    color: "",
    initial: kb.name.charAt(0) || "K",
    ownerId: kb.ownerId,
    // (engineering-assurance 2026-09-30): read the real column. This used to
    // hard-code "ws_default" because the field was memory-only, which silently
    // merged every other tenant's KB into the default workspace on restart.
    // Rows written before the column existed default to "ws_default" in SQL,
    // so the fallback only covers a genuinely absent value.
    workspaceId: kb.workspaceId || "ws_default",
    createdAt: kb.createdAt.getTime(),
    updatedAt: kb.updatedAt.getTime(),
    settings: {
      chunkSize: settings.chunkSize ?? 500,
      chunkOverlap: settings.chunkOverlap ?? 50,
      embeddingModel: settings.embeddingModel ?? "text-embedding-3-small",
      topK: settings.topK ?? 5,
      graphRag: (kb.settings as Record<string, unknown> | null)?.graphRag === true,
    },
  });
}


export function hydrateDoc(d: KbDocument): void {
  const store = getGlobalSlot<KbStoreSlot>("__KAI_KB_STORE__");
  if (!store) return;
  store.docs.set(d.id, {
    id: d.id,
    kbId: d.kbId,
    name: d.name,
    type: d.type,
    size: d.size,
    status: d.status,
    progress: d.progress,
    chunks: d.chunks,
    url: d.url ?? undefined,
    content: d.content ?? undefined,
    // Only the three known levels are legal; anything else inherits.
    access:
      d.access === "view" || d.access === "edit" || d.access === "private"
        ? d.access
        : undefined,
    // Optimistic-concurrency counter + last editor (older rows default to 1).
    version: d.version ?? 1,
    editedBy: d.editedBy ?? undefined,
    updatedAt: d.updatedAt?.getTime(),
    // 向量缺失标记。只认显式 true - 旧行的 SQL 默认值就是 false，
    // 内存侧用 undefined 表示「不缺」，免得给每个文档对象都挂一个 false。
    vectorMissing: d.vectorMissing === true ? true : undefined,
    uploadedAt: d.uploadedAt.getTime(),
  });
}


export function hydrateTask(t: AgentTask): void {
  const store = getGlobalSlot<AgentStoreSlot>("__KAI_AGENT_STORE__");
  if (!store) return;
  store.tasks.set(t.id, {
    id: t.id,
    topic: t.topic,
    kbId: t.kbId ?? undefined,
    kbName: t.kbName ?? undefined,
    // Persisted column since the agent_task_extended migration - the
    // default keeps rows written before the migration in the right tenant.
    workspaceId: t.workspaceId ?? "ws_default",
    outputFormat: t.outputFormat,
    // Workflow config persisted so the separate worker process can run
    // tasks created by the web process (cross-process consistency).
    agents: t.agents ?? ["planner", "searcher", "analyzer", "writer"],
    maxSteps: t.maxSteps ?? 5,
    template: t.template ?? undefined,
    status: t.status,
    report: t.report ?? undefined,
    outline: t.outline ?? [],
    citations: t.citations ?? [],
    steps: t.steps ?? [],
    durationMs: t.durationMs ?? undefined,
    shareConfig: t.shareConfig ?? undefined,
    versions: t.versions ?? undefined,
    comments: t.comments ?? undefined,
    createdAt: t.createdAt.getTime(),
    updatedAt: (t.updatedAt ?? t.createdAt).getTime(),
    userId: t.userId,
  });
}

/** Ensure hydration has run. Call from API route middleware.
 *  Concurrent callers share one in-flight hydration; a failed run
 *  Clears the memo so the next request retries. */
