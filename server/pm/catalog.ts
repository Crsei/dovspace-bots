import { createHash } from "node:crypto";
import type { PmScope, PmTool, PmWriteMode } from "../../shared/pm";
import { listTools } from "./client";
import type { PmConnection } from "./connection";

const CACHE_MS = 60_000;

export interface CatalogResult {
  tools: PmTool[];
  cachedAt: string;
}

function cacheKey(connection: PmConnection, workspaceId: string | null): string {
  const credential = createHash("sha256")
    .update(connection.socketPath ?? connection.token ?? connection.cookie ?? "none")
    .digest("hex")
    .slice(0, 8);
  return `${connection.baseUrl}\0${workspaceId}\0${credential}`;
}

/**
 * The PM tool directory, cached for 60 seconds per workspace and credential.
 * A failed authorization drops the entry instead of serving stale capabilities.
 */
export class ToolCatalog {
  private readonly entries = new Map<string, { at: number; tools: PmTool[] }>();
  private readonly loading = new Map<string, Promise<CatalogResult>>();

  invalidate(workspaceId?: string): void {
    if (!workspaceId) {
      this.entries.clear();
      return;
    }
    for (const key of this.entries.keys()) {
      if (key.split("\0")[1] === workspaceId) this.entries.delete(key);
    }
  }

  async tools(connection: PmConnection, workspaceId: string | null): Promise<CatalogResult> {
    const key = cacheKey(connection, workspaceId);
    const cached = this.entries.get(key);
    if (cached && Date.now() - cached.at < CACHE_MS) {
      return { tools: cached.tools, cachedAt: new Date(cached.at).toISOString() };
    }
    const pending = this.loading.get(key);
    if (pending) return pending;
    const load = (async () => {
      try {
        const tools = await listTools(connection, workspaceId);
        const at = Date.now();
        this.entries.set(key, { at, tools });
        return { tools, cachedAt: new Date(at).toISOString() };
      } catch (error) {
        this.entries.delete(key);
        throw error;
      } finally {
        this.loading.delete(key);
      }
    })();
    this.loading.set(key, load);
    return load;
  }
}

/** Tools the current write policy and scope may offer to the agent. */
export function exposedTools(
  tools: readonly PmTool[],
  mode: PmWriteMode,
  scope: PmScope,
): PmTool[] {
  return tools.filter((tool) => {
    if (!tool.available) return false;
    if (tool.write && (mode !== "write" || (!scope.allWorkspaces && scope.projectIds.length === 0))) return false;
    return true;
  });
}

/** Unavailable tools are logged and shown in settings, never silently dropped from the report. */
export function unavailableTools(tools: readonly PmTool[]): { name: string; denyReason: string | null }[] {
  return tools
    .filter((tool) => !tool.available)
    .map((tool) => ({ name: tool.name, denyReason: tool.denyReason }));
}

export function findTool(tools: readonly PmTool[], name: string): PmTool | null {
  return tools.find((tool) => tool.name === name) ?? null;
}
