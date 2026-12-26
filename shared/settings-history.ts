import { BotSchema, type Bot, type BotHistoryEntry, type BotSettingsValues } from "./bot";

const PER_BOT_LIMIT = 8;
const TOTAL_LIMIT = 60;

type SettingKey = Exclude<keyof Bot, "id" | "createdAt" | "updatedAt">;

function sameSetting(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left)) {
    return Array.isArray(right) && left.length === right.length && left.every((value, index) => sameSetting(value, right[index]));
  }
  if (Array.isArray(right)) return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a).filter((key) => a[key] !== undefined);
  return keys.length === Object.values(b).filter((value) => value !== undefined).length
    && keys.every((key) => sameSetting(a[key], b[key]));
}

export function changedBotSettings(previous: Bot, next: Bot): SettingKey[] {
  const keys = new Set((Object.keys(previous) as (keyof Bot)[]).concat(Object.keys(next) as (keyof Bot)[]));
  return Array.from(keys).filter((key): key is SettingKey => {
    if (key === "id" || key === "createdAt" || key === "updatedAt") return false;
    if (key === "pm") {
      const { snapshotAt: _, ...a } = previous.pm;
      const { snapshotAt: __, ...b } = next.pm;
      return !sameSetting(a, b);
    }
    return !sameSetting(previous[key], next[key]);
  });
}

/** Save previous versions, never host settings, connection credentials, or runtime state. */
export function recordBotSettingsHistory(previous: BotSettingsValues, next: BotSettingsValues): BotSettingsValues {
  const existing = previous.history;
  if (previous.bots === next.bots) return next.history === existing ? next : { ...next, history: existing };
  const incoming = new Map(next.bots.map((bot) => [bot.id, bot]));
  const entries: BotHistoryEntry[] = [];
  let at: string | undefined;
  for (const bot of previous.bots) {
    const current = incoming.get(bot.id);
    if (!current || current === bot || !changedBotSettings(bot, current).length) continue;
    at ??= new Date().toISOString();
    entries.push({
      id: `history-${at}-${Math.random().toString(36).slice(2)}`,
      botId: bot.id,
      at,
      snapshot: BotSchema.parse(bot),
    });
  }
  if (!entries.length && !existing?.some((entry) => !incoming.has(entry.botId))) {
    return next.history === existing ? next : { ...next, history: existing };
  }
  const history = entries.slice(0, TOTAL_LIMIT);
  const count = new Map(history.map(({ botId }) => [botId, 1]));
  for (const entry of existing ?? []) {
    if (history.length === TOTAL_LIMIT) break;
    const n = count.get(entry.botId) ?? 0;
    if (!incoming.has(entry.botId) || n === PER_BOT_LIMIT) continue;
    history.push(entry);
    count.set(entry.botId, n + 1);
  }
  return { ...next, history };
}

/** Prepare a restore; the checked save must still call recordBotSettingsHistory to record the undo. */
export function restoreBotSettingsVersion(values: BotSettingsValues, botId: string, entryId: string): BotSettingsValues {
  const entry = values.history?.find((item) => item.id === entryId && item.botId === botId);
  const current = values.bots.find((bot) => bot.id === botId);
  if (!entry || !current || entry.snapshot.id !== botId) throw new Error("This bot version is unavailable.");
  if (!changedBotSettings(current, entry.snapshot).length) return values;
  const restored = { ...entry.snapshot, createdAt: current.createdAt, updatedAt: new Date().toISOString() };
  return { ...values, bots: values.bots.map((bot) => bot === current ? restored : bot) };
}
