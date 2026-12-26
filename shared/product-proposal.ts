import { z } from "zod";
import { proposalRisk } from "./cards";
import { isProvenUnsent, PmWriteProposalStatusSchema, type PmWriteProposal } from "./pm";

const operation = z.enum(["updateTask", "createTask", "deleteTask", "archiveTask", "restoreTask", "transitionTask", "addComment", "createDocument", "saveDocument", "deleteDocument", "other"]);
const operations: Record<string, z.infer<typeof operation>> = {
  pm_update_task: "updateTask", pm_create_task: "createTask", pm_delete_task: "deleteTask",
  pm_archive_task: "archiveTask", pm_restore_task: "restoreTask", pm_transition_task: "transitionTask",
  pm_create_comment: "addComment", pm_create_document: "createDocument", pm_save_document: "saveDocument", pm_delete_document: "deleteDocument",
};
function operationFor(name: string) { return Object.hasOwn(operations, name) ? operations[name] : "other"; }
const taskFields = z.enum(["title", "description", "priority", "assignee", "startDate", "dueDate", "labels", "status"]);
const priority = z.enum(["low", "medium", "high", "urgent"]);
const decision = z.object({ kind: z.enum(["approved", "rejected"]), at: z.string() });

/** References identify actions and navigation, never audit text. Only server-resolved names are labels. */
export const ProductProposalSchema = z.object({
  id: z.string(), botId: z.string(), botName: z.string().nullable(),
  projectName: z.string().nullable(), workspaceName: z.string().nullable(), objectName: z.string().nullable(),
  operation, fields: z.array(taskFields), priority: priority.nullable(),
  destructive: z.boolean(), expired: z.boolean(), canRepropose: z.boolean(),
  status: PmWriteProposalStatusSchema, createdAt: z.string(), expiresAt: z.string(), resolvedAt: z.string().nullable(), decision: decision.nullable(),
  target: z.object({ workspaceId: z.string(), projectId: z.string().nullable(), objectRef: z.string().nullable() }),
});
export type ProductProposal = z.infer<typeof ProductProposalSchema>;

function argumentsOf(row: PmWriteProposal): Record<string, unknown> {
  const args = row.arguments;
  return typeof args === "object" && args !== null && !Array.isArray(args) ? args as Record<string, unknown> : {};
}

/** An explicit target, not a search term. Never infer an object from model-authored summary/preview. */
export function proposalObjectRef(row: PmWriteProposal): string | null {
  const op = operationFor(row.toolName);
  if (op === "other" || op === "createTask" || op === "createDocument") return null;
  const args = argumentsOf(row);
  const ref = op === "addComment" ? args.taskId : args.id;
  return typeof ref === "string" && ref.trim() ? ref : null;
}

export function toProductProposal(row: PmWriteProposal, labels: {
  botName?: string; projectName?: string; workspaceName?: string; objectName?: string;
} = {}): ProductProposal {
  const op = operationFor(row.toolName);
  const fields: ProductProposal["fields"] = [];
  let nextPriority: ProductProposal["priority"] = null;
  if (op === "updateTask" || op === "createTask") {
    const args = argumentsOf(row);
    for (const field of taskFields.options) if (args[field === "assignee" ? "assigneeId" : field] != null) fields.push(field);
    nextPriority = priority.safeParse(args.priority).data ?? null;
  }
  const objectRef = proposalObjectRef(row);
  const r = row.receipt;
  const unsent = row.status === "failed" && !!r && isProvenUnsent(r) && r.operationId === row.operationId && r.name === row.toolName
    && (!r.target || (r.target.workspaceId === row.target.workspaceId && r.target.projectId === row.target.projectId));
  return {
    id: row.id, botId: row.botId, botName: labels.botName && labels.botName !== row.botId ? labels.botName : null,
    projectName: labels.projectName && labels.projectName !== row.target.projectId ? labels.projectName : null,
    workspaceName: labels.workspaceName && labels.workspaceName !== row.target.workspaceId ? labels.workspaceName : null,
    objectName: labels.objectName && labels.objectName !== objectRef ? labels.objectName : null,
    operation: op, fields, priority: nextPriority, destructive: proposalRisk(row.toolName) === "destructive",
    status: row.status === "failed" && !unsent ? "unknown" : row.status,
    expired: row.status === "rejected" && row.error?.code === "proposal_expired", canRepropose: unsent && !row.retryProposalId,
    createdAt: row.createdAt, expiresAt: row.expiresAt, resolvedAt: row.resolvedAt,
    decision: row.decision ? { kind: row.decision.kind, at: row.decision.at } : null,
    target: { workspaceId: row.target.workspaceId, projectId: row.target.projectId, objectRef },
  };
}
