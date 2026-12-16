-- 2026-12-16（第 2 批·数据正确性）：KB / 文档公开分享链接落库。
--
-- 此前 createKbShare / createDocShare 只把链接挂在 globalThis 的 Map 里，进程
-- 重启后所有公开链接（含密码、过期时间、剩余次数）全部失效。两张表与 Agent
-- 报告 shareConfig 的语义一致：expiresAt（null = 永久）、passwordHash
-- （PBKDF2+salt，null = 无密码）、maxViews（null = 不限）、views 计数。
--
-- 一个 KB / 文档只保留一条有效链接：kbId / docId 唯一索引在 DB 层兜住这条
-- 不变量（应用侧 create 时替换旧 token）。随所属 KB / 文档级联删除。
-- 回滚：DROP TABLE "DocShare"; DROP TABLE "KbShare";

-- CreateTable
CREATE TABLE "KbShare" (
    "token" TEXT NOT NULL,
    "kbId" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3),
    "passwordHash" TEXT,
    "maxViews" INTEGER,
    "views" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "KbShare_pkey" PRIMARY KEY ("token")
);

-- CreateTable
CREATE TABLE "DocShare" (
    "token" TEXT NOT NULL,
    "docId" TEXT NOT NULL,
    "createdBy" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3),
    "passwordHash" TEXT,
    "maxViews" INTEGER,
    "views" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "DocShare_pkey" PRIMARY KEY ("token")
);

-- CreateIndex
CREATE UNIQUE INDEX "KbShare_kbId_key" ON "KbShare"("kbId");

-- CreateIndex
CREATE UNIQUE INDEX "DocShare_docId_key" ON "DocShare"("docId");

-- AddForeignKey
ALTER TABLE "KbShare" ADD CONSTRAINT "KbShare_kbId_fkey" FOREIGN KEY ("kbId") REFERENCES "KnowledgeBase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DocShare" ADD CONSTRAINT "DocShare_docId_fkey" FOREIGN KEY ("docId") REFERENCES "KbDocument"("id") ON DELETE CASCADE ON UPDATE CASCADE;
