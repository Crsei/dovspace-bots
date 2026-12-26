import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { PmWriteProposalStatusSchema } from "./pm";

const ref = z.string().trim().min(1).max(200);
export const ChatTargetSchema = z.object({ workspaceId: ref, projectId: ref, taskId: ref.optional() });
export type ChatTarget = z.infer<typeof ChatTargetSchema>;
export const PROJECT_CHAT = "dovspace-bots.project";
export const TASK_LABEL = "dovspace-bots.task";
export const CHAT_TARGET_UNAVAILABLE = "This project or task is no longer available. Choose it again or remove the link.";

const source = z.object({ botId: ref, agentId: ref });
export const chatTargetRpc = defineRpc({
  name: "bots.chat.target",
  input: source,
  output: z.object({ target: ChatTargetSchema.nullable(), projectName: z.string(), taskName: z.string(), url: z.string().nullable() }),
});
export const saveMessageRpc = defineRpc({
  name: "bots.chat.save-message",
  input: source.extend({
    requestId: ref, target: ChatTargetSchema.omit({ taskId: true }), kind: z.enum(["task", "document"]),
    title: z.string().trim().min(1).max(300).regex(/^[^\r\n]+$/), body: z.string().min(1).max(24000),
  }),
  output: z.object({ status: PmWriteProposalStatusSchema, url: z.string().nullable() }),
});
