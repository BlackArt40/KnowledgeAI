// Default tenant bootstrap (loaded in BOTH demo and DB modes).
//
// `ws_default` is the fallback tenant required before DB hydration completes;
// hydrateWorkspace merges persisted Workspace rows over this baseline.
import type { Workspace } from "@/lib/workspace/store";

export function createDefaultWorkspace(): Workspace {
  return {
    id: "ws_default",
    name: "KnowledgeAI 团队",
    plan: "pro",
    ownerId: "usr_owner",
    members: [
      "owner@knowledgeai.dev",
      "admin@knowledgeai.dev",
      "editor@knowledgeai.dev",
      "viewer@knowledgeai.dev",
    ],
    createdAt: Date.now() - 90 * 86_400_000,
    brandColor: "indigo",
  };
}
