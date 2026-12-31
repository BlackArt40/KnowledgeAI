// Demo-only default tenant seed (never loaded implicitly by an empty store).
//
// `createEmptyWorkspaceStore()` is now genuinely empty; `src/lib/workspace/store.ts`
// inserts this row only when `isDbEnabled()` is false (demo mode). DB mode relies
// on persisted Workspace rows (and explicit registration `ensurePersonalWorkspace`).
import type { Workspace } from "@/lib/workspace/store";

export function createDefaultWorkspace(): Workspace {
  return {
    id: "ws_default",
    name: "KnowledgeAI 团队",
    plan: "pro",
    ownerId: "usr_owner",
    memberIds: ["usr_owner", "usr_admin", "usr_editor", "usr_viewer"],
    createdAt: Date.now() - 90 * 86_400_000,
    brandColor: "indigo",
  };
}
