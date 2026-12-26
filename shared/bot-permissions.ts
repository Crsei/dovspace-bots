import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { PmScopeSchema, PM_TOOL_SERVER } from "./pm";
import { WorkScopeSchema } from "./work-scope";

export const HANDOFF_APPROVAL_CARD = { kind: "bot-handoff-approval", version: 1 } as const;
export const HandoffApprovalRefSchema = z.object({ approvalId: z.string().regex(/^[a-f0-9]{64}$/) });
const HandoffApprovalStatusSchema = z.enum(["pending", "rejected", "expired", "dispatching", "dispatched"]);
const HandoffApprovalViewSchema = HandoffApprovalRefSchema.extend({
  status: HandoffApprovalStatusSchema,
  requesterName: z.string(),
  targetName: z.string(),
  message: z.string(),
  scope: PmScopeSchema,
  followUpChatId: z.string().nullable(),
  resultChatId: z.string().nullable(),
  notify: z.boolean(),
});
export type HandoffApprovalView = z.infer<typeof HandoffApprovalViewSchema>;

export const handoffApprovalGetRpc = defineRpc({
  name: "handoff.approval.get",
  input: HandoffApprovalRefSchema,
  output: HandoffApprovalViewSchema,
});
export const handoffApprovalDecideRpc = defineRpc({
  name: "handoff.approval.decide",
  input: HandoffApprovalRefSchema.extend({ decision: z.enum(["approve", "reject"]) }),
  output: HandoffApprovalViewSchema,
});
export const handoffApprovalsListRpc = defineRpc({
  name: "handoff.approval.list",
  input: z.union([z.object({ agentId: z.string().min(1).max(200) }), z.object({ scope: WorkScopeSchema })]),
  output: z.object({ approvals: z.array(HandoffApprovalRefSchema) }),
});

/** Only catalogued, always-mounted tools that cannot write to PM or hand work to another bot. */
export const preapprovableMcpTools = ["list_bots", "check_chat", "list_routines"] as const;

export function mcpPermissionId(tool: typeof preapprovableMcpTools[number]): string {
  return `${PM_TOOL_SERVER}/${tool}`;
}
