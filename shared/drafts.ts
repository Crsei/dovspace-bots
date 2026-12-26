import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import type { ChatTarget } from "./chat-target";

/**
 * Composer drafts live on the device, not on the host: a draft is personal and
 * must not travel with bot/team exports or across devices.
 */
export const draftSettings = defineSettings({
  id: "drafts",
  scope: "device",
  version: 1,
  schema: z.object({
    drafts: z.record(z.string(), z.string().max(64_000)).default({}),
  }),
});
export type DraftSettingsValues = z.infer<typeof draftSettings.schema>;

export function draftKey(botId: string, chatId: string | null): string {
  return `${botId}:${chatId ?? "new"}`;
}

export function projectDraftKey(channel: string, botId: string, target: ChatTarget) {
  return JSON.stringify(["project-chat", channel, botId, target.workspaceId, target.projectId, target.taskId]);
}

export function withDraftEdits(values: DraftSettingsValues, edits: Readonly<Record<string, string>>): DraftSettingsValues {
  const drafts = { ...values.drafts };
  for (const [key, text] of Object.entries(edits)) {
    if (text) drafts[key] = text;
    else delete drafts[key];
  }
  return { ...values, drafts };
}
