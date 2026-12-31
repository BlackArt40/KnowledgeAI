// MinIO / S3 存储链路验收（#161 的 S3 读路径回归）。
//
// 覆盖真实对象存储，而不是 mock：
//   1. saveDocFile → 对象落到 bucket（返回 "s3"）
//   2. readUploadedFile(doc) → 处理阶段经存储抽象回读（这正是曾经静默失效的路径）
//   3. docStorageKey 推导与写入一致（删除/回读不依赖持久化 objectKey）
//   4. deleteDocFile → 对象消失，回读失败
//   5. S3 模式不在本地 .uploads 留副本
//
// 未配置 S3_* 时 SKIP（本地无 MinIO 时不算失败）；CI 的 smoke-infra job 会
// 启动一个 S3 兼容服务（s3rver）并注入这些变量——GitHub runner 无法从
// Docker Hub 拉取 minio/minio，而本脚本只依赖 S3 协议，换后端无需改动。
//
//   S3_ENDPOINT=http://127.0.0.1:9000 S3_BUCKET=kai-smoke \
//   S3_ACCESS_KEY=minioadmin S3_SECRET_KEY=minioadmin \
//   npx tsx scripts/smoke/test-storage-s3.ts

import { existsSync } from "node:fs";
import path from "node:path";

const REQUIRED = ["S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY", "S3_SECRET_KEY"];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function ensureBucket() {
  const { S3Client, CreateBucketCommand } = await import("@aws-sdk/client-s3");
  const endpoint = process.env.S3_ENDPOINT;
  const bucket = process.env.S3_BUCKET;
  const accessKeyId = process.env.S3_ACCESS_KEY;
  const secretAccessKey = process.env.S3_SECRET_KEY;
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error("Missing required S3_* environment variables");
  }
  const client = new S3Client({
    endpoint,
    region: process.env.S3_REGION || "us-east-1",
    credentials: { accessKeyId, secretAccessKey },
    // MinIO / R2 需要 path-style；与 src/lib/storage/s3.ts 的推导保持一致。
    forcePathStyle: !endpoint.includes("amazonaws.com"),
  });
  // MinIO 容器启动需要几秒：连接失败也重试，而不是直接判失败。
  const deadline = Date.now() + 30_000;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      await client.send(new CreateBucketCommand({ Bucket: bucket }));
      return;
    } catch (err) {
      const name = err && typeof err === "object" && "name" in err ? String(err.name) : "";
      if (name === "BucketAlreadyOwnedByYou" || name === "BucketAlreadyExists") return;
      lastErr = err;
      await sleep(1000);
    }
  }
  throw lastErr ?? new Error("MinIO 未在 30s 内就绪");
}

async function main() {
  const missing = REQUIRED.filter((k) => !process.env[k]);
  if (missing.length > 0) {
    console.log(`SKIP: 未配置 ${missing.join(", ")}（本地无 MinIO 时不判失败）`);
    return;
  }

  let pass = 0;
  let fail = 0;
  const check = (label: string, ok: boolean, detail = "") => {
    console.log(`  ${ok ? "✅" : "❌"} ${label}${detail ? ` (${detail})` : ""}`);
    ok ? pass++ : fail++;
  };

  await ensureBucket();

  const storage = await import("../../src/lib/storage");
  const kbStore = await import("../../src/lib/kb/store");
  const kbLifecycle = await import("../../src/lib/kb/lifecycle");

  const kb = kbStore.createKb({ name: "MinIO smoke", desc: "" }, "usr_owner");
  const doc = kbStore.addDocument({
    kbId: kb.id,
    name: "minio 链路.txt",
    size: 0,
    skipEnqueue: true,
  });
  const payload = Buffer.from("minio smoke payload ✓");

  check("isStorageEnabled() 识别 S3 配置", storage.isStorageEnabled());
  const backend = await storage.saveDocFile(kb.id, doc.id, doc.name, payload);
  check("saveDocFile 落到 S3", backend === "s3", `backend=${backend}`);

  const key = storage.docStorageKey(kb.id, doc.id, doc.name);
  check("docStorageKey 与写入命名一致", key === `${kb.id}/${doc.id}-minio_链路.txt`, key);

  // 回归点：修复前这里读本地 .uploads，S3 模式下必然为 null。
  const roundTrip = await kbStore.readUploadedFile(doc);
  check("readUploadedFile 经对象存储回读", roundTrip?.equals(payload) ?? false, `${roundTrip?.length ?? 0}B`);

  const localKbDir = path.join(process.cwd(), ".uploads", kb.id);
  check("S3 模式不在本地 .uploads 留副本", !existsSync(localKbDir));

  await storage.deleteDocFile(kb.id, doc.id, doc.name);
  let gone = false;
  try {
    await storage.readFile(key);
  } catch {
    gone = true;
  }
  check("deleteDocFile 后对象不可读", gone);

  // 清理内存态，避免影响同进程后续脚本（若有）；删除编排在 kb/lifecycle。
  await kbLifecycle.deleteDocument(doc.id).catch(() => {});
  await kbLifecycle.deleteKb(kb.id).catch(() => {});

  console.log(`\n[storage-s3] ${pass} passed, ${fail} failed`);
  process.exit(fail > 0 ? 1 : 0);
}

main().catch((err: unknown) => {
  console.error(`[storage-s3] ERROR: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
