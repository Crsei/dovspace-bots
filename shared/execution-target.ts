import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const ExecutionAgentSchema = z.object({
  provider: z.string().trim(),
  model: z.string().trim().min(1).nullable(),
  modeId: z.string().nullable(),
  thinkingOptionId: z.string().nullable(),
});

export const AUTOMATIC_EXECUTION_AGENT: Readonly<z.infer<typeof ExecutionAgentSchema>> = {
  provider: "", model: null, modeId: null, thinkingOptionId: null,
};

const DirectorySchema = z.string().min(1).max(4096);
export const ExecutionHostIdSchema = z.string().min(1).max(128);
export const ExecutionTargetSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("local"), directory: DirectorySchema.optional() }),
  z.object({
    mode: z.literal("remote-private"),
    hostId: ExecutionHostIdSchema,
    workspaceId: z.string().min(1),
    agent: ExecutionAgentSchema.optional(),
    /** Only the installation host uses this for local PM automation. */
    localDirectory: DirectorySchema.optional(),
  }),
]);
export type ExecutionTarget = z.infer<typeof ExecutionTargetSchema>;
export type RemotePrivateTarget = Extract<ExecutionTarget, { mode: "remote-private" }>;

export const botsExecutionDirectoryRpc = defineRpc({
  name: "bots.execution.directory",
  input: z.object({ directory: DirectorySchema }),
  output: z.object({ directory: DirectorySchema }),
});

export const REMOTE_EXECUTION_OFFLINE = "The selected execution host is offline or unavailable. Chats will not run on another host.";
export const LOCAL_EXECUTION_REQUIRED = "This action needs a bot using the plugin host. Switch the bot to local execution first.";
export const LOCAL_WORKSPACE_REQUIRED = "Choose the exact absolute directory of an active Paseo workspace on this host.";
export const REMOTE_WORKSPACE_REQUIRED = "The selected remote workspace is unavailable. Choose an active workspace in the bot's execution settings.";

export class ExecutionRouteError extends Error {}

export function assertLocalPrivateExecution(target: ExecutionTarget | undefined): void {
  if (target?.mode === "remote-private") throw new Error(LOCAL_EXECUTION_REQUIRED);
}

export function executionChannel(ownerHostId: string, target: ExecutionTarget | undefined): string {
  return JSON.stringify([ownerHostId, target?.mode === "remote-private" ? target.hostId : null]);
}

/** Borrow only a registered, online, different host. Never substitute the installation's API. */
export function onlineExecutionHost<T>(
  ownerHostId: string,
  hostId: string,
  host: { serverId: string; status: string } | undefined,
  borrow: (id: string) => T,
): T | null {
  if (hostId === ownerHostId || host?.serverId !== hostId || host.status !== "online") return null;
  try { return borrow(hostId); } catch { return null; }
}

export const REMOTE_PRIVATE_BOT_LABEL = "dovspace-bots.remote-private.bot";
const REMOTE_PRIVATE_OWNER_LABEL = "dovspace-bots.remote-private.owner";

export function remotePrivateLabels(ownerHostId: string, botId: string): Record<string, string> {
  return { [REMOTE_PRIVATE_OWNER_LABEL]: ownerHostId, [REMOTE_PRIVATE_BOT_LABEL]: botId };
}
export function matchesRemotePrivateLabels(labels: Readonly<Record<string, string>> | undefined, ownerHostId: string, botId: string): boolean {
  return labels?.[REMOTE_PRIVATE_OWNER_LABEL] === ownerHostId && labels[REMOTE_PRIVATE_BOT_LABEL] === botId;
}

export function remotePrivateText(text: string): string {
  const prompt = text.trim();
  if (/^\/(?:pm|learn)(?:\s|$)/i.test(prompt)) throw new ExecutionRouteError(LOCAL_EXECUTION_REQUIRED);
  return prompt;
}

/** The remote create request deliberately cannot carry local bot instructions, metadata or tools. */
export function remotePrivateRequest(ownerHostId: string, botId: string, agent: z.infer<typeof ExecutionAgentSchema>, model: string, text: string) {
  const prompt = remotePrivateText(text);
  return {
    config: {
      provider: `${agent.provider}/${model}`,
      ...(agent.modeId ? { modeId: agent.modeId } : {}),
      ...(agent.thinkingOptionId ? { thinkingOptionId: agent.thinkingOptionId } : {}),
    },
    labels: remotePrivateLabels(ownerHostId, botId),
    prompt,
    title: prompt.slice(0, 200),
  };
}

export function activeExecutionWorkspace(workspace: {
  archivingAt?: string | null;
  background?: boolean;
  internal?: boolean;
  setupStatus?: string | null;
  workspaceDirectory?: string;
}): workspace is typeof workspace & { workspaceDirectory: string } {
  return !workspace.archivingAt && !workspace.background && !workspace.internal
    && (!workspace.setupStatus || workspace.setupStatus === "completed")
    && !!workspace.workspaceDirectory;
}

/** New remote draft keys cannot match legacy local `botId:chatId` keys. */
export function remoteDraftKey(ownerHostId: string, hostId: string, botId: string, agentId: string | null): string {
  return JSON.stringify(["remote-private", ownerHostId, hostId, botId, agentId]);
}

/** Bookmarks live in host settings, so their remote channel needs only the destination id. */
export function remoteBookmarkChatId(hostId: string, agentId: string): string {
  return `${JSON.stringify([hostId])}:${agentId}`;
}

export function remoteBookmarkAgentId(hostId: string, chatId: string): string | null {
  const prefix = remoteBookmarkChatId(hostId, "");
  return chatId.startsWith(prefix) ? chatId.slice(prefix.length) || null : null;
}

export function isRemoteBookmark(chatId: string): boolean {
  return chatId.startsWith('["');
}
