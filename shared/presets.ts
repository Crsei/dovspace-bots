import { newTeamId, type AgentSettings, type Bot, type Team } from "./bot";
import { saveTeam } from "./team";
import type { TeamTemplate } from "./team-templates";
import { newBotFromTemplate, templateById, type BotTemplate } from "./templates";

export const AUTOMATIC_AGENT: AgentSettings = { provider: "", model: null, modeId: null, thinkingOptionId: null };

type Named = { name: string };
type Translate = (phrase: string) => string;

function availableName(base: string, existing: readonly Named[]): string {
  let name = base;
  let number = 2;
  while (existing.some(item => item.name.toLowerCase() === name.toLowerCase())) name = `${base} ${number++}`;
  return name;
}

export function roleDraft(template: BotTemplate, bots: readonly Bot[], t: Translate): Bot {
  const bot = newBotFromTemplate({ template, ...AUTOMATIC_AGENT });
  bot.name = availableName(t(template.name), bots);
  bot.title = t(template.title);
  bot.description = t(template.description);
  bot.soul = t(template.soul);
  for (const routine of bot.routines) {
    routine.name = t(routine.name);
    routine.prompt = t(routine.prompt);
  }
  return bot;
}

export interface TeamPresetDraft {
  name: string;
  sharedInstructions: string;
  leadBotId: string;
  members: { bot: Bot; duty: string; active: boolean }[];
}

export function teamPresetDraft(template: TeamTemplate, bots: readonly Bot[], teams: readonly Team[], t: Translate): TeamPresetDraft {
  const members = template.roster.map(({ role, duty, mode }) => ({
    bot: roleDraft(templateById(role)!, bots, t), duty: t(duty), active: mode === "active",
  }));
  return {
    name: availableName(t(template.name), teams), sharedInstructions: t(template.instructions),
    leadBotId: members[0].bot.id, members,
  };
}

/** Only new IDs enter this batch. Nothing in an existing profile supplies access or execution settings. */
export function teamPresetBatch(draft: TeamPresetDraft, settings: AgentSettings & Pick<Bot, "writeMode">, pm: Bot["pm"]) {
  const bots = draft.members.map(({ bot }) => ({ ...bot, ...settings, name: bot.name.trim(), pm }));
  const teams = saveTeam([], null, {
    name: draft.name, sharedInstructions: draft.sharedInstructions, logo: null,
    memberIds: bots.map(bot => bot.id), leadBotId: draft.leadBotId,
    seats: draft.members.map(({ bot, active, duty }) => ({ botId: bot.id, active, duty })),
  }, newTeamId());
  return { bots, teams };
}
