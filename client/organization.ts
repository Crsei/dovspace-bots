import { redactSecrets } from "../shared/activity";
import { BotListUiSchema, type Bot, type BotListUi, type Team } from "../shared/bot";
import { EMPTY_PM_SCOPE } from "../shared/pm";
import { portableRoutine } from "../shared/routines";
import type { BotsChatList } from "../shared/rpc";
import { isTeamMember } from "../shared/team";

export const DEFAULT_LIST_UI = BotListUiSchema.parse({});
type Chat = BotsChatList["chats"][number];
type ChatList = BotListUi["chatLists"][number];
export type Direction = -1 | 1;

export function orderedBots(bots: readonly Bot[], order: BotListUi["botOrder"]): Bot[] {
  return [...bots].sort((a, b) => Number(a.archived) - Number(b.archived) || Number(b.pinned) - Number(a.pinned)
    || (order === "name" ? a.name.localeCompare(b.name) || a.id.localeCompare(b.id) : 0));
}

// Swap only the visible grouping's slots, without moving another team's, pin group's or archive group's rows.
export function botMoveTarget(bots: readonly Bot[], teams: readonly Team[], bot: Bot, direction: Direction): Bot | undefined {
  const peers = bots.filter((peer) => peer.archived === bot.archived && peer.pinned === bot.pinned
    && teams.every(team => isTeamMember(team, peer.id) === isTeamMember(team, bot.id)));
  const from = peers.findIndex((peer) => peer.id === bot.id);
  return from < 0 ? undefined : peers[from + direction];
}

export function swapBots(bots: readonly Bot[], first: Bot, second: Bot): Bot[] {
  return bots.map((bot) => bot.id === first.id ? second : bot.id === second.id ? first : bot);
}

export function pruneChatLists(ui: BotListUi, botIds: ReadonlySet<string>): BotListUi {
  const chatLists = ui.chatLists.filter(({ botId }) => botIds.has(botId));
  return chatLists.length === ui.chatLists.length ? ui : { ...ui, chatLists };
}

export function chatListFor(ui: BotListUi, botId: string, chats: readonly Chat[], remoteHostId?: string): ChatList {
  const list = ui.chatLists.find((entry) => entry.botId === botId && entry.remoteHostId === remoteHostId);
  const trusted = new Set(chats.filter((chat) => !chat.archived).map(({ id }) => id));
  const clean = (ids: string[] | undefined) => [...new Set(ids?.filter((id) => trusted.has(id)))];
  return {
    botId, pinned: clean(list?.pinned), manual: clean(list?.manual),
    ...(remoteHostId ? { remoteHostId, ...(list?.remoteOrder ? { remoteOrder: list.remoteOrder } : {}) } : {}),
  };
}

function activity(a: Chat, b: Chat): number {
  const left = Date.parse(a.updatedAt) || 0;
  const right = Date.parse(b.updatedAt) || 0;
  return right - left || a.id.localeCompare(b.id);
}

function manualChats(chats: readonly Chat[], list: ChatList): Chat[] {
  const rank = new Map(list.manual.map((id, index) => [id, index]));
  return [...chats].sort((a, b) =>
    (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity) || a.id.localeCompare(b.id));
}

export function orderedChats(chats: readonly Chat[], list: ChatList, order: BotListUi["chatOrder"]): Chat[] {
  const active = chats.filter((chat) => !chat.archived);
  const ordered = order === "manual" ? manualChats(active, list) : active.sort(activity);
  const pinned = new Set(list.pinned);
  ordered.sort((a, b) => Number(pinned.has(b.id)) - Number(pinned.has(a.id)));
  return [...ordered, ...chats.filter((chat) => chat.archived).sort(activity)];
}

function chatMoveTarget(chats: readonly Chat[], pinned: ReadonlySet<string>, id: string, direction: Direction): Chat | undefined {
  const from = chats.findIndex((chat) => chat.id === id);
  if (from < 0) return undefined;
  const pin = pinned.has(id);
  for (let index = from + direction; index >= 0 && index < chats.length; index += direction) {
    const chat = chats[index]!;
    if (pinned.has(chat.id) === pin) return chat;
  }
  return undefined;
}

export function changeChatList(ui: BotListUi, botId: string, chats: readonly Chat[], change:
  { kind: "pin"; id: string } | { kind: "move"; id: string; direction: Direction } | { kind: "order" },
  remoteHostId?: string,
): BotListUi | null {
  const active = chats.filter((chat) => !chat.archived);
  const list = chatListFor(ui, botId, active, remoteHostId);
  let chatOrder = remoteHostId ? list.remoteOrder ?? "activity" : ui.chatOrder;
  if (change.kind === "order") {
    chatOrder = chatOrder === "manual" ? "activity" : "manual";
    if (chatOrder === "manual" && !list.manual.length) list.manual = [...active].sort(activity).map(({ id }) => id);
  } else {
    if (!active.some(({ id }) => id === change.id)) return null;
    if (change.kind === "pin") {
      list.pinned = list.pinned.includes(change.id) ? list.pinned.filter((id) => id !== change.id) : [...list.pinned, change.id];
    } else {
      if (chatOrder !== "manual") return null;
      const pinned = new Set(list.pinned);
      const ordered = manualChats(active, list);
      const target = chatMoveTarget(ordered, pinned, change.id, change.direction);
      if (!target) return null;
      list.manual = ordered.map(({ id }) => id === change.id ? target.id : id === target.id ? change.id : id);
    }
  }
  if (remoteHostId) list.remoteOrder = chatOrder;
  const chatLists = ui.chatLists.filter((entry) => entry.botId !== botId || entry.remoteHostId !== remoteHostId);
  if (list.manual.length || list.pinned.length || list.remoteOrder === "manual") chatLists.push(list);
  const next = BotListUiSchema.safeParse({ ...ui, chatOrder: remoteHostId ? ui.chatOrder : chatOrder, chatLists });
  return next.success ? next.data : null;
}

function redact(text: string): string {
  return redactSecrets(text)
    .replace(/\bPM_INTEGRATION_(TOKEN|COOKIE)\s*=\s*[^\r\n]+/gi, "PM_INTEGRATION_$1=<redacted>")
    .replace(/\bpm_v4_session=[^\s;]+/g, "pm_v4_session=<redacted>");
}

/** Keep knowledge from the sanitized transfer, but require an explicit choice of execution privileges. */
export function finishBotDuplicate(imported: Bot, bots: readonly Bot[], copyLabel: string): Bot {
  const names = new Set(bots.map(({ name }) => name.toLowerCase()));
  const base = redact(imported.name);
  let name: string;
  let n = 1;
  do {
    const suffix = ` (${copyLabel}${n === 1 ? "" : ` ${n}`})`;
    name = `${base.slice(0, 120 - suffix.length).trimEnd()}${suffix}`;
    n++;
  } while (names.has(name.toLowerCase()));
  const imageUrl = imported.avatar.imageUrl;
  const { alwaysAllow: _grants, ...portable } = imported;
  return {
    ...portable,
    name, title: redact(imported.title), description: redact(imported.description), soul: redact(imported.soul),
    avatar: { ...imported.avatar, imageUrl: imageUrl && (redact(imageUrl) !== imageUrl || /:\/\/[^/]*@|[?&](?:token|key|secret|signature|auth)=[^&]+/i.test(imageUrl)) ? null : imageUrl },
    modeId: null,
    pm: EMPTY_PM_SCOPE,
    writeMode: "propose",
    contactBots: "off",
    routines: imported.routines.map((routine) => ({
      ...portableRoutine(routine), name: redact(routine.name), prompt: redact(routine.prompt),
    })),
    playbooks: imported.playbooks.map((playbook) => ({
      ...playbook, name: redact(playbook.name), triggers: playbook.triggers.map(redact), instructions: redact(playbook.instructions),
    })),
  };
}
