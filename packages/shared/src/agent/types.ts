export type AgentRole = "planner" | "searcher" | "analyzer" | "writer";
export type StepStatus = "pending" | "running" | "done" | "skipped";
export type TaskStatus = "queued" | "running" | "done" | "failed";
export type OutputFormat = "report" | "ppt" | "mindmap";

/** DAG node status for workflow visualization. */
export type NodeRunStatus = "pending" | "running" | "done" | "skipped";

/** A node in the DAG visualization (for criterion #1: workflow visualization). */
export interface DagNode {
  id: string;
  name: string;
  role: AgentRole;
  status: NodeRunStatus;
  /** Whether this node is enabled (user can toggle). */
  enabled: boolean;
  /** Incoming edge count (for layout). */
  indegree: number;
}

/** A directed edge in the DAG. */
export interface DagEdge {
  from: string;
  to: string;
  conditional: boolean;
}

export interface AgentStep {
  role: AgentRole;
  name: string;
  status: StepStatus;
  progress: number; // 0-100
  detail: string;
  result?: string; // intermediate preview (markdown)
  startedAt?: number;
  endedAt?: number;
}

export interface AgentCitation {
  n: number;
  title: string;
  source: string;
  snippet: string;
  score: number;
}

export interface AgentTask {
  id: string;
  topic: string;
  kbId?: string;
  kbName?: string;
  /** The workspace (tenant) this task belongs to. */
  workspaceId: string;
  outputFormat: OutputFormat;
  agents: AgentRole[];
  maxSteps: number;
  status: TaskStatus;
  steps: AgentStep[];
  report?: string;
  citations: AgentCitation[];
  outline: string[];
  createdAt: number;
  updatedAt: number;
  durationMs?: number;
  userId?: string;
  /** Creator display name resolved by API responses (optional for local-only callers). */
  userName?: string;
  /** Workflow template id. */
  template?: string;
  /** DAG nodes for workflow visualization. */
  dagNodes?: DagNode[];
  /** DAG edges. */
  dagEdges?: DagEdge[];
  /** Whether parallel search was used. */
  parallelExecuted?: boolean;
  /** Whether conditional branch was triggered. */
  branchTriggered?: boolean;
  /** Share link config (expiry / password / view limit). */
  shareConfig?: ShareConfig;
  /** Report revision history (newest last). */
  versions?: ReportVersion[];
  /** Collaboration comments (inline annotations). */
  comments?: Comment[];
}

export const AGENT_DEFS: { role: AgentRole; name: string; icon: string }[] = [
  { role: "planner", name: "规划 Agent", icon: "ListChecks" },
  { role: "searcher", name: "检索 Agent", icon: "Search" },
  { role: "analyzer", name: "分析 Agent", icon: "Brain" },
  { role: "writer", name: "写作 Agent", icon: "PenLine" },
];

// ── Report Enhancement types ────────────────────────────────────────

/** Export formats supported by the report exporter. */
export type ExportFormat = "md" | "pdf" | "pptx" | "mindmap";

/** Share link permission config (criterion #2: expiry + password + view limit). */
export interface ShareConfig {
  /** Whether sharing is enabled (link accessible). */
  enabled: boolean;
  /** Unix ms timestamp after which the link is expired (undefined = never). */
  expiresAt?: number;
  /** SHA-256 hash of the access password (undefined = no password).
   *  Server-internal: the API exposes `hasPassword` instead, never the hash. */
  passwordHash?: string;
  /** Read-only projection returned by the API: whether a password is set. */
  hasPassword?: boolean;
  /** Max allowed views (undefined = unlimited). */
  maxViews?: number;
  /** Current view count. */
  views: number;
}

/** A saved report revision (criterion #3: revision history + diff). */
export interface ReportVersion {
  id: string;
  /** Human-readable label, e.g. "v1 · 初始" or "编辑于 ...". */
  label: string;
  /** Full report markdown at this revision. */
  content: string;
  /** Unix ms timestamp. */
  createdAt: number;
  /** Author display name. */
  author?: string;
}

/** A collaboration comment (criterion: inline annotation + discussion). */
export interface Comment {
  id: string;
  userId?: string;
  userName: string;
  text: string;
  /** Anchor: citation number [n] the comment attaches to (undefined = general). */
  citeN?: number;
  /** Parent comment id for threaded replies. */
  parentId?: string;
  createdAt: number;
}

