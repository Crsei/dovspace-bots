import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import type { BotSettingsValues } from "./bot";

export const BOT_INSTRUCTIONS_MAX_CHARS = 24_000;
export const BOT_SETUP_PROMPT = "Help me configure your identity and standing instructions. Ask me what you should do and how you should work. When we agree on the wording, call propose_bot_setup with only the fields we want to change. Do not change PM scope, approvals, other bots, or credentials. Wait for me to review the proposal.";

export const BotSetupChangesSchema = z.strictObject({
  name: z.string().trim().min(1).max(120).optional(),
  title: z.string().trim().max(200).optional(),
  description: z.string().max(4000).optional(),
  soul: z.string().max(BOT_INSTRUCTIONS_MAX_CHARS).optional(),
});
export type BotSetupChanges = z.infer<typeof BotSetupChangesSchema>;

export const BotSetupChoiceSchema = z.enum(["apply", "reject"]);
export type BotSetupChoice = z.infer<typeof BotSetupChoiceSchema>;
const coordinates = z.object({ botId: z.string().min(1), agentId: z.string().min(1) });
const reference = coordinates.extend({ proposalId: z.uuid() });

export const BotSetupReceiptSchema = reference.extend({
  decision: BotSetupChoiceSchema,
  at: z.iso.datetime(),
});
export type BotSetupReceipt = z.infer<typeof BotSetupReceiptSchema>;

const proposalRecord = reference.extend({
  createdAt: z.iso.datetime(),
  before: BotSetupChangesSchema,
  changes: BotSetupChangesSchema,
  status: z.enum(["pending", "stale", "applied", "rejected"]),
});
export type BotSetupProposal = z.infer<typeof proposalRecord>;

export const botsSetupProposalsRpc = defineRpc({
  name: "bots.setup.proposals",
  input: coordinates,
  output: z.object({ proposals: z.array(proposalRecord) }),
});

export const botsSetupPrepareDecisionRpc = defineRpc({
  name: "bots.setup.prepare-decision",
  input: reference.extend({ decision: BotSetupChoiceSchema }),
  output: z.object({
    revision: z.string(),
    receipt: BotSetupReceiptSchema,
    changes: BotSetupChangesSchema.nullable(),
  }),
});
export type BotSetupDecision = z.infer<typeof botsSetupPrepareDecisionRpc.output>;

export function matchesSetupReceipt(left: Pick<BotSetupReceipt, "botId" | "agentId" | "proposalId">, right: typeof left): boolean {
  return left.proposalId === right.proposalId && left.botId === right.botId && left.agentId === right.agentId;
}

/** Apply a server-prepared decision only in a save against its exact settings revision. */
export function applyBotSetupDecision(values: BotSettingsValues, { receipt, changes }: BotSetupDecision): BotSettingsValues {
  if (values.setupReceipts?.some((entry) => matchesSetupReceipt(entry, receipt))) {
    throw new Error("This setup proposal has already been decided.");
  }
  const bot = values.bots.find((entry) => entry.id === receipt.botId);
  if (!bot || (receipt.decision === "apply" && (bot.archived || !changes))) {
    throw new Error("This setup proposal cannot be applied.");
  }
  return {
    ...values,
    bots: receipt.decision === "apply" ? values.bots.map((entry) => entry === bot
      ? { ...entry, ...changes, updatedAt: receipt.at } : entry) : values.bots,
    setupReceipts: [receipt, ...(values.setupReceipts ?? [])],
  };
}
