import { BotSetupChangesSchema } from "../../shared/bot-setup";
import { botSetupService } from "../bot-setup";
import { defineTool, type NativeTool } from "./types";

export const botSetupTools: NativeTool[] = [
  defineTool({
    name: "propose_bot_setup",
    description: "In a private user chat, propose replacements for your own name, title, description or standing instructions (soul). Include only changed fields and never include secrets. This opens a review; it does not change settings, PM scope, tools, permissions, or other bots.",
    input: BotSetupChangesSchema,
    async run(changes, { host, bot, agentId }) {
      await botSetupService(host).create(bot.id, agentId, changes);
      return "Setup proposal is ready for review in this chat. No settings have changed. The user can apply or reject the proposal.";
    },
  }),
];
