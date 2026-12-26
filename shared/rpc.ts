import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { CodeScanSchema, RunSchema } from "./run";
import { ChatTargetSchema } from "./chat-target";
import { HandoffStatusSchema } from "./handoff";
import { BotSchema, TeamSchema } from "./bot";
import { ProductProposalSchema } from "./product-proposal";
import {
  PmErrorSchema,
  PmProjectSchema,
  PmWriteModeSchema,
  PmWriteProposalStatusSchema,
} from "./pm";

export const botsStatusRpc = defineRpc({
  name: "bots.status",
  input: z.object({}),
  output: z.object({
    baseUrl: z.string(),
    configured: z.boolean(),
    local: z.boolean(),
    connected: z.boolean(),
    scheduler: z.boolean(),
  }),
});

export const botsConnectionStatusRpc = defineRpc({
  name: "bots.pm.connection-status",
  input: z.object({}),
  output: z.object({
    state: z.enum(["connected", "not-configured", "missing-url", "invalid-url", "auth-failed", "invalid-response", "unavailable"]),
    origin: z.string().nullable(),
    source: z.enum(["daemon", "plugin"]).nullable(),
    transport: z.enum(["local", "remote"]).nullable(),
    scheduler: z.boolean(),
  }),
});
export type BotsConnectionStatus = z.infer<typeof botsConnectionStatusRpc.output>;

export const botsPmWorkspacesRpc = defineRpc({
  name: "bots.pm.workspaces",
  input: z.object({ workspaceId: z.string().trim().min(1).optional() }),
  output: z.object({
    local: z.boolean(),
    workspaces: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        capabilities: z.array(z.string()),
        projectIds: z.array(z.string()).nullable(),
      }),
    ),
    /** Projects visible for the requested workspace, when it could be queried. */
    projects: z.array(PmProjectSchema),
    error: PmErrorSchema.nullable(),
  }),
});

export const botsPmItemsRpc = defineRpc({
  name: "bots.pm.items",
  input: z.object({
    botId: z.string().trim().min(1), workspaceId: z.string().trim().min(1).optional(),
    projectId: z.string().trim().min(1), entity: z.enum(["work_item", "document"]),
  }),
  output: z.object({ items: z.array(z.object({ id: z.string(), title: z.string() })) }),
});

const ChatSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.string(),
  archived: z.boolean().optional(),
  updatedAt: z.string(),
  routineId: z.string().nullable(),
});

export const botsChatStartRpc = defineRpc({
  name: "bots.chat.start",
  input: z.object({
    botId: z.string().trim().min(1),
    prompt: z.string().trim().min(1).max(20_000),
    target: ChatTargetSchema.optional(),
    textOnly: z.literal(true).optional(),
    /** Device drafts keep the same key until the host confirms creation. */
    requestKey: z.string().trim().min(1).max(300).optional(),
    agentId: z.string().trim().min(1).optional(),
  }).refine(input => !(input.textOnly && input.target), "Text-only chats cannot use a project."),
  output: z.object({
    agentId: z.string(),
    workspaceId: z.string(),
    botId: z.string(),
  }),
});

export const botsChatListRpc = defineRpc({
  name: "bots.chat.list",
  input: z.object({ botId: z.string().trim().min(1) }),
  output: z.object({ chats: z.array(ChatSummarySchema) }),
});

export const botsChatStopRpc = defineRpc({
  name: "bots.chat.stop",
  input: z.object({ agentId: z.string().trim().min(1) }),
  output: z.object({ ok: z.boolean() }),
});

export const botsPromptPreviewRpc = defineRpc({
  name: "bots.prompt.preview",
  input: z.object({ botId: z.string().trim().min(1) }),
  output: z.object({
    systemPrompt: z.string(),
    memory: z.object({ injectedLines: z.number(), injectedBytes: z.number(), truncated: z.boolean() }),
    snapshot: z.string().nullable(),
    error: PmErrorSchema.nullable(),
  }),
});

const MemoryFileSchema = z.object({
  name: z.string(),
  bytes: z.number().int().nonnegative(),
  lines: z.number().int().nonnegative(),
  topic: z.boolean(),
});

export const botsMemoryListRpc = defineRpc({
  name: "bots.memory.list",
  input: z.object({ botId: z.string().trim().min(1) }),
  output: z.object({
    folder: z.string(),
    files: z.array(MemoryFileSchema),
    injectedLines: z.number().int().nonnegative(),
    injectedBytes: z.number().int().nonnegative(),
    truncated: z.boolean(),
  }),
});

export const botsMemoryReadRpc = defineRpc({
  name: "bots.memory.read",
  input: z.object({ botId: z.string().trim().min(1), name: z.string().trim().min(1) }),
  output: z.object({ text: z.string(), revision: z.string().nullable() }),
});

export const botsMemoryWriteRpc = defineRpc({
  name: "bots.memory.write",
  input: z.object({
    botId: z.string().trim().min(1),
    name: z.string().trim().min(1),
    text: z.string().max(2 * 1024 * 1024),
    /** Null creates the file; an existing file must match. */
    expectedRevision: z.string().nullable(),
  }),
  output: z.object({ ok: z.boolean(), revision: z.string().nullable() }),
});

export const botsMemoryDeleteRpc = defineRpc({
  name: "bots.memory.delete",
  input: z.object({
    botId: z.string().trim().min(1),
    name: z.string().trim().min(1),
    expectedRevision: z.string().nullable(),
  }),
  output: z.object({ ok: z.boolean() }),
});

export const botsMemoryHistoryRpc = defineRpc({
  name: "bots.memory.history",
  input: z.object({ botId: z.string().trim().min(1) }),
  output: z.object({
    entries: z.array(
      z.object({
        id: z.string(),
        at: z.string(),
        by: z.enum(["app", "chat", "undo"]),
        file: z.string(),
        canUndo: z.boolean(),
        added: z.number().int().nonnegative(),
        removed: z.number().int().nonnegative(),
      }),
    ),
  }),
});

export const botsMemoryUndoRpc = defineRpc({
  name: "bots.memory.undo",
  input: z.object({ botId: z.string().trim().min(1), id: z.string().trim().min(1) }),
  output: z.object({ ok: z.boolean() }),
});

export const botsMemoryLogRpc = defineRpc({
  name: "bots.memory.log",
  input: z.object({
    botId: z.string().trim().min(1),
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  }),
  output: z.object({
    days: z.array(z.object({ day: z.string(), lines: z.number().int().nonnegative() })),
    text: z.string().nullable(),
  }),
});

export const botsMemoryLogDeleteRpc = defineRpc({
  name: "bots.memory.log.delete",
  input: z.object({ botId: z.string().trim().min(1), day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }),
  output: z.object({ ok: z.boolean() }),
});

const visibleRun = RunSchema.pick({id:true, startedAt:true, trigger:true, status:true});
const historyRun = visibleRun.extend({ agentId: z.string().nullable().optional() });

export const botsRoutineStatusRpc = defineRpc({
  name: "bots.routines.status",
  input: z.object({}),
  output: z.object({
    scheduler: z.boolean(),
    timeZone: z.string().optional(),
    routines: z.record(z.string(), z.object({
      lastRunAt: z.string().nullable().optional(),
      runs: z.array(historyRun),
      scan: CodeScanSchema.optional(),
    })),
  }),
});

export const botsRoutineRunNowRpc = defineRpc({
  name: "bots.routines.run_now",
  input: z.object({
    botId: z.string().trim().min(1),
    routineId: z.string().trim().min(1),
    requestKey: z.string().trim().min(1).max(300).optional(),
  }),
  output: z.object({ run: visibleRun }),
});

export const botsRoutineCancelRpc = defineRpc({
  name: "bots.routines.cancel",
  input: z.object({
    botId: z.string().trim().min(1),
    routineId: z.string().trim().min(1),
    runId: z.string().trim().min(1),
  }),
  output: z.object({ run: visibleRun, sessionReopened: z.boolean() }),
});

export const botsRoutineWebhookRpc = defineRpc({
  name: "bots.routines.webhook",
  input: z.object({ routineId: z.string().trim().min(1), rotate: z.boolean().default(false) }),
  output: z.object({ url: z.string() }),
});

export const botsProposalsListRpc = defineRpc({
  name: "bots.proposals.list",
  input: z.object({
    botId: z.string().trim().min(1).optional(),
    status: PmWriteProposalStatusSchema.optional(),
  }),
  output: z.object({ proposals: z.array(ProductProposalSchema) }),
});

export const botsProposalGetRpc = defineRpc({
  name: "bots.proposals.get",
  input: z.object({ id: z.string().trim().min(1) }),
  output: z.object({ proposal: ProductProposalSchema.nullable() }),
});

export const botsProposalApproveRpc = defineRpc({
  name: "bots.proposals.approve",
  input: z.object({ id: z.string().trim().min(1) }),
  output: z.object({ proposal: ProductProposalSchema }),
});

export const botsProposalRejectRpc = defineRpc({
  name: "bots.proposals.reject",
  input: z.object({ id: z.string().trim().min(1) }),
  output: z.object({ proposal: ProductProposalSchema }),
});

export const botsProposalReconcileRpc = defineRpc({
  name: "bots.proposals.reconcile",
  input: z.object({ id: z.string().trim().min(1) }),
  output: z.object({ proposal: ProductProposalSchema }),
});

export const botsHandoffStatusRpc = defineRpc({
  name: "bots.handoffs.status",
  input: z.object({
    requesterAgentId: z.string().trim().min(1),
    targetAgentId: z.string().trim().min(1),
  }),
  output: z.object({ status: HandoffStatusSchema.nullable() }),
});

export const botsEventsStatusRpc = defineRpc({
  name: "bots.events.status",
  input: z.object({}),
  output: z.object({
    connections: z.record(z.string(),z.enum(["idle","connecting","connected","error","stale"])),
  }),
});

export const botsShareExportRpc = defineRpc({
  name: "bots.share.export",
  input: z.object({ botId: z.string().trim().min(1), includeMemory: z.boolean().default(false) }),
  output: z.object({ json: z.string() }),
});

export const botsShareImportRpc = defineRpc({
  name: "bots.share.import",
  input: z.object({ json: z.string().max(5_000_000) }),
  output: z.object({ bot: BotSchema }),
});

export const botsShareExportTeamRpc = defineRpc({
  name: "bots.share.export_team",
  input: z.object({
    botIds: z.array(z.string().trim().min(1)).min(1).max(50),
    includeMemory: z.boolean().default(false),
  }),
  output: z.object({ json: z.string() }),
});

export const botsShareImportTeamRpc = defineRpc({
  name: "bots.share.import_team",
  input: z.object({ json: z.string().max(20_000_000) }),
  output: z.object({ bots: z.array(BotSchema), teams: z.array(TeamSchema) }),
});

export const botsWorkspaceOverviewRpc = defineRpc({
  name: "bots.workspace.overview",
  input: z.object({
    botId: z.string().trim().min(1),
    workspaceId: z.string().trim().min(1).optional(),
    projectId: z.string().trim().min(1).nullable().default(null),
  }),
  output: z.object({
    botId: z.string(),
    workspaceId: z.string().nullable(),
    projectId: z.string().nullable(),
    projects: z.array(PmProjectSchema),
    tasks: z.array(
      z.object({
        id: z.string(),
        title: z.string().default(""),
        entity: z.string().default(""),
        status: z.string().nullable().default(null),
        projectId: z.string().nullable().default(null),
        revision: z.string().nullable().default(null),
      }),
    ),
    error: PmErrorSchema.nullable(),
  }),
});

export const botsProposalRetryRpc = defineRpc({
  name: "bots.proposals.retry",
  input: z.object({ id: z.string().trim().min(1) }),
  output: z.object({ proposal: ProductProposalSchema }),
});

export type BotsStatus = z.infer<typeof botsStatusRpc.output>;
export type BotsWorkspaceOverview = z.infer<typeof botsWorkspaceOverviewRpc.output>;
export type BotsPmWorkspaces = z.infer<typeof botsPmWorkspacesRpc.output>;
export type BotsChatList = z.infer<typeof botsChatListRpc.output>;
export type BotRunStatus = z.infer<typeof botsRoutineStatusRpc.output>;
export type PmWriteModeValue = z.infer<typeof PmWriteModeSchema>;
