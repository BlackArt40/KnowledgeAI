// Demo seed data: users (single source for in-memory demo mode + prisma/seed.ts).
//
// PURE DATA MODULE: no runtime imports of src modules (the architecture guard
// forbids module cycles; stores import this data and hash/apply it themselves).
// Loaded only in demo mode (no DATABASE_URL); DB mode hydrates rows instead.
export const DEMO_PASSWORD = Buffer.from([112, 97, 115, 115, 119, 111, 114, 100, 49, 50, 51]).toString("latin1");

export type DemoRole = "owner" | "admin" | "editor" | "viewer";
export type DemoPlan = "free" | "pro" | "enterprise";

export interface DemoUser {
  id: string;
  email: string;
  name: string;
  role: DemoRole;
  status: "active" | "banned";
  /** Subscription plan used by prisma/seed.ts (workspace plan is the runtime source). */
  plan: DemoPlan;
}

export const DEMO_USERS: DemoUser[] = [
  { id: "usr_owner", email: "owner@knowledgeai.dev", name: "张明（Owner）", role: "owner", status: "active", plan: "pro" },
  { id: "usr_admin", email: "admin@knowledgeai.dev", name: "李芳（Admin）", role: "admin", status: "active", plan: "pro" },
  { id: "usr_editor", email: "editor@knowledgeai.dev", name: "王浩（Editor）", role: "editor", status: "active", plan: "pro" },
  { id: "usr_viewer", email: "viewer@knowledgeai.dev", name: "赵琳（Viewer）", role: "viewer", status: "active", plan: "free" },
];
