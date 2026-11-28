// 计费的请求体契约。
import { z } from "zod";

/** POST /api/billing/checkout —— 仅支持付费套餐 */
export const CheckoutRequest = z.object({
  plan: z.enum(["pro", "enterprise"], "plan 非法（仅支持 pro / enterprise）"),
  method: z.enum(["wechat", "alipay", "card"], "method 非法"),
});
export type CheckoutInput = z.infer<typeof CheckoutRequest>;

/** POST /api/billing/cancel —— 缺省视为 cancel */
export const CancelSubscriptionRequest = z.object({
  action: z.enum(["cancel", "resume"]).optional().default("cancel"),
});
export type CancelSubscriptionInput = z.infer<typeof CancelSubscriptionRequest>;
