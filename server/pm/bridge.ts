import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  isProvenUnsent,
  normalizeScope,
  resolveTarget,
  type PmScope,
  type PmTarget,
  type PmTool,
  type PmToolRecord,
  type PmWriteMode,
} from "../../shared/pm";
import type { PmProject } from "../../shared/pm";
import { PmHttpError, isScopeStale, toPmError, type PmConnection } from "./connection";
import { ToolCatalog, findTool } from "./catalog";
import { callTool, discoverProjects, reconcileTool } from "./client";

const QueryResultSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      entity: z.string().optional(),
      title: z.string().optional(),
      status: z.string().optional(),
      revision: z.string().optional(),
    }),
  ),
  nextCursor: z.string().nullable().optional(),
});

export interface PmCallOptions {
  scope: PmScope;
  writeMode: PmWriteMode;
  timeoutMs?: number;
}

export interface PmWriteResult {
  record: PmToolRecord;
}

function isRetryableRead(error: unknown): boolean {
  if (!(error instanceof PmHttpError)) return true;
  return error.status === null || error.status >= 500;
}

/** PM tool execution with scope enforcement, caching and operation-id discipline. */
export class PmBridge {
  private readonly snapshots = new Map<
    string,
    { at: number; text: string | null; error: { code: string; message: string } | null }
  >();

  constructor(
    readonly catalog: ToolCatalog,
    private readonly connectionSource: () => Promise<PmConnection>,
  ) {}

  connection(): Promise<PmConnection> {
    return this.connectionSource();
  }

  async tools(scope: PmScope, workspaceId?: string, connection?: PmConnection): Promise<{ connection: PmConnection; tools: PmTool[] }> {
    connection ??= await this.connection();
    if (scope.allWorkspaces && !connection.socketPath) throw new Error("The local PM development connection is no longer available.");
    if (!scope.allWorkspaces && !scope.workspaceId) throw new Error("This bot has no PM workspace.");
    const result = await this.catalog.tools(connection, workspaceId ?? (scope.allWorkspaces ? null : scope.workspaceId));
    return { connection, tools: result.tools };
  }

  async read(
    scope: PmScope,
    name: string,
    args: unknown,
    requestedProjectId: string | null | undefined,
    timeoutMs?: number,
    workspaceId?: string,
  ): Promise<{ record: PmToolRecord; tool: PmTool; target: PmTarget }> {
    const target = resolveTarget(scope, requestedProjectId, { write: false, ...(workspaceId ? { workspaceId } : {}) });
    const { connection, tools } = await this.tools(scope, target.workspaceId);
    const tool = findTool(tools, name);
    if (!tool) throw new Error(`PM tool ${name} is not in the current catalog.`);
    if (tool.write) throw new Error("A project write cannot be submitted as a read.");
    if (!tool.available) throw new Error(tool.denyReason ?? `PM tool ${name} is unavailable to this identity.`);
    const operationId = randomUUID();
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const record = await callTool(connection, {
          operationId,
          name,
          arguments: args,
          target,
          ...(timeoutMs ? { timeoutMs } : {}),
        });
        if (record.operationId !== operationId || record.name !== name) throw new Error("PM returned a different operation.");
        return { record, tool, target };
      } catch (error) {
        lastError = error;
        if (isScopeStale(error)) {
          this.catalog.invalidate(target.workspaceId);
          this.snapshots.clear();
        }
        // Delivery is read-authorized but emits an audit receipt. Never re-export on a lost response.
        if (name === "pm_knowledge_deliver" && isRetryableRead(error)) {
          const receipt = await reconcileTool(connection, { operationId, name, arguments: args, target }).catch(() => null);
          const state = receipt?.operationId === operationId ? receipt.status : "unknown";
          throw new Error(`PM knowledge export ${operationId}: ${state}. No usable response; check the original receipt, do not resend.`);
        }
        if (!isRetryableRead(error) || attempt === 1) throw error;
      }
    }
    throw lastError;
  }

  async write(
    scope: PmScope,
    writeMode: PmWriteMode,
    name: string,
    args: unknown,
    requestedProjectId: string | null | undefined,
    options: { operationId?: string; timeoutMs?: number; workspaceId?: string; connection?: PmConnection } = {},
  ): Promise<PmWriteResult & { tool: PmTool; target: PmTarget }> {
    if (writeMode !== "write") throw new Error("This bot's write policy does not allow direct PM writes.");
    const target = resolveTarget(scope, requestedProjectId, { write: true, ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}) });
    const { connection, tools } = await this.tools(scope, target.workspaceId, options.connection);
    const tool = findTool(tools, name);
    if (!tool) throw new Error(`PM tool ${name} is not in the current catalog.`);
    if (!tool.write) throw new Error(`PM tool ${name} is a read tool; use pm_read instead.`);
    if (!tool.available) throw new Error(tool.denyReason ?? `PM tool ${name} is unavailable to this identity.`);
    try {
      const record = await callTool(connection, {
        operationId: options.operationId ?? randomUUID(),
        name,
        arguments: args,
        target,
        timeoutMs: options.timeoutMs ?? 30_000,
      });
      return { record, tool, target };
    } catch (error) {
      if (isScopeStale(error)) {
        this.catalog.invalidate(target.workspaceId);
        this.snapshots.clear();
      }
      throw error;
    }
  }

  async reconcile(input: {
    target: PmTarget;
    name: string;
    arguments: unknown;
    operationId: string;
  }): Promise<PmToolRecord> {
    const connection = await this.connection();
    try {
      return await reconcileTool(connection, input);
    } catch (error) {
      if (isScopeStale(error)) {
        this.catalog.invalidate(input.target.workspaceId);
        this.snapshots.clear();
      }
      throw error;
    }
  }

  async projects(workspace: { id: string; projectIds: string[] | null }): Promise<PmProject[]> {
    const connection = await this.connection();
    return discoverProjects(connection, workspace);
  }

  /** A compact, bounded snapshot for the prompt; successes cache for 60 seconds. */
  async snapshot(scope: PmScope): Promise<{ text: string | null; error: { code: string; message: string } | null }> {
    const normalized = normalizeScope(scope);
    if (!normalized.workspaceId) return { text: null, error: { code: "pm_scope_missing", message: "No PM workspace is selected." } };
    const key = `${normalized.workspaceId}\0${normalized.projectIds.join(",")}\0${normalized.defaultProjectId ?? ""}`;
    const cached = this.snapshots.get(key);
    if (cached && Date.now() - cached.at < (cached.error ? 10_000 : 60_000)) {
      return { text: cached.text, error: cached.error };
    }
    const projectIds = normalized.projectIds.length ? normalized.projectIds : [null];
    const lines: string[] = [`PM workspace ${normalized.workspaceId}`, `Snapshot ${new Date().toISOString()}`];
    try {
      for (const projectId of projectIds.slice(0, 8)) {
        const result = await this.read(
          normalized,
          "pm_query",
          { entity: null, projectId, query: null, after: null, limit: 5 },
          projectId,
          4_000,
        );
        const heading = projectId ?? "workspace";
        if (result.record.status !== "succeeded") {
          lines.push(`- ${heading}: ${result.record.error?.code ?? result.record.status}`);
          continue;
        }
        const parsed = QueryResultSchema.safeParse(result.record.result);
        lines.push(`- ${heading}:`);
        if (!parsed.success) {
          lines.push("  - (result shape not recognised)");
          continue;
        }
        for (const item of parsed.data.items.slice(0, 5)) {
          lines.push(
            `  - ${item.id}${item.entity ? ` [${item.entity}]` : ""}${item.title ? ` ${item.title}` : ""}${item.status ? ` (${item.status})` : ""}`,
          );
        }
        if (parsed.data.items.length === 0) lines.push("  - no recent items");
      }
      const text = lines.join("\n");
      this.snapshots.set(key, { at: Date.now(), text, error: null });
      return { text, error: null };
    } catch (error) {
      const failure = toPmError(error);
      this.snapshots.set(key, { at: Date.now(), text: null, error: failure });
      return { text: null, error: failure };
    }
  }
}

/** Record a direct write's outcome. Unknown results are never retried. */
export function writeCertainty(record: PmToolRecord): "succeeded" | "failed" | "unknown" {
  if (record.status === "succeeded") return "succeeded";
  if (record.status === "failed" && isProvenUnsent(record)) return "failed";
  if (record.status === "failed") return "unknown";
  return "unknown";
}
