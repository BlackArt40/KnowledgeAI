// S3 适配器：配置推导用纯单测，真实读写/改名/分片走本地 s3rver
// （devDependencies 已有，无需外网与凭证）。此前该文件只有 14.9% 行覆盖，
// 全靠 smoke 的 infra 组打真实端点。
//
// 注意：s3.ts 的 loadS3() 把 client 缓存在模块级，但 getS3Config() 每次读 env，
// 所以同一文件里可以逐个用例换配置；只要第一次调用前 env 是对的即可。
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  abortMultipartUpload,
  completeMultipartUpload,
  copyS3Object,
  createMultipartUpload,
  deleteFromS3,
  downloadFromS3,
  getS3Config,
  uploadPart,
  uploadToS3,
} from "./s3";

const require = createRequire(import.meta.url);
// s3rver 没有类型声明；用 require 拿到 any 再断言，避免为它加全局 .d.ts
const S3rver = require("s3rver") as new (opts: Record<string, unknown>) => {
  run: () => Promise<string>;
  close: () => Promise<void>;
};

const BUCKET = "kai-test-bucket";
let server: InstanceType<typeof S3rver> | null = null;
let endpoint = "";
let dataDir = "";

/** 让内核挑一个空闲端口，避免与本地已占用的 4568 之类冲突。 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const addr = probe.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

function stubS3Env(): void {
  vi.stubEnv("S3_ENDPOINT", endpoint);
  vi.stubEnv("S3_BUCKET", BUCKET);
  vi.stubEnv("S3_ACCESS_KEY", "S3RVER");
  vi.stubEnv("S3_SECRET_KEY", "S3RVER");
  vi.stubEnv("S3_REGION", "us-east-1");
  vi.stubEnv("S3_PUBLIC_URL", `${endpoint}/${BUCKET}`);
}

beforeAll(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "kai-s3rver-"));
  const port = await freePort();
  endpoint = `http://127.0.0.1:${port}`;
  server = new S3rver({
    port,
    address: "127.0.0.1",
    silent: true,
    directory: dataDir,
    configureBuckets: [{ name: BUCKET }],
  });
  await server.run();
});

afterAll(async () => {
  await server?.close();
  await fs.rm(dataDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("getS3Config", () => {
  it("缺少任一必填项时视为未配置", () => {
    vi.stubEnv("S3_ENDPOINT", "");
    vi.stubEnv("S3_BUCKET", "");
    vi.stubEnv("S3_ACCESS_KEY", "");
    vi.stubEnv("S3_SECRET_KEY", "");
    expect(getS3Config()).toBeNull();
    vi.unstubAllEnvs();

    vi.stubEnv("S3_ENDPOINT", "http://minio.local:9000");
    vi.stubEnv("S3_BUCKET", BUCKET);
    vi.stubEnv("S3_ACCESS_KEY", "k");
    vi.stubEnv("S3_SECRET_KEY", "");
    expect(getS3Config()).toBeNull();
  });

  it("自建端点用 path-style，publicUrl 默认拼 endpoint/bucket", () => {
    stubS3Env();
    expect(getS3Config()).toEqual({
      endpoint,
      bucket: BUCKET,
      accessKey: "S3RVER",
      secretKey: "S3RVER",
      region: "us-east-1",
      publicUrl: `${endpoint}/${BUCKET}`,
      forcePathStyle: true,
    });
  });

  it("AWS 官方端点用 virtual-host-style，并去掉 publicUrl 末尾斜杠", () => {
    vi.stubEnv("S3_ENDPOINT", "https://s3.amazonaws.com");
    vi.stubEnv("S3_BUCKET", BUCKET);
    vi.stubEnv("S3_ACCESS_KEY", "k");
    vi.stubEnv("S3_SECRET_KEY", "s");
    vi.stubEnv("S3_PUBLIC_URL", "https://cdn.example.com/");

    const cfg = getS3Config();
    expect(cfg?.forcePathStyle).toBe(false);
    expect(cfg?.region).toBe("us-east-1"); // 未配 region 时的默认值
    expect(cfg?.publicUrl).toBe("https://cdn.example.com");
  });
});

describe("未配置时的守卫", () => {
  it("六个操作都抛 S3 not configured，而不是去碰网络", async () => {
    vi.stubEnv("S3_ENDPOINT", "");

    await expect(uploadToS3("k", Buffer.from("x"))).rejects.toThrow("S3 not configured");
    await expect(downloadFromS3("k")).rejects.toThrow("S3 not configured");
    await expect(deleteFromS3("k")).rejects.toThrow("S3 not configured");
    await expect(copyS3Object("a", "b")).rejects.toThrow("S3 not configured");
    await expect(createMultipartUpload("k")).rejects.toThrow("S3 not configured");
    await expect(uploadPart("k", "u", 1, Buffer.from("x"))).rejects.toThrow("S3 not configured");
    await expect(completeMultipartUpload("k", "u", [])).rejects.toThrow("S3 not configured");
    await expect(abortMultipartUpload("k", "u")).rejects.toThrow("S3 not configured");
  });
});

describe("s3rver 上的真实读写", () => {
  it("上传 → 下载 → 删除 往返，删除后再下载失败", async () => {
    stubS3Env();
    const data = Buffer.from("# 标题\nS3 往返内容");

    const uploaded = await uploadToS3("kb_1/doc_1-note.md", data);
    expect(uploaded).toEqual({
      key: "kb_1/doc_1-note.md",
      url: `${endpoint}/${BUCKET}/kb_1/doc_1-note.md`,
      size: data.byteLength,
    });

    await expect(downloadFromS3("kb_1/doc_1-note.md")).resolves.toEqual(data);

    await deleteFromS3("kb_1/doc_1-note.md");
    await expect(downloadFromS3("kb_1/doc_1-note.md")).rejects.toThrow();
  });

  it("Uint8Array 也能上传（内部转 Buffer）", async () => {
    stubS3Env();
    const bytes = new Uint8Array([1, 2, 3, 4]);

    await uploadToS3("kb_1/bin.dat", bytes);

    await expect(downloadFromS3("kb_1/bin.dat")).resolves.toEqual(Buffer.from(bytes));
  });

  it("服务端复制：源对象保留，目标可读且内容一致", async () => {
    stubS3Env();
    const body = Buffer.from("copy-me");
    await uploadToS3("pending/tmp.bin", body);

    await copyS3Object("pending/tmp.bin", "kb_1/doc_2-tmp.bin");

    await expect(downloadFromS3("kb_1/doc_2-tmp.bin")).resolves.toEqual(body);
    await expect(downloadFromS3("pending/tmp.bin")).resolves.toEqual(body);
  });

  it("分片上传：create → uploadPart → complete 后内容完整（ETag 按 partNumber 排序）", async () => {
    stubS3Env();
    // S3 对非最后一片有 5MB 下限，所以第一片给 5MB，第二片只给 1 字节
    const first = Buffer.alloc(5 * 1024 * 1024, "a");
    const second = Buffer.from("z");
    const key = "kb_1/doc_3-big.bin";

    const uploadId = await createMultipartUpload(key);
    expect(uploadId).toBeTruthy();

    const part1 = await uploadPart(key, uploadId, 1, first);
    const part2 = await uploadPart(key, uploadId, 2, second);
    expect(part1).toBeTruthy();
    expect(part2).toBeTruthy();

    // 故意乱序传入，验证内部按 partNumber 排序
    const location = await completeMultipartUpload(key, uploadId, [
      { partNumber: 2, etag: part2 },
      { partNumber: 1, etag: part1 },
    ]);
    expect(typeof location).toBe("string");

    const downloaded = await downloadFromS3(key);
    expect(downloaded.byteLength).toBe(first.byteLength + second.byteLength);
    expect(downloaded.subarray(-1)).toEqual(second);
  });

  it("abort 请求确实被发出（s3rver 未实现 DELETE ?uploadId，真实后端返回 204）", async () => {
    stubS3Env();
    const key = "kb_1/doc_4-abort.bin";

    const uploadId = await createMultipartUpload(key);
    await uploadPart(key, uploadId, 1, Buffer.alloc(5 * 1024 * 1024, "b"));

    // s3rver 的路由表里没有 DELETE ?uploadId（落到 methodIsNotAllowed → 405），
    // 真实 S3/MinIO 会回 204。两种情况 wrapper 都只是透传 client.send，
    // 这里断言的是「请求已发出且错误被如实抛出」，而不是某个具体状态码。
    await expect(abortMultipartUpload(key, uploadId)).rejects.toThrow();
    // 未 complete 的对象不会落盘
    await expect(downloadFromS3(key)).rejects.toThrow();
  });
});
