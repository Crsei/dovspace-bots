import { useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import type { Bot, BotListUi } from "../shared/bot";
import { draftKey, projectDraftKey } from "../shared/drafts";
import { executionChannel, remoteDraftKey } from "../shared/execution-target";
import { displayPrivatePrompt } from "../shared/prompt";
import { teamLogoOf } from "../shared/team";
import { Avatar, TeamAvatar } from "./avatar";
import { useBotExecution } from "./bot-execution";
import { chatTargetKey } from "./chat-project";
import { kindLabels, previewLine, type ConversationRow } from "./conversation-list";
import { KindBadge, PersonAvatar, SelectionTint } from "./conversation-ui";
import { useBotChatHistory, type BotChatHistory } from "./conversations";
import { localizePhrase, messages } from "./i18n";
import { chatListFor, orderedChats } from "./organization";
import { useRoomIdentity } from "./room-participant";
import { readTeamDraft, teamDraftKey } from "./team-draft";
import { Button, IconButton, Muted, NavRow, Row, Text, type Colors } from "./ui";

export type SidebarChats = {
  host: { id: string; label: string };
  listUi: BotListUi;
  current?: { botId: string; agentId: string | null; history: BotChatHistory };
  getDraft(key: string): string;
  personId?: string;
  select(botId: string, agentId: string | null): void;
  settings(botId: string): void;
  pin(bot: Bot): void;
  saving: boolean;
};

function privateDraft({ getDraft, host }: SidebarChats, bot: Bot, id: string | null) {
  if (bot.execution?.mode === "remote-private") return getDraft(remoteDraftKey(host.id, bot.execution.hostId, bot.id, id));
  if (!id) {
    const channel = executionChannel(host.id, bot.execution);
    const target = getDraft(chatTargetKey(channel, bot.id));
    if (target) {
      try { return getDraft(projectDraftKey(channel, bot.id, JSON.parse(target))); }
      catch { return ""; }
    }
  }
  return getDraft(draftKey(bot.id, id));
}

function usePreviewDraft(row: ConversationRow, chats?: SidebarChats) {
  const identity = useRoomIdentity(row.kind === "group" ? row.scope ?? null : null);
  if (!chats || row.unavailable || !row.ready) return null;
  if (row.kind === "bot" && !row.bot.archived) {
    const id = chats.current?.botId === row.bot.id ? chats.current.agentId : row.agentId;
    const existing = id && privateDraft(chats, row.bot, id);
    if (existing?.trim()) return { text: existing, chat: id };
    const fresh = privateDraft(chats, row.bot, null);
    if (fresh.trim()) return { text: fresh, chat: null };
  }
  if (row.kind === "group" && row.scope && !identity?.expired) {
    const text = readTeamDraft(chats.getDraft(teamDraftKey(chats.host.id, row.scope, identity?.member.id))).text;
    if (text.trim()) return { text };
  }
  if (row.kind === "person" && chats.personId) {
    const raw = chats.getDraft(JSON.stringify(["person", chats.host.id, chats.personId, row.person.id]));
    if (raw) {
      try { const { text } = JSON.parse(raw); if (typeof text === "string" && text.trim()) return { text }; }
      catch { return { text: raw }; }
    }
  }
  return null;
}

function Threads({ bot, chats, colors }: { bot: Bot; chats: SidebarChats; colors: Colors }) {
  const { locale } = useTranslation(messages);
  const execution = useBotExecution(bot.execution, chats.host);
  const active = chats.current?.botId === bot.id ? chats.current : null;
  const inactive = useBotChatHistory(active ? null : bot.id, execution);
  const history = active?.history ?? inactive;
  const [limit, show] = useState(4);
  const [ordered, pinned] = useMemo(() => {
    const list = chatListFor(chats.listUi, bot.id, history.chats, execution.remote?.hostId);
    const order = execution.remote ? list.remoteOrder ?? "activity" : chats.listUi.chatOrder;
    return [orderedChats(history.chats, list, order).filter(s => !s.archived), new Set(list.pinned)] as const;
  }, [bot.id, chats.listUi, history.chats, execution.remote?.hostId]);
  return <View style={{ marginLeft: 26, marginRight: 4, paddingLeft: 10, borderLeftWidth: 1, borderColor: colors.border, marginBottom: 8, gap: 3 }}>
    <Row style={{ gap: 4 }}>
      {!bot.archived && <Button colors={colors} compact tone="secondary" label="New conversation" onPress={() => chats.select(bot.id, null)} />}
      <View style={{ flex: 1 }} />
      <IconButton colors={colors} icon={bot.pinned ? "PinOff" : "Pin"} active={bot.pinned} label={bot.pinned ? "Unpin assistant" : "Pin assistant"} disabled={chats.saving} onPress={() => chats.pin(bot)} />
      <IconButton colors={colors} icon="Settings2" label="Bot settings" onPress={() => chats.settings(bot.id)} />
    </Row>
    {history.error ? <Row><Muted colors={colors}>Conversation unavailable</Muted><Button colors={colors} compact tone="secondary" label="Retry" onPress={history.refresh} /></Row> :
      !ordered.length ? <Muted colors={colors} style={{ padding: 6 }}>{history.loading ? "Loading…" : "No conversations here yet."}</Muted> :
      ordered.slice(0, limit).map(chat => {
        const title = previewLine(execution.remote ? chat.title : displayPrivatePrompt(chat.title, true));
        const draft = privateDraft(chats, bot, chat.id);
        return <NavRow key={chat.id} colors={colors} dynamic active={active?.agentId === chat.id}
          icon={pinned.has(chat.id) ? "Pin" : chat.status === "running" ? "Activity" : "MessageSquare"}
          label={title || localizePhrase("New chat", locale)} hint={draft.trim() ? `${localizePhrase("Draft", locale)} · ${previewLine(draft)}` : undefined}
          onPress={() => chats.select(bot.id, chat.id)} />;
      })}
    {ordered.length > limit && <NavRow colors={colors} label="Show more" icon="ChevronDown" onPress={() => show(n => n + 12)} />}
  </View>;
}

export function AssistantRow({ row, colors, selected, chats, expanded, toggle, onPress }: {
  row: ConversationRow; colors: Colors; selected: boolean; chats?: SidebarChats; expanded: boolean; toggle(): void; onPress(): void;
}) {
  const { locale } = useTranslation(messages);
  const t = (s: string) => localizePhrase(s, locale);
  const draft = usePreviewDraft(row, chats);
  const archived = row.kind === "bot" && row.bot.archived;
  const status = !archived && !row.unavailable && chats ? row.status : undefined;
  const activity = status === "running" ? "Working…" : status === "waiting" ? "Needs you" : status === "failed" ? "Failed" : null;
  const tone = status === "failed" ? colors.statusDanger : status === "waiting" ? colors.statusWarning : colors.accent;
  const summary = archived ? t("Archived") : row.unavailable ? t("Conversation unavailable") :
    previewLine(draft?.text || (!chats && row.about ? row.about : row.text || row.about)) || t(row.ready ? "No messages yet" : "Loading…");
  const stamp = useMemo(() => {
    if (!row.at) return "";
    const date = new Date(row.at);
    if (!Number.isFinite(date.valueOf())) return "";
    return date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }) : date.toLocaleDateString(locale, { month: "numeric", day: "numeric" });
  }, [row.at, locale]);
  const [hover, setHover] = useState(false);
  const expandable = chats && row.kind === "bot";
  const press = () => {
    if (expandable && draft && "chat" in draft) chats.select(row.bot.id, draft.chat ?? null);
    else onPress();
  };
  return <>
    <View onPointerEnter={() => setHover(true)} onPointerLeave={() => setHover(false)}
      style={{ flexDirection: "row", alignItems: "center", paddingRight: 3, borderRadius: 10, backgroundColor: hover ? colors.surface2 : "transparent" }}>
      {selected && <SelectionTint colors={colors} />}
      <Pressable accessibilityRole="button" accessibilityLabel={`${row.name} · ${t(row.kind === "bot" ? "Assistant" : kindLabels[row.kind])}`}
        accessibilityHint={[activity && t(activity), draft && t("Draft"), summary].filter(Boolean).join(" · ")} accessibilityState={{ selected }}
        onPress={press} onLongPress={expandable ? toggle : undefined}
        style={({ pressed }) => ({ flex: 1, minWidth: 0, paddingLeft: 9, paddingRight: expandable ? 1 : 7, paddingVertical: 6, minHeight: 52, flexDirection: "row", alignItems: "center", gap: 10, opacity: pressed ? 0.72 : 1 })}>
        <View>
          {row.kind === "bot" ? <Avatar avatar={row.bot.avatar} size={34} /> : row.kind === "group" ? <TeamAvatar logo={teamLogoOf(row.team)} size={34} /> : <PersonAvatar name={row.name} size={34} colors={colors} />}
          {activity && <View style={{ position: "absolute", right: -1, bottom: -1, height: 13, width: 13, borderRadius: 7, borderWidth: 2, borderColor: colors.surface0, backgroundColor: tone }} />}
          {!!chats && row.unread > 0 && <View accessibilityLabel={`${t("Unread")}: ${row.unread}`} style={{ position: "absolute", top: -5, right: -6, backgroundColor: colors.accent, minWidth: 18, minHeight: 18, justifyContent: "center", borderRadius: 9, alignItems: "center", paddingHorizontal: 4 }}>
            <Text translate={false} style={{ color: colors.accentForeground, fontSize: 11, fontWeight: "600" }}>{row.unread > 99 ? "99+" : row.unread}</Text></View>}
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
          <Row style={{ gap: 5, flexWrap: "nowrap" }}>
            <Text translate={false} numberOfLines={1} style={{ minWidth: 0, flexShrink: 1, color: colors.foreground, fontWeight: selected || row.unread ? "700" : "600", fontSize: 14 }}>{row.name}</Text>
            {row.kind !== "bot" && <KindBadge label={kindLabels[row.kind]} colors={colors} />}
            {row.pinned && !!chats && <Icon name="Pin" size={11} color={colors.foregroundMuted} />}
            <View style={{ flex: 1 }} />
            {activity ? <Text style={{ fontSize: 11, color: tone, fontWeight: "500" }}>{activity}</Text> :
              !!chats && !!stamp && <Text translate={false} style={{ fontSize: 11, color: colors.foregroundMuted }}>{stamp}</Text>}
          </Row>
          <Text translate={false} numberOfLines={1} style={{ color: row.unread ? colors.foreground : colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
            {draft ? <Text style={{ color: colors.statusWarning, fontWeight: "600" }}>{t("Draft")} · </Text> : chats && row.sentByMe ? `${t("You")}: ` : null}{summary}
          </Text>
        </View>
      </Pressable>
      {expandable && <IconButton colors={colors} active={expanded} icon={expanded ? "ChevronDown" : "ChevronRight"}
        label={`${t(expanded ? "Collapse chats" : "Expand chats")} · ${row.name}`} onPress={toggle} />}
    </View>
    {expandable && expanded && <Threads key={executionChannel(chats.host.id, row.bot.execution)} bot={row.bot} colors={colors} chats={chats} />}
  </>;
}
