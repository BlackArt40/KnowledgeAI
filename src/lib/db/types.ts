// ---------------------------------------------------------------------------
// Prisma type stubs - allows the codebase to compile without @prisma/client.
// When @prisma/client is installed, these are superseded by real types.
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
  /** 2026-12-16: 展示字段（历史行可能是 Tailwind 类片段，水合时归一化）。 */
  color?: string | null;
  initial?: string | null;
  ownerId: string;
  teamId: string | null;
  /** D1: owning tenant (column default "ws_default" for pre-migration rows). */
  workspaceId?: string | null;
  /** P4-1: OCC version bumped on every settings update. */
  version?: number;
  settings: unknown;
  createdAt: Date;
  updatedAt: Date;
}

/** 2026-12-16: KB / 文档公开分享链接（此前只挂在进程内 Map，重启即失效）。 */
export interface PrismaKbShare {
  token: string;
  kbId: string;
  createdBy: string;
  createdAt: Date;
  expiresAt: Date | null;
  passwordHash: string | null;
  maxViews: number | null;
  views: number;
}

export interface PrismaDocShareRow {
  token: string;
  docId: string;
  createdBy: string;
  createdAt: Date;
  expiresAt: Date | null;
  passwordHash: string | null;
  maxViews: number | null;
  views: number;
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
  uploadedAt: Date;
  updatedAt: Date;
}

export interface PrismaConversation {
  id: string;
  kbId: string;
  userId: string;
  title: string;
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
}

export interface PrismaAgentTask {
  id: string;
  userId: string;
  topic: string;
  kbId: string | null;
  outputFormat: string;
  status: string;
  report: string | null;
  outline: unknown;
  citations: unknown;
  steps: unknown;
  durationMs: number | null;
  shareConfig: unknown;
  versions: unknown;
  comments: unknown;
  createdAt: Date;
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
  createdAt: Date;
  updatedAt: Date;
}

// Prisma client shape (subset of methods we use)
export interface PrismaClient {
  user: {
    findUnique(opts: { where: { id?: string; email?: string } }): Promise<PrismaUser | null>;
    upsert(opts: { where: { id?: string; email?: string }; update: unknown; create: unknown }): Promise<unknown>;
    findMany(opts?: { orderBy?: unknown }): Promise<PrismaUser[]>;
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
  kbShare: {
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaKbShare[]>;
    upsert(opts: { where: { token: string }; update: unknown; create: unknown }): Promise<unknown>;
    delete(opts: { where: { token: string } }): Promise<PrismaKbShare>;
    deleteMany(opts?: { where?: unknown }): Promise<{ count: number }>;
  };
  docShare: {
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaDocShareRow[]>;
    upsert(opts: { where: { token: string }; update: unknown; create: unknown }): Promise<unknown>;
    delete(opts: { where: { token: string } }): Promise<PrismaDocShareRow>;
    deleteMany(opts?: { where?: unknown }): Promise<{ count: number }>;
  };
  conversation: {
    findUnique(opts: { where: { id: string } }): Promise<PrismaConversation | null>;
    findMany(opts?: { where?: unknown; orderBy?: unknown; take?: number }): Promise<PrismaConversation[]>;
    create(opts: { data: unknown }): Promise<PrismaConversation>;
    delete(opts: { where: { id: string } }): Promise<PrismaConversation>;
  };
  message: {
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaMessage[]>;
    create(opts: { data: unknown }): Promise<PrismaMessage>;
    delete(opts: { where: { conversationId: string } }): Promise<unknown>;
  };
  agentTask: {
    findUnique(opts: { where: { id: string } }): Promise<PrismaAgentTask | null>;
    upsert(opts: { where: { id: string }; update: unknown; create: unknown }): Promise<unknown>;
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaAgentTask[]>;
    create(opts: { data: unknown }): Promise<PrismaAgentTask>;
    update(opts: { where: { id: string }; data: unknown }): Promise<PrismaAgentTask>;
    delete(opts: { where: { id: string } }): Promise<PrismaAgentTask>;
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
    create(opts: { data: unknown }): Promise<PrismaSubscription>;
    update(opts: { where: { userId: string }; data: unknown }): Promise<PrismaSubscription>;
  };
  invoice: {
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaInvoice[]>;
    create(opts: { data: unknown }): Promise<PrismaInvoice>;
  };
  order: {
    findUnique(opts: { where: { id: string } }): Promise<PrismaOrder | null>;
    findMany(opts?: { where?: unknown; orderBy?: unknown }): Promise<PrismaOrder[]>;
    upsert(opts: { where: { id: string }; update: unknown; create: unknown }): Promise<unknown>;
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
    findMany(opts?: { orderBy?: unknown }): Promise<PrismaWorkspace[]>;
    create(opts: { data: unknown }): Promise<PrismaWorkspace>;
    update(opts: { where: { id: string }; data: unknown }): Promise<PrismaWorkspace>;
  };
  $queryRawUnsafe<T = unknown>(sql: string, ...params: unknown[]): Promise<T[]>;
  $executeRawUnsafe(sql: string, ...params: unknown[]): Promise<number>;
}

// ── Additional model interfaces ──────────────────────────────────────────

export interface PrismaOrder {
  id: string;
  userId: string;
  plan: string;
  amount: number;
  method: string;
  status: string;
  createdAt: Date;
}
