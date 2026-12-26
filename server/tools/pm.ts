import { z } from "zod";
import { NOTE_CARD, NoteCardSchema, proposalRisk } from "../../shared/cards";
import { recordSummary, scopeAllows, type PmTarget } from "../../shared/pm";
import { appendCard } from "../timeline";
import { listWorkspaces } from "../pm/connection";
import { decisionPrompt } from "../pm/product-decisions";
import { defineTool, type McpTool, type ToolCaller } from "./types";

const ProposeInput = z.object({
  name: z.string().trim().min(1).max(100).describe("PM write tool name from the catalog."),
  arguments: z.unknown().describe("The PM tool arguments exactly as its schema requires."),
  summary: z.string().trim().min(1).max(300).describe("One line the user sees on the approval card."),
  preview: z.string().max(8000).nullable().default(null).describe("Optional human-readable diff or summary."),
  workspaceId: z.string().trim().min(1).optional().describe("PM workspace ID from list_pm_workspaces."),
  projectId: z.string().trim().min(1).nullable().default(null).describe("Project target; defaults to the bot's project."),
});

const ReceiptInput = z
  .object({
    proposalId: z.string().trim().min(1).optional(),
    operationId: z.string().trim().min(1).optional(),
  })
  .refine((value) => Boolean(value.proposalId || value.operationId), "Give a proposalId or an operationId.");

const CardInput = z.object({
  text: z.string().trim().min(1).max(4000),
});

export function canReportProgress(caller: ToolCaller) {
  return !!caller.linkedTaskId && caller.mode !== "read" && caller.bot.writeMode !== "read" &&
    !!caller.scope.workspaceId && !caller.scope.allWorkspaces && !!caller.scope.defaultProjectId &&
    caller.scope.projectIds.length === 1 && caller.scope.projectIds[0] === caller.scope.defaultProjectId;
}

// External PM calls don't carry a Chat thread. Enforce the linked target and
// the originating bot conversation for both a direct write and an approval.
export async function assertProgressTarget(caller: ToolCaller, target: PmTarget, args: unknown) {
  const parsed = z.object({
    projectId: z.string(), taskId: z.string(), previous: z.object({ operationId: z.string() }).nullable(),
  }).safeParse(args);
  if (!canReportProgress(caller) || !parsed.success || target.workspaceId !== caller.scope.workspaceId ||
      target.projectId !== caller.scope.defaultProjectId || parsed.data.projectId !== target.projectId ||
      parsed.data.taskId !== caller.linkedTaskId) throw new Error("Progress requires this chat's linked task.");
  const previous = parsed.data.previous;
  if (!previous) return;
  const writes = await caller.proposals.list({ botId: caller.bot.id });
  if (!writes.some(row => row.agentId === caller.agentId && row.operationId === previous.operationId &&
    row.toolName === "pm_report_progress" && row.status === "succeeded" &&
    row.target.workspaceId === target.workspaceId && row.target.projectId === target.projectId)) {
    throw new Error("Use this chat's last confirmed progress receipt.");
  }
}

export const pmTools = [
  defineTool({
    name: "read_task_decisions",
    description: "Refresh the active product decisions of this linked task. Superseded decisions are not current. No arguments.",
    input: z.strictObject({}),
    available: caller => !!caller.linkedTaskId && !!caller.scope.workspaceId && !!caller.scope.defaultProjectId &&
      !caller.scope.allWorkspaces && caller.scope.projectIds.length === 1 && caller.scope.projectIds[0] === caller.scope.defaultProjectId,
    async run(_input, caller) {
      const { workspaceId, defaultProjectId: projectId } = caller.scope;
      if (!workspaceId || !projectId || !caller.linkedTaskId) throw new Error("No linked task.");
      return decisionPrompt(await caller.bridge.connection(), { workspaceId, projectId }, caller.linkedTaskId);
    },
  }),
  defineTool({
    name: "list_pm_workspaces",
    description: "List all local PM workspaces. Use a workspace ID from this list as target.workspaceId in PM tools.",
    input: z.object({}),
    available: caller => !!caller.scope.allWorkspaces,
    async run(_input, caller) {
      const connection = await caller.bridge.connection();
      if (!connection.socketPath) throw new Error("The local PM development connection is no longer available.");
      return JSON.stringify((await listWorkspaces(connection)).map(({ id, name }) => ({ id, name })));
    },
  }),
  defineTool({
    name: "describe_pm_write",
    description: "Inspect the allowed project changes or one change's exact PM input schema. This never submits a write. With a name, use the schema's arguments object in propose_pm_write.",
    input: z.object({name:z.string().trim().min(1).optional()}),
    available: caller => caller.mode !== "read" && (!!caller.scope.allWorkspaces || caller.scope.projectIds.length > 0),
    async run({name},caller) {
      const {tools}=await caller.bridge.tools(caller.scope);
      const writable=tools.filter(tool=>tool.write&&tool.available&&(tool.name !== "pm_report_progress" || canReportProgress(caller)));
      if (!name) return JSON.stringify(writable.map(tool=>tool.name));
      const tool=writable.find(tool=>tool.name===name);
      if (!tool?.inputSchema) throw new Error("No available project change has that name and schema.");
      return JSON.stringify({name:tool.name,description:tool.description,inputSchema:tool.inputSchema});
    },
  }),
  defineTool({
    name: "propose_pm_write",
    description:
      "Ask the user to approve one PM write. First inspect describe_pm_write for its required arguments, including null placeholders. Only approval submits it to PM.",
    input: ProposeInput,
    available: (caller) => !caller.localPm && caller.mode !== "read",
    async run(args, caller) {
      if (args.name === "pm_report_progress") await assertProgressTarget(caller, {
        workspaceId: args.workspaceId ?? caller.scope.workspaceId ?? "",
        projectId: args.projectId ?? caller.scope.defaultProjectId,
      }, args.arguments);
      const proposal = await caller.proposals.create({
        bot: caller.bot,
        agentId: caller.agentId,
        name: args.name,
        args: args.arguments,
        summary: args.summary,
        preview: args.preview,
        projectId: args.projectId,
        ...(args.workspaceId ? { workspaceId: args.workspaceId } : {}),
        scope: caller.scope,
      });
      const risk = proposalRisk(proposal.toolName);
      return [
        `Proposal ${proposal.id} created for ${proposal.toolName} (${risk}) on ${proposal.target.projectId ?? "workspace"}.`,
        `Status: ${proposal.status}. The user must approve it before PM changes.`,
        "Do not claim the change happened. Tell the user which card to review.",
      ].join("\n");
    },
  }),
  defineTool({
    name: "check_pm_receipt",
    description:
      "Read the current state of a PM write proposal or reconcile an unknown result. Never resend a write: this only reads PM's original operation.",
    input: ReceiptInput,
    async run(args, caller) {
      const proposals = await caller.proposals.list({ botId: caller.bot.id });
      const proposal = args.proposalId
        ? proposals.find((candidate) => candidate.id === args.proposalId)
        : proposals.find((candidate) => candidate.operationId === args.operationId);
      if (!proposal || !scopeAllows(caller.scope,proposal.target) || proposal.agentId !== caller.agentId) return "No proposal with that id is stored for this chat.";
      if (proposal.status === "pending") {
        return `Proposal ${proposal.id} is waiting for the user. No PM write has run.`;
      }
      if (proposal.status === "rejected") {
        return `Proposal ${proposal.id} was rejected. No PM write ran.`;
      }
      if (proposal.status === "unknown" || proposal.status === "executing") {
        const reconciled = await caller.proposals.reconcile(proposal.id);
        return `Proposal ${reconciled.id} is ${reconciled.status} after reconciliation. ${reconciled.error?.message ?? ""}`.trim();
      }
      if (proposal.status === "succeeded" && proposal.receipt) {
        return `Proposal ${proposal.id} succeeded.\n${recordSummary(proposal.receipt)}`;
      }
      if (proposal.status === "failed") {
        return `Proposal ${proposal.id} failed: ${proposal.error?.code ?? "unknown"} ${proposal.error?.message ?? ""}`.trim();
      }
      return `Proposal ${proposal.id} is ${proposal.status}.`;
    },
  }),
  defineTool({
    name: "show_card",
    description: "Show a short note card in this chat. Use it for structured source notes; it cannot approve writes.",
    input: CardInput,
    async run(args, caller) {
      await appendCard(caller.paseo, caller.agentId, {
        ...NOTE_CARD,
        data: NoteCardSchema.parse({ text: args.text }),
      });
      return "Card shown.";
    },
  }),
];

/** Build one MCP tool for a PM catalog entry. */
export function pmCatalogTool(input: {
  name: string;
  description: string;
  write: boolean;
  inputSchema: unknown;
  run(args: unknown, caller: ToolCaller): Promise<string>;
}): McpTool {
  const schema =
    input.inputSchema && typeof input.inputSchema === "object"
      ? (input.inputSchema as Record<string, unknown>)
      : { type: "object", additionalProperties: true };
  return {
    name: input.name,
    description: input.description,
    inputSchema: schema,
    run: input.run,
  };
}

/** Unwrap either PM's `{target, arguments}` envelope or bare arguments. */
export function unwrapPmArguments(
  raw: unknown,
  scope: { workspaceId: string | null; projectIds: string[]; defaultProjectId: string | null },
): { args: unknown; target: PmTarget } {
  if (raw && typeof raw === "object" && "target" in raw && !("arguments" in raw)) {
    throw new Error('Keep "target" at the top level and move the tool inputs into a separate "arguments" object. The request was not sent.');
  }
  if (raw && typeof raw === "object" && "arguments" in raw) {
    const value = raw as { arguments?: unknown; target?: { workspaceId?: string; projectId?: string | null } };
    const workspaceId = value.target?.workspaceId ?? scope.workspaceId ?? "";
    const projectId = value.target && "projectId" in value.target
      ? (value.target.projectId ?? null)
      : workspaceId === scope.workspaceId ? scope.defaultProjectId : null;
    return {
      args: value.arguments,
      target: {
        workspaceId,
        projectId,
      },
    };
  }
  return {
    args: raw ?? {},
    target: {
      workspaceId: scope.workspaceId ?? "",
      projectId: scope.defaultProjectId,
    },
  };
}
