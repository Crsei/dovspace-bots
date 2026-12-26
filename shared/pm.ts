import { z } from "zod";

/** Metadata key carrying the PM scope snapshot a chat was created with. */
export const PM_SCOPE_METADATA = "dovspace-bots.pm";
export const PM_TOOL_SERVER = "dovspace-bots";

export const PmErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
});
export type PmError = z.infer<typeof PmErrorSchema>;

export const PmActorSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
});
export type PmActor = z.infer<typeof PmActorSchema>;

export const PmWorkspaceSchema = z.object({
  id: z.string(),
  name: z.string(),
  capabilities: z.array(z.string()).default([]),
  /** Null means workspace-wide membership; otherwise only these projects are authorized. */
  projectIds: z.array(z.string()).nullable().default(null),
});
export type PmWorkspace = z.infer<typeof PmWorkspaceSchema>;

/** A PM project from the discovery query; IDs are the stable target project ids. */
export const PmProjectSchema = z.object({
  id: z.string(),
  name: z.string().default(""),
});
export type PmProject = z.infer<typeof PmProjectSchema>;

export const PmScopeSchema = z.object({
  /** Preferred workspace for local chats; fixed workspace for scoped runs. */
  workspaceId: z.string().nullable().default(null),
  /** Projects the bot may target. Empty means workspace scope for reads only. */
  projectIds: z.array(z.string()).default([]),
  defaultProjectId: z.string().nullable().default(null),
  /** When the explicit run scope or saved PM defaults were recorded. */
  snapshotAt: z.string().default(""),
});
/** Only the daemon can grant local access. Neither flag survives persistence. */
export type PmScope = z.infer<typeof PmScopeSchema> & { allWorkspaces?: true; localProject?: true };

export const EMPTY_PM_SCOPE: PmScope = PmScopeSchema.parse({});

export const PmToolSchema = z.object({
  name: z.string(),
  description: z.string().default(""),
  write: z.boolean().default(false),
  capabilities: z.array(z.string()).default([]),
  available: z.boolean().default(true),
  denyReason: z.string().nullable().default(null),
  scope: z.string().nullable().default(null),
  inputSchema: z.unknown().optional(),
});
export type PmTool = z.infer<typeof PmToolSchema>;

export const PmToolStatusSchema = z.enum([
  "pending_approval",
  "running",
  "succeeded",
  "failed",
  "unknown",
]);

export const PmToolRecordSchema = z.object({
  operationId: z.string(),
  name: z.string(),
  status: PmToolStatusSchema,
  result: z.unknown().nullable().default(null),
  error: PmErrorSchema.nullable().default(null),
  visibility: z.string().optional(),
  certainty: z
    .object({
      dispatch: z.enum(["not_sent", "possibly_sent"]).optional(),
      evidence: z.string().optional(),
    })
    .optional(),
  commandIds: z.array(z.string()).optional(),
  target: z.object({ workspaceId: z.string(), projectId: z.string().nullable() }).optional(),
  workspaceId: z.string().nullable().optional(),
  createdAt: z.string().optional(),
  finishedAt: z.string().nullable().optional(),
});
export type PmToolRecord = z.infer<typeof PmToolRecordSchema>;

export const PmTargetSchema = z.object({
  workspaceId: z.string(),
  projectId: z.string().nullable(),
});
export type PmTarget = z.infer<typeof PmTargetSchema>;

/** The exact body PM's external execution endpoint accepts. */
export const PmToolRequestSchema = z.object({
  operationId: z.uuid(),
  name: z.string().min(1).max(100),
  arguments: z.unknown(),
  target: PmTargetSchema,
  executionRoot: z.literal("external"),
});
export type PmToolRequest = z.infer<typeof PmToolRequestSchema>;

export const PmWriteModeSchema = z.enum(["read", "propose", "write"]);
export type PmWriteMode = z.infer<typeof PmWriteModeSchema>;

export const PmWriteProposalStatusSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  "executing",
  "succeeded",
  "failed",
  "unknown",
]);
export type PmWriteProposalStatus = z.infer<typeof PmWriteProposalStatusSchema>;

export const PmWriteProposalSchema = z.object({
  id: z.string(),
  botId: z.string(),
  agentId: z.string(),
  operationId: z.uuid(),
  target: PmTargetSchema,
  toolName: z.string(),
  arguments: z.unknown(),
  summary: z.string(),
  preview: z.string().nullable().default(null),
  status: PmWriteProposalStatusSchema,
  receipt: PmToolRecordSchema.nullable().default(null),
  error: PmErrorSchema.nullable().default(null),
  createdAt: z.string(),
  expiresAt: z.string(),
  resolvedAt: z.string().nullable().default(null),
  decision: z.object({kind:z.enum(["approved","rejected"]),at:z.string()}).optional(),
  retryProposalId: z.string().nullable().optional(),
});
export type PmWriteProposal = z.infer<typeof PmWriteProposalSchema>;

export function normalizeScope(scope: PmScope | null | undefined): PmScope {
  if (!scope) return { ...EMPTY_PM_SCOPE };
  const projectIds = [...new Set(scope.projectIds.filter(Boolean))];
  return {
    workspaceId: scope.workspaceId || null,
    projectIds,
    defaultProjectId:
      scope.defaultProjectId && projectIds.includes(scope.defaultProjectId)
        ? scope.defaultProjectId
        : projectIds[0] ?? null,
    snapshotAt: scope.snapshotAt || "",
    ...(scope.allWorkspaces ? { allWorkspaces: true as const } : {}),
  };
}

/** Whether a target is inside a bot's stored scope. Read tools may use workspace scope. */
export function scopeAllows(
  scope: PmScope,
  target: Pick<PmTarget, "workspaceId" | "projectId">,
): boolean {
  if (scope.allWorkspaces) return Boolean(target.workspaceId);
  if (!scope.workspaceId || scope.workspaceId !== target.workspaceId) return false;
  if (target.projectId === null) return scope.projectIds.length === 0;
  return scope.projectIds.includes(target.projectId);
}

/** Resolve a concrete PM target; project writes never infer a cross-workspace default. */
export function resolveTarget(
  scope: PmScope,
  requestedProjectId: string | null | undefined,
  options: { write: boolean; workspaceId?: string },
): PmTarget {
  const normalized = normalizeScope(scope);
  const workspaceId = options.workspaceId ?? normalized.workspaceId;
  if (!workspaceId) throw new Error("Specify the PM workspace in the tool target.");
  if (!normalized.allWorkspaces && workspaceId !== normalized.workspaceId) {
    throw new Error("The tool target names a different PM workspace than this chat's scope.");
  }
  const projectId = requestedProjectId === undefined
    ? (workspaceId === normalized.workspaceId ? normalized.defaultProjectId : null)
    : requestedProjectId;
  if (projectId === null) {
    if (options.write) throw new Error("PM writes need an explicit project target. Choose a project on the bot or in the tool call.");
    if (!normalized.allWorkspaces && normalized.projectIds.length > 0) {
      throw new Error("Workspace-wide PM reads are outside this bot's project scope.");
    }
    return { workspaceId, projectId: null };
  }
  if (!normalized.allWorkspaces && !normalized.projectIds.includes(projectId)) {
    throw new Error(
      `Project ${projectId} is outside this bot's PM scope (${normalized.projectIds.join(", ") || "workspace only"}).`,
    );
  }
  return { workspaceId, projectId };
}

/** The intersection used when one bot hands work to another. Same workspace only. */
export function intersectScopes(left: PmScope, right: PmScope): PmScope | null {
  if (!left.workspaceId || left.workspaceId !== right.workspaceId) return null;
  const projectIds = left.projectIds.filter((id) => right.projectIds.includes(id));
  return {
    workspaceId: left.workspaceId,
    projectIds,
    defaultProjectId: projectIds[0] ?? null,
    snapshotAt: new Date().toISOString(),
  };
}

/** True when the bot can write directly; propose/read modes must not expose write tools. */
export function exposesWriteTools(mode: PmWriteMode): boolean {
  return mode === "write";
}

export function exposesProposeTool(mode: PmWriteMode): boolean {
  return mode === "propose";
}

/** Whether a failed PM record is proven not to have been submitted. */
export function isProvenUnsent(record: PmToolRecord): boolean {
  return record.status === "failed" && record.certainty?.dispatch === "not_sent";
}

/** A compact human summary of a record for an MCP text result or a receipt card. */
export function recordSummary(record: PmToolRecord): string {
  if (record.status === "succeeded") {
    const text = record.result === null ? "No result body." : JSON.stringify(record.result, null, 2);
    return text.length > 12_000 ? `${text.slice(0, 12_000)}\n[truncated]` : text;
  }
  const reason = record.error ? `${record.error.code}: ${record.error.message}` : "no error message";
  return `PM ${record.name} ${record.status} (${reason})`;
}
