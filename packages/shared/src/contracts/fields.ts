// 跨域复用的字段构造器（邮箱归一化 / 非空白文本）。
// 服务端的 `src/lib/validation/email.ts` 已并入这里：契约是唯一来源。
import { z } from "zod";

/** 轻量邮箱形状校验（刻意宽松 —— 真实性由邮件回链证明）。 */
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** 邮箱字段：trim + 小写 + 格式校验。 */
export const emailField = (requiredMessage: string) =>
  z
    .string(requiredMessage)
    .trim()
    .min(1, requiredMessage)
    .regex(EMAIL_RE, "邮箱格式不正确")
    .transform((v) => v.toLowerCase());

/** 文本字段：只要求“非空白”，不把 trim 后的值写回（正文保留原样）。 */
export const nonBlank = (message: string) =>
  z.string(message).refine((v) => v.trim().length > 0, message);
