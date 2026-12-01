// 团队 / 工作区的请求体契约。
import { z } from "zod";
import { emailField } from "./fields";

const RoleEnum = z.enum(["owner", "admin", "editor", "viewer"], "角色不正确");

/** PATCH /api/team */
export const TeamSettingsRequest = z.object({
  name: z.string().optional(),
  logoInitial: z.string().optional(),
});
export type TeamSettingsInput = z.infer<typeof TeamSettingsRequest>;

/** POST /api/team/invite */
export const InviteMemberRequest = z.object({
  name: z.string().optional(),
  email: emailField("邮箱不能为空"),
  role: RoleEnum.optional(),
});
export type InviteMemberInput = z.infer<typeof InviteMemberRequest>;

/** PATCH /api/team/members/[id] */
export const MemberRoleRequest = z.object({
  role: RoleEnum,
});
export type MemberRoleRequestInput = z.infer<typeof MemberRoleRequest>;

/** POST /api/team/invite/accept */
export const InviteTokenRequest = z.object({
  token: z.string("邀请链接无效").trim().min(1, "邀请链接无效"),
});
export type InviteTokenInput = z.infer<typeof InviteTokenRequest>;

/** PATCH /api/team/kb-access */
export const KbAccessRequest = z.object({
  kbId: z.string("kbId 必填").min(1, "kbId 必填"),
  email: z.string().optional(),
  role: z
    .union([z.enum(["editor", "viewer"]), z.null()], "role 必须是 editor / viewer / null")
    .optional(),
  access: z.enum(["view", "edit", "private"], "access 必须是 view / edit / private").optional(),
});
export type KbAccessInput = z.infer<typeof KbAccessRequest>;

/** POST /api/workspaces */
export const CreateWorkspaceRequest = z.object({
  name: z.string("工作区名称不能为空").trim().min(1, "工作区名称不能为空"),
  memberEmails: z.array(z.string()).optional(),
});
export type CreateWorkspaceInput = z.infer<typeof CreateWorkspaceRequest>;

/** PATCH /api/workspaces */
export const UpdateWorkspaceRequest = z.object({
  brandColor: z.string("无效的品牌色"),
});
export type UpdateWorkspaceInput = z.infer<typeof UpdateWorkspaceRequest>;

/** POST /api/workspaces/members */
export const WorkspaceMemberRequest = z.object({
  workspaceId: z.string().optional(),
  email: emailField("邮箱格式不正确"),
});
export type WorkspaceMemberInput = z.infer<typeof WorkspaceMemberRequest>;
