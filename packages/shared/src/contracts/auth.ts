// 认证 / 账户 / 安全设置的请求体契约。
import { z } from "zod";
import { emailField } from "./fields";

/** POST /api/auth/login */
export const LoginRequest = z.object({
  email: z.string("邮箱和密码必填").trim().min(1, "邮箱和密码必填"),
  password: z.string("邮箱和密码必填").min(1, "邮箱和密码必填"),
  totpCode: z.string().optional(),
});
export type LoginInput = z.infer<typeof LoginRequest>;

/** POST /api/auth/register */
export const RegisterRequest = z.object({
  name: z.string("昵称、邮箱、密码必填").trim().min(1, "昵称、邮箱、密码必填"),
  email: emailField("昵称、邮箱、密码必填"),
  password: z
    .string("昵称、邮箱、密码必填")
    .min(1, "昵称、邮箱、密码必填")
    .min(8, "密码至少 8 位"),
});
export type RegisterInput = z.infer<typeof RegisterRequest>;

/** PATCH /api/auth/me */
export const UpdateProfileRequest = z.object({
  name: z.string().optional(),
  currentPassword: z.string().optional(),
  newPassword: z.string().optional(),
  locale: z.string().optional(),
});
export type UpdateProfileInput = z.infer<typeof UpdateProfileRequest>;

/** POST /api/auth/forgot-password */
export const ForgotPasswordRequest = z.object({
  email: emailField("邮箱格式不正确"),
});
export type ForgotPasswordInput = z.infer<typeof ForgotPasswordRequest>;

/** POST /api/auth/reset-password */
export const ResetPasswordRequest = z.object({
  token: z.string("参数不完整").trim().min(1, "参数不完整"),
  password: z.string("参数不完整").min(1, "参数不完整"),
});
export type ResetPasswordInput = z.infer<typeof ResetPasswordRequest>;

/** POST /api/auth/verify-email */
export const VerifyEmailRequest = z.object({
  token: z.string("参数不完整").trim().min(1, "参数不完整"),
});
export type VerifyEmailInput = z.infer<typeof VerifyEmailRequest>;

/** POST /api/auth/verify-email/resend */
export const ResendVerificationRequest = z.object({
  email: emailField("邮箱格式不正确"),
});
export type ResendVerificationInput = z.infer<typeof ResendVerificationRequest>;

/** POST /api/auth/2fa-enroll —— 预登录阶段的 2FA 强制绑定 */
export const TwoFactorEnrollRequest = z.object({
  preAuthToken: z.string().optional(),
  action: z.enum(["enroll", "verify"]).optional(),
  code: z.string().optional(),
});
export type TwoFactorEnrollInput = z.infer<typeof TwoFactorEnrollRequest>;

/** POST /api/security/2fa —— 已登录用户的 2FA 管理（缺省 action = enroll） */
export const TwoFactorManageRequest = z.object({
  action: z.enum(["enroll", "verify", "disable"]).optional(),
  code: z.string().optional(),
});
export type TwoFactorManageInput = z.infer<typeof TwoFactorManageRequest>;

/** PATCH /api/security/privacy */
export const PrivacySettingsRequest = z.object({
  analytics: z.boolean().optional(),
  crashReports: z.boolean().optional(),
  trainingOptIn: z.boolean().optional(),
  dataRetentionDays: z.number().optional(),
});
export type PrivacySettingsInput = z.infer<typeof PrivacySettingsRequest>;
