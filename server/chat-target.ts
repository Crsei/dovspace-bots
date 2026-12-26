import { createHash, randomUUID } from "node:crypto";
import { taskKnowledge } from "./pm/knowledge";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { BOT_LABEL, ROUTINE_LABEL, type Bot } from "../shared/bot";
import { assertLocalPrivateExecution } from "../shared/execution-target";
import { ASKED_BY_LABEL } from "../shared/handoff";
import { displayPrivatePrompt } from "../shared/prompt";
import { CHAT_TARGET_UNAVAILABLE, chatTargetRpc, PROJECT_CHAT, saveMessageRpc, TASK_LABEL, type ChatTarget } from "../shared/chat-target";
import { EMPTY_PM_SCOPE, scopeAllows, type PmScope } from "../shared/pm";
import { pmEntityUrl, pmProjectUrl } from "../shared/pm-links";
import { botsChatStartRpc, botsPmItemsRpc } from "../shared/rpc";
import { TEAM_ROOM_LABEL } from "../shared/team-chat";
import { chatScope, startBotChat } from "./chat";
import type { BotsHost } from "./host";
import type { PmBridge } from "./pm/bridge";
import { listWorkspaces, type PmConnection } from "./pm/connection";
import type { ProposalService } from "./proposals";
import { projectItems, projectPage } from "./workspace-overview";

/** Select only the named project. A task must still be live in that project, not just match an ID. */
export async function resolveChatTarget(bridge: PmBridge, connection: PmConnection, bot: Bot, target: ChatTarget) {
  const { workspaceId, projectId, taskId } = target;
  if (!connection.socketPath && !scopeAllows(bot.pm, target)) throw new Error(CHAT_TARGET_UNAVAILABLE);
  const workspace = (await listWorkspaces(connection)).find(w => w.id === workspaceId);
  if (!workspace || (workspace.projectIds && !workspace.projectIds.includes(projectId))) throw new Error(CHAT_TARGET_UNAVAILABLE);
  const project = (await bridge.projects(workspace)).find(p => p.id === projectId);
  if (!project) throw new Error(CHAT_TARGET_UNAVAILABLE);
  const scope: PmScope = { workspaceId, projectIds: [projectId], defaultProjectId: projectId, snapshotAt: new Date().toISOString() };
  let taskName = "";
  let revision: string | undefined;
  if (taskId) {
    const { record } = await bridge.read(scope, "pm_read", { id: taskId, bodyOffset: 0, bodyLimit: 1 }, projectId);
    const task = record.status === "succeeded" && projectPage.parse(record.result).items.find(i => i.id === taskId && i.entity === "work_item" && !i.archived && i.projectId === projectId);
    if (!task || !task.revision) throw new Error(CHAT_TARGET_UNAVAILABLE);
    taskName = task.title === task.id ? "" : task.title;
    revision = task.revision;
  }
  const url = taskId ? pmEntityUrl(connection.baseUrl, workspaceId, projectId, taskId) : pmProjectUrl(connection.baseUrl, workspaceId, projectId);
  return { scope, projectName: project.name === projectId ? "" : project.name, taskName, url, revision };
}

// Both Paseo agents and PM receipts use UUIDs. A retry after a reload must find the same record.
function operationId(kind: "save-message" | "start-chat", owner: string, requestId: string) {
  const hex = createHash("sha256").update(JSON.stringify([kind, owner, requestId])).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function registerChatTargets(server: PluginServerContext, host: BotsHost, bridge: PmBridge, proposals: ProposalService) {
  const requestMetadata = "dovspace-bots.chat-start";
  const pending = new Map<string, { fingerprint: string; result: ReturnType<typeof startBotChat> }>();
  server.handle(botsChatStartRpc, async ({ botId, prompt, agentId, requestKey, target, textOnly }, { paseo }) => {
    host.attach(paseo);
    const bot = await host.bot(botId);
    if (!bot || bot.archived) throw new Error("This bot is not available.");
    assertLocalPrivateExecution(bot.execution);
    if (bot.personalCode && (target || textOnly)) throw new Error("Use a private code chat without PM or text-only mode.");
    const id = agentId ?? (requestKey ? operationId("start-chat", botId, requestKey) : undefined);
    const launch = async (fingerprint?: string) => {
      if (id) {
        const existing = (await paseo.agents.ref(id).refresh())?.agent;
        if (existing) {
          const labels = existing.labels;
          if (labels?.[BOT_LABEL] !== botId || labels[TEAM_ROOM_LABEL] || labels[ASKED_BY_LABEL] || labels[ROUTINE_LABEL]
            || !existing.workspaceId || existing.archivedAt || existing.metadata?.[requestMetadata] !== fingerprint) {
            throw new Error("This chat cannot be opened as a private conversation.");
          }
          return { agentId: id, workspaceId: existing.workspaceId };
        }
      }
      const connection = textOnly || bot.personalCode ? null : await bridge.connection();
      const resolved = target && connection ? await resolveChatTarget(bridge, connection, bot, target) : null;
      const scope = resolved?.scope ?? (connection?.socketPath ? { ...bot.pm, allWorkspaces: true as const } : connection?.configured ? bot.pm : EMPTY_PM_SCOPE);
      const agentId = id ?? randomUUID();
      const knowledge = target?.taskId && resolved?.revision ? await taskKnowledge(bridge, scope, bot, {
        taskId: target.taskId, revision: resolved.revision, stage: "development", sessionId: agentId,
      }) : undefined;
      return startBotChat({
        paseo, host, bot, prompt, knowledge, title: textOnly ? prompt : displayPrivatePrompt(prompt), scope, agentId, textOnly,
        beforeCreate: target?.taskId && resolved?.revision ? async () => {
          const current = await host.bot(botId);
          if (!current || current.archived || current.updatedAt !== bot.updatedAt || current.provider !== bot.provider)
            throw new Error(CHAT_TARGET_UNAVAILABLE);
          const checked = await resolveChatTarget(bridge, await bridge.connection(), current, target);
          if (checked.revision !== resolved.revision) throw new Error("The task changed before dispatch. Review the new requirements.");
        } : undefined,
        metadata: fingerprint ? { [requestMetadata]: fingerprint } : undefined,
        labels: target ? { [PROJECT_CHAT]: target.projectId, ...(target.taskId ? { [TASK_LABEL]: target.taskId } : {}) } : undefined,
      });
    };
    if (!id) return { ...await launch(), botId };
    // Agent creation may outlive the RPC deadline. Join it, but never reinterpret a changed prompt or target.
    const fingerprint = createHash("sha256").update(JSON.stringify([botId, prompt, target?.workspaceId, target?.projectId, target?.taskId, ...(textOnly ? ["text"] : [])])).digest("hex");
    const active = pending.get(id);
    if (active) {
      if (active.fingerprint !== fingerprint) throw new Error("This request already belongs to another conversation.");
      return { ...await active.result, botId };
    }
    const result = launch(fingerprint);
    pending.set(id, { fingerprint, result });
    try { return { ...await result, botId }; }
    finally { pending.delete(id); }
  });

  async function source(botId: string, agentId: string) {
    const [bot, chat, connection] = await Promise.all([host.bot(botId), host.chatOf(agentId), bridge.connection()]);
    if (!bot || bot.archived || chat?.botId !== botId || chat.labels[TEAM_ROOM_LABEL] || !chat.scope) throw new Error("Conversation unavailable.");
    const scope = chatScope(connection, bot, chat.labels, chat.scope);
    if (!scope) throw new Error(CHAT_TARGET_UNAVAILABLE);
    return { bot, chat, connection, scope };
  }

  server.handle(botsPmItemsRpc, async ({ botId, workspaceId, projectId, entity }, { paseo }) => {
    host.attach(paseo);
    const bot = await host.bot(botId);
    if (!bot || bot.archived) throw new Error("Assistant unavailable.");
    const workspace = workspaceId ?? bot.pm.workspaceId;
    if (!workspace) throw new Error(CHAT_TARGET_UNAVAILABLE);
    const target = { workspaceId: workspace, projectId };
    if (!scopeAllows(bot.pm, target) && !(workspaceId && (await bridge.connection()).socketPath)) throw new Error(CHAT_TARGET_UNAVAILABLE);
    const scope = { workspaceId: workspace, projectIds: [projectId], defaultProjectId: projectId, snapshotAt: bot.pm.snapshotAt };
    return { items: (await projectItems(bridge, scope, projectId, entity)).map(({ id, title }) => ({ id, title })) };
  });

  server.handle(chatTargetRpc, async ({ botId, agentId }, { paseo }) => {
    host.attach(paseo);
    const { bot, chat, connection, scope } = await source(botId, agentId);
    const projectId = chat.labels[PROJECT_CHAT];
    if (!projectId || !scope.workspaceId) return { target: null, projectName: "", taskName: "", url: null };
    const target = { workspaceId: scope.workspaceId, projectId, taskId: chat.labels[TASK_LABEL] };
    const { projectName, taskName, url } = await resolveChatTarget(bridge, connection, bot, target);
    return { target, projectName, taskName, url };
  });

  server.handle(saveMessageRpc, async ({ botId, agentId, requestId, target, title, body, kind }, { paseo }) => {
    host.attach(paseo);
    const { bot, connection, scope } = await source(botId, agentId);
    if (!scopeAllows(scope, target)) throw new Error(CHAT_TARGET_UNAVAILABLE);
    await resolveChatTarget(bridge, connection, bot, target);
    const { workspaceId, projectId } = target;
    const change = {
      bot, agentId, projectId, workspaceId, scope, operationId: operationId("save-message", agentId, requestId),
      name: kind === "task" ? "pm_create_task" : "pm_create_document",
      args: kind === "task" ? { projectId, title, description: body, assigneeId: null, priority: null, startDate: null, dueDate: null, labels: [] }
        : { projectId, title, body },
    };
    const result = connection.socketPath || bot.writeMode === "write"
      ? await proposals.executeDirect({ ...change, connection })
      : await proposals.create({ ...change, summary: title, preview: body.slice(0, 8000) });
    if (result.status !== "succeeded") return { status: result.status, url: null };
    const entity = kind === "task" ? "work_item" : "document";
    const created = projectPage.safeParse(result.receipt?.result).data?.items.find(i => i.entity === entity && i.projectId === projectId);
    return { status: result.status, url: created ? pmEntityUrl(connection.baseUrl, workspaceId, projectId, created.id) : pmProjectUrl(connection.baseUrl, workspaceId, projectId) };
  });
}
