import { PersonalCodeSchema } from "./code-profile";
import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { EMPTY_PM_SCOPE, PmScopeSchema, PmWriteModeSchema } from "./pm";
import { MessageBookmarkSchema } from "./bookmarks";
import { BOT_INSTRUCTIONS_MAX_CHARS, BotSetupReceiptSchema } from "./bot-setup";
import { avatarImageUrl } from "./avatar-image";
import { ExecutionHostIdSchema, ExecutionTargetSchema } from "./execution-target";

/** Agent labels carrying the bot id, the chat kind and a routine id. */
export const BOT_LABEL = "dovspace-bots.bot";
export const BOT_KIND_LABEL = "dovspace-bots.kind";
export const TEXT_CHAT_LABEL = "dovspace-bots.text-only";
export const ROUTINE_LABEL = "dovspace-bots.routine";

export const BOT_ID = /^[A-Za-z0-9_-]+$/;
export const ROUTINE_ID = /^[A-Za-z0-9_-]+$/;

const AvatarImageUrlSchema = z.string().nullable().default(null).transform(avatarImageUrl);

export const BotAvatarSchema = z.object({
  seed: z.string().default("bot"),
  style: z.enum(["pixel", "modern", "orbital"]).default("pixel"),
  palette: z.number().int().nullable().default(null),
  shape: z.enum(["circle", "rounded", "square"]).default("circle"),
  imageUrl: AvatarImageUrlSchema,
});
export type BotAvatar = z.infer<typeof BotAvatarSchema>;

export const RoutineScheduleSchema = z.discriminatedUnion("kind", [
  /** "HH:MM" on the selected days, in local time unless timeZone is set. 0 = Sunday. */
  z.object({
    kind: z.literal("daily"),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    timeZone: z.string().optional(),
    weekdays: z.array(z.number().int().min(0).max(6)).default([0, 1, 2, 3, 4, 5, 6]),
  }),
  z.object({ kind: z.literal("interval"), minutes: z.number().int().min(5).max(1440) }),
  z.object({ kind: z.literal("once"), at: z.string(), timeZone: z.string().optional() }),
  /** Five-field cron in local time unless timeZone is set. */
  z.object({
    kind: z.literal("cron"),
    expression: z.string(),
    timeZone: z.string().optional(),
  }),
  /** Runs when its webhook URL is called. */
  z.object({ kind: z.literal("webhook") }),
  /** Runs when PM emits a matching change notification. This is v1.1's event trigger. */
  z.object({
    kind: z.literal("pm-event"),
    eventTypes: z.array(z.string().trim().min(1).max(100)).max(40).default([]),
    aggregateKinds: z.array(z.string().trim().min(1).max(100)).max(40).default([]),
    /** Projects to watch; empty means the bot's PM projects. Must stay inside the bot scope. */
    projectIds: z.array(z.string().trim().min(1).max(80)).max(40).default([]),
    debounceMs: z.number().int().min(0).max(300_000).default(5_000),
  }),
]);
export type RoutineSchedule = z.infer<typeof RoutineScheduleSchema>;

export const RoutineOutputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }),
  z.object({ kind: z.literal("comment"), taskId: z.string().min(1) }),
  z.object({
    kind: z.literal("document"),
    documentId: z.string().min(1).nullable().default(null),
    projectId: z.string().min(1).nullable().default(null),
    title: z.string().max(300).nullable().default(null),
  }),
  z.object({
    kind: z.literal("task"),
    taskId: z.string().min(1),
    /** Null keeps a field; an empty string clears an optional text/date field. */
    title: z.string().max(300).nullable().default(null),
    description: z.string().max(24_000).nullable().default(null),
    priority: z.enum(["low", "medium", "high", "urgent"]).nullable().default(null),
    assigneeId: z.string().max(100).nullable().default(null),
    startDate: z.string().max(40).nullable().default(null),
    dueDate: z.string().max(40).nullable().default(null),
    labels: z.array(z.string().max(80)).max(30).nullable().default(null),
  }),
]);
export type RoutineOutput = z.infer<typeof RoutineOutputSchema>;

export const RoutineSchema = z.object({
  id: z.string().regex(ROUTINE_ID),
  name: z.string().trim().min(1).max(120),
  prompt: z.string().min(1).max(20_000),
  enabled: z.boolean().default(true),
  schedule: RoutineScheduleSchema,
  /** Edits and resumes start a new cadence without rewriting the creation date or history. */
  scheduledFrom: z.string().optional(),
  /** Absent on legacy routines; null explicitly requests a chat without a PM project. */
  target: z.object({ workspaceId: z.string().min(1), projectId: z.string().min(1) }).nullable().optional(),
  /** Where the result is written; none keeps runs chat-only. */
  pmOutput: RoutineOutputSchema.default({ kind: "none" }),
  /** A chat that receives a run card, when the user wants a results thread. */
  resultsChatId: z.string().nullable().default(null),
  createdAt: z.string(),
});
export type Routine = z.infer<typeof RoutineSchema>;

export const PlaybookSchema = z.object({
  id: z.string(),
  name: z.string(),
  triggers: z.array(z.string()).default([]),
  instructions: z.string(),
});
export type Playbook = z.infer<typeof PlaybookSchema>;

export const BotSchema = z.object({
  id: z.string().regex(BOT_ID, "Use letters, numbers, hyphens or underscores"),
  name: z.string().trim().min(1).max(120),
  /** One line shown in the list and given to the agent. */
  title: z.string().trim().max(200).default(""),
  description: z.string().max(4000).default(""),
  avatar: BotAvatarSchema.default({ seed: "bot", style: "pixel", palette: null, shape: "circle", imageUrl: null }),
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1).nullable().default(null),
  /** The provider's approval mode. */
  modeId: z.string().nullable().default(null),
  thinkingOptionId: z.string().nullable().default(null),
  execution: ExecutionTargetSchema.optional(),
  personalCode: PersonalCodeSchema.optional(),
  /** Stable instructions owned by the user. */
  soul: z.string().max(BOT_INSTRUCTIONS_MAX_CHARS).default(""),
  pm: PmScopeSchema.default(EMPTY_PM_SCOPE),
  writeMode: PmWriteModeSchema.default("propose"),
  skillIds: z.array(z.string()).default([]),
  codingSuggestions: z.boolean().optional(),
  contactBots: z.enum(["ask", "allow", "off"]).default("ask"),
  alwaysAllow: z.array(z.string()).optional(),
  routines: z.array(RoutineSchema).default([]),
  playbooks: z.array(PlaybookSchema).default([]),
  pinned: z.boolean().default(false),
  archived: z.boolean().default(false),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type Bot = z.infer<typeof BotSchema>;

export const BotHistoryEntrySchema = z.object({
  id: z.string(),
  botId: z.string(),
  at: z.string(),
  snapshot: BotSchema,
});
export type BotHistoryEntry = z.infer<typeof BotHistoryEntrySchema>;

export type AgentSettings = Pick<Bot, "provider" | "model" | "modeId" | "thinkingOptionId">;

export function changeAgentProvider(value: AgentSettings, provider: string): AgentSettings {
  return provider === value.provider ? value : { provider, model: null, modeId: null, thinkingOptionId: null };
}

export function changeAgentModel(value: AgentSettings, model: string | null): AgentSettings {
  return model === value.model ? value : { ...value, model, thinkingOptionId: null };
}

export const TeamLogoSchema = z.object({
  seed: z.string().default("team"),
  palette: z.number().int().nullable().default(null),
  imageUrl: AvatarImageUrlSchema,
});
export type TeamLogo = z.infer<typeof TeamLogoSchema>;

export const MAX_ACTIVE_PARTICIPANTS = 2;
export const TEAM_DUTY_LIMIT = 500;
const TeamSeatSchema = z.object({
  botId: z.string().regex(BOT_ID),
  duty: z.string().trim().max(TEAM_DUTY_LIMIT).default(""),
  active: z.boolean().default(false),
});
export type TeamSeat = z.infer<typeof TeamSeatSchema>;

export const TeamSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]+$/),
  name: z.string().trim().min(1).max(120),
  logo: TeamLogoSchema.nullable().default(null),
  /** The user's main contact, who hands work to the other members. */
  leadBotId: z.string().nullable().default(null),
  memberIds: z.array(z.string()).default([]),
  /** Only overrides. A missing seat inherits the bot's role and never listens. */
  seats: z.array(TeamSeatSchema).optional(),
  sharedInstructions: z.string().max(20_000).default(""),
  createdAt: z.string(),
  updatedAt: z.string(),
}).refine(team => {
  if (!team.seats?.length) return true;
  const members = new Set(team.memberIds);
  if (team.leadBotId) members.add(team.leadBotId);
  let active = 0;
  return team.seats.every(seat => members.delete(seat.botId)
    && (!seat.active || (seat.botId !== team.leadBotId && ++active <= MAX_ACTIVE_PARTICIPANTS)));
}, "Check team duties and active participants.");
export type Team = z.infer<typeof TeamSchema>;

export const PresetSchema = z.object({
  id: z.string(),
  name: z.string().trim().min(1).max(120),
  title: z.string().max(200).default(""),
  description: z.string().max(4000).default(""),
  avatar: BotAvatarSchema,
  soul: z.string().max(BOT_INSTRUCTIONS_MAX_CHARS).default(""),
  playbooks: z.array(PlaybookSchema).default([]),
  skillIds: z.array(z.string()).default([]),
  createdAt: z.string(),
});
export type Preset = z.infer<typeof PresetSchema>;

/** A team as stored in a paseo-bots team file: bots by their place in the file. */
export const TeamFileTeamSchema = z.object({
  name: z.string().max(120),
  logo: TeamLogoSchema.nullable().default(null),
  lead: z.number().int().min(0).nullable().default(null),
  members: z.array(z.number().int().min(0)).max(50).default([]),
  duties: z.array(z.object({
    member: z.number().int().min(0),
    duty: z.string().trim().max(TEAM_DUTY_LIMIT),
  })).max(50).optional(),
  instructions: z.string().max(20_000).default(""),
});
export type TeamFileTeam = z.infer<typeof TeamFileTeamSchema>;

export const BotDefaultsSchema = z.object({
  provider: z.string().default(""),
  model: z.string().nullable().default(null),
  modeId: z.string().nullable().default(null),
  thinkingOptionId: z.string().nullable().optional(),
  writeMode: PmWriteModeSchema.default("propose"),
});
export type BotDefaults = z.infer<typeof BotDefaultsSchema>;

export function automaticBotProvider(entries: readonly {
  provider: string;
  status: string;
  enabled: boolean;
  models?: readonly { isSelectable?: boolean }[];
}[]): string | undefined {
  let first: string | undefined;
  for (const entry of entries) {
    if (!entry.enabled || entry.status !== "ready" || !entry.models?.some((model) => model.isSelectable !== false)) continue;
    if (entry.provider === "claude") return entry.provider;
    first ??= entry.provider;
  }
  return first;
}

/**
 * Explicit choices override the host defaults; absent a saved PM policy, use the role's policy.
 * Local PM still applies its direct-write rule at runtime without replacing the stored policy.
 */
export function botStartSettings(input: {
  defaults?: BotDefaults;
  agent?: AgentSettings;
  readyProvider?: string;
  writeMode?: Bot["writeMode"];
  rolePolicy?: Bot["writeMode"];
}): (AgentSettings & Pick<Bot, "writeMode">) | null {
  const agent = input.agent ?? input.defaults;
  const provider = agent?.provider || input.readyProvider;
  if (!provider) return null;
  return {
    provider,
    model: agent?.model ?? null,
    modeId: agent?.modeId ?? null,
    thinkingOptionId: agent?.thinkingOptionId ?? null,
    writeMode: input.writeMode ?? input.defaults?.writeMode ?? input.rolePolicy ?? "propose",
  };
}

export const LibrarySkillSchema = z.object({
  id: z.string(),
  description: z.string().default(""),
  source: z.string().default(""),
  enabled: z.boolean().default(true),
  reviewedSha: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type LibrarySkill = z.infer<typeof LibrarySkillSchema>;

export const BotListUiSchema = z.object({
  showArchived: z.boolean().default(false),
  selectedBotId: z.string().nullable().default(null),
  botOrder: z.enum(["manual", "name"]).default("manual"),
  chatOrder: z.enum(["manual", "activity"]).default("activity"),
  chatLists: z.array(z.object({
    botId: z.string().regex(BOT_ID),
    remoteHostId: ExecutionHostIdSchema.optional(),
    remoteOrder: z.enum(["manual", "activity"]).optional(),
    manual: z.array(z.string().min(1).max(256)).max(5000),
    pinned: z.array(z.string().min(1).max(256)).max(500),
  })).max(500).default([]),
});
export type BotListUi = z.infer<typeof BotListUiSchema>;

export const botSettings = defineSettings({
  id: "bots",
  scope: "host",
  version: 3,
  schema: z.object({
    /** PM gateway used when no PM_INTEGRATION_BASE_URL is set. */
    pmBaseUrl: z.url({ protocol: /^https?$/ }).default("http://127.0.0.1:3225"),
    bots: z.array(BotSchema).default([]),
    teams: z.array(TeamSchema).default([]),
    presets: z.array(PresetSchema).default([]),
    history: z.array(BotHistoryEntrySchema).optional(),
    setupReceipts: z.array(BotSetupReceiptSchema).optional(),
    bookmarks: z.array(MessageBookmarkSchema).max(500).default([]),
    defaults: BotDefaultsSchema.optional(),
    library: z.object({ skills: z.array(LibrarySkillSchema).default([]) }).optional(),
    ui: BotListUiSchema.optional(),
  }),
  migrate: (values, fromVersion) => {
    let migrated: unknown = values;
    if (fromVersion < 2) {
      const root = (values ?? {}) as {
        pmBaseUrl?: unknown;
        bots?: Record<string, unknown>[];
      };
      const now = new Date().toISOString();
      migrated = {
        ...(typeof root.pmBaseUrl === "string" ? { pmBaseUrl: root.pmBaseUrl } : {}),
        bots: (root.bots ?? []).map((raw) => migrateV1Bot(raw, now)),
      };
    }
    if (fromVersion < 3) {
      migrated = { ...(migrated as Record<string, unknown>), teams: [], presets: [], bookmarks: [] };
    }
    return migrated;
  },
});
export type BotSettingsValues = z.infer<typeof botSettings.schema>;

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function nullableText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

/** v1 stored one workspace and one project flat on the bot. */
export function migrateV1Bot(raw: Record<string, unknown>, now = new Date().toISOString()): unknown {
  const workspaceId = nullableText(raw.pmWorkspaceId);
  const projectId = nullableText(raw.pmProjectId);
  const name = text(raw.name, "PM Bot");
  const provider = text(raw.provider, "claude");
  return {
    id: text(raw.id, newBotId()),
    name,
    title: text(raw.title),
    description: text(raw.description),
    avatar: { seed: text(raw.id, name), style: "pixel", palette: null, shape: "circle", imageUrl: null },
    provider,
    model: nullableText(raw.model),
    modeId: null,
    thinkingOptionId: null,
    soul: text(raw.soul),
    pm: {
      workspaceId,
      projectIds: projectId ? [projectId] : [],
      defaultProjectId: projectId,
      snapshotAt: workspaceId ? now : "",
    },
    writeMode: "propose",
    skillIds: [],
    contactBots: "ask",
    routines: [],
    playbooks: [],
    pinned: false,
    archived: false,
    createdAt: text(raw.createdAt, now),
    updatedAt: now,
  };
}

export function newBotId(): string {
  return `bot-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function newRoutineId(): string {
  return `rt-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function newProposalId(): string {
  return `pw-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function newTeamId(): string {
  return `team-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function newPresetId(): string {
  return `preset-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** Reusable identity and process knowledge, not execution privileges or routines. */
export function presetFromBot(bot: Bot): Preset {
  return {
    id: newPresetId(), createdAt: new Date().toISOString(),
    name: bot.name, title: bot.title, description: bot.description, avatar: bot.avatar,
    soul: bot.soul, playbooks: bot.playbooks, skillIds: bot.skillIds,
  };
}


/** The bot's PM workspace must exist before a chat can use PM tools. */
export function botProblems(bot: Bot): string[] {
  const problems: string[] = [];
  if (!bot.name.trim()) problems.push("Give the bot a name.");
  if (!bot.provider) problems.push("Pick an agent provider.");
  if (!bot.pm.workspaceId) problems.push("Choose a PM workspace.");
  if (bot.writeMode === "write" && bot.pm.projectIds.length === 0) {
    problems.push("Write mode needs at least one explicit PM project.");
  }
  for (const routine of bot.routines) {
    if (routine.schedule.kind !== "pm-event") continue;
    const outside = routine.schedule.projectIds.filter(
      (id) => bot.pm.projectIds.length > 0 && !bot.pm.projectIds.includes(id),
    );
    if (outside.length > 0) {
      problems.push(`Routine ${routine.name} watches projects outside the bot scope: ${outside.join(", ")}.`);
    }
  }
  return problems;
}

export function botById(values: BotSettingsValues | null | undefined, botId: string): Bot | null {
  return values?.bots.find((bot) => bot.id === botId) ?? null;
}

export function routineById(bot: Bot, routineId: string): Routine | null {
  return bot.routines.find((routine) => routine.id === routineId) ?? null;
}

export function allRoutines(values: BotSettingsValues): { bot: Bot; routine: Routine }[] {
  return values.bots.flatMap((bot) => bot.routines.map((routine) => ({ bot, routine })));
}
