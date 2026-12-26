import { lstat, readdir } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { z } from "zod";
import type { Bot, Team, TeamFileTeam } from "../shared/bot";
import { portableRoutine } from "../shared/routines";
import { BotAvatarSchema, BotSchema, RoutineSchema, TeamFileTeamSchema, TeamSchema, newBotId, newRoutineId, newTeamId } from "../shared/bot";
import { redactSecrets } from "../shared/activity";
import { botDataPath, ensureBotHome } from "./bot-home";
import { atomicWrite, ensureRealDirectory, missingFile, readRegularText, safeFileParts } from "./files";

const FORMATS = z.enum(["paseo-bots", "paseo-bot"]);
const TEAM_FORMAT = "paseo-bots-team";
const MAX_FILES = 400;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_EXPORT_BYTES = 5_000_000;
const MAX_TEAM_BYTES = 20_000_000;
const MAX_DEPTH = 16;

const BotFieldsSchema = z.object({
  name: z.string().trim().min(1).max(120),
  title: z.string().max(200).default(""),
  description: z.string().max(4000).default(""),
  avatar: BotAvatarSchema.default({ seed: "bot", style: "pixel", palette: null, shape: "circle", imageUrl: null }),
  soul: z.string().max(24_000).default(""),
  provider: z.string().trim().min(1).default("claude"),
  model: z.string().max(200).nullable().default(null),
  modeId: z.string().max(100).nullable().default(null),
  thinkingOptionId: z.string().max(100).nullable().default(null),
  routines: z.array(z.unknown()).default([]),
  playbooks: z
    .array(z.object({ id: z.string().default(""), name: z.string(), triggers: z.array(z.string()).default([]), instructions: z.string() }))
    .default([]),
});

const ExportSchema = z.object({
  format: FORMATS,
  version: z.union([z.literal(1), z.literal(2)]),
  bot: BotFieldsSchema,
  skills: z.array(z.object({ id: z.string(), description: z.string().default(""), source: z.string().default("") })).default([]),
  mcpServers: z.array(z.unknown()).default([]),
  files: z.record(z.string(), z.string()).default({}),
});

const TeamFileSchema = z.object({
  format: z.literal(TEAM_FORMAT),
  version: z.literal(1),
  bots: z.array(z.unknown()).min(1).max(50),
  teams: z.array(TeamFileTeamSchema).default([]),
});

type ExportFile = z.infer<typeof ExportSchema>;

/** Never export daemon credentials, even if a user pasted one into memory or a skill. */
function sanitizeFile(text: string): string {
  return redactSecrets(text)
    .replace(/PM_INTEGRATION_(TOKEN|COOKIE)\s*=\s*\S+/g, "PM_INTEGRATION_$1=<redacted>")
    .replace(/\bpm_v4_session=[^\s;]+/g, "pm_v4_session=<redacted>");
}

async function collectFiles(botId: string, includeMemory: boolean): Promise<Record<string, string>> {
  const root = botDataPath(botId);
  const files: Record<string, string> = {};
  let count = 0;
  let bytes = 0;
  const rootInfo = await lstat(root).catch((error: unknown) => {
    if (missingFile(error)) return null;
    throw error;
  });
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return files;
  const walk = async (directory: string, depth: number) => {
    if (depth > MAX_DEPTH) throw new Error("Export folders are too deep.");
    for (const name of (await readdir(directory)).sort()) {
      const path = join(directory, name);
      const info = await lstat(path).catch(() => null);
      if (!info || info.isSymbolicLink()) continue;
      const key = relative(root, path).split(sep).join("/");
      if (info.isDirectory()) {
        if (key === "memory" || key.startsWith("memory/") || key === "skills" || key.startsWith("skills/")) await walk(path, depth + 1);
        continue;
      }
      const allowed =
        key === "MEMORY.md" ||
        key.startsWith("memory/") ||
        key.startsWith("skills/");
      if (!allowed) continue;
      if (key === "MEMORY.md" && !includeMemory) continue;
      if (key.startsWith("memory/") && !includeMemory) continue;
      if (!info.isFile()) continue;
      if (count >= MAX_FILES) throw new Error(`This bot has more than ${MAX_FILES} exportable files.`);
      const text = await readRegularText(path, MAX_FILE_BYTES);
      if (text === null) continue;
      const safe = sanitizeFile(text);
      bytes += Buffer.byteLength(safe, "utf8");
      if (bytes > MAX_EXPORT_BYTES) throw new Error("The bot export exceeds 5 MB. Export without memory.");
      count++;
      files[key] = safe;
    }
  };
  await walk(root, 0);
  return files;
}

function shareableBot(bot: Bot): z.infer<typeof BotFieldsSchema> {
  return {
    name: bot.name,
    title: bot.title,
    description: bot.description,
    avatar: bot.avatar,
    soul: bot.soul,
    provider: bot.provider,
    model: bot.model,
    modeId: bot.modeId,
    thinkingOptionId: bot.thinkingOptionId,
    // PM scope, write policy and results chats are deliberately not exported.
    routines: bot.routines.map((routine) => ({ ...portableRoutine(routine), id: newRoutineId() })),
    playbooks: bot.playbooks,
  };
}

export async function exportBot(input: { bot: Bot; includeMemory: boolean }): Promise<{ json: string }> {
  const files = await collectFiles(input.bot.id, input.includeMemory);
  const skills = [...new Set(Object.keys(files).flatMap((path) => (path.startsWith("skills/") ? [path.split("/")[1]!] : [])))].map(
    (id) => ({ id, description: "", source: "" }),
  );
  const payload = {
    format: "paseo-bots",
    version: 2,
    bot: shareableBot(input.bot),
    skills,
    mcpServers: [],
    files,
  };
  const json = JSON.stringify(payload, null, 2);
  if (Buffer.byteLength(json, "utf8") > MAX_EXPORT_BYTES) throw new Error("The bot export exceeds 5 MB.");
  return { json };
}

function parseExport(json: string): ExportFile {
  if (Buffer.byteLength(json, "utf8") > MAX_EXPORT_BYTES) throw new Error("Bot files must be at most 5 MB.");
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error("That isn't a paseo-bots export.");
  }
  const parsed = ExportSchema.safeParse(raw);
  if (!parsed.success) throw new Error("That isn't a paseo-bots export.");
  for (const [path, text] of Object.entries(parsed.data.files)) {
    if (safeFileParts(path).length > MAX_DEPTH + 3) throw new Error("An imported file path is too deep.");
    if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) throw new Error(`An imported file exceeds 512 KB: ${path}`);
  }
  return parsed.data;
}

function importedRoutines(raw: unknown[]): Bot["routines"] {
  const routines: Bot["routines"] = [];
  for (const entry of raw) {
    const parsed = RoutineSchema.safeParse({
      ...(entry as object),
      id: newRoutineId(),
      enabled: false,
      target: null,
      resultsChatId: null,
      pmOutput: { kind: "none" },
      createdAt: new Date().toISOString(),
    });
    if (parsed.success) routines.push(portableRoutine(parsed.data));
  }
  return routines;
}

/** Import a single bot file; returns fields for settings plus files written under a new bot home. */
export async function importBotJson(json: string): Promise<Bot> {
  const parsed = parseExport(json);
  const botId = newBotId();
  await ensureBotHome(botId);
  const skillIds = new Set<string>();
  for (const [path, text] of Object.entries(parsed.files)) {
    const parts = safeFileParts(path);
    const target = join(botDataPath(botId), ...parts);
    if (!(path === "MEMORY.md" || path.startsWith("memory/") || path.startsWith("skills/"))) continue;
    if (path.startsWith("skills/") && parts[1]) skillIds.add(parts[1]);
    await ensureRealDirectory(botDataPath(botId), dirname(target));
    await atomicWrite(target, text);
  }
  const now = new Date().toISOString();
  const bot = BotSchema.parse({
    ...parsed.bot,
    id: botId,
    pm: { workspaceId: null, projectIds: [], defaultProjectId: null, snapshotAt: "" },
    writeMode: "propose",
    skillIds: [...skillIds],
    contactBots: "ask",
    routines: importedRoutines(parsed.bot.routines),
    pinned: false,
    archived: false,
    createdAt: now,
    updatedAt: now,
  });
  return bot;
}

function teamFileTeams(bots: readonly Bot[], teams: readonly Team[]): TeamFileTeam[] {
  const index = new Map(bots.map((bot, position) => [bot.id, position]));
  return teams.flatMap((team) => {
    const members = [...new Set([...(team.leadBotId ? [team.leadBotId] : []), ...team.memberIds])].flatMap(
      (id) => index.get(id) ?? [],
    );
    if (members.length === 0) return [];
    return [{
      name: team.name,
      logo: team.logo,
      lead: team.leadBotId ? index.get(team.leadBotId) ?? null : null,
      members,
      // Duties are portable. Enabling extra automatic runs requires local consent.
      duties: (team.seats ?? []).flatMap(seat => {
        const member = index.get(seat.botId);
        return seat.duty && member !== undefined ? [{ member, duty: seat.duty }] : [];
      }),
      instructions: team.sharedInstructions,
    }];
  });
}

export async function exportTeam(input: {
  bots: Bot[];
  teams: Team[];
  includeMemory: boolean;
}): Promise<{ json: string }> {
  if (input.bots.length === 0 || input.bots.length > 50) throw new Error("A team export needs 1-50 bots.");
  const entries: unknown[] = [];
  for (const bot of input.bots) entries.push(JSON.parse((await exportBot({ bot, includeMemory: input.includeMemory })).json));
  const json = JSON.stringify(
    { format: TEAM_FORMAT, version: 1, bots: entries, teams: teamFileTeams(input.bots, input.teams) },
    null,
    2,
  );
  if (Buffer.byteLength(json, "utf8") > MAX_TEAM_BYTES) throw new Error("The team export exceeds 20 MB.");
  return { json };
}

export async function importTeamJson(json: string): Promise<{ bots: Bot[]; teams: Team[] }> {
  if (Buffer.byteLength(json, "utf8") > MAX_TEAM_BYTES) throw new Error("Team files must be at most 20 MB.");
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error("That isn't a paseo-bots team file.");
  }
  if ((raw as { format?: unknown }).format !== TEAM_FORMAT) {
    return { bots: [await importBotJson(json)], teams: [] };
  }
  const parsed = TeamFileSchema.safeParse(raw);
  if (!parsed.success) throw new Error("That team file is damaged or from a newer version.");
  for (const team of parsed.data.teams) {
    const members = new Set(team.members);
    for (const { member } of team.duties ?? []) {
      if (!members.delete(member) || !parsed.data.bots[member]) throw new Error("This team file has invalid member duties.");
    }
  }
  // Validate every bot before writing any files.
  for (const entry of parsed.data.bots) parseExport(JSON.stringify(entry));
  const bots: Bot[] = [];
  for (const entry of parsed.data.bots) bots.push(await importBotJson(JSON.stringify(entry)));
  const now = new Date().toISOString();
  const teams: Team[] = parsed.data.teams.flatMap((team) => {
    const memberIds = [...new Set(team.members)].flatMap((index) => (bots[index] ? [bots[index]!.id] : []));
    if (memberIds.length === 0) return [];
    const leadBotId = team.lead !== null && bots[team.lead] ? bots[team.lead]!.id : null;
    return [TeamSchema.parse({
      id: newTeamId(),
      name: team.name,
      logo: team.logo,
      leadBotId: leadBotId && memberIds.includes(leadBotId) ? leadBotId : null,
      memberIds,
      seats: team.duties?.map(({ member, duty }) => ({ botId: bots[member]!.id, duty, active: false })),
      sharedInstructions: team.instructions,
      createdAt: now,
      updatedAt: now,
    })];
  });
  return { bots, teams };
}
