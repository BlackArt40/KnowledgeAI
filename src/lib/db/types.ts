// ---------------------------------------------------------------------------
// Prisma type stubs - allows the codebase to compile without @prisma/client.
// When @prisma/client is installed, these are superseded by real types.
//
// Row interfaces mirror prisma/schema.prisma columns used by the write-through
// layer (persist/* + hydrate/*). Fields are optional where older rows may lack
// the column; JSON columns are typed by the shape the persist layer writes, so
// hydration reads them without `as unknown as` escape hatches.
// ---------------------------------------------------------------------------

export interface PrismaUser {
  id: string;
  email: string;
  name: string;
  passwordHash: string | null;
  role: string;
  status: string;
  twoFactorEnabled: boolean;
  lastLoginAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  /** P5-4: preferred UI language ("zh-CN" | "en"). */
  locale?: string | null;
  /** P3-2: social login links, JSON map provider -> providerAccountId. */
  oauthLinks?: Record<string, string> | null;
  /** P8: password reset state (SHA-256 hash + expiry). */
  passwordResetTokenHash?: string | null;
  passwordResetExpires?: Date | null;
  /** P8: email verification state. */
  emailVerifiedAt?: Date | null;
  verificationTokenHash?: string | null;
  verificationExpires?: Date | null;
}

/** P0: one row per user - 2FA / sessions / login history / privacy state. */
export interface PrismaUserSecurity {
  userId: string;
  twoFactor: unknown;
  sessions: unknown;
  loginHistory: unknown;
  privacy: unknown;
  updatedAt: Date;
}

export interface PrismaKb {
  id: string;
  name: string;
  description: string | null;
  ownerId: string;
  teamId: string | null;
  workspaceId?: string | null;
  settings: unknown;
  createdAt: Date;
  updatedAt: Date;
}

export interface PrismaDoc {
  id: string;
  kbId: string;
  name: string;
  size: number;
  type: string;
  status: string;
  progress: number;
  content: string | null;
  url: string | null;
  chunks: number;
  /** P4-2: document-level access override; null = inherit the KB. */
  access: string | null;
  /** 2026-11-28: 向量缺失标记（旧行由 SQL 默认值 false 覆盖）。 */
  vectorMissing?: boolean;
  /** P3: optimistic-concurrency counter + last editor. */
  version?: number;
  editedBy?: string | null;
  uploadedAt: Date;
  updatedAt: Date;
}

export interface PrismaConversation {
  id: string;
  kbId: string;
  userId: string;
  title: string;
  /** P5-3: persisted P4-1/P4-3 fields + archive/tags. */
  shared?: boolean | null;
  workspaceId?: string | null;
  archived?: boolean | null;
  tags?: string[] | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PrismaMessage {
  id: string;
  conversationId: string;
  role: string;
  content: string;
  citations: unknown;
  createdAt: Date;
  /** P5-3: like/dislike feedback. */
  feedback?: string | null;
  feedbackNote?: string | null;
  feedbackAt?: Date | null;
}

export interface PrismaAgentTask {
  id: string;
  userId: string;
  topic: string;
  kbId: string | null;
  kbName?: string | null;
  outputFormat: string;
  status: string;
  report: string | null;
  outline: string[] | null;
  citations: unknown[] | null;
  steps: unknown[] | null;
  durationMs: number | null;
  shareConfig: Record<string, unknown> | null;
  versions: unknown[] | null;
  comments: unknown[] | null;
  /** P2-1/P4-3: workflow config + tenant (worker cross-process hydration). */
  agents?: string[] | null;
  maxSteps?: number | null;
  template?: string | null;
  workspaceId?: string | null;
  createdAt: Date;
  updatedAt?: Date | null;
}

export interface PrismaApiKey {
  id: string;
  userId: string;
  name: string;
  keyHash: string;
  prefix: string;
  scopes: string[];
  status: string;
  calls: number;
  lastUsed: Date | null;
  expiresAt: Date | null;
  createdAt: Date;
}

export interface PrismaSubscription {
  id: string;
  userId: string;
  plan: string;
  status: string;
  periodStart: Date;
  periodEnd: Date;
  cancelAtPeriodEnd: boolean;
  paymentMethod: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PrismaInvoice {
  id: string;
  userId: string;
  amount: number;
  plan: string;
  status: string;
  method: string;
  date: Date;
}

export interface PrismaOrder {
  id: string;
  userId: string;
  plan: string;
  amount: number;
  method: string;
  status: string;
  createdAt: Date;
}

export interface PrismaLoginEvent {
  id: string;
  userId: string;
  device: string;
  ip: string;
  location: string | null;
  success: boolean;
  createdAt: Date;
}

// P5-5: workspace row (tenant + brand color persistence).
export interface PrismaWorkspace {
  id: string;
  name: string;
  plan: string;
  ownerId: string;
  brandColor: string;
  /** D2: member emails persisted so membership survives restarts. */
  members?: string[] | null;
  createdAt: Date;
  updatedAt: Date;
}

// ── Team / audit ──────────────────────────────────────────────────────────

export interface PrismaTeam {
  id: string;
  name: string;
  logoInitial?: string;
  plan?: string;
  kbAccess?: Record<string, string> | null;
  kbMemberRoles?: Record<string, Record<string, string>> | null;
  createdAt: Date;
  updatedAt?: Date;
}

export interface PrismaTeamMember {
  id: string;
  teamId: string;
  userId: string;
  role: string;
  joinedAt: Date;
}

export interface PrismaAuditLog {
  id: string;
  teamId: string;
  actorId?: string | null;
  actor?: string | null;
  target?: string | null;
  action: string;
  detail: string;
  createdAt: Date;
}

export interface PrismaTeamInviteReservation {
  id: string;
  workspaceId: string;
  email: string;
  role: string;
  expiresAt: Date;
  createdAt?: Date;
}

/** P3-4: append-only, hash-chained security audit row. */
export interface PrismaSecurityAudit {
  id: string;
  actorId: string | null;
  actor: string;
  action: string;
  target: string;
  detail: string;
  ip: string | null;
  prevHash: string;
  hash: string;
  createdAt: Date;
}

// ── Notifications / model configs / admin config ──────────────────────────

export interface PrismaNotification {
  id: string;
  userId: string;
  type: string;
  title: string;
  body: string;
  read: boolean;
  link: string | null;
  createdAt: Date;
}

export interface PrismaNotificationPrefs {
  userId: string;
  emailDigest: boolean;
  kbReady: boolean;
  agentDone: boolean;
  securityAlert: boolean;
  teamActivity?: boolean;
}

export interface PrismaModelConfig {
  id: string;
  userId: string;
  name: string;
  provider: string;
  providerName: string;
  apiKey: string;
  baseUrl: string;
  chatModel: string;
  embeddingModel: string;
  enabled: boolean;
  isDefault: boolean;
  lastTestedAt: Date | null;
  lastTestOk: boolean | null;
  createdAt: Date;
}

export interface PrismaSystemConfig {
  id: number;
  defaultModel: string;
  embeddingModel: string;
  rateLimitPerMin: number;
  maxUploadMb: number;
  maintenanceMode: boolean;
  allowSignup: boolean;
  required2FARoles: string[];
  updatedAt?: Date;
}

// ── Usage metering ────────────────────────────────────────────────────────

export interface PrismaUsageDaily {
  workspaceId: string;
  day: Date;
  qaCount: bigint | number;
  agentCount: bigint | number;
}

export interface PrismaUserUsageDaily {
  userId: string;
  day: Date;
  qaCount: bigint | number;
  apiCount: bigint | number;
  agentCount: bigint | number;
}

// ── Integrations (webhooks / bots / knowledge graph) ──────────────────────

export interface PrismaWebhookSubscription {
  id: string;
  userId: string;
  workspaceId: string;
  name: string;
  url: string;
  secret: string;
  events: string[];
  active: boolean;
  lastDeliveryAt: Date | null;
  failures: number;
  lastError: string | null;
  createdAt: Date;
}

export interface PrismaBotIntegration {
  id: string;
  userId: string;
  workspaceId: string;
  name: string;
  platform: string;
  kbId: string;
  kbName: string;
  tokenHash: string;
  active: boolean;
  calls: number;
  createdAt: Date;
}

export interface PrismaKnowledgeEntity {
  id: string;
  kbId: string;
  label: string;
  type: string;
  mentions: number;
  docIds: string[];
  createdAt: Date;
}

export interface PrismaKnowledgeRelation {
  id: string;
  kbId: string;
  source: string;
  target: string;
  type: string;
  weight: number;
  docIds: string[];
  createdAt: Date;
}

// Prisma client shape (subset of methods we use)
export interface PrismaClient {
  user: {
    findUnique(opts: { where: { id?: string; email?: string } }): Promise<PrismaUser | null>;
    upsert(opts: { where: { id?: string; email?: string }; update: unknown; create: unknown }): Promise<unknown>;
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaUser[]>;
    create(opts: { data: unknown }): Promise<PrismaUser>;
    update(opts: { where: { id: string }; data: unknown }): Promise<PrismaUser>;
    delete(opts: { where: { id: string } }): Promise<PrismaUser>;
    count(opts?: unknown): Promise<number>;
  };
  knowledgeBase: {
    findUnique(opts: { where: { id: string } }): Promise<PrismaKb | null>;
    upsert(opts: { where: { id: string }; update: unknown; create: unknown }): Promise<unknown>;
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaKb[]>;
    create(opts: { data: unknown }): Promise<PrismaKb>;
    update(opts: { where: { id: string }; data: unknown }): Promise<PrismaKb>;
    delete(opts: { where: { id: string } }): Promise<PrismaKb>;
  };
  kbDocument: {
    findUnique(opts: { where: { id: string } }): Promise<PrismaDoc | null>;
    upsert(opts: { where: { id: string }; update: unknown; create: unknown }): Promise<unknown>;
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaDoc[]>;
    create(opts: { data: unknown }): Promise<PrismaDoc>;
    update(opts: { where: { id: string }; data: unknown }): Promise<PrismaDoc>;
    delete(opts: { where: { id: string } }): Promise<PrismaDoc>;
  };
  conversation: {
    findUnique(opts: { where: { id: string } }): Promise<PrismaConversation | null>;
    findMany(opts?: { where?: unknown; orderBy?: unknown; take?: number }): Promise<PrismaConversation[]>;
    create(opts: { data: unknown }): Promise<PrismaConversation>;
    upsert(opts: { where: { id: string }; update: unknown; create: unknown }): Promise<PrismaConversation>;
    delete(opts: { where: { id: string } }): Promise<PrismaConversation>;
    deleteMany(opts: { where?: unknown }): Promise<unknown>;
  };
  message: {
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaMessage[]>;
    create(opts: { data: unknown }): Promise<PrismaMessage>;
    upsert(opts: { where: { id: string }; update: unknown; create: unknown }): Promise<PrismaMessage>;
    delete(opts: { where: { id?: string; conversationId?: string } }): Promise<unknown>;
  };
  agentTask: {
    findUnique(opts: { where: { id: string } }): Promise<PrismaAgentTask | null>;
    upsert(opts: { where: { id: string }; update: unknown; create: unknown }): Promise<unknown>;
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaAgentTask[]>;
    create(opts: { data: unknown }): Promise<PrismaAgentTask>;
    update(opts: { where: { id: string }; data: unknown }): Promise<PrismaAgentTask>;
    delete(opts: { where: { id: string } }): Promise<PrismaAgentTask>;
    deleteMany(opts: { where?: unknown }): Promise<unknown>;
  };
  apiKey: {
    findUnique(opts: { where: { id?: string; keyHash?: string } }): Promise<PrismaApiKey | null>;
    upsert(opts: { where: { id?: string; keyHash?: string }; update: unknown; create: unknown }): Promise<unknown>;
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaApiKey[]>;
    create(opts: { data: unknown }): Promise<PrismaApiKey>;
    update(opts: { where: { id: string }; data: unknown }): Promise<PrismaApiKey>;
    delete(opts: { where: { id: string } }): Promise<PrismaApiKey>;
  };
  subscription: {
    findUnique(opts: { where: { userId: string } }): Promise<PrismaSubscription | null>;
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaSubscription[]>;
    create(opts: { data: unknown }): Promise<PrismaSubscription>;
    upsert(opts: { where: { userId: string }; update: unknown; create: unknown }): Promise<unknown>;
    update(opts: { where: { userId: string }; data: unknown }): Promise<PrismaSubscription>;
    deleteMany(opts: { where?: unknown }): Promise<unknown>;
  };
  invoice: {
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaInvoice[]>;
    create(opts: { data: unknown }): Promise<PrismaInvoice>;
    deleteMany(opts: { where?: unknown }): Promise<unknown>;
  };
  order: {
    findUnique(opts: { where: { id: string } }): Promise<PrismaOrder | null>;
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaOrder[]>;
    upsert(opts: { where: { id: string }; update: unknown; create: unknown }): Promise<unknown>;
    deleteMany(opts: { where?: unknown }): Promise<unknown>;
  };
  loginEvent: {
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaLoginEvent[]>;
    create(opts: { data: unknown }): Promise<PrismaLoginEvent>;
  };
  userSecurity: {
    findMany(opts?: { where?: unknown }): Promise<PrismaUserSecurity[]>;
    upsert(opts: { where: { userId: string }; update: unknown; create: unknown }): Promise<unknown>;
    deleteMany(opts: { where: { userId: string } }): Promise<unknown>;
  };
  workspace: {
    findUnique(opts: { where: { id: string } }): Promise<PrismaWorkspace | null>;
    upsert(opts: { where: { id: string }; update: unknown; create: unknown }): Promise<unknown>;
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaWorkspace[]>;
    create(opts: { data: unknown }): Promise<PrismaWorkspace>;
    update(opts: { where: { id: string }; data: unknown }): Promise<PrismaWorkspace>;
  };
  team: {
    findUnique(opts: { where: { id: string } }): Promise<PrismaTeam | null>;
    upsert(opts: { where: { id: string }; update: unknown; create: unknown }): Promise<unknown>;
  };
  teamMember: {
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaTeamMember[]>;
    upsert(opts: { where: unknown; update: unknown; create: unknown }): Promise<unknown>;
    delete(opts: { where: { id: string } }): Promise<unknown>;
  };
  auditLog: {
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaAuditLog[]>;
    create(opts: { data: unknown }): Promise<PrismaAuditLog>;
  };
  teamInviteReservation: {
    findMany(opts?: { where?: unknown }): Promise<PrismaTeamInviteReservation[]>;
    upsert(opts: { where: unknown; update: unknown; create: unknown }): Promise<unknown>;
    deleteMany(opts: { where?: unknown }): Promise<unknown>;
  };
  securityAudit: {
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaSecurityAudit[]>;
    create(opts: { data: unknown }): Promise<PrismaSecurityAudit>;
  };
  notification: {
    findMany(opts?: { where?: unknown; orderBy?: unknown; take?: number }): Promise<PrismaNotification[]>;
    upsert(opts: { where: { id: string }; update: unknown; create: unknown }): Promise<unknown>;
    deleteMany(opts: { where?: unknown }): Promise<unknown>;
  };
  notificationPrefs: {
    findMany(opts?: { where?: unknown }): Promise<PrismaNotificationPrefs[]>;
    upsert(opts: { where: { userId: string }; update: unknown; create: unknown }): Promise<unknown>;
    deleteMany(opts: { where?: unknown }): Promise<unknown>;
  };
  modelConfig: {
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaModelConfig[]>;
    upsert(opts: { where: { id: string }; update: unknown; create: unknown }): Promise<unknown>;
    delete(opts: { where: { id: string } }): Promise<unknown>;
    deleteMany(opts: { where?: unknown }): Promise<unknown>;
  };
  systemConfig: {
    findUnique(opts: { where: { id: number } }): Promise<PrismaSystemConfig | null>;
    update(opts: { where: { id: number }; data: unknown }): Promise<unknown>;
    create(opts: { data: unknown }): Promise<unknown>;
  };
  usageDaily: {
    findMany(opts?: { where?: unknown }): Promise<PrismaUsageDaily[]>;
    upsert(opts: {
      where: { workspaceId_day: { workspaceId: string; day: Date } };
      update: unknown;
      create: unknown;
    }): Promise<unknown>;
  };
  userUsageDaily: {
    findMany(opts?: { where?: unknown }): Promise<PrismaUserUsageDaily[]>;
    upsert(opts: {
      where: { userId_day: { userId: string; day: Date } };
      update: unknown;
      create: unknown;
    }): Promise<unknown>;
  };
  webhookSubscription: {
    findUnique(opts: { where: { id: string } }): Promise<PrismaWebhookSubscription | null>;
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaWebhookSubscription[]>;
    upsert(opts: { where: { id: string }; update: unknown; create: unknown }): Promise<unknown>;
    delete(opts: { where: { id: string } }): Promise<unknown>;
    deleteMany(opts: { where?: unknown }): Promise<unknown>;
  };
  botIntegration: {
    findMany(opts?: { where?: unknown }): Promise<PrismaBotIntegration[]>;
    upsert(opts: { where: { id: string }; update: unknown; create: unknown }): Promise<unknown>;
    delete(opts: { where: { id: string } }): Promise<unknown>;
    deleteMany(opts: { where?: unknown }): Promise<unknown>;
  };
  knowledgeEntity: {
    findMany(opts?: { where?: unknown }): Promise<PrismaKnowledgeEntity[]>;
    upsert(opts: { where: { id: string }; update: unknown; create: unknown }): Promise<unknown>;
    delete(opts: { where: { id: string } }): Promise<unknown>;
  };
  knowledgeRelation: {
    findMany(opts?: { where?: unknown }): Promise<PrismaKnowledgeRelation[]>;
    upsert(opts: { where: { id: string }; update: unknown; create: unknown }): Promise<unknown>;
    delete(opts: { where: { id: string } }): Promise<unknown>;
  };
  $transaction?: (ops: Promise<unknown>[]) => Promise<unknown>;
  $queryRawUnsafe<T = unknown>(sql: string, ...params: unknown[]): Promise<T[]>;
  $executeRawUnsafe(sql: string, ...params: unknown[]): Promise<number>;
}
