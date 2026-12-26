import { CODE_CHAT_LABEL } from "./shared/code-profile";
import { registerCoding } from "./server/coding";
import { privateOrigin } from "./server/coding-target";
import { codingGuidance } from "./shared/coding";
import type { PluginHandlerContext, PluginServerContext, PluginSettings } from "@getpaseo/plugin/server";
import { BOT_LABEL, ROUTINE_LABEL, TEXT_CHAT_LABEL, botSettings, type BotSettingsValues } from "./shared/bot";
import { PM_SCOPE_METADATA, PmScopeSchema, scopeAllows, type PmScope, type PmWriteProposal } from "./shared/pm";
import { PROJECT_CHAT, TASK_LABEL } from "./shared/chat-target";
import { registerChatTargets, resolveChatTarget } from "./server/chat-target";
import { registerAttention } from "./server/attention";
import { teamDuty } from "./shared/team";
import { AUTONOMY_INPUT, AUTONOMY_ROLE, WorkKindSchema } from "./shared/autonomy";
import { ASKED_BY_LABEL, ASKED_IN_LABEL } from "./shared/handoff";
import { TEAM_DISPATCH_LABEL, TEAM_ROOM_LABEL, teamRunScope } from "./shared/team-chat";
import { WorkAccess } from "./server/work-scope";
import { assertTeamContext, registerTeamChat } from "./server/team-chat";
import { registerDelivery, DeliveryService } from "./server/delivery";
import { proposalViews } from "./server/proposal-view";
import { registerPrivateRecords } from "./server/private-records";
import { registerPeopleChat } from "./server/people-chat";
import { botIdentityPrompt, composeSystemPrompt, displayPrivatePrompt, pmWritePolicyPrompt, roomContextPrompt } from "./shared/prompt";
import {
  botsChatListRpc,
  botsChatStopRpc,
  botsMemoryDeleteRpc,
  botsMemoryHistoryRpc,
  botsMemoryListRpc,
  botsMemoryLogDeleteRpc,
  botsMemoryLogRpc,
  botsMemoryReadRpc,
  botsMemoryUndoRpc,
  botsEventsStatusRpc,
  botsHandoffStatusRpc,
  botsMemoryWriteRpc,
  botsPmWorkspacesRpc,
  botsPromptPreviewRpc,
  botsProposalApproveRpc,
  botsProposalGetRpc,
  botsProposalReconcileRpc,
  botsProposalRejectRpc,
  botsProposalRetryRpc,
  botsProposalsListRpc,
  botsRoutineCancelRpc,
  botsRoutineRunNowRpc,
  botsRoutineStatusRpc,
  botsRoutineWebhookRpc,
  botsShareExportRpc,
  botsShareExportTeamRpc,
  botsShareImportRpc,
  botsShareImportTeamRpc,
  botsConnectionStatusRpc,
  botsStatusRpc,
  botsWorkspaceOverviewRpc,
} from "./shared/rpc";
import { lastTurn, logLine } from "./shared/activity";
import { buildPromptContext, chatScope, openContextPrompt, startBotChat, validateLocalExecutionDirectory } from "./server/chat";
import { botsExecutionDirectoryRpc } from "./shared/execution-target";
import { registerMcpConnections } from "./server/mcp-connections";
import { registerComposio } from "./server/composio";
import { connectSchedulerHost } from "./server/connection";
import { ensureBotHome, ensureBotsHome } from "./server/bot-home";
import { BotsHost } from "./server/host";
import {
  deleteMemoryWithHistory,
  listMemoryHistory,
  undoMemoryHistory,
  writeMemoryWithHistory,
} from "./server/journal";
import {
  appendDailyLog,
  deleteLogDay,
  injectedMemory,
  listLogDays,
  listMemory,
  readLogDay,
  readMemory,
} from "./server/memory";
import { PmBridge } from "./server/pm/bridge";
import { ToolCatalog } from "./server/pm/catalog";
import { discoverProjects } from "./server/pm/client";
import {
  diagnosePmConnection,
  getActor,
  listWorkspaces,
  readConnection,
  type PmWorkspace,
  toPmError,
  type PmConnection,
} from "./server/pm/connection";
import { ProposalService } from "./server/proposals";
import { PmEventWatcher } from "./server/pm/events";
import { exportBot, exportTeam, importBotJson, importTeamJson } from "./server/share";
import { workspaceOverview } from "./server/workspace-overview";
import { HandoffService, PRIVATE_HANDOFF_ORIGIN, privateHandoffOrigin, registerHandoffs } from "./server/handoffs";
import { recordBotPermissionMount, registerBotPermissions } from "./server/bot-permissions";
import { registerBotSetup } from "./server/bot-setup";
import { registerSkillLibrary } from "./server/skill-library";
import { registerAgentImports } from "./server/agent-import";
import { Relay } from "./server/relay";
import { postRoutineOutput } from "./server/routine-output";
import { RoutineScheduler } from "./server/routines";

function settingsConnection(values: BotSettingsValues): PmConnection {
  return readConnection(values.pmBaseUrl);
}

export default function contribute(server: PluginServerContext) {
  const settings: PluginSettings<typeof botSettings.schema> = server.registerSettings(botSettings);
  const host = new BotsHost(settings);
  registerAgentImports(server);
  void ensureBotsHome().catch((error: unknown) =>
    console.error("dovspace-bots: couldn't prepare the bots folder", error),
  );

  const readValues = async (): Promise<BotSettingsValues> => {
    const state = await settings.read();
    if (state.status === "ready") return state.values;
    throw new Error(state.status === "invalid" ? state.error : "Bot settings are unavailable.");
  };
  const connectionFor = async (): Promise<PmConnection> => settingsConnection(await readValues());

  const catalog = new ToolCatalog();
  const bridge = new PmBridge(catalog, connectionFor);
  const access = new WorkAccess(host,bridge);
  access.register(server);
  const delivery = new DeliveryService(access);
  const attach = ({ paseo }: PluginHandlerContext) => host.attach(paseo);
  const stopDelivery = registerDelivery(server,delivery,attach);
  const teamChat = registerTeamChat(server,host,access,delivery,connectionFor);
  const stopPeopleChat = registerPeopleChat(server);
  const checkOrigin = async (labels:Record<string,string>, scope:PmScope, botId:string) => {
    const room = teamRunScope(labels,scope);
    const parentId = labels[ASKED_BY_LABEL];
    const roster = room ? await access.require(room) : null;
    if (roster && (!roster.members.some(b => b.id === botId) || (parentId && !roster.members.some(b => b.id === parentId)))) {
      throw new Error("Team access was removed.");
    }
    if (parentId) {
      const values = await host.values();
      const parent = values?.bots.find(bot=>bot.id===parentId);
      const chat = labels[ASKED_IN_LABEL] ? await host.chatOf(labels[ASKED_IN_LABEL]!) : null;
      if (!chat || chat.labels[ASKED_BY_LABEL] || parent?.contactBots === "off") throw new Error("Handoff access was removed.");
      const sourceRoom = teamRunScope(chat.labels, chat.scope);
      if (room || sourceRoom) {
        if (!room || !sourceRoom || room.teamId !== sourceRoom.teamId || room.workspaceId !== sourceRoom.workspaceId ||
            room.projectId !== sourceRoom.projectId || labels[TEAM_DISPATCH_LABEL] !== labels[ASKED_IN_LABEL] ||
            chat.labels[TEAM_DISPATCH_LABEL] !== labels[ASKED_IN_LABEL]) throw new Error("Handoff room changed.");
      } else {
        const binding = values && privateHandoffOrigin(values.teams, parentId, botId);
        if (!binding || (labels[PRIVATE_HANDOFF_ORIGIN] && labels[PRIVATE_HANDOFF_ORIGIN] !== binding)) throw new Error("Handoff team membership changed.");
      }
      const covers = (pm:PmScope) => pm.workspaceId === scope.workspaceId && (scope.projectIds.length
        ? scope.projectIds.every(id => pm.projectIds.includes(id)) : pm.projectIds.length === 0);
      if (!parent || parent.archived || chat.botId !== parentId || !chat.scope || !covers(parent.pm) || !covers(chat.scope)) throw new Error("Handoff access was removed.");
    }
    return roster;
  };
  const proposals = new ProposalService({
    bridge,
    readBot: (botId) => host.bot(botId),
    async authorizeChat({agentId,botId,target}, connection) {
      const chat = await host.chatOf(agentId);
      if (chat?.botId !== botId) throw new Error("The original chat no longer authorizes this change.");
      const bot = await host.bot(botId);
      const scope = bot && chatScope(connection, bot, chat.labels, chat.scope);
      if (!scope || !scopeAllows(scope, target)) throw new Error("The original chat no longer authorizes this change.");
      await checkOrigin(chat.labels,{...scope,projectIds:target.projectId?[target.projectId]:[],defaultProjectId:target.projectId},botId);
      return scope;
    },
    paseo: () => host.paseo,
  });
  const recovered = proposals.recover().catch(()=>console.warn("dovspace-bots: original PM receipts could not be checked"));
  const handoffs = new HandoffService(host, access, undefined, async (scope) => {
    const connection = await connectionFor();
    const workspace = (await listWorkspaces(connection)).find((item) => item.id === scope.workspaceId);
    if (!workspace) throw new Error("The handoff workspace is no longer accessible.");
    if (scope.projectIds.length) {
      const visible = workspace.projectIds ?? (await discoverProjects(connection, workspace)).map(({ id }) => id);
      if (!scope.projectIds.every((id) => visible.includes(id))) throw new Error("The handoff projects are no longer accessible.");
    }
  }, connectionFor);
  registerBotPermissions(server, host, handoffs);
  registerBotSetup(server, host);
  registerSkillLibrary(server, host);
  registerPrivateRecords(server,host,proposals,bridge,handoffs);
  registerChatTargets(server, host, bridge, proposals);
  let scheduler: RoutineScheduler | null = null;
  const coding = registerCoding(server, host, bridge);
  const relay = new Relay({
    coding,
    host,
    bridge,
    proposals,
    handoffs,
    delivery,
    scheduler: () => {
      if (!scheduler) throw new Error("The routine scheduler is not available yet.");
      return scheduler;
    },
  });
  scheduler = new RoutineScheduler({
    host,
    relay,
    async maintenance() {
      await delivery.maintain();
      await teamChat.maintain();
    },
    async startChat(bot, routine, prompt, agentId, scope, codeReading) {
      if (routine.target) await resolveChatTarget(bridge, await connectionFor(), bot, routine.target);
      const result = await startBotChat({
        paseo: host.requirePaseo(),
        host,
        bot,
        prompt,
        scope,
        ...(routine.target ? { labels: { [PROJECT_CHAT]: routine.target.projectId } } : {}),
        title: routine.name,
        codeReading,
        routine,
        agentId,
      });
      return result.agentId;
    },
    postOutput: (bot, routine, reply, agentId) =>
      postRoutineOutput({ bridge, proposals }, bot, routine, reply, agentId),
  });
  const schedulerService = scheduler;
  registerAttention(server, host, access, handoffs, schedulerService);
  const stopHandoffs = registerHandoffs(server, handoffs);
  const eventWatcher = new PmEventWatcher({
    host,
    bridge,
    readValues,
    runEvent: (bot, routine, event) => schedulerService.runEvent(bot, routine, event),
  });
  eventWatcher.start();
  const disconnectSchedulerHost = connectSchedulerHost(host);
  void relay.start().catch((error: unknown) =>
    console.error("dovspace-bots: couldn't start the PM relay", error),
  );

  server.handle(botsStatusRpc, async (_input, context) => {
    attach(context);
    const values = await readValues();
    const connection = settingsConnection(values);
    const status = {baseUrl:connection.baseUrl, connected:false, configured:connection.configured, scheduler:schedulerService.running, local:!!connection.socketPath};
    if (!connection.configured) return status;
    try { await getActor(connection); return {...status,connected:true}; }
    catch { return status; }
  });

  server.handle(botsConnectionStatusRpc, async (_input, context) => {
    attach(context);
    const { pmBaseUrl } = await readValues();
    const status = await diagnosePmConnection(pmBaseUrl);
    return { ...status, scheduler: schedulerService.running };
  });

  server.handle(botsPmWorkspacesRpc, async (input, context) => {
    attach(context);
    const connection = await connectionFor();
    const local = !!connection.socketPath;
    let workspaces: PmWorkspace[] = [];
    try {
      workspaces = await listWorkspaces(connection);
      const workspace = workspaces.find((candidate) => candidate.id === input.workspaceId);
      const projects = workspace ? await discoverProjects(connection, workspace) : [];
      return { local, workspaces, projects, error: null };
    } catch (error) {
      return { local, workspaces, projects: [], error: toPmError(error) };
    }
  });

  server.handle(botsExecutionDirectoryRpc, async ({ directory }, context) => ({
    directory: await validateLocalExecutionDirectory(context.paseo, directory),
  }));

  server.handle(botsChatListRpc, async ({ botId }, context) => {
    attach(context);
    const result = await context.paseo.agents.list({
      includeBackground: true,
      filter: { labels: { [BOT_LABEL]: botId }, includeArchived: true, includeBackground: true },
    });
    return {
      chats: result.entries.filter(e=>!e.agent.labels?.[TEAM_ROOM_LABEL]).map((entry) => ({
        id: entry.agent.id,
        title: entry.agent.title ? displayPrivatePrompt(entry.agent.title,true) : "New chat",
        status: entry.agent.status,
        archived: !!entry.agent.archivedAt,
        updatedAt: entry.agent.updatedAt ?? entry.agent.createdAt ?? new Date(0).toISOString(),
        routineId: entry.agent.labels?.[ROUTINE_LABEL] ?? null,
      })),
    };
  });

  server.handle(botsChatStopRpc, async ({ agentId }, context) => {
    attach(context);
    const chat = await host.chatOf(agentId);
    if (!chat || chat.labels[TEAM_ROOM_LABEL]) throw new Error("This is not a private bot chat.");
    const agent = context.paseo.agents.ref(agentId);
    const snapshot = await agent.refresh();
    const status = snapshot?.agent.status;
    if (status === "running" || status === "initializing") await agent.reload();
    return { ok: true };
  });

  server.handle(botsPromptPreviewRpc, async ({ botId }) => {
    const bot = await host.bot(botId);
    if (!bot) {
      return {
        systemPrompt: "",
        memory: { injectedLines: 0, injectedBytes: 0, truncated: false },
        snapshot: null,
        error: { code: "bot_not_found", message: "Bot not found." },
      };
    }
    if (bot.personalCode) return {
      systemPrompt: botIdentityPrompt(bot, "none"), memory: { injectedLines: 0, injectedBytes: 0, truncated: false }, snapshot: null, error: null,
    };
    const memory = await injectedMemory(bot.id);
    const connection = await connectionFor();
    const context = await buildPromptContext(bot, bridge, { includeSnapshot: true, values: await host.values() });
    return {
      systemPrompt: composeSystemPrompt(bot, context, !!connection.socketPath),
      memory: {
        injectedLines: memory.injectedLines,
        injectedBytes: memory.injectedBytes,
        truncated: memory.truncated,
      },
      snapshot: context.pmSnapshot,
      error: null,
    };
  });

  server.handle(botsMemoryListRpc, async ({ botId }) => {
    await ensureBotHome(botId);
    return listMemory(botId);
  });
  server.handle(botsMemoryReadRpc, ({ botId, name }) => readMemory(botId, name));
  server.handle(botsMemoryWriteRpc, async ({ botId, name, text, expectedRevision }) => ({
    ok: true,
    ...(await writeMemoryWithHistory({ botId, name, text, by: "app", expectedRevision })),
  }));
  server.handle(botsMemoryDeleteRpc, ({ botId, name, expectedRevision }) =>
    deleteMemoryWithHistory({ botId, name, by: "app", expectedRevision }),
  );
  server.handle(botsMemoryHistoryRpc, async ({ botId }) => ({
    entries: (await listMemoryHistory(botId)).map((entry) => ({
      id: entry.id,
      at: entry.at,
      by: entry.by,
      file: entry.file,
      canUndo: entry.undoable,
      added: entry.added,
      removed: entry.removed,
    })),
  }));
  server.handle(botsMemoryUndoRpc, ({ botId, id }) => undoMemoryHistory(botId, id));
  server.handle(botsMemoryLogRpc, async ({ botId, day }) => ({
    ...(await listLogDays(botId)),
    text: day ? await readLogDay(botId, day) : null,
  }));
  server.handle(botsMemoryLogDeleteRpc, ({ botId, day }) => deleteLogDay(botId, day));

  server.handle(botsRoutineStatusRpc, async (_input, context) => {
    attach(context);
    return botsRoutineStatusRpc.output.parse(await schedulerService.status());
  });
  server.handle(botsRoutineRunNowRpc, async ({ botId, routineId, requestKey }, context) => {
    attach(context);
    return botsRoutineRunNowRpc.output.parse(await schedulerService.runNow(botId, routineId, requestKey));
  });
  server.handle(botsRoutineCancelRpc, async ({ botId, routineId, runId }, context) => {
    attach(context);
    return botsRoutineCancelRpc.output.parse(await schedulerService.cancelRun(botId, routineId, runId));
  });
  server.handle(botsRoutineWebhookRpc, ({ routineId, rotate }) => schedulerService.webhookUrl(routineId, rotate));

  server.handle(botsShareExportRpc, async ({ botId, includeMemory }) => {
    const values = await readValues();
    const bot = values.bots.find((candidate) => candidate.id === botId);
    if (!bot) throw new Error("Bot not found.");
    return exportBot({ bot, includeMemory });
  });
  server.handle(botsShareImportRpc, ({ json }) => importBotJson(json).then((bot) => ({ bot })));
  server.handle(botsShareExportTeamRpc, async ({ botIds, includeMemory }) => {
    const values = await readValues();
    const bots = botIds.flatMap((id) => {
      const bot = values.bots.find((candidate) => candidate.id === id);
      return bot ? [bot] : [];
    });
    if (bots.length === 0) throw new Error("No bots selected.");
    return exportTeam({ bots, teams: values.teams, includeMemory });
  });
  server.handle(botsShareImportTeamRpc, ({ json }) => importTeamJson(json));
  server.handle(botsWorkspaceOverviewRpc, async ({ botId, workspaceId, projectId }) => {
    const values = await readValues();
    return workspaceOverview({ bridge, bots: values.bots, botId, workspaceId, projectId });
  });

  server.handle(botsHandoffStatusRpc, async ({ requesterAgentId, targetAgentId }, context) => {
    attach(context);
    return { status: await handoffs.status(requesterAgentId, targetAgentId) };
  });

  server.handle(botsEventsStatusRpc, () => {
    const {connections} = eventWatcher.status();
    return {connections:Object.fromEntries(Object.entries(connections).map(([id,c]) => [id,c.status]))};
  });

  const product = async (proposal:PmWriteProposal) => (await proposalViews([proposal],await host.bots(),bridge))[0]!;
  server.handle(botsProposalsListRpc, async ({botId,status},context) => {
    attach(context);
    return {proposals:await proposalViews(await proposals.list({...(botId?{botId}:{}),...(status?{status}:{})}),await host.bots(),bridge)};
  });
  server.handle(botsProposalGetRpc, async ({ id },ctx) => { attach(ctx); const p=await proposals.get(id);return {proposal:p?await product(p):null}; });
  server.handle(botsProposalApproveRpc, async ({ id },ctx) => { attach(ctx);return {proposal:await product(await proposals.approve(id))}; });
  server.handle(botsProposalRejectRpc, async ({ id },ctx) => { attach(ctx);return {proposal:await product(await proposals.reject(id))}; });
  server.handle(botsProposalReconcileRpc, async ({ id },ctx) => { attach(ctx);return {proposal:await product(await proposals.reconcile(id))}; });
  server.handle(botsProposalRetryRpc, async ({ id },ctx) => { attach(ctx);return {proposal:await product(await proposals.retry(id))}; });

  server.addHook("agent.open.before", async ({ request }, context) => {
    attach(context);
    const botId = request.labels?.[BOT_LABEL];
    if (!botId || request.purpose === "history") return;
    try {
      const values = await host.values();
      const bot = values?.bots.find((candidate) => candidate.id === botId) ?? (await host.bot(botId));
      if (!bot || bot.archived) throw new Error("This bot is no longer available.");
      if (request.labels[TEXT_CHAT_LABEL] || request.labels[CODE_CHAT_LABEL]) return;
      const parsed = PmScopeSchema.safeParse(request.metadata?.[PM_SCOPE_METADATA]);
      const labels = request.labels ?? {};
      const connection = await connectionFor();
      const scope = chatScope(connection, bot, labels, parsed.data ?? null);
      if (!scope) throw new Error("This chat no longer has a project scope.");
      const room = teamRunScope(labels,scope);
      const roster = await checkOrigin(labels,scope,bot.id);
      const validate = async (tool?: string, args?: unknown) => {
        await checkOrigin(labels,scope,bot.id);
        // Receipt lookup may outlive the run. All other tools need a current room context.
        if (tool && room && tool !== "check_pm_receipt") {
          const role = await assertTeamContext(room, labels[TEAM_DISPATCH_LABEL]!, undefined, tool, args, connection);
          if (role && role !== "implement" && (tool === "propose_pm_write" || (tool.startsWith("pm_") &&
            (await bridge.tools(scope)).tools.some(t => t.name === tool && t.write)))) {
            throw new Error("Only the implementation assignment can modify PM content.");
          }
        }
      };
      const role = room ? WorkKindSchema.safeParse(labels[AUTONOMY_ROLE]).data : undefined;
      const linkedTaskId = !room && !labels[ROUTINE_LABEL] && !labels[ASKED_BY_LABEL] && labels[PROJECT_CHAT] === scope.defaultProjectId
        ? labels[TASK_LABEL] : undefined;
      const maySuggest = !!coding && bot.codingSuggestions !== false && bot.execution?.mode !== "remote-private"
        && privateOrigin(labels, botId);
      const mcp = role && labels[AUTONOMY_INPUT] ? null
        : await relay.mount(bot.id, request.agentId, scope, bot.writeMode, validate, role, linkedTaskId,
            room ? labels[ASKED_BY_LABEL] ? "handoff" : "room" : undefined, maySuggest);
      const contextText = roster && role
        ? [
          `This is a single ${role} assignment. Do not delegate or change the plan outside its structured response.`,
          "Only use sources required for this assignment. Never inspect parent or sibling folders, private memory, logs or credentials. For PM-only work never use local filesystem or shell tools.",
          role === "implement" ? pmWritePolicyPrompt(bot.writeMode, !!connection.socketPath) : "Do not edit files or PM content.",
          teamDuty(roster.team, bot.id),
          roster.team.sharedInstructions,
        ].filter(Boolean).join("\n")
        : roster
          ? roomContextPrompt(bot, scope, roster.team, roster.members, !!labels[ASKED_BY_LABEL], !!connection.socketPath)
          : await openContextPrompt(bot, bridge, scope, !!connection.socketPath, labels[ASKED_BY_LABEL] ? null : values, mcp ? linkedTaskId : undefined);
      if (mcp && !room) recordBotPermissionMount(host, request.agentId, bot.id);
      return {
        ...request,
        ...(mcp && { mcpServers: { ...request.mcpServers, "dovspace-bots": mcp } }),
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), contextText, ...(maySuggest && mcp ? [codingGuidance] : [])],
      };
    } catch {
      throw new Error("This bot cannot verify its current project access. Check the team and project connection.");
    }
  });
  const stopMcpConnections = registerMcpConnections(server, host);
  const stopComposio = registerComposio(server, host);

  server.addHook("agent.turn.after", async ({ agent, outcome }, context) => {
    attach(context);
    try {
      const chat = await host.chatOf(agent.id);
      if (chat && (TEXT_CHAT_LABEL in chat.labels || TEAM_ROOM_LABEL in chat.labels || TEAM_DISPATCH_LABEL in chat.labels)) return;
      const botId = chat?.botId;
      const routineId = chat?.routineId;
      let reply = "";
      let tools: string[] = [];
      if (botId || routineId) {
        const page = await context.paseo.agents.ref(agent.id).timeline.refetch({
          direction: "tail",
          limit: 1,
          wholeTurns: true,
        });
        const turn = lastTurn(page.entries);
        reply = turn.reply;
        tools = turn.tools;
      }
      if (botId && !chat?.labels[CODE_CHAT_LABEL]) {
        const bot = await host.bot(botId);
        if (bot) {
          const line = logLine({
            at: new Date(),
            chat: agent.title ?? bot.name,
            reply,
            tools,
            failure: outcome.kind === "failed" ? outcome.error.message : null,
          });
          if (line) await appendDailyLog(bot.id, line);
        }
      }
      if (routineId) {
        await schedulerService.finished(routineId, agent.id, outcome, reply);
      }
    } catch (error) {
      console.error("dovspace-bots: couldn't record a finished turn", error);
    }
  });

  return async () => {
    stopHandoffs();
    stopComposio();
    await stopMcpConnections();
    await teamChat.stop();
    await stopPeopleChat();
    stopDelivery();
    await recovered;
    await eventWatcher.stop();
    await schedulerService.stop();
    await delivery.stop();
    await disconnectSchedulerHost();
    relay.stop();
  };
}
