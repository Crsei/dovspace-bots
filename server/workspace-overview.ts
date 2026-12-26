import { z } from "zod";
import type { BotSettingsValues } from "../shared/bot";
import { normalizeScope, type PmScope } from "../shared/pm";
import type { BotsWorkspaceOverview } from "../shared/rpc";
import type { PmBridge } from "./pm/bridge";
import { listWorkspaces } from "./pm/connection";

export const projectPage = z.object({
  items: z.array(z.object({
    id: z.string(), entity: z.string(), projectId: z.string().nullable(), archived: z.boolean().optional(),
    title: z.string().default(""), status: z.string().nullish(), revision: z.string().nullish(),
  })),
  nextCursor: z.string().nullish(),
});

export async function projectItems(bridge: PmBridge, scope: PmScope, projectId: string, entity: "work_item" | "document") {
  const items: BotsWorkspaceOverview["tasks"] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  do {
    const { record } = await bridge.read(scope, "pm_query", { entity, projectId, query: null, after, limit: 20 }, projectId);
    if (record.status !== "succeeded") throw new Error("Project records unavailable.");
    const page = projectPage.parse(record.result);
    for (const item of page.items) {
      if (item.entity !== entity || item.projectId !== projectId || item.archived) continue;
      items.push({ id: item.id, title: item.title === item.id ? "" : item.title, entity, projectId, status: item.status ?? null, revision: item.revision ?? null });
    }
    after = page.nextCursor ?? null;
    if (after && seen.has(after)) throw new Error("PM repeated a project page.");
    if (after) seen.add(after);
  } while (after);
  return items;
}

/** A panel never changes the assistant's saved defaults or falls back to another project. */
export async function workspaceOverview(input: {
  bridge: PmBridge; bots: BotSettingsValues["bots"]; botId: string; workspaceId?: string; projectId: string | null;
}): Promise<BotsWorkspaceOverview> {
  const bot = input.bots.find(candidate => candidate.id === input.botId);
  const connection = await input.bridge.connection();
  const scope = input.workspaceId && input.projectId && connection.socketPath
    ? { workspaceId: input.workspaceId, projectIds: [input.projectId], defaultProjectId: input.projectId, snapshotAt: "" }
    : normalizeScope(bot?.pm);
  const selected = input.projectId ?? scope.defaultProjectId;
  const result: BotsWorkspaceOverview = {
    botId: input.botId, workspaceId: scope.workspaceId, projectId: selected, projects: [], tasks: [], error: null,
  };
  if (!bot || bot.archived) return { ...result, error: { code: "bot_not_found", message: "Bot unavailable." } };
  if ((input.workspaceId && scope.workspaceId !== input.workspaceId) || (selected && !scope.projectIds.includes(selected))) {
    return { ...result, error: { code: "project_unavailable", message: "Project unavailable." } };
  }
  if (!scope.workspaceId) return result;
  try {
    const workspaces = await listWorkspaces(connection);
    const workspace = workspaces.find(candidate => candidate.id === scope.workspaceId);
    if (!workspace) throw new Error("Workspace unavailable.");
    result.projects = (await input.bridge.projects(workspace)).filter(p => scope.projectIds.includes(p.id)).map(p => ({ id: p.id, name: p.name === p.id ? "" : p.name }));
    if (selected) {
      if (!result.projects.some(p => p.id === selected)) throw new Error("Project unavailable.");
      result.tasks = await projectItems(input.bridge, scope, selected, "work_item");
    }
  } catch {
    result.error = { code: "pm_error", message: "Project tasks unavailable." };
  }
  return result;
}
