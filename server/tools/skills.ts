import { z } from "zod";
import { BOT_KIND_LABEL } from "../../shared/bot";
import { TEAM_ROOM_LABEL } from "../../shared/team-chat";
import { isSharedSkillId, SharedSkillIdSchema, SKILL_LEARNING_CARD_KIND, SkillDraftSchema } from "../../shared/skill-library";
import { sharedSkillLibrary } from "../skill-library";
import { appendCard } from "../timeline";
import { defineTool, type NativeTool } from "./types";

export const skillTools: NativeTool[] = [
  defineTool({
    name: "read_skill",
    description: "Read an enabled, reviewed shared skill assigned to this bot, using its ID from the Skills list. Does not read paths, links, or assets.",
    input: z.object({ id: SharedSkillIdSchema }),
    available: ({ bot }) => bot.skillIds.some(isSharedSkillId),
    async run({ id }, { bot, host }) {
      const current = await host.bot(bot.id);
      const skill = current && !current.archived ? await sharedSkillLibrary().readAssigned(current.skillIds, id) : null;
      if (!skill) throw new Error("This shared skill is not approved and assigned to this bot.");
      return JSON.stringify({ name: skill.name, description: skill.description, sha: skill.sha, content: skill.content });
    },
  }),
  defineTool({
    name: "propose_skill",
    description: "Draft a reusable skill when the user explicitly asks to learn a skill. Shows a review card in this bot's private chat; it cannot save, enable, or assign the skill. Exclude secrets, sensitive project details, and full documents.",
    input: SkillDraftSchema,
    available: ({ paseo }) => paseo !== null,
    async run(draft, { bot, agentId, host, paseo }) {
      const chat = await host.chatOf(agentId);
      if (chat?.botId !== bot.id || chat.labels[BOT_KIND_LABEL] !== "chat" || chat.labels[TEAM_ROOM_LABEL]) {
        throw new Error("Skill proposals must be made in a private bot chat.");
      }
      const library = sharedSkillLibrary();
      const proposal = await library.propose(bot.id, agentId, draft);
      if (!(await appendCard(paseo, agentId, { kind: SKILL_LEARNING_CARD_KIND, version: 1, data: proposal }))) {
        await library.learning({ proposal, action: "discard" });
        throw new Error("Could not show the skill proposal in this chat.");
      }
      return "The skill draft is ready for the user to review and save. It has not been added to the library or assigned.";
    },
  }),
];
