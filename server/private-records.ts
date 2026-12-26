import type { PluginServerContext } from "@getpaseo/plugin/server";
import { scopeAllows } from "../shared/pm";
import { botsPrivateRecordsRpc } from "../shared/private-records";
import { TEAM_ROOM_LABEL } from "../shared/team-chat";
import type { HandoffService } from "./handoffs";
import { chatScope } from "./chat";
import type { BotsHost } from "./host";
import type { PmBridge } from "./pm/bridge";
import { proposalViews } from "./proposal-view";
import type { ProposalService } from "./proposals";

/** A private chat belongs to its labeled bot, not to every bot visible to this host. */
export function registerPrivateRecords(server: PluginServerContext, host: BotsHost, proposals: ProposalService, bridge: PmBridge, handoffs: HandoffService) {
  return server.handle(botsPrivateRecordsRpc, async ({ botId, agentId }, { paseo }) => {
    host.attach(paseo);
    const [bots, chat] = await Promise.all([host.bots(), host.chatOf(agentId)]);
    const bot = bots.find(b => b.id === botId && !b.archived);
    if (!bot || chat?.botId !== botId || !chat.scope || chat.labels[TEAM_ROOM_LABEL]) throw new Error("This conversation is no longer accessible.");
    const [rows, delegation] = await Promise.all([proposals.list({ botId }), handoffs.privateRecords(botId, agentId)]);
    const scope = chatScope(await bridge.connection(), bot, chat.labels, chat.scope);
    const scoped = scope ? rows.filter(row => row.agentId === agentId && scopeAllows(scope, row.target)) : [];
    return { proposals: await proposalViews(scoped, bots, bridge), handoffs: delegation };
  });
}
