import type { Bot, BotListUi, Team } from "../shared/bot";
import type { PersonContact } from "../shared/people-chat";
import { scopeAllows } from "../shared/pm";
import { teamBots } from "../shared/team";
import { executionChannel } from "../shared/execution-target";
import { workKey, type WorkScope } from "../shared/work-scope";
import { orderedBots } from "./organization";

export type Preview = { at?: string; text?: string; sentByMe?: boolean; chatId?: string; unread?: number; unavailable?: boolean; projectName?: string; status?: string };
export const botPreviewKey = (host: string, bot: Bot) => JSON.stringify(["bot", executionChannel(host, bot.execution), bot.id]);
export const samePreview = (a: Preview | undefined, b: Preview) => !!a && a.at === b.at && a.text === b.text && a.chatId === b.chatId
  && a.unread === b.unread && a.unavailable === b.unavailable && a.projectName === b.projectName && a.status === b.status && a.sentByMe === b.sentByMe;

type Target = { kind: "bot"; bot: Bot; agentId?: string } | { kind: "person"; person: PersonContact } | { kind: "group"; team: Team; scope?: WorkScope };
export type ConversationRow = Target & {
  key: string; name: string; text: string; about: string; at?: string; status?: string; sentByMe?: boolean; pinned: boolean; unread: number; unavailable: boolean; ready: boolean;
};
export type ConversationKind = Target["kind"];
export const kindLabels = { bot: "Bot", person: "Person", group: "Group chat" } as const;
export const contactKey = (kind: ConversationKind, id: string) => JSON.stringify([kind, id]);

export function roomScopes(team: Team, bots: readonly Bot[]): WorkScope[] {
  const lead = bots.find(b => b.id === team.leadBotId && !b.archived);
  const workspaceId = lead?.pm.workspaceId;
  return lead && workspaceId ? Array.from(new Set(lead.pm.projectIds), projectId => ({ teamId: team.id, workspaceId, projectId })) : [];
}

/** The sidebar and project chooser must disambiguate rooms in the same order, even offline. */
export function roomProjectLabels(scopes: readonly WorkScope[], nameFor: (key: string) => string | null | undefined, fallback: string) {
  const counts = new Map<string, number>(), labels = new Map<string, string>();
  for (const scope of scopes) {
    const key = workKey(scope), name = nameFor(key) || fallback;
    labels.set(key, name);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  let index = 0;
  for (const [key, name] of labels) {
    index++;
    if (!name) labels.set(key, `#${index}`);
    else if (scopes.length > 1 && (name === fallback || counts.get(name) !== 1)) labels.set(key, `${name} (#${index})`);
  }
  return labels;
}

export function conversationRows(hostId: string, bots: readonly Bot[], teams: readonly Team[], people: readonly PersonContact[], previews: Readonly<Record<string, Preview>>, listUi: BotListUi, selectedBot: string | null) {
  const rows: ConversationRow[] = [];
  for (const bot of orderedBots(bots, listUi.botOrder)) {
    if (bot.archived && !listUi.showArchived && bot.id !== selectedBot) continue;
    const p = previews[botPreviewKey(hostId, bot)];
    rows.push({ key: contactKey("bot", bot.id), kind: "bot", bot, agentId: p?.chatId, name: bot.name, about: bot.title || bot.description, text: p?.text || bot.title || bot.description,
      at: p?.at, status: p?.status, sentByMe: p?.sentByMe, pinned: bot.pinned, unread: 0, unavailable: !!p?.unavailable, ready: !!p });
  }
  for (const person of people) rows.push({ key: contactKey("person", person.id), kind: "person", person, name: person.name, about: "", text: person.preview ?? "", at: person.updatedAt ?? undefined, pinned: false, unread: 0, unavailable: false, ready: true });
  for (const team of teams) {
    const scopes = roomScopes(team, bots);
    const { lead, members } = teamBots(team, bots);
    if (!scopes.length) {
      const about = [lead, ...members].filter((b): b is Bot => !!b).map(b => b.name).join(" · ");
      rows.push({ key: contactKey("group", team.id), kind: "group", team, name: team.name, about, text: about,
        unread: 0, pinned: false, unavailable: false, ready: true });
      continue;
    }
    // Even an empty room must open its own project, never the lead's default.
    const participants = lead ? [lead, ...members] : members;
    const labels = scopes.length > 1 ? roomProjectLabels(scopes, key => previews[key]?.projectName, "") : null;
    for (const scope of scopes) {
      const key = workKey(scope), preview = previews[key];
      const name = labels ? `${team.name} · ${labels.get(key)}` : team.name;
      const about = participants.filter(b => scopeAllows(b.pm, scope)).map(b => b.name).join(" · ");
      rows.push({ key, kind: "group", team, scope, name, about, text: preview?.text || about, at: preview?.at,
        status: preview?.status, unread: preview?.unread ?? 0, pinned: false, unavailable: !!preview?.unavailable, ready: !!preview });
    }
  }
  return rows;
}

export function hasActivity(row: ConversationRow) {
  return !row.unavailable && !(row.kind === "bot" && row.bot.archived) &&
    (row.unread > 0 || row.status === "running" || row.status === "waiting" || row.status === "failed");
}

export function previewLine(text: string) {
  return text.slice(0, 220).replace(/^[#>\s]+/, "").replace(/[*_`]{2,}|`/g, "")
    .replace(/!?\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim();
}

export function visibleRows(rows: readonly ConversationRow[], kind: ConversationKind | "all", query: string, contacts: boolean, activityOnly = false) {
  const q = query.trim().toLocaleLowerCase();
  const result = rows.filter(row => (kind === "all" || row.kind === kind) && (!activityOnly || hasActivity(row))
    && (!q || `${row.name} ${row.text} ${row.about}${row.kind === "bot" ? ` ${row.bot.provider} ${row.bot.model ?? ""}` : ""}`.toLocaleLowerCase().includes(q)));
  if (!contacts) result.sort((a, b) => Number(b.pinned) - Number(a.pinned) || (b.at ?? "").localeCompare(a.at ?? ""));
  return result;
}
