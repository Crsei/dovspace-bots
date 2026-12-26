import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import type { PaseoAgent } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { finalReply, foldText, redactSecrets } from "../shared/activity";
import type { Bot, Team } from "../shared/bot";
import { BOT_LABEL } from "../shared/bot";
import {
  ASKED_BY_LABEL,
  ASKED_IN_LABEL,
  ASK_NOTIFY_LABEL,
  HANDOFF_CARD,
  HANDOFF_REQUEST_METADATA,
  HandoffCardSchema,
  HandoffRequestSchema,
  HandoffStatusSchema,
  askPrompt,
  type HandoffCard,
  type HandoffStatus,
} from "../shared/handoff";
import { handoffScope, isTeamMember, teamDuty, teamOf } from "../shared/team";
import { startBotChat, withBotLaunch } from "./chat";
import type { BotsHost, PaseoApi } from "./host";
import type { HandoffApprovalView } from "../shared/bot-permissions";
import { workKey, type WorkScope } from "../shared/work-scope";
import {
  handoffApprovalStatus, handoffApprovalView, listHandoffApprovals, newHandoffApproval,
  publishHandoffApproval, readHandoffApproval, saveHandoffApproval, type HandoffApproval,
} from "./bot-permissions";
import { TEAM_DISPATCH_LABEL, TEAM_ROOM_LABEL, teamRunScope } from "../shared/team-chat";
import type { WorkAccess } from "./work-scope";
import type { PmConnection } from "./pm/connection";
import { PM_SCOPE_METADATA, PmScopeSchema, type PmScope } from "../shared/pm";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, ensureRealDirectory, readRegularText } from "./files";
import { TEAM_CONTEXT_METADATA, TEAM_TURN_OUTCOME } from "./team-dispatch";
import { PrivateHandoffSchema, type PrivateHandoff } from "../shared/private-chat";
import { assertTeamContext } from "./team-chat";

export const PRIVATE_HANDOFF_ORIGIN = "dovspace.handoff-origin";

/** Never treat ambiguous private membership as a bot with no team restrictions. */
export function privateHandoffOrigin(teams: readonly Team[], from: string, to: string): string | null {
  const team = teamOf(from, teams);
  if (team) return isTeamMember(team, to) ? `team:${team.id}` : null;
  return teams.some(candidate => isTeamMember(candidate, from)) ? null : "private";
}

const SUMMARY = "dovspace.handoff-summary";
const SAVED_REPLY = "dovspace.handoff-reply";
const OFFER = "dovspace.handoff-offer";
const LedgerSchema = z.object({
  format: z.literal(1), sent: z.record(z.string(), z.string()),
  pending: z.object({ key: z.string(), agentId: z.string(), followup: z.boolean() }).nullable(),
});
type Ledger = z.infer<typeof LedgerSchema>;

interface HandoffIdentity {
  requesterBotId: string;
  requesterAgentId: string;
  targetBotId: string;
}

interface AuthorizedHandoff {
  from: Bot;
  target: Bot;
  scope: PmScope;
  room: WorkScope | null;
  privateOrigin?: string;
}

function offerKey(identity: HandoffIdentity, scope: PmScope, chatId: string | null, message: string): string {
  return createHash("sha256").update(JSON.stringify([identity.requesterBotId, identity.requesterAgentId, identity.targetBotId,
    scope.workspaceId, [...scope.projectIds].sort(), chatId, message])).digest("hex");
}

async function offerLedger(targetBotId: string) {
  const root = pluginDataPath();
  const directory = join(root, "handoff-offers");
  await ensureRealDirectory(root, directory);
  const path = join(directory, `${createHash("sha256").update(targetBotId).digest("hex")}.json`);
  const text = await readRegularText(path, 1024 * 1024);
  return { path, ledger: LedgerSchema.parse(text === null ? { format: 1, sent: {}, pending: null } : JSON.parse(text)) };
}

async function confirmedOffer(paseo: PaseoApi, targetBotId: string, pending: NonNullable<Ledger["pending"]>) {
  const ref = paseo.agents.ref(pending.agentId);
  const agent = (await ref.refresh())?.agent;
  if (agent?.labels[BOT_LABEL] !== targetBotId) return false;
  if (!pending.followup) return agent.metadata?.[OFFER] === pending.key;
  const page = await ref.timeline.refetch({ direction: "tail", limit: 100, projection: "projected" });
  return page.entries.some(({ item }) => item.type === "user_message" && (item.messageId === pending.key || item.clientMessageId === pending.key));
}

function covers(current: PmScope | null, saved: PmScope) {
  return current && current.workspaceId === saved.workspaceId && !!saved.workspaceId &&
    (saved.projectIds.length ? saved.projectIds.every(id => current.projectIds.includes(id)) : !current.projectIds.length);
}

const REPLY_MAX = 6000;
const WAIT_MS = 45_000;

export interface HandoffStart {
  caller: { bot: Bot; agentId: string; scope: Bot["pm"] };
  target: Bot;
  message: string;
  wait: boolean;
  notify: boolean;
  chatId?: string;
}

export interface HandoffResult {
  chatId: string;
  status: HandoffStatus;
  text: string;
}

type HandoffStartResult = HandoffResult | { approvalId: string; text: string };

function stateOf(agent: {
  status: string;
  pendingPermissions?: readonly unknown[];
  archivedAt?: string | null;
  lastError?: string | null;
}): HandoffStatus["state"] {
  if (agent.archivedAt) return "archived";
  if (agent.pendingPermissions?.length) return "permission";
  if (agent.status === "running" || agent.status === "initializing") return "running";
  if (agent.status === "error") return "error";
  return "finished";
}

/** A presentation failure must never turn an accepted delegation into a retryable dispatch error. */
export async function publishHandoff(paseo: PaseoApi, card: HandoffCard): Promise<void> {
  try {
    await paseo.agents.ref(card.requesterAgentId).timeline.append({
      type: "plugin",
      id: `handoff:${card.targetAgentId}`,
      ...HANDOFF_CARD,
      data: { ...HandoffCardSchema.parse({ ...card, status: { ...card.status, error: null } }) } as never,
    });
  } catch {
    console.warn("dovspace-bots: a handoff card could not be displayed");
  }
}

/** Read one target chat, verify ownership, and extract the latest answer. */
export async function readHandoffChat(
  paseo: PaseoApi,
  chatId: string,
  caller: { botId: string; agentId?: string },
): Promise<{ status: HandoffStatus; labels: Record<string, string>; title: string }> {
  const snapshot = await paseo.agents.ref(chatId).refresh().catch(() => null);
  const agent = snapshot?.agent;
  if (!agent) throw new Error("There's no chat with that id.");
  const labels = (agent.labels ?? {}) as Record<string, string>;
  const owner = labels[BOT_LABEL];
  const askedBy = labels[ASKED_BY_LABEL];
  const allowed = owner === caller.botId || askedBy === caller.botId;
  if (!allowed) throw new Error("You can only check your own chats and chats you started with ask_bot.");
  if (
    owner !== caller.botId &&
    askedBy &&
    labels[ASKED_IN_LABEL] &&
    caller.agentId &&
    labels[ASKED_IN_LABEL] !== caller.agentId
  ) {
    throw new Error("That handoff belongs to another chat.");
  }
  const page = await paseo.agents.ref(chatId).timeline.refetch({
    direction: "tail",
    projection: "projected",
    limit: 80,
  });
  const reply = finalReply(page.entries);
  const state = stateOf(agent);
  return {
    labels,
    title: agent.title ?? "Untitled chat",
    status: HandoffStatusSchema.parse({
      state,
      reply: reply.length > REPLY_MAX ? `${reply.slice(0, REPLY_MAX - 2)}…` : reply,
      error: agent.lastError ? String(agent.lastError).slice(0, 1000) : null,
    }),
  };
}

function describe(result: HandoffResult, targetName: string): string {
  switch (result.status.state) {
    case "running":
      return `${targetName} is still working in chat ${result.chatId}. Use check_chat with that id for the answer.`;
    case "permission":
      return `${targetName} is waiting for the user to approve something in chat ${result.chatId}. Check it later.`;
    case "error":
      return `${targetName}'s chat ${result.chatId} stopped with an error: ${result.status.error ?? "unknown error"}`;
    case "archived":
      return `${targetName}'s chat ${result.chatId} was archived. Start a new request if needed.`;
    default:
      return result.status.reply.trim()
        ? `${targetName} answered (chat ${result.chatId}):\n\n${result.status.reply}`
        : `${targetName} finished in chat ${result.chatId} without a reply.`;
  }
}

/** Team-aware delegation with scope intersection and handoff cards. */
export class HandoffService {
  constructor(
    readonly host: BotsHost,
    private readonly access?: Pick<WorkAccess, "require" | "requireLive">,
    private readonly create = startBotChat,
    private readonly verifyHandoffScope?: (scope: PmScope) => Promise<void>,
    private readonly connectionFor?: () => Promise<PmConnection>,
  ) {}

  async targets(caller: Bot, agentId: string): Promise<Bot[]> {
    const [values, chat] = await Promise.all([this.host.values(), this.host.chatOf(agentId)]);
    const from = values?.bots.find(bot => bot.id === caller.id);
    if (!values || !from || from.archived || from.contactBots === "off" || chat?.botId !== from.id ||
        !chat.scope || chat.labels[ASKED_BY_LABEL]) return [];
    const scope = handoffScope(chat.scope, from.pm);
    if (!scope) return [];
    const room = teamRunScope(chat.labels, chat.scope);
    const team = teamOf(from.id, values.teams, room?.teamId);
    if (!team && (room || values.teams.some(other => isTeamMember(other, from.id)))) return [];
    const current = room ? await this.access?.require(room) : null;
    if (room && (!current?.members.some(bot => bot.id === from.id) || chat.labels[TEAM_DISPATCH_LABEL] !== agentId)) return [];
    return (current?.members ?? values.bots).flatMap(bot => {
      if (bot.archived || bot.id === from.id || (team && !isTeamMember(team, bot.id))) return [];
      const pm = handoffScope(scope, bot.pm);
      if (!pm) return [];
      const duty = team && teamDuty(team, bot.id);
      return [{ ...bot, pm, ...(duty && { title: duty, description: "" }) }];
    });
  }

  private async busy(target: Bot): Promise<boolean> {
    const paseo = this.host.paseo;
    if (!paseo) return true;
    const result = await paseo.agents
      .list({
        includeBackground: true,
        filter: { labels: { [BOT_LABEL]: target.id }, includeArchived: false, includeBackground: true },
      })
      .catch(() => null);
    if (!result) return true;
    return result.entries.some((entry) => {
      const labels = (entry.agent.labels ?? {}) as Record<string, string>;
      if (!labels[ASKED_BY_LABEL] && !labels[TEAM_DISPATCH_LABEL] && !entry.agent.metadata?.[HANDOFF_REQUEST_METADATA]) return false;
      return (
        entry.agent.status === "running" ||
        entry.agent.status === "initializing" ||
        !!entry.agent.pendingPermissions?.length
      );
    });
  }

  async start(input: HandoffStart): Promise<HandoffStartResult> {
    const identity: HandoffIdentity = {
      requesterBotId: input.caller.bot.id, requesterAgentId: input.caller.agentId, targetBotId: input.target.id,
    };
    return withBotLaunch(identity.targetBotId, async () => {
      const prepared = await this.authorize(identity, input.caller.scope);
      const message = input.message.trim();
      if (redactSecrets(message) !== message) throw new Error("Remove credentials from the handoff message before delegating.");
      const chatId = input.chatId ?? null;
      const candidate = newHandoffApproval({
        ...identity, requesterName: prepared.from.name, targetName: prepared.target.name, room: prepared.room,
        privateOrigin: prepared.privateOrigin,
        offerKey: offerKey(identity, prepared.scope, chatId, message),
        scope: prepared.scope, message, followUpChatId: chatId, wait: input.wait, notify: input.notify,
      });
      const approval = await readHandoffApproval(candidate.approvalId);
      if (approval) {
        await this.requireApprovalOrigin(approval);
        const view = await this.approvalResult(approval);
        const text = view.status === "pending" ? "This handoff is waiting for user approval. Do not resubmit it."
          : view.status === "rejected" ? "The user rejected this handoff. It will not be sent."
          : view.status === "expired" ? "This handoff approval expired. It was not sent."
          : view.status === "dispatched" ? `This handoff was dispatched in chat ${view.resultChatId}. Use check_chat for the answer.`
          : "The handoff dispatch could not be confirmed. Do not retry it.";
        return { approvalId: approval.approvalId, text };
      }
      if (prepared.from.contactBots === "allow") {
        const resultChatId = await this.launch(identity, prepared, { message, chatId, notify: input.notify });
        return this.waitFor(resultChatId, prepared.target, { bot: prepared.from, agentId: identity.requesterAgentId }, message, input.wait);
      }
      if (chatId) candidate.scope = await this.followUp(identity, prepared, chatId);
      await saveHandoffApproval(candidate);
      await publishHandoffApproval(this.host.requirePaseo(), candidate);
      return { approvalId: candidate.approvalId, text: "This handoff is waiting for user approval. Do not resubmit it." };
    });
  }

  private async authorize(identity: HandoffIdentity, sourceScope: PmScope, scope?: PmScope): Promise<AuthorizedHandoff> {
    const paseo = this.host.requirePaseo();
    const [values, origin] = await Promise.all([
      this.host.values(),
      paseo.agents.ref(identity.requesterAgentId).refresh(),
    ]);
    const from = values?.bots.find((bot) => bot.id === identity.requesterBotId);
    const target = values?.bots.find((bot) => bot.id === identity.targetBotId);
    const agent = origin?.agent;
    if (!values || !from || from.archived || !agent || agent.archivedAt || agent.labels[BOT_LABEL] !== from.id || agent.labels[ASKED_BY_LABEL]) {
      throw new Error("This conversation may not delegate work.");
    }
    if (from.contactBots === "off") throw new Error("This bot may not contact other bots.");
    if (!target || target.id === from.id || target.archived) {
      throw new Error("That bot is not a teammate this bot may hand work to.");
    }
    const pm = PmScopeSchema.safeParse(agent.metadata?.[PM_SCOPE_METADATA]);
    if (!scope && pm.success) {
      const authorized = handoffScope(pm.data, from.pm);
      const shared = authorized && handoffScope(sourceScope, authorized);
      scope = (shared && handoffScope(shared, target.pm)) ?? undefined;
    }
    if (!scope || !pm.success || !covers(from.pm, scope) || !covers(pm.data, scope) || !covers(target.pm, scope)) {
      throw new Error("This handoff's PM scope is no longer shared.");
    }
    const room = teamRunScope(agent.labels, pm.data);
    if (room) {
      const current = await this.access?.requireLive(room);
      if (!current || !current.members.some((bot) => bot.id === from.id) || !current.members.some((bot) => bot.id === target.id) ||
          scope.workspaceId !== room.workspaceId || scope.projectIds.length !== 1 || scope.projectIds[0] !== room.projectId ||
          agent.labels[TEAM_DISPATCH_LABEL] !== agent.id) {
        throw new Error("These teammates cannot collaborate in this project.");
      }
      await assertTeamContext(room, agent.id, undefined, "ask_bot", undefined, await this.connectionFor?.());
      return { from, target, scope, room };
    }
    const privateOrigin = privateHandoffOrigin(values.teams, from.id, target.id);
    if (!privateOrigin) throw new Error("Open the intended team room to hand work to this teammate.");
    return { from, target, scope, room, privateOrigin };
  }

  private async followUp(
    identity: HandoffIdentity,
    { scope, room, privateOrigin }: Pick<AuthorizedHandoff, "scope" | "room" | "privateOrigin">,
    chatId: string,
  ) {
    const agent = (await this.host.requirePaseo().agents.ref(chatId).refresh())?.agent;
    if (agent?.labels[BOT_LABEL] !== identity.targetBotId || agent.labels[ASKED_BY_LABEL] !== identity.requesterBotId ||
        agent.labels[ASKED_IN_LABEL] !== identity.requesterAgentId || agent.archivedAt) {
      throw new Error("You can only continue an active chat started by this conversation with the same bot.");
    }
    const pm = PmScopeSchema.safeParse(agent.metadata?.[PM_SCOPE_METADATA]);
    if (!pm.success || !covers(scope, pm.data) ||
        (agent.labels[PRIVATE_HANDOFF_ORIGIN] && agent.labels[PRIVATE_HANDOFF_ORIGIN] !== privateOrigin) ||
        (room ? agent.labels[TEAM_DISPATCH_LABEL] !== identity.requesterAgentId || agent.labels[TEAM_ROOM_LABEL] !== room.teamId
          : !!(agent.labels[TEAM_ROOM_LABEL] || agent.labels[TEAM_DISPATCH_LABEL]))) {
      throw new Error("That handoff belongs to another project or conversation.");
    }
    if (stateOf(agent) === "running" || stateOf(agent) === "permission") {
      throw new Error("The other bot is still working. Use check_chat before sending a follow-up.");
    }
    return pm.data;
  }

  private async requireApprovalOrigin(approval: HandoffApproval) {
    const snapshot = await this.host.requirePaseo().agents.ref(approval.requesterAgentId).refresh();
    const agent = snapshot?.agent;
    const pm = PmScopeSchema.safeParse(agent?.metadata?.[PM_SCOPE_METADATA]);
    if (!agent || agent.labels[BOT_LABEL] !== approval.requesterBotId || agent.labels[ASKED_BY_LABEL] || !pm.success) {
      throw new Error("This approval does not belong to an accessible chat.");
    }
    const room = teamRunScope(agent.labels, pm.data);
    if (room || approval.room) {
      if (!room || !approval.room || workKey(room) !== workKey(approval.room) || agent.labels[TEAM_DISPATCH_LABEL] !== agent.id || !this.access) {
        throw new Error("This approval does not belong to an accessible project.");
      }
      const { members } = await this.access.require(room);
      if (!members.some(bot => bot.id === approval.requesterBotId) || !members.some(bot => bot.id === approval.targetBotId)) {
        throw new Error("This teammate cannot access the handoff project.");
      }
    } else if (approval.privateOrigin) {
      const values = await this.host.values();
      if (!values || privateHandoffOrigin(values.teams, approval.requesterBotId, approval.targetBotId) !== approval.privateOrigin) {
        throw new Error("This handoff's team membership changed.");
      }
    }
  }

  private async approvalResult(approval: HandoffApproval): Promise<HandoffApprovalView> {
    if (approval.decision.status === "dispatching") {
      const { ledger } = await offerLedger(approval.targetBotId);
      const key = approval.offerKey;
      const chatId = ledger.sent[key] ?? (ledger.pending?.key === key &&
        await confirmedOffer(this.host.requirePaseo(), approval.targetBotId, ledger.pending) ? ledger.pending.agentId : null);
      if (chatId) return { ...handoffApprovalView(approval), status: "dispatched", resultChatId: chatId };
    }
    return handoffApprovalView(approval);
  }

  async approval(approvalId: string): Promise<HandoffApprovalView> {
    const approval = await readHandoffApproval(approvalId);
    if (!approval) throw new Error("This handoff approval no longer exists.");
    await this.requireApprovalOrigin(approval);
    return this.approvalResult(approval);
  }

  async approvals(origin: { agentId: string } | { scope: WorkScope }) {
    const approvals = [];
    if ("scope" in origin) {
      if (!this.access) throw new Error("This team project is not accessible.");
      await this.access.require(origin.scope);
    } else {
      const chat = await this.host.chatOf(origin.agentId);
      if (!chat || teamRunScope(chat.labels, chat.scope)) throw new Error("This chat is not accessible.");
    }
    for await (const approval of listHandoffApprovals(origin)) {
      const state = handoffApprovalStatus(approval);
      if (state === "pending" || state === "dispatching") approvals.push({ approvalId: approval.approvalId });
    }
    return { approvals };
  }

  async decideApproval(approvalId: string, decision: "approve" | "reject"): Promise<HandoffApprovalView> {
    const initial = await readHandoffApproval(approvalId);
    if (!initial) throw new Error("This handoff approval no longer exists.");
    return withBotLaunch(initial.targetBotId, async () => {
      const approval = (await readHandoffApproval(approvalId))!;
      await this.requireApprovalOrigin(approval);
      if (handoffApprovalStatus(approval) !== "pending") return this.approvalResult(approval);
      if (decision === "reject") {
        approval.decision = { status: "rejected" };
        await saveHandoffApproval(approval);
        return handoffApprovalView(approval);
      }
      const prepared = await this.authorize(approval, approval.scope, approval.scope);
      if ((approval.privateOrigin && approval.privateOrigin !== prepared.privateOrigin) ||
          (prepared.room ? workKey(prepared.room) : null) !== (approval.room ? workKey(approval.room) : null)) {
        throw new Error("The original conversation has changed.");
      }
      await this.launch(approval, prepared, { message: approval.message, chatId: approval.followUpChatId, notify: approval.notify }, approval);
      return this.approvalResult(approval);
    });
  }

  private async launch(
    identity: HandoffIdentity,
    { from, target, scope, room, privateOrigin }: AuthorizedHandoff,
    input: { message: string; chatId: string | null; notify: boolean },
    approval?: HandoffApproval,
  ): Promise<string> {
    const paseo = this.host.requirePaseo();
    const caller = { bot: from, agentId: identity.requesterAgentId };
    const { ledger, path } = await offerLedger(target.id);
    const key = approval?.offerKey ?? offerKey(identity, scope, input.chatId, input.message);
    if (ledger.pending) {
      const pending = ledger.pending;
      const proven = await confirmedOffer(paseo, target.id, pending);
      if (!proven) throw new Error("A previous handoff's result needs confirmation. Do not submit it again.");
      ledger.sent[pending.key] = pending.agentId; ledger.pending = null;
      await atomicWrite(path, JSON.stringify(ledger));
    }
    const saveOffer = async (agentId: string, followup: boolean) => {
      if (Object.keys(ledger.sent).length >= 6000) throw new Error("This teammate's saved handoff history is full.");
      if (approval) {
        approval.decision = { status: "dispatching" };
        await saveHandoffApproval(approval);
      }
      ledger.pending = { key, agentId, followup };
      await atomicWrite(path, JSON.stringify(ledger));
    };
    const accepted = async (agentId: string) => {
      ledger.sent[key] = agentId; ledger.pending = null;
      await atomicWrite(path, JSON.stringify(ledger));
    };
    const markDispatched = async (agentId: string) => {
      if (!approval) return;
      approval.decision = { status: "dispatched", chatId: agentId, dispatchedAt: Date.now() };
      await saveHandoffApproval(approval);
    };
    const recheck = async () => {
      if (approval && !room) {
        if (!this.verifyHandoffScope) throw new Error("Cannot verify live PM access for this handoff.");
        await this.verifyHandoffScope(scope);
      }
      const current = await this.authorize(identity, scope, scope);
      if (current.privateOrigin !== privateOrigin || (current.room ? workKey(current.room) : null) !== (room ? workKey(room) : null)) {
        throw new Error("The original conversation has changed.");
      }
      if (approval ? handoffApprovalStatus(approval) !== "pending" : current.from.contactBots !== "allow") {
        throw new Error("This handoff requires a current approval.");
      }
    };
    const prior = ledger.sent[key];
    if (prior) {
      await markDispatched(prior);
      return prior;
    }
    if (input.chatId) {
      const chatScope = await this.followUp(identity, { scope, room, privateOrigin }, input.chatId);
      if (approval && !covers(chatScope, scope)) throw new Error("The follow-up chat's PM scope changed.");
      await recheck();
      await paseo.agents.ref(input.chatId).setMetadata({
        [SAVED_REPLY]: null,
        [SUMMARY]: redactSecrets(foldText(input.message, 600)),
        ...(room ? { [TEAM_TURN_OUTCOME]: null } : {}),
        [HANDOFF_REQUEST_METADATA]: HandoffRequestSchema.parse({
          requesterBotId: caller.bot.id,
          requesterAgentId: caller.agentId,
          notify: input.notify,
        }),
      });
      await saveOffer(input.chatId, true);
      await paseo.agents.ref(input.chatId).send(askPrompt(caller.bot.name, input.message), { messageId: key });
      await accepted(input.chatId);
      await markDispatched(input.chatId);
      return input.chatId;
    }
    if (await this.busy(target)) {
      throw new Error(`${target.name} is busy with another handoff or chat. Try again after it finishes.`);
    }
    const request = HandoffRequestSchema.parse({
      requesterBotId: caller.bot.id,
      requesterAgentId: caller.agentId,
      notify: input.notify,
    });
    const agentId = randomUUID();
    const chat = await this.create({
      agentId,
      paseo,
      host: this.host,
      bot: target,
      prompt: askPrompt(caller.bot.name, input.message),
      title: `${caller.bot.name}: ${foldText(input.message, 60)}`,
      scope,
      labels: {
        [ASKED_BY_LABEL]: caller.bot.id,
        [ASKED_IN_LABEL]: caller.agentId,
        [ASK_NOTIFY_LABEL]: String(input.notify),
        ...(privateOrigin && { [PRIVATE_HANDOFF_ORIGIN]: privateOrigin }),
        ...(room ? { [TEAM_ROOM_LABEL]: room.teamId, [TEAM_DISPATCH_LABEL]: identity.requesterAgentId } : {}),
      },
      metadata: { [HANDOFF_REQUEST_METADATA]: request, [SUMMARY]: redactSecrets(foldText(input.message, 600)), [OFFER]: key,
        ...(room ? { [TEAM_CONTEXT_METADATA]: 0 } : {}) },
      handoff: { fromName: caller.bot.name },
      beforeCreate: async () => { await recheck(); await saveOffer(agentId, false); },
    });
    await accepted(chat.agentId);
    await markDispatched(chat.agentId);
    await publishHandoff(paseo, {
      requesterBotId: caller.bot.id,
      requesterAgentId: caller.agentId,
      targetBotId: target.id,
      targetAgentId: chat.agentId,
      targetName: target.name.slice(0, 200),
      request: foldText(input.message, 600),
      createdAt: new Date().toISOString(),
      status: { state: "running", reply: "", error: null },
    });
    return chat.agentId;
  }

  private async waitFor(
    chatId: string,
    target: Bot,
    caller: { bot: Bot; agentId: string },
    message: string,
    wait: boolean,
  ): Promise<HandoffResult> {
    const paseo = this.host.requirePaseo();
    if (wait) await paseo.agents.ref(chatId).waitForFinish(WAIT_MS).catch(() => null);
    const read = await this.check(caller, chatId, false);
    const result: HandoffResult = { chatId, status: read.status, text: "" };
    result.text = describe(result, target.name);
    await publishHandoff(paseo, {
      requesterBotId: caller.bot.id,
      requesterAgentId: caller.agentId,
      targetBotId: target.id,
      targetAgentId: chatId,
      targetName: target.name.slice(0, 200),
      request: foldText(message, 600),
      createdAt: new Date().toISOString(),
      status: read.status,
    });
    return result;
  }

  async check(
    caller: { bot: Bot; agentId: string },
    chatId: string,
    wait: boolean,
  ): Promise<{ chatId: string; status: HandoffStatus; text: string }> {
    const [origin, requested] = await Promise.all([this.host.chatOf(caller.agentId), this.host.chatOf(chatId)]);
    if (!origin || origin.botId !== caller.bot.id || !requested) throw new Error("This chat is not accessible.");
    if ((origin.labels[ASKED_BY_LABEL] && chatId !== caller.agentId) ||
        (requested.botId !== caller.bot.id && (requested.labels[ASKED_BY_LABEL] !== caller.bot.id ||
          requested.labels[ASKED_IN_LABEL] !== caller.agentId))) throw new Error("That handoff belongs to another chat.");
    const room = teamRunScope(origin.labels, origin.scope);
    const other = teamRunScope(requested.labels, requested.scope);
    if (room || other) {
      if (!room || !other || room.teamId !== other.teamId || room.workspaceId !== other.workspaceId || room.projectId !== other.projectId ||
          requested.labels[TEAM_DISPATCH_LABEL] !== origin.labels[TEAM_DISPATCH_LABEL] ||
          (chatId !== caller.agentId && requested.labels[ASKED_IN_LABEL] !== caller.agentId)) throw new Error("That chat belongs to a different conversation.");
      const current = await this.access?.requireLive(room);
      if (!current?.members.some(b => b.id === requested.botId) || !current.members.some(b => b.id === caller.bot.id)) throw new Error("That teammate cannot access this project.");
    }
    if (!requested.scope || !covers(origin.scope, requested.scope) || !covers(caller.bot.pm, requested.scope)) throw new Error("This chat's project is not accessible.");
    if (requested.botId !== caller.bot.id) {
      const target = await this.host.bot(requested.botId);
      if (!target || target.archived || !covers(target.pm, requested.scope)) throw new Error("This teammate's project is not accessible.");
      if (!room) {
        const values = await this.host.values();
        const binding = values && privateHandoffOrigin(values.teams, caller.bot.id, target.id);
        if (!binding || (requested.labels[PRIVATE_HANDOFF_ORIGIN] && requested.labels[PRIVATE_HANDOFF_ORIGIN] !== binding)) {
          throw new Error("This handoff's team membership changed.");
        }
      }
    }
    const paseo = this.host.requirePaseo();
    const read = await readHandoffChat(paseo, chatId, { botId: caller.bot.id, agentId: caller.agentId });
    if (wait && read.status.state === "running") {
      await paseo.agents.ref(chatId).waitForFinish(WAIT_MS).catch(() => null);
      return this.check(caller, chatId, false);
    }
    const owner = read.labels[BOT_LABEL] ?? "";
    const target = owner === caller.bot.id ? null : await this.host.bot(owner);
    const who = owner === caller.bot.id ? "You" : (target?.name ?? "The other bot");
    return {
      chatId,
      status: read.status,
      text: `"${read.title}": ${describe({ chatId, status: read.status, text: "" }, who)}`,
    };
  }

  /** Publish an updated card when a delegated chat finishes. */
  async afterTurn(paseo: PaseoApi, agentId: string): Promise<void> {
    const snapshot = await paseo.agents.ref(agentId).refresh().catch(() => null);
    const agent = snapshot?.agent;
    if (!agent) return;
    const labels = (agent.labels ?? {}) as Record<string, string>;
    const requesterBotId = labels[ASKED_BY_LABEL];
    const requesterAgentId = labels[ASKED_IN_LABEL];
    const targetBotId = labels[BOT_LABEL];
    if (!requesterBotId || !requesterAgentId || !targetBotId) return;
    const requester = (await paseo.agents.ref(requesterAgentId).refresh())?.agent;
    if (!requester) return;
    const target = await this.permitted(requester, agent, true);
    if (!target) return;
    const read = await readHandoffChat(paseo, agentId, { botId: requesterBotId, agentId: requesterAgentId });
    const request = typeof agent.metadata?.[SUMMARY] === "string" ? agent.metadata[SUMMARY] : agent.title ?? "";
    const card: HandoffCard = {
      requesterBotId,
      requesterAgentId,
      targetBotId,
      targetAgentId: agentId,
      targetName: target.name.slice(0, 200),
      request,
      createdAt: agent.createdAt,
      status: read.status,
    };
    const saved = PrivateHandoffSchema.parse({ ...card, status: { state: read.status.state, reply: redactSecrets(read.status.reply) } });
    await paseo.agents.ref(agentId).setMetadata({ [SAVED_REPLY]: saved });
    const handoff = HandoffRequestSchema.safeParse(agent.metadata?.[HANDOFF_REQUEST_METADATA]);
    if (handoff.success ? handoff.data.notify : labels[ASK_NOTIFY_LABEL] !== "false") await publishHandoff(paseo, card);
  }

  private async permitted(requester: PaseoAgent, target: PaseoAgent, allowTeam = false) {
    const from = requester.labels[BOT_LABEL], to = target.labels[BOT_LABEL];
    if (!from || !to || target.labels[ASKED_BY_LABEL] !== from || target.labels[ASKED_IN_LABEL] !== requester.id) return null;
    const [caller, recipient] = await Promise.all([this.host.bot(from), this.host.bot(to)]);
    const origin = PmScopeSchema.safeParse(requester.metadata?.[PM_SCOPE_METADATA]);
    const saved = PmScopeSchema.safeParse(target.metadata?.[PM_SCOPE_METADATA]);
    if (!caller || caller.archived || !recipient || !origin.success || !saved.success || !covers(origin.data, saved.data) ||
        recipient.archived || !covers(caller.pm, saved.data) || !covers(recipient.pm, saved.data)) return null;
    const sourceScope = teamRunScope(requester.labels, origin.data), targetScope = teamRunScope(target.labels, saved.data);
    if (sourceScope || targetScope) {
      if (!allowTeam || !sourceScope || !targetScope || sourceScope.teamId !== targetScope.teamId ||
          sourceScope.projectId !== targetScope.projectId || requester.labels[TEAM_DISPATCH_LABEL] !== target.labels[TEAM_DISPATCH_LABEL]) return null;
      const current = await this.access?.requireLive(sourceScope);
      if (!current?.members.some(b => b.id === to) || !current.members.some(b => b.id === from)) return null;
    } else {
      const values = await this.host.values();
      const binding = values && privateHandoffOrigin(values.teams, from, to);
      if (!binding || (target.labels[PRIVATE_HANDOFF_ORIGIN] && target.labels[PRIVATE_HANDOFF_ORIGIN] !== binding)) return null;
    }
    return recipient;
  }

  /** Durable metadata on the labeled target, never tool output or ephemeral timeline cards. */
  async privateRecords(botId: string, agentId: string) {
    const paseo = this.host.requirePaseo();
    const requester = (await paseo.agents.ref(agentId).refresh())?.agent;
    if (!requester || requester.labels[BOT_LABEL] !== botId || requester.labels[TEAM_ROOM_LABEL]) throw new Error("This chat is not accessible.");
    const records: PrivateHandoff[] = [];
    let cursor: string | undefined;
    do {
      const page = await paseo.agents.list({ includeBackground: true, filter: { includeBackground: true, includeArchived: true, labels: { [ASKED_BY_LABEL]: botId, [ASKED_IN_LABEL]: agentId } }, page: { limit: 50, cursor } });
      for (const { agent } of page.entries) {
        const recipient = await this.permitted(requester, agent);
        if (!recipient) continue;
        const saved = PrivateHandoffSchema.safeParse(agent.metadata?.[SAVED_REPLY]);
        if (saved.success && saved.data.requesterAgentId === agentId && saved.data.targetAgentId === agent.id && saved.data.status.state === stateOf(agent)) {
          records.push({ ...saved.data, targetBotId: recipient.id, targetName: recipient.name });
        } else {
          const {status} = await readHandoffChat(paseo, agent.id, { botId, agentId });
          records.push({ requesterAgentId: agentId, targetAgentId: agent.id, targetBotId: recipient.id, targetName: recipient.name.slice(0, 200),
            request: foldText(typeof agent.metadata?.[SUMMARY] === "string" ? agent.metadata[SUMMARY] : agent.title ?? "", 600),
            createdAt: agent.createdAt, status: { state: status.state, reply: redactSecrets(status.reply) } });
        }
      }
      if (!page.pageInfo.hasMore) break;
      if (records.length >= 512 || !page.pageInfo.nextCursor || cursor === page.pageInfo.nextCursor) throw new Error("This chat's handoff history is too large to load.");
      cursor = page.pageInfo.nextCursor;
    } while (cursor);
    return records;
  }

  async status(requesterAgentId: string, targetAgentId: string): Promise<HandoffStatus | null> {
    const paseo = this.host.paseo;
    if (!paseo) return null;
    const [requester, target] = await Promise.all([
      paseo.agents.ref(requesterAgentId).refresh(),
      paseo.agents.ref(targetAgentId).refresh(),
    ]);
    if (!requester || !target) return null;
    const requesterBotId = (requester.agent.labels ?? {})[BOT_LABEL];
    if (!requesterBotId) return null;
    if (!await this.permitted(requester.agent, target.agent)) {
      throw new Error("That chat is not a handoff from this bot.");
    }
    const read = await readHandoffChat(paseo, targetAgentId, { botId: requesterBotId, agentId: requesterAgentId });
    return { ...read.status, error: null };
  }
}

export function registerHandoffs(server: PluginServerContext, service: HandoffService): () => void {
  return server.addHook("agent.turn.after", async ({ agent }, context) => {
    service.host.attach(context.paseo);
    await service
      .afterTurn(context.paseo, agent.id)
      .catch(() => console.warn("dovspace-bots: a handoff update is unavailable"));
  });
}
