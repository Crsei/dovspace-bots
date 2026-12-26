import { randomUUID } from "node:crypto";
import type { Bot, Routine } from "../shared/bot";
import type { PmToolRecord, PmWriteMode } from "../shared/pm";
import { routineScope } from "../shared/routines";
import type { PmBridge } from "./pm/bridge";
import type { ProposalService } from "./proposals";
import type { PmOperation } from "../shared/run";

function findRevision(value: unknown, depth = 0): string | null {
  if (depth > 6 || !value || typeof value !== "object") return null;
  if ("revision" in value && typeof value.revision === "string") return value.revision;
  for (const child of Object.values(value)) {
    const found = findRevision(child, depth + 1);
    if (found) return found;
  }
  return null;
}

export interface RoutineOutputDeps {
  bridge: PmBridge;
  proposals: ProposalService;
}

export interface RoutineOutputResult {
  status: "none" | "succeeded" | "partial" | "failed";
  error: string | null;
  operations: PmOperation[];
}

/**
 * Writes a finished routine's reply back to PM. Local output is direct; a
 * remote bot in propose mode leaves an approval card. A PM failure leaves the
 * chat result and marks the run partial.
 */
export async function postRoutineOutput(
  deps: RoutineOutputDeps,
  bot: Bot,
  routine: Routine,
  reply: string,
  agentId: string,
): Promise<RoutineOutputResult> {
  if (routine.pmOutput.kind === "none") return { status: "none", error: null, operations: [] };
  const connection = await deps.bridge.connection();
  const mode = connection.socketPath ? "write" : bot.writeMode;
  if (mode === "read") {
    return { status: "failed", error: "PM output is configured but this bot's write policy is read only.", operations: [] };
  }
  const scope = routineScope(bot.pm, routine);
  if (!scope?.workspaceId || !scope.defaultProjectId) {
    return { status: "failed", error: "Select an available project before publishing this result.", operations: [] };
  }
  const projectId = scope.defaultProjectId;
  let name: string;
  let args: Record<string, unknown>;
  if (routine.pmOutput.kind === "comment") {
    name = "pm_create_comment";
    args = { projectId, taskId: routine.pmOutput.taskId, content: reply.trim().slice(0, 8000) };
  } else if (routine.pmOutput.kind === "task") {
    let read: PmToolRecord;
    try {
      read = (
        await deps.bridge.read(
          scope,
          "pm_read",
          { id: routine.pmOutput.taskId, bodyOffset: 0, bodyLimit: 1 },
          projectId,
        )
      ).record;
    } catch (error) {
      return {
        status: "failed",
        error: `Could not read the task revision: ${error instanceof Error ? error.message : String(error)}`,
        operations: [],
      };
    }
    const revision = findRevision(read.result);
    if (!revision) {
      return { status: "failed", error: "Could not determine the task revision; nothing was updated.", operations: [] };
    }
    const {title,description,priority,assigneeId,startDate,dueDate,labels} = routine.pmOutput;
    const changes = {title,description,priority,assigneeId,startDate,dueDate,labels};
    // PM requires all ordinary fields; null explicitly means unchanged.
    if (Object.values(changes).every(value => value === null)) {
      return { status: "failed", error: "PM task output has no fields to change.", operations: [] };
    }
    name = "pm_update_task";
    args = { id: routine.pmOutput.taskId, revision, ...changes };
  } else {
    if (routine.pmOutput.documentId) {
      let read: PmToolRecord;
      try {
        read = (
          await deps.bridge.read(
            scope,
            "pm_read",
            { id: routine.pmOutput.documentId, bodyOffset: 0, bodyLimit: 1 },
            projectId,
          )
        ).record;
      } catch (error) {
        return {
          status: "failed",
          error: `Could not read the document revision: ${error instanceof Error ? error.message : String(error)}`,
          operations: [],
        };
      }
      const revision = findRevision(read.result);
      if (!revision) {
        return { status: "failed", error: "Could not determine the document revision; nothing was saved.", operations: [] };
      }
      name = "pm_save_document";
      args = { id: routine.pmOutput.documentId, revision, body: reply.trim().slice(0, 24_000) };
    } else {
      name = "pm_create_document";
      args = {
        projectId,
        title: (routine.pmOutput.title ?? routine.name).slice(0, 300),
        body: reply.trim().slice(0, 24_000),
      };
    }
  }
  if (mode === "propose") {
    const proposal = await deps.proposals.create({
      bot,
      agentId,
      name,
      args,
      summary: `Routine "${routine.name}" PM output`,
      preview: reply.trim().slice(0, 2000),
      projectId,
    });
    return {
      status: "partial",
      error: "PM output is waiting for approval.",
      operations: [{ operationId: proposal.operationId, name, status: "pending", proposalId: proposal.id }],
    };
  }
  const operationId = randomUUID();
  try {
    const direct = await deps.proposals.executeDirect({bot,agentId,name,args,scope,projectId,operationId,connection});
    const status = direct.receipt?.status ?? "unknown";
    return {
      status: direct.status === "succeeded" ? "succeeded" : "partial",
      error: direct.status === "succeeded" ? null : direct.status === "unknown" ? "Check the original project change result; do not resend." : "PM did not apply the change.",
      operations: [{operationId,name,status,proposalId:direct.id}],
    };
  } catch (error) {
    return {
      status: "partial",
      error: `PM write failed: ${error instanceof Error ? error.message : String(error)}`,
      operations: [{ operationId, name, status: "unknown", proposalId: null }],
    };
  }
}

/** Exposed for tests: the tool a routine output maps to. */
export function routineOutputTool(routine: Routine, writeMode: PmWriteMode): string | null {
  if (routine.pmOutput.kind === "none" || writeMode === "read") return null;
  if (routine.pmOutput.kind === "comment") return "pm_create_comment";
  if (routine.pmOutput.kind === "task") return "pm_update_task";
  return routine.pmOutput.documentId ? "pm_save_document" : "pm_create_document";
}
