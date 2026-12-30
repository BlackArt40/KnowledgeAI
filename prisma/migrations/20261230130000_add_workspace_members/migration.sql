-- CreateTable
CREATE TABLE "WorkspaceMember" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" "Role" NOT NULL DEFAULT 'VIEWER',
    "joinedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WorkspaceMember_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WorkspaceMember_workspaceId_userId_key" ON "WorkspaceMember"("workspaceId", "userId");

-- CreateIndex
CREATE INDEX "WorkspaceMember_userId_idx" ON "WorkspaceMember"("userId");

-- AddForeignKey
ALTER TABLE "WorkspaceMember" ADD CONSTRAINT "WorkspaceMember_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WorkspaceMember" ADD CONSTRAINT "WorkspaceMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill (idempotent): workspace owner is always an OWNER member.
INSERT INTO "WorkspaceMember" ("id", "workspaceId", "userId", "role", "joinedAt")
SELECT 'wsm_' || md5(w."id" || ':' || u."id"), w."id", u."id", 'OWNER'::"Role", w."createdAt"
FROM "Workspace" w
JOIN "User" u ON u."id" = w."ownerId"
ON CONFLICT ("workspaceId", "userId") DO NOTHING;

-- Backfill (idempotent): expand legacy Workspace.members (userIds or legacy emails)
-- plus ownerId, preserving TeamMember(team_default) / User.role with owner forced OWNER.
INSERT INTO "WorkspaceMember" ("id", "workspaceId", "userId", "role", "joinedAt")
SELECT 'wsm_' || md5(r."workspaceId" || ':' || r."userId"), r."workspaceId", r."userId",
       CASE WHEN r."userId" = r."ownerId" THEN 'OWNER'::"Role"
            ELSE COALESCE(tm."role", u."role") END,
       r."createdAt"
FROM (
  SELECT w."id" AS "workspaceId", w."ownerId", w."createdAt", u."id" AS "userId"
  FROM "Workspace" w
  CROSS JOIN LATERAL unnest(array_append(w."members", w."ownerId")) AS elem
  JOIN "User" u ON (u."id" = elem OR lower(u."email") = lower(elem))
) r
JOIN "User" u ON u."id" = r."userId"
LEFT JOIN "TeamMember" tm ON tm."teamId" = 'team_default' AND tm."userId" = u."id"
ON CONFLICT ("workspaceId", "userId") DO NOTHING;
