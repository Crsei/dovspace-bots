import { z } from "zod";
import { calendarMinute, shiftDay, wallInstants } from "./routine-time";

export const CODE_CHAT_LABEL = "dovspace-bots.personal-code";
export const DEFAULT_CHANGE_THRESHOLD = 300;
export const CODE_ZONE = "Asia/Shanghai";
export const codeRoles = [
  "code-morning",
  "code-daily",
  "code-weekly",
  "pr-review",
  "pr-follow",
  "issue-triage",
  "issue-fix",
  "code-changes",
] as const;
export const PersonalCodeSchema = z.object({
  role: z.enum(codeRoles),
  threshold: z.number().int().min(1).max(100000).optional(),
  watchGithub: z.boolean().optional(),
  workspaceId: z.string().min(1).max(256).optional(),
  repository: z
    .string()
    .trim()
    .regex(/^(?:[a-z\d][a-z\d-]{0,38}\/[a-z\d_-][a-z\d_.-]{0,99})?$/i),
  login: z
    .string()
    .trim()
    .regex(/^(?:[a-z\d][a-z\d-]{0,38})?$/i),
});
export type PersonalCode = z.infer<typeof PersonalCodeSchema>;
export type CodeRole = PersonalCode["role"];

export function codeScopeError(profile: PersonalCode): string | null {
  if (profile.role === "code-changes" && !profile.workspaceId)
    return "Select a Git workspace to track changes.";
  if (
    profile.threshold !== undefined &&
    (!Number.isInteger(profile.threshold) || profile.threshold < 1 || profile.threshold > 100000)
  )
    return "Choose a line threshold between 1 and 100000.";
  if (!PersonalCodeSchema.safeParse(profile).success)
    return "Use owner/repository and a GitHub username without @.";
  if (!!profile.repository.trim() !== !!profile.login.trim())
    return "Fill in both fields or clear both to work with pasted evidence.";
  return null;
}

export function isReport(role: CodeRole) {
  return (
    role === "code-changes" ||
    role === "code-morning" ||
    role === "code-daily" ||
    role === "code-weekly"
  );
}

/** All windows are half open. A manual run on a weekend still uses the previous business day. */
export function reportWindow(role: CodeRole, now: Date, lastSuccess?: string) {
  const today = calendarMinute(now, CODE_ZONE);
  let from = new Date(now.getTime() - 86_400_000);
  let until = now;
  if (role === "code-weekly") {
    const monday = shiftDay(today, -((today.weekday + 6) % 7));
    from = wallInstants(shiftDay(monday, -7), 0, 0, CODE_ZONE)[0];
    until = wallInstants(monday, 0, 0, CODE_ZONE)[0];
  } else if (lastSuccess && Date.parse(lastSuccess) < now.getTime()) {
    from = new Date(lastSuccess);
  } else if (role === "code-daily") {
    const daysBack = [2, 3, 1, 1, 1, 1, 1][today.weekday];
    const previous = shiftDay(today, -daysBack);
    from = wallInstants(previous, 18, 30, CODE_ZONE)[0];
  }
  return { from: from.toISOString(), until: until.toISOString() };
}

export const CODE_ACCESS =
  "Codex runs read-only. OpenCode tools are disabled. Only private chat receives results. Confirm execution separately.";
export const CODE_UNBOUND =
  "Set a repository and username in Edit profile before enabling automations.";
export const codeProfileZh: Record<string, string> = {
  "Select a Git workspace to track changes.": "请选择要跟踪的 Git 工作区。",
  "Choose a line threshold between 1 and 100000.": "请填写 1 至 100000 之间的整数。",
  "Changed lines threshold": "改动行数阈值",
  "Count added and deleted source lines since the last successful recap. Only larger changes start a report.":
    "累计上次成功回顾后新增与删除的源码行数。超过阈值才生成回顾。",
  "Scan public GitHub every 15 minutes": "每 15 分钟巡检 GitHub 公开记录",
  "Checks public GitHub activity every 15 minutes.": "每 15 分钟巡检一次 GitHub 公开记录。",
  "Last scan": "上次检查",
  files: "个文件",
  "GitHub unavailable. Check public access and rate limits.":
    "GitHub 暂不可读，请检查公开访问权限和请求限额。",
  "GitHub scan limited to recent activity.": "本次只覆盖最近的 GitHub 活动。",
  [CODE_ACCESS]: "Codex 使用只读模式，OpenCode 禁用工具。结果只留在私聊，执行操作需另行确认。",
  [CODE_UNBOUND]: "请先在「编辑档案」填写仓库和用户名，再启用自动任务。",
  "Use owner/repository and a GitHub username without @.":
    "请按 owner/repository 填写仓库，GitHub 用户名不带 @。",
  "Fill in both fields or clear both to work with pasted evidence.":
    "请同时填写仓库和用户名。两项都留空时，只处理你提供的材料。",
  "Local Git source": "本地 Git 工作区",
  "Could not load workspaces.": "无法读取工作区，请刷新重试。",
  "Do not read local Git": "不读取本地 Git",
  "GitHub repository": "GitHub 仓库",
  "My GitHub username": "我的 GitHub 用户名",
  "Public GitHub data only. Leave both fields blank to use pasted evidence. This host saves the settings and chats.":
    "只读取 GitHub 公开数据。两项都留空时，可粘贴材料使用。设置和对话保存在本主机。",
  "Schedules start paused. Reporting uses Asia/Shanghai.": "计划默认暂停，报告按上海时区统计。",
  "Starts paused. Send a matching link or #number in a new chat. Use public GitHub scans or a trusted local webhook relay.":
    "默认暂停。新会话首条消息可附链接或 #编号。可启用 GitHub 公开巡检或本机 Webhook。",
  "Choose Codex or OpenCode for a personal code assistant.":
    "请为个人代码助手选择 Codex 或 OpenCode。",
  "The automation will pause when the repository or username changes.":
    "更改仓库、用户名或工作区后，自动任务会暂停。",
  "Use a local workspace matching the selected GitHub repository.":
    "请选与 GitHub 仓库匹配的本机工作区。只读分支、工作区状态和提交摘要。",
  "Send a matching link or #number in a new chat to try this assistant.":
    "试用时请在新会话首条消息附链接或 #编号。",
  "Run in a private chat": "在私聊中运行",
  "Incomplete code evidence or changed scope. Check the run chat. The previous report boundary was kept.":
    "证据不完整或范围已变。请查看运行会话，报告仍从上次成功时算起。",
};
