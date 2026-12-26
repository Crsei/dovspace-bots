import { randomUUID } from "node:crypto";
import { z } from "zod";
import { PmToolRecordSchema, type PmProject, type PmTarget, type PmTool, type PmToolRecord } from "../../shared/pm";
import {
  PmHttpError,
  requestJson,
  requireCredentials,
  type PmConnection,
} from "./connection";

const ToolListEnvelopeSchema = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string().default(""),
      write: z.boolean().default(false),
      capabilities: z.array(z.string()).default([]),
      available: z.boolean().default(true),
      denyReason: z.string().nullable().default(null),
      deniedReason: z.string().nullable().optional(),
      scope: z.string().nullable().default(null),
      inputSchema: z.unknown().optional(),
    }),
  ),
});

const QueryItemsSchema = z.object({
  nextCursor: z.string().nullable().optional(),
  items: z.array(z.object({ id: z.string(), entity: z.string().optional(), title: z.string().optional(), archived: z.boolean().optional() })),
});

export async function listTools(connection: PmConnection, workspaceId: string | null): Promise<PmTool[]> {
  requireCredentials(connection);
  const body = await requestJson(
    connection,
    workspaceId === null ? "/api/v1/agent-tools" : `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/agent-tools`,
  );
  return ToolListEnvelopeSchema.parse(body).tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    write: tool.write,
    capabilities: tool.capabilities,
    available: tool.available,
    denyReason: tool.denyReason ?? tool.deniedReason ?? null,
    scope: tool.scope,
    ...(tool.inputSchema === undefined ? {} : { inputSchema: tool.inputSchema }),
  }));
}

export interface PmToolCall {
  operationId?: string;
  name: string;
  arguments: unknown;
  target: PmTarget;
  timeoutMs?: number;
}

/** POST /agent-tools/call. No Chat correlation ids: PM records external execution. */
export async function callTool(connection: PmConnection, input: PmToolCall): Promise<PmToolRecord> {
  requireCredentials(connection);
  const body = await requestJson(
    connection,
    `/api/v1/workspaces/${encodeURIComponent(input.target.workspaceId)}/agent-tools/call`,
    {
      method: "POST",
      body: JSON.stringify({
        operationId: input.operationId ?? randomUUID(),
        name: input.name,
        arguments: input.arguments,
        target: input.target,
        executionRoot: "external",
      }),
    },
    input.timeoutMs ?? 30_000,
  );
  return parseRecord(body, input.name);
}

/** POST /agent-tools/result: inspect the original operation, never dispatch it again. */
export async function reconcileTool(
  connection: PmConnection,
  input: Required<Pick<PmToolCall, "operationId">> & PmToolCall,
): Promise<PmToolRecord> {
  requireCredentials(connection);
  const body = await requestJson(
    connection,
    `/api/v1/workspaces/${encodeURIComponent(input.target.workspaceId)}/agent-tools/result`,
    {
      method: "POST",
      body: JSON.stringify({
        operationId: input.operationId,
        name: input.name,
        arguments: input.arguments,
        target: input.target,
        executionRoot: "external",
      }),
    },
    input.timeoutMs ?? 20_000,
  );
  return parseRecord(body, input.name);
}

function parseRecord(body: unknown, name: string): PmToolRecord {
  const parsed = PmToolRecordSchema.safeParse(body);
  if (!parsed.success) {
    throw new PmHttpError(
      `PM returned an unrecognised tool record for ${name}.`,
      null,
      "pm_invalid_response",
      body,
    );
  }
  return parsed.data;
}

/**
 * Discover project names inside a workspace. PM's workspace list only carries
 * membership project ids, so this asks pm_query for project entities and falls
 * back to the ids when the actor does not have workspace-wide read scope.
 */
export async function discoverProjects(
  connection: PmConnection,
  workspace: { id: string; projectIds: string[] | null },
): Promise<PmProject[]> {
  const projects: PmProject[] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  do {
    try {
      const record = await callTool(connection, {
        name: "pm_query",
        target: { workspaceId: workspace.id, projectId: null },
        arguments: { entity: "project", projectId: null, query: null, after, limit: 20 },
      });
      if (record.status !== "succeeded") {
        throw new Error(record.error?.message ?? "PM could not list projects.");
      }
      const page = QueryItemsSchema.parse(record.result);
      for (const item of page.items) {
        if (!item.archived && (!item.entity || item.entity === "project")) projects.push({ id: item.id, name: item.title ?? item.id });
      }
      after = page.nextCursor ?? null;
    } catch (error) {
      if (workspace.projectIds === null) throw error;
      return workspace.projectIds.map((id) => ({ id, name: id }));
    }
    if (after && seen.has(after)) throw new Error("PM repeated a project page.");
    if (after) seen.add(after);
  } while (after);
  return projects;
}
