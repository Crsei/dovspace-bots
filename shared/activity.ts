// Daily log and recent-work brief, adapted from paseo-bots (MIT).
const REPLY_MAX = 240;
const TITLE_MAX = 60;
const MAX_TOOLS = 6;
const BRIEF_HOURS = 48;
const BRIEF_LINES = 10;
const BRIEF_CHARS = 1_400;
const BRIEF_QUOTE_MAX = 160;

/** One line of whitespace-collapsed text, cut to `max` characters. */
export function foldText(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** Hides common credential formats before text is written to disk. */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(sk|ak|pk|rk)[-_][A-Za-z0-9_-]{16,}/g, "[redacted]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]")
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "[redacted]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]")
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{20,}/g, "$1 [redacted]");
}

/** "mcp__bots__ask_bot" and "bots.ask_bot" read as "bots/ask_bot"; built-in tools keep their names. */
export function toolLabel(name: string): string {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  return mcp ? `${mcp[1]}/${mcp[2]}` : name;
}

interface TimelineItemLike {
  type: string;
  text?: unknown;
  name?: unknown;
}

type TurnEntries = readonly { item: TimelineItemLike }[];

/** Never publish progress written before the last tool, even on a completed turn. */
export function finalReply(entries: TurnEntries): string {
  for (let i = entries.length - 1; i >= 0; i--) {
    const { item } = entries[i]!;
    if (item.type === "user_message" || item.type === "tool_call") break;
    if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim()) return item.text;
  }
  return "";
}

export function lastTurn(entries: TurnEntries): { reply: string; tools: string[] } {
  let start = entries.length;
  while (start > 0 && entries[start - 1]!.item.type !== "user_message") start--;
  const tools: string[] = [];
  for (let i = start; i < entries.length && tools.length < MAX_TOOLS; i++) {
    const { item } = entries[i]!;
    if (item.type !== "tool_call" || typeof item.name !== "string") continue;
    const label = toolLabel(item.name);
    if (!tools.includes(label)) tools.push(label);
  }
  return { reply: finalReply(entries), tools };
}

const pad = (value: number) => String(value).padStart(2, "0");

/** YYYY-MM-DD in the host's time zone. */
export function localDay(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function localTime(date: Date): string {
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** One daily-log line: "- 09:05 · from chat "Title" · reply [tools: a, b]". */
export function logLine(input: {
  at: Date;
  chat: string;
  reply: string;
  tools: readonly string[];
  failure?: string | null;
}): string | null {
  const reply = foldText(redactSecrets(input.reply), REPLY_MAX);
  const failure = input.failure ? `(turn failed: ${foldText(input.failure, 120)})` : "";
  if (!reply && !failure) return null;
  const tools = input.tools.length ? `[tools: ${input.tools.join(", ")}]` : "";
  const text = [reply, tools, failure].filter(Boolean).join(" ");
  return `- ${localTime(input.at)} · from chat "${foldText(input.chat.replace(/"/g, "'"), TITLE_MAX)}" · ${text}`;
}

export interface LogEntry {
  at: Date;
  chat: string;
  text: string;
}

const LOG_LINE = /^- (\d{2}):(\d{2}) · from chat "([^"]*)" · (.*)$/;

/** The lines of one day's log file (YYYY-MM-DD.md); lines in another shape are skipped. */
export function parseLog(day: string, text: string): LogEntry[] {
  const [year, month, date] = day.split("-").map(Number);
  const entries: LogEntry[] = [];
  for (const line of text.split("\n")) {
    const match = LOG_LINE.exec(line.trim());
    if (!match || !year || !month || !date) continue;
    entries.push({
      at: new Date(year, month - 1, date, Number(match[1]), Number(match[2])),
      chat: match[3]!,
      text: match[4]!,
    });
  }
  return entries;
}

function dayLabel(at: Date, now: Date): string {
  const today = localDay(now);
  const yesterday = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1));
  const day = localDay(at);
  return day === today ? "today" : day === yesterday ? "yesterday" : day;
}

/** The newest thing the bot said in each chat over the last two days, newest first. */
export function recentWork(entries: readonly LogEntry[], now: Date): string[] {
  const since = now.getTime() - BRIEF_HOURS * 3_600_000;
  const newest = new Map<string, LogEntry>();
  for (const entry of entries) {
    if (entry.at.getTime() < since || entry.text.startsWith("(turn failed")) continue;
    const seen = newest.get(entry.chat);
    if (!seen || seen.at <= entry.at) newest.set(entry.chat, entry);
  }
  const lines: string[] = [];
  let length = 0;
  for (const entry of [...newest.values()].sort((a, b) => b.at.getTime() - a.at.getTime())) {
    const said = foldText(entry.text.replace(/\s*\[tools: [^\]]*\]/, ""), BRIEF_QUOTE_MAX);
    const line = `- ${dayLabel(entry.at, now)} · "${entry.chat}" · you said: "${said}"`;
    if (lines.length >= BRIEF_LINES || length + line.length > BRIEF_CHARS) break;
    lines.push(line);
    length += line.length + 1;
  }
  return lines;
}
