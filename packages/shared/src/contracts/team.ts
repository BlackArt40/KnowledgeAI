// 团队 / 工作区的请求体契约。
import { z } from "zod";
import { emailField } from "./fields";

const RoleEnum = z.enum(["owner", "admin", "editor", "viewer"], "角色不正确");

/** PATCH /api/team */
export const TeamSettingsRequest = z.object({
  name: z.string().optional(),
  logoInitial: z.string().optional(),
});

/** POST /api/team/invite */
export const InviteMemberRequest = z.object({
  name: z.string().optional(),
  email: emailField("邮箱不能为空"),
  role: RoleEnum.optional(),
});

/** PATCH /api/workspaces/members */
export const WorkspaceMemberRoleRequest = z.object({
  workspaceId: z.string().optional(),
  email: emailField("邮箱格式不正确"),
  role: RoleEnum,
});

/** POST /api/team/invite/accept */
export const InviteTokenRequest = z.object({
  token: z.string("邀请链接无效").trim().min(1, "邀请链接无效"),
});

/** PATCH /api/team/kb-access */
export const KbAccessRequest = z.object({
  kbId: z.string("kbId 必填").min(1, "kbId 必填"),
  email: z.string().optional(),
  role: z
    .union([z.enum(["editor", "viewer"]), z.null()], "role 必须是 editor / viewer / null")
    .optional(),
  access: z.enum(["view", "edit", "private"], "access 必须是 view / edit / private").optional(),
});

/** POST /api/workspaces */
export const CreateWorkspaceRequest = z.object({
  name: z.string("工作区名称不能为空").trim().min(1, "工作区名称不能为空"),
  memberEmails: z.array(z.string()).optional(),
});

/** PATCH /api/workspaces */
export const UpdateWorkspaceRequest = z.object({
  brandColor: z.string("无效的品牌色"),
});

/** POST /api/workspaces/members */
export const WorkspaceMemberRequest = z.object({
  workspaceId: z.string().optional(),
  email: emailField("邮箱格式不正确"),
  role: RoleEnum.optional(),
});
