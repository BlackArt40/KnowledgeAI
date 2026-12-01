// 知识库 / 文档 / 分享 / 分片上传的请求体契约。
import { z } from "zod";
import { nonBlank } from "./fields";

/** POST /api/knowledge-base */
export const CreateKbRequest = z.object({
  name: z.string("知识库名称不能为空").trim().min(1, "知识库名称不能为空").describe("知识库名称"),
  desc: z.string().optional().describe("描述"),
  color: z.string().optional().describe("主题色"),
  initial: z.string().optional().describe("卡片首字母"),
});
export type CreateKbInput = z.infer<typeof CreateKbRequest>;

/**
 * PATCH /api/knowledge-base/[id] —— settings 是开放字段袋（版本号 + KB 设置项），
 * 因此用 looseObject 保留未知键；只对 baseVersion 做类型约束。
 */
export const UpdateKbRequest = z.looseObject({
  baseVersion: z.number().optional(),
});
export type UpdateKbInput = z.infer<typeof UpdateKbRequest>;

/** POST /api/knowledge-base/[id]/documents */
export const CreateDocumentRequest = z.object({
  name: z.string("文档名不能为空").trim().min(1, "文档名不能为空"),
  content: nonBlank("文档内容不能为空"),
});
export type CreateDocumentInput = z.infer<typeof CreateDocumentRequest>;

/** PATCH /api/knowledge-base/[id]/documents/[docId] */
export const SetDocAccessRequest = z.object({
  access: z.union(
    [z.enum(["view", "edit", "private"]), z.null()],
    "access 必须是 view / edit / private / null"
  ),
});
export type SetDocAccessInput = z.infer<typeof SetDocAccessRequest>;

/** PATCH /api/knowledge-base/[id]/documents/[docId]/content */
export const SaveDocContentRequest = z.object({
  content: nonBlank("正文不能为空"),
  baseVersion: z.number().optional(),
});
export type SaveDocContentInput = z.infer<typeof SaveDocContentRequest>;

/** POST /api/knowledge-base/[id]/documents/[docId]/collab */
export const CollabUpdateRequest = z.object({
  update: z.string("缺少 update").min(1, "缺少 update"),
});
export type CollabUpdateInput = z.infer<typeof CollabUpdateRequest>;

/** POST /api/knowledge-base/[id]/documents/[docId]/share —— 不传字段 = 永久/无密码/不限次 */
export const DocShareRequest = z.object({
  expiresAt: z.number().nullable().optional(),
  password: z.string().nullable().optional(),
  maxViews: z.number().nullable().optional(),
});
export type DocShareInput = z.infer<typeof DocShareRequest>;

/** POST /api/knowledge-base/[id]/share —— null/缺省 = 永久 / 无密码 / 不限次 */
export const KbShareRequest = z.object({
  expiresAt: z.number("expiresAt 必须是时间戳或 null").nullable().optional(),
  password: z
    .string("password 必须是字符串")
    .max(128, "密码最长 128 个字符")
    .nullable()
    .optional(),
  maxViews: z
    .number("maxViews 必须是正整数")
    .int("maxViews 必须是正整数")
    .min(1, "maxViews 必须是正整数")
    .nullable()
    .optional(),
});
export type KbShareInput = z.infer<typeof KbShareRequest>;

/** POST /api/knowledge-base/[id]/upload —— URL 导入分支（multipart 分支不走 JSON 契约） */
export const ImportUrlRequest = z.object({
  url: z.string("URL 不能为空").trim().min(1, "URL 不能为空"),
  name: z.string().optional(),
});
export type ImportUrlInput = z.infer<typeof ImportUrlRequest>;

/** POST /api/upload/chunk/init */
export const ChunkedUploadInitRequest = z.object({
  kbId: z.string("缺少必要参数: kbId, filename, fileSize").min(1, "缺少必要参数: kbId, filename, fileSize"),
  filename: z.string("缺少必要参数: kbId, filename, fileSize").min(1, "缺少必要参数: kbId, filename, fileSize"),
  fileSize: z.number("缺少必要参数: kbId, filename, fileSize").positive("缺少必要参数: kbId, filename, fileSize"),
});
export type ChunkedUploadInitInput = z.infer<typeof ChunkedUploadInitRequest>;
