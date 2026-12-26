import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { BOT_KIND_LABEL, type Bot, type BotSettingsValues } from "../shared/bot";
import {
  BotSetupChangesSchema, botsSetupPrepareDecisionRpc, botsSetupProposalsRpc, matchesSetupReceipt,
  type BotSetupChanges, type BotSetupChoice, type BotSetupDecision, type BotSetupProposal,
} from "../shared/bot-setup";
import { ASKED_BY_LABEL } from "../shared/handoff";
import { TEAM_ROOM_LABEL } from "../shared/team-chat";
import { pluginDataPath } from "./bot-home";
import { ensureRealDirectory, readJsonFile, writeJsonFile } from "./files";
import type { BotsHost, ChatIdentity } from "./host";

const MAX_PROPOSALS_PER_CHAT = 20;
const StoredProposalSchema = z.object({
  botId: z.string(),
  agentId: z.string(),
  proposalId: z.uuid(),
  createdAt: z.iso.datetime(),
  base: z.string().regex(/^[a-f0-9]{64}$/),
  before: BotSetupChangesSchema,
  changes: BotSetupChangesSchema,
});
const ProposalFileSchema = z.array(StoredProposalSchema).max(MAX_PROPOSALS_PER_CHAT);
type StoredProposal = z.infer<typeof StoredProposalSchema>;
type IdentityField = keyof BotSetupChanges;

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function baseVersion(values: BotSettingsValues, bot: Bot): string {
  return digest(JSON.stringify([bot, values.history?.find((entry) => entry.botId === bot.id)?.id]));
}

function status(proposal: StoredProposal, receipts: BotSettingsValues["setupReceipts"], current: string | null): BotSetupProposal["status"] {
  const receipt = receipts?.find((entry) => matchesSetupReceipt(entry, proposal));
  if (receipt) return receipt.decision === "apply" ? "applied" : "rejected";
  return current === proposal.base ? "pending" : "stale";
}

function interactiveChat(chat: ChatIdentity): boolean {
  return chat.labels[BOT_KIND_LABEL] === "chat" && !chat.routineId && !chat.labels[TEAM_ROOM_LABEL] && !chat.labels[ASKED_BY_LABEL];
}

export class BotSetupService {
  private readonly writes = new Map<string, Promise<unknown>>();

  constructor(
    private readonly host: { chatOf: BotsHost["chatOf"]; settings: Pick<BotsHost["settings"], "read"> },
    private readonly root = pluginDataPath(),
  ) {}

  private async chat(botId: string, agentId: string): Promise<ChatIdentity> {
    const chat = await this.host.chatOf(agentId);
    if (!chat || chat.botId !== botId) throw new Error("This setup proposal does not belong to the chat.");
    return chat;
  }

  private async settings(botId: string) {
    const state = await this.host.settings.read();
    if (state.status !== "ready") throw new Error("Bot settings are unavailable.");
    const bot = state.values.bots.find((entry) => entry.id === botId);
    if (!bot) throw new Error("This bot no longer exists.");
    return { ...state, bot };
  }

  private async file(botId: string, agentId: string): Promise<string> {
    const directory = join(this.root, "setup-proposals");
    await ensureRealDirectory(dirname(this.root), directory);
    return join(directory, `${digest(JSON.stringify([botId, agentId]))}.json`);
  }

  private async records(file: string, botId: string, agentId: string): Promise<StoredProposal[]> {
    const parsed = ProposalFileSchema.safeParse(await readJsonFile<unknown>(file, []));
    if (!parsed.success || parsed.data.some((record) => record.botId !== botId || record.agentId !== agentId)) {
      throw new Error("Saved setup proposals could not be verified.");
    }
    return parsed.data;
  }

  async create(botId: string, agentId: string, input: unknown): Promise<void> {
    const requested = BotSetupChangesSchema.parse(input);
    if (!interactiveChat(await this.chat(botId, agentId))) throw new Error("Bot setup is available in private user chats only.");
    const file = await this.file(botId, agentId);
    const write = async () => {
      const { bot, values } = await this.settings(botId);
      if (bot.archived) throw new Error("This bot is archived.");
      const changes: BotSetupChanges = {};
      const before: BotSetupChanges = {};
      for (const field of Object.keys(requested) as IdentityField[]) {
        const value = requested[field];
        if (value === undefined || value === bot[field]) continue;
        changes[field] = value;
        before[field] = bot[field];
      }
      const fields = Object.keys(changes) as IdentityField[];
      if (!fields.length) throw new Error("There are no identity or instruction changes to propose.");
      const base = baseVersion(values, bot);
      const records = await this.records(file, botId, agentId);
      if (records.some((entry) => Object.keys(entry.changes).length === fields.length
        && fields.every((field) => entry.changes[field] === changes[field])
        && status(entry, values.setupReceipts, base) === "pending")) return;
      if (records.length === MAX_PROPOSALS_PER_CHAT) {
        const removable = records.findLastIndex((entry) => status(entry, values.setupReceipts, base) !== "pending");
        if (removable < 0) throw new Error("Review the pending setup proposals before adding more to this chat.");
        records.splice(removable, 1);
      }
      await writeJsonFile(file, [{ botId, agentId, proposalId: randomUUID(), createdAt: new Date().toISOString(), base, before, changes }, ...records]);
    };
    const previous = this.writes.get(file) ?? Promise.resolve();
    const result = previous.then(write, write);
    this.writes.set(file, result);
    try {
      await result;
    } finally {
      if (this.writes.get(file) === result) this.writes.delete(file);
    }
  }

  async list(botId: string, agentId: string): Promise<BotSetupProposal[]> {
    if (!interactiveChat(await this.chat(botId, agentId))) return [];
    const [records, { bot, values }] = await Promise.all([
      this.file(botId, agentId).then((file) => this.records(file, botId, agentId)),
      this.settings(botId),
    ]);
    const current = records.length && !bot.archived ? baseVersion(values, bot) : null;
    return records.map((entry) => {
      const { base: _, ...record } = entry;
      return { ...record, status: status(entry, values.setupReceipts, current) };
    });
  }

  async prepare(botId: string, agentId: string, proposalId: string, decision: BotSetupChoice): Promise<BotSetupDecision> {
    if (!interactiveChat(await this.chat(botId, agentId))) throw new Error("Bot setup is available in private user chats only.");
    const [records, { bot, values, revision }] = await Promise.all([
      this.file(botId, agentId).then((file) => this.records(file, botId, agentId)),
      this.settings(botId),
    ]);
    const record = records.find((entry) => entry.proposalId === proposalId);
    if (!record) throw new Error("This setup proposal is unavailable.");
    const state = status(record, values.setupReceipts, bot.archived ? null : baseVersion(values, bot));
    if (state === "applied" || state === "rejected") throw new Error("This setup proposal has already been decided.");
    if (state === "stale" && decision === "apply") throw new Error("The bot changed after this proposal. Ask for a new proposal.");
    return {
      revision,
      receipt: { botId, agentId, proposalId, decision, at: new Date().toISOString() },
      changes: decision === "apply" ? record.changes : null,
    };
  }
}

const services = new WeakMap<BotsHost, BotSetupService>();

export function botSetupService(host: BotsHost): BotSetupService {
  let service = services.get(host);
  if (!service) {
    service = new BotSetupService(host);
    services.set(host, service);
  }
  return service;
}

export function registerBotSetup(server: PluginServerContext, host: BotsHost): void {
  const service = botSetupService(host);
  server.handle(botsSetupProposalsRpc, async ({ botId, agentId }, { paseo }) => {
    host.attach(paseo);
    return { proposals: await service.list(botId, agentId) };
  });
  server.handle(botsSetupPrepareDecisionRpc, ({ botId, agentId, proposalId, decision }, { paseo }) => {
    host.attach(paseo);
    return service.prepare(botId, agentId, proposalId, decision);
  });
}
