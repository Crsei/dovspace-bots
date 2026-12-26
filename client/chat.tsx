import { CodingCards, CodingDialog, CodingOffer, useCoding } from "./coding";
import { requestKey } from "./team-draft";
import { useRpc, useSettings, useTranslation, openExternalUrl } from "@getpaseo/plugin/client";
import { copyText, Icon, Markdown, Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { permissionImpacts, type ChatItem } from "../shared/private-chat";
import { memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, TextInput, View } from "react-native";
import type { Bot, Routine } from "../shared/bot";
import { botSettings } from "../shared/bot";
import { bookmarksFor, setMessageBookmark, type MessageBookmark } from "../shared/bookmarks";
import { AUTOMATIC_EXECUTION_AGENT, ExecutionRouteError, isRemoteBookmark, REMOTE_EXECUTION_OFFLINE, remoteBookmarkAgentId, remoteBookmarkChatId, remotePrivateText } from "../shared/execution-target";
import { EMPTY_PM_SCOPE } from "../shared/pm";
import { displayPrivatePrompt, expandPrivateCommand } from "../shared/prompt";
import { rolePrompts } from "../shared/templates";
import { CHAT_TARGET_UNAVAILABLE } from "../shared/chat-target";
import { projectDraftKey } from "../shared/drafts";
import {
  botsChatStopRpc,
  type BotsStatus,
} from "../shared/rpc";
import { Avatar } from "./avatar";
import { remotePrivateAgent, startRemotePrivateChat, type BotExecution } from "./bot-execution";
import type { BotChatHistory, ChatOrganization } from "./conversations";
import { Button, Card, IconButton, Muted, NavRow, Row, SearchInput, Text, type Colors } from "./ui";
import { ConversationComposer, ConversationHeading } from "./conversation-ui";
import { appendChatDraft, applyDraftCommand, DRAFT_LIMIT, quoteMessage, START_LIMIT } from "./chat-draft";
import { ChatDraftContext, ChatProjectBar, SaveMessageDialog, useChatTarget, useStartChat } from "./chat-project";
import { useChatScroll } from "./use-chat-scroll";
import { localizePhrase, messages } from "./i18n";
import { PluginTimelineCard, SavedPrivateCards } from "./cards";
import { DraftDictation, useBotReplySpeech } from "./speech";
import { useChat, type ChatState } from "./useChat";

function itemText(item: ChatItem): string | null {
  return item.type === "user_message" || item.type === "assistant_message" ? item.text : null;
}

const NEW_PROMPTS = [
  ["Plan a task", "Help me plan this task: "],
  ["Explore capabilities", "What can you help me with?"],
] as const;
const CHAT_PROMPTS = [
  ["Add a criterion", "One more acceptance criterion: "],
  ["Summarize this chat", "Summarize our decisions and open questions."],
] as const;
const HANDOFF_PROMPTS = [
  CHAT_PROMPTS[0],
  ["Summarize handoff", "Summarize the handoff, including its scope and open questions."],
] as const;
const COMMANDS = [
  { id: "/pm", label: "Work on a PM task", icon: "ListChecks" },
  { id: "/learn", label: "Remember a fact", icon: "Bookmark" },
  { id: "/learn skill", label: "Draft a skill", icon: "WandSparkles" },
];
const READING_WIDTH = 760;
type SaveKind = "task" | "document";

export function BotChatPanel({
  bot, colors, compact, agentId, onSelectChat, onStartChat, history, draft: baseDraft, onDraftChange: changeBaseDraft, pmStatus,
  onBack, onSettings, onModelSettings, onScope, onAddRoutine, onOpenAgent, onOpenHandoff,
  organization, execution,
}: {
  bot: Bot;
  colors: Colors;
  compact: boolean;
  agentId: string | null;
  execution: BotExecution;
  pmStatus: BotsStatus | null;
  onSelectChat(id: string | null): void;
  onStartChat(id: string): void;
  history: BotChatHistory;
  organization?: ChatOrganization;
  draft: string;
  onDraftChange(value: string): void;
  onBack?(): void;
  onSettings(): void;
  onModelSettings(): void;
  onScope(): void;
  onAddRoutine(routine: Routine): Promise<void>;
  onOpenAgent?(agentId: string): void;
  onOpenHandoff?(botId: string, agentId: string): void;
}) {
  const { locale } = useTranslation(messages);
  const remoteHostId = execution.remote?.hostId;
  const drafts = useContext(ChatDraftContext)!;
  const start = useStartChat(drafts, execution.channel);
  const stop = useRpc(botsChatStopRpc);
  const host = useSettings(botSettings);
  const [chatSearch, setChatSearch] = useState("");
  const [dialog, setDialog] = useState<"actions" | "history" | "bookmarks" | "prompts" | "model" | null>(null);
  const [commandMenu, setCommandMenu] = useState<"open" | "dismissed" | null>(null);
  const [stopping, setStopping] = useState(false);
  const [savedTarget, setTarget] = useChatTarget(bot.id, execution.channel);
  const target = bot.personalCode ? null : savedTarget;
  const projectKey = !agentId && !remoteHostId && target ? projectDraftKey(execution.channel, bot.id, target) : null;
  const draft = projectKey ? drafts.get(projectKey) : baseDraft;
  const onDraftChange = projectKey ? (text: string) => drafts.set(projectKey, text) : changeBaseDraft;
  const [save, setSave] = useState<{ agentId: string; kind: SaveKind; text: string } | null>(null);
  const composer = useRef<TextInput>(null);
  const sending = useRef(false);
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pmBaseUrl = remoteHostId ? null : pmStatus?.baseUrl ?? null;
  const [findOpen, setFindOpen] = useState(false);
  const [wideFind, setWideFind] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  const [focus, setFocus] = useState<{ agentId: string; rowKey: string } | null>(null);
  const chat = useChat(execution, agentId, bot.id);
  const canChooseText = !bot.personalCode && !agentId && !remoteHostId && !target && bot.provider === "opencode";
  const modeKey = JSON.stringify(["text-only", execution.channel, bot.id]);
  const textOnly = agentId ? !!chat.agent?.textOnly : canChooseText && drafts.get(modeKey) === "on";
  const fullChat = !remoteHostId && !textOnly && !bot.personalCode;
  const lastSeq = chat.entries.at(-1)?.seqStart;
  const canHandOff = !remoteHostId && !textOnly && !bot.archived && !!execution.api && (!agentId ||
    (!!chat.agent && !chat.agent.delegated && !history.chats.find(row => row.id === agentId)?.routineId));
  const coding = useCoding(execution.owner.id, canHandOff, { botId: bot.id, agentId }, lastSeq);
  const dismissedKey = (seq: number) => JSON.stringify(["coding-declined", execution.channel, bot.id, agentId, seq]);
  const offer = (seq: number) => {
    const suggestion = coding.data?.suggestions.find(s => s.seq === seq);
    const previous = suggestion?.continueId ? coding.data?.items.find(w => w.id === suggestion.continueId) : undefined;
    if (agentId) coding.select({ source: { kind: "message", botId: bot.id, agentId, seq }, suggestion, previous });
  };
  const codingDraftKey = JSON.stringify(["coding", execution.channel, bot.id, agentId, projectKey]);
  const handOff = () => {
    const text = draft.trim();
    if (!text || text.length > 20_000 || !canHandOff) return;
    const pending = drafts.get(codingDraftKey);
    const separator = pending.indexOf("\n");
    const request = separator > 0 && pending.slice(separator + 1) === text ? pending.slice(0, separator) : requestKey();
    drafts.set(codingDraftKey, request + "\n" + text);
    coding.select({ source: { kind: "draft", botId: bot.id, agentId, request, text,
      target: !agentId && target ? { workspaceId: target.workspaceId, projectId: target.projectId, taskId: target.taskId } : undefined } });
  };
  const speech = useBotReplySpeech({
    chatKey: agentId,
    ready: !chat.loading && !!chat.agent && chat.agent.id === agentId,
    idle: chat.agent?.status === "idle" && chat.agent.pendingPermissions.length === 0,
    failed: chat.agent?.failed === true,
    entries: chat.entries,
  });
  const knownChat = history.chats.find((entry) => entry.id === agentId);
  const rawTitle = (chat.agent?.id === agentId ? chat.agent?.title : null) ?? knownChat?.title;
  const chatTitle = rawTitle && (remoteHostId ? rawTitle : displayPrivatePrompt(rawTitle, true));
  const loadedAgentId = chat.agent?.id;
  const loadedAgentStatus = chat.agent?.status;
  const lastChatStatus = useRef<{ id: string; status: typeof loadedAgentStatus } | null>(null);
  const refreshHistory = history.refresh;
  useEffect(() => {
    const previous = lastChatStatus.current;
    if (loadedAgentId && previous?.id === loadedAgentId && previous.status !== loadedAgentStatus) refreshHistory();
    lastChatStatus.current = loadedAgentId ? { id: loadedAgentId, status: loadedAgentStatus } : null;
  }, [loadedAgentId, loadedAgentStatus, refreshHistory]);

  useEffect(() => {
    setFindOpen(false);
    setFindQuery("");
    setFindIndex(0);
    setSave(null);
    setDialog(null);
    setError(null);
  }, [agentId]);
  useEffect(() => { setCommandMenu(null); }, [agentId, projectKey]);

  const matches = useMemo(() => {
    const query = findQuery.trim().toLocaleLowerCase();
    if (!query) return [];
    return chat.entries
      .filter((entry) => {
        const text = itemText(entry.item);
        return text !== null && text.toLocaleLowerCase().includes(query);
      })
      .map((entry) => `e${entry.seqStart}`);
  }, [chat.entries, findQuery]);

  const selectedMatch = Math.min(findIndex, Math.max(0, matches.length - 1));
  // Proposals and handoffs render separately from durable records, not timeline payloads.
  const firstRow = chat.entries.find(entry => entry.item.type !== "proposal" && entry.item.type !== "handoff");
  const bookmark = focus && focus.agentId === agentId ? focus.rowKey : null;
  const missingBookmark = bookmark && !chat.entries.some(entry => `e${entry.seqStart}` === bookmark);
  const focusRow = findQuery ? matches[selectedMatch] : missingBookmark ? null : bookmark;
  const timeline = useChatScroll(agentId, lastSeq, focusRow, !!findQuery || !!missingBookmark);
  const changeFind = (value: string) => {
    setFindQuery(value);
    setFindIndex(0);
    setFocus(null);
  };
  const stepFind = (step: number) => {
    if (matches.length) setFindIndex((selectedMatch + step + matches.length) % matches.length);
  };
  const closeFind = () => { changeFind(""); setFindOpen(false); };
  const disabled = busy || bot.archived;
  const draftLimit = agentId ? DRAFT_LIMIT : START_LIMIT;
  const startPrompt = useMemo(() => agentId ? "" : fullChat ? expandPrivateCommand(draft) : draft.trim(), [agentId, fullChat, draft]);
  const tooLong = startPrompt.length > START_LIMIT;
  const sendBlocked = tooLong || !execution.api || (!!agentId && !chat.agent);
  const modelSource = agentId ? chat.agent : execution.remote ? execution.remote.agent ?? AUTOMATIC_EXECUTION_AGENT : bot;
  const modelLabel = modelSource && [modelSource.provider || localizePhrase("Automatic", locale), modelSource.model].filter(Boolean).join(" · ");
  const commands = disabled || !fullChat || commandMenu === "dismissed" ? null
    : commandMenu === "open" ? COMMANDS
    : draft.startsWith("/") && !draft.includes(" ") ? COMMANDS.filter(command => command.id.startsWith(draft)) : null;
  const pickCommand = (command: string) => {
    const next = applyDraftCommand(draft, command, draftLimit);
    if (next === null) {
      toast.error(localizePhrase("Not enough space in the draft. Shorten the text and try again.", locale));
      return;
    }
    setCommandMenu(null);
    onDraftChange(next);
  };

  const appendDraft = (addition: string) => {
    if (disabled) return;
    const next = appendChatDraft(draft, addition, draftLimit);
    if (next === null) {
      toast.error(localizePhrase("Not enough space in the draft. Shorten the text and try again.", locale));
      return;
    }
    setCommandMenu(null);
    onDraftChange(next);
    composer.current?.focus();
  };
  const copy = async (text: string) => {
    try {
      await copyText(text);
      toast.show(localizePhrase("Copied", locale), { variant: "success" });
    } catch {
      toast.error(localizePhrase("Could not copy. Select the text and use Copy.", locale));
    }
  };
  const send = async () => {
    const text = draft.trim();
    if (!text || sending.current || disabled || sendBlocked) return;
    sending.current = true;
    setCommandMenu(null);
    setBusy(true);
    setError(null);
    try {
      if (!agentId) {
        const id = remoteHostId
          ? await startRemotePrivateChat(execution, bot.id, text)
          : (await start({ botId: bot.id, prompt: startPrompt, target: target ?? undefined, textOnly: textOnly || undefined })).agentId;
        onDraftChange("");
        if (!remoteHostId) setTarget(null);
        setFocus(null);
        speech.expectFirstReply(id);
        onStartChat(id);
        return;
      }
      if (remoteHostId) {
        const prompt = remotePrivateText(text);
        const handle = await remotePrivateAgent(execution, bot.id, agentId);
        await handle.send(prompt);
      } else {
        await execution.requireApi().agents.ref(agentId).send(textOnly || bot.personalCode ? text : expandPrivateCommand(text));
      }
      onDraftChange("");
      setFocus(null);
    } catch (cause) {
      if (cause instanceof ExecutionRouteError) setError(cause.message);
      else if (!agentId && target && cause instanceof Error && cause.message.includes(CHAT_TARGET_UNAVAILABLE)) setError(CHAT_TARGET_UNAVAILABLE);
      else setError(agentId ? "Could not confirm delivery. Refresh the chat before sending again."
        : "Could not confirm the new chat. Refresh chat history before trying again.");
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };
  const stopTurn = async () => {
    if (!agentId || stopping) return;
    setStopping(true);
    try {
      if (remoteHostId) {
        const handle = await remotePrivateAgent(execution, bot.id, agentId);
        if (handle.status === "running" || handle.status === "initializing") await handle.reload();
        chat.refresh();
      } else {
        await stop({ agentId });
      }
    } catch (cause) {
      setError(cause instanceof ExecutionRouteError ? cause.message : "Could not confirm the stop. Refresh the chat to check its status.");
    } finally {
      setStopping(false);
    }
  };

  const bookmarks = host.status === "ready" ? bookmarksFor(host.values.bookmarks, bot.id).filter((bookmark) =>
    remoteHostId ? remoteBookmarkAgentId(remoteHostId, bookmark.chatId) !== null : !isRemoteBookmark(bookmark.chatId),
  ) : [];
  const bookmarkChatId = remoteHostId && agentId ? remoteBookmarkChatId(remoteHostId, agentId) : agentId;
  const savedBookmarks = new Set(bookmarks.map((bookmark) => `${bookmark.chatId}\0${bookmark.rowKey}`));

  const toggleBookmark = async (entry: { seqStart: number; item: ChatItem }) => {
    if (host.status !== "ready" || !bookmarkChatId) return;
    const text = itemText(entry.item);
    if (text === null) return;
    const rowKey = `e${entry.seqStart}`;
    const key = `${bookmarkChatId}\0${rowKey}`;
    const saved = savedBookmarks.has(key);
    const bookmark: MessageBookmark = {
      botId: bot.id,
      chatId: bookmarkChatId,
      rowKey,
      role: entry.item.type === "user_message" ? "user" : "assistant",
      chatTitle: chatTitle ?? bot.name,
      text: text.slice(0, 4000),
      createdAt: new Date().toISOString(),
    };
    try {
      const next = setMessageBookmark(host.values.bookmarks, bookmark, !saved);
      const ok = await host.save({ ...host.values, bookmarks: next }, host.revision);
      if (!ok) throw new Error(host.saveError ?? "Could not save the bookmark.");
      toast.show(localizePhrase(saved ? "Bookmark removed." : "Message saved.", locale));
    } catch {
      setError("Could not save the bookmark. Refresh and try again.");
    }
  };

  const removeBookmark = async (bookmark: MessageBookmark) => {
    if (host.status !== "ready") return;
    try {
      const next = setMessageBookmark(host.values.bookmarks, bookmark, false);
      const ok = await host.save({ ...host.values, bookmarks: next }, host.revision);
      if (!ok) throw new Error(host.saveError ?? "Could not remove the bookmark.");
      toast.show(localizePhrase("Bookmark removed.", locale));
    } catch {
      setError("Could not remove the bookmark. Refresh and try again.");
    }
  };

  const openPm = (url: string) => {
    void openExternalUrl(url);
  };

  const running = chat.agent?.status === "running" || chat.agent?.status === "initializing";
  const needle = chatSearch.trim().toLocaleLowerCase();
  const orderedHistory = organization?.chats ?? history.chats;
  const visibleChats = needle ? orderedHistory.filter((entry) => entry.title.toLocaleLowerCase().includes(needle)) : orderedHistory;
  const activeKnownChat = organization && !knownChat?.archived ? knownChat : undefined;
  const pinned = !!activeKnownChat && organization?.pinned.has(activeKnownChat.id);
  const inset = compact ? 12 : 24;
  const width = READING_WIDTH + inset * 2;
  const examples = !agentId ? rolePrompts(bot) : [];
  const prompts = !agentId ? (examples.length ? examples : NEW_PROMPTS)
    : chat.agent?.delegated || chat.entries.some(entry => entry.item.type === "handoff") ? HANDOFF_PROMPTS : CHAT_PROMPTS;
  const subtitle = [remoteHostId && execution.hostLabel, chatTitle || localizePhrase(agentId ? "Untitled chat" : "New chat", locale), bot.title].filter(Boolean).join(" · ");
  const promptRows = prompts.map(([label, prompt]) => (
    <NavRow key={label} colors={colors} compact={compact} icon="CornerDownLeft" label={label}
      hint={localizePhrase(prompt, locale)} onPress={() => { setDialog(null); appendDraft(localizePhrase(prompt, locale)); }} />
  ));
  const openHistory = () => { setChatSearch(""); history.refresh(); setDialog("history"); };
  const refresh = () => { setError(null); chat.refresh(); };
  const finder = (autoFocus: boolean) => (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 9, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 }}>
      <Icon name="Search" size={14} color={colors.foregroundMuted} />
      <TextInput accessibilityLabel={localizePhrase("Find in this chat", locale)} value={findQuery} onChangeText={changeFind}
        placeholder={localizePhrase("Find messages", locale)} placeholderTextColor={colors.foregroundMuted}
        autoFocus={autoFocus} autoCapitalize="none" autoCorrect={false} returnKeyType="next" blurOnSubmit={false}
        onSubmitEditing={() => stepFind(1)} style={{ flex: 1, minWidth: 0, minHeight: compact ? 44 : 32, paddingVertical: 7, color: colors.foreground, fontSize: compact ? 16 : 13 }} />
    </View>
  );
  const dateFormats = useMemo(() => ({
    day: new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric" }),
    time: new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }),
  }), [locale]);
  const dates = useMemo(() => {
    if (!chat.entries.length) return null;
    const labels = new Map<number, { day?: string; time: string }>();
    let previous = "";
    for (const entry of chat.entries) {
      if (itemText(entry.item) === null) continue;
      const timestamp = Date.parse(entry.timestamp);
      if (!Number.isFinite(timestamp)) continue;
      const day = dateFormats.day.format(timestamp);
      labels.set(entry.seqStart, { day: day === previous ? undefined : day, time: dateFormats.time.format(timestamp) });
      previous = day;
    }
    return labels;
  }, [chat.entries, dateFormats]);
  const chooseChat = (id: string | null) => {
    setFocus(null);
    onSelectChat(id);
    setDialog(null);
  };

  return (
    <View style={{ flex: 1, minWidth: 0, minHeight: 0 }} onLayout={event => setWideFind(!compact && event.nativeEvent.layout.width >= 620)}>
      <ConversationHeading colors={colors} compact={compact} title={bot.name} badge={compact ? undefined : "Assistant"} subtitle={subtitle}
        avatar={<Avatar avatar={bot.avatar} size={compact ? 32 : 44} />} onBack={onBack}>
        {agentId && wideFind ? <View style={{ width: 152 }}>{finder(false)}</View> : null}
        {wideFind ? <Button colors={colors} label="Chat history" tone="secondary" compact onPress={openHistory} />
          : <IconButton colors={colors} compact={compact} icon="History" label="Chat history" onPress={openHistory} />}
        <IconButton colors={colors} compact={compact} icon="Ellipsis" label="Chat actions" onPress={() => setDialog("actions")} />
        <IconButton colors={colors} compact={compact} icon="PanelRight" label="Bot settings" onPress={onSettings} />
      </ConversationHeading>
      {dialog ? (
        <Modal title={localizePhrase(dialog === "actions" ? "Chat actions" : dialog === "history" ? "Chat history" : dialog === "prompts" ? "Quick prompts" : dialog === "model" ? "Chat model" : "Saved messages", locale)}
          open onOpenChange={(open) => { if (!open) setDialog(null); }}>
          <Modal.Content>
            {dialog === "actions" ? (
              <>
                <NavRow colors={colors} icon="Plus" label="New chat" onPress={() => chooseChat(null)} />
                <NavRow colors={colors} icon="History" label="Chat history" onPress={openHistory} />
                {agentId && !wideFind ? <NavRow colors={colors} icon="Search" label="Find in this chat" onPress={() => { setDialog(null); setFindOpen(true); }} /> : null}
                {organization && activeKnownChat ? <Button colors={colors} compact tone="secondary" label={pinned ? "Unpin chat" : "Pin chat"}
                  disabled={organization.busy} onPress={() => organization.togglePin(activeKnownChat.id)} /> : null}
                {organization?.error ? <Text style={{ color: colors.statusDanger }}>{organization.error}</Text> : null}
                <NavRow colors={colors} icon="Bookmark" label="Saved messages" onPress={() => setDialog("bookmarks")} />
                {agentId ? <NavRow colors={colors} icon="RefreshCw" label="Refresh" onPress={() => { refresh(); setDialog(null); }} /> : null}
                {fullChat ? <NavRow colors={colors} icon="FolderOpen" label="PM workspaces" onPress={() => { setDialog(null); onScope(); }} /> : null}
                <Muted colors={colors}>{bot.personalCode ? "Run in a private chat" : remoteHostId ? "Remote private chat does not use PM, bot memory, MCP or Composio." : textOnly ? "Text only is on. Start a new chat to use tools." : "Use /pm for a PM task or /learn to save a memory."}</Muted>
              </>
            ) : dialog === "history" ? (
              <>
                <NavRow colors={colors} icon="Plus" label="New chat" onPress={() => chooseChat(null)} />
                <SearchInput colors={colors} label="Search chats" value={chatSearch} onChangeText={setChatSearch} />
                {organization ? <Button colors={colors} compact tone="secondary" disabled={organization.busy}
                  label={organization.order === "manual" ? "Chat order: Manual" : "Chat order: Latest activity"} onPress={organization.toggleOrder} /> : null}
                {organization?.error ? <Text style={{ color: colors.statusDanger }}>{organization.error}</Text> : null}
                {history.error ? <Text style={{ color: colors.statusDanger }}>{history.error === REMOTE_EXECUTION_OFFLINE
                  ? REMOTE_EXECUTION_OFFLINE : "Could not load chat history. Check the connection and refresh."}</Text> : null}
                {history.loading ? <Muted colors={colors}>Loading chats…</Muted> : null}
                {visibleChats.map((entry, index) => {
                  const isPinned = organization?.pinned.has(entry.id);
                  const above = visibleChats[index - 1];
                  const below = visibleChats[index + 1];
                  return (
                    <View key={entry.id} style={{ flexDirection: "row", alignItems: "center" }}>
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <NavRow colors={colors} icon={isPinned ? "Pin" : entry.routineId ? "CalendarClock" : "MessageSquare"}
                          label={entry.title ? (remoteHostId ? entry.title : displayPrivatePrompt(entry.title, true)) : localizePhrase("Untitled chat", locale)} dynamic
                          hint={new Date(entry.updatedAt).toLocaleString(locale)} active={entry.id === agentId} onPress={() => chooseChat(entry.id)} />
                      </View>
                      {organization && !entry.archived ? (
                        <>
                          <IconButton colors={colors} icon={isPinned ? "PinOff" : "Pin"} label={isPinned ? "Unpin chat" : "Pin chat"}
                            active={isPinned} disabled={organization.busy} onPress={() => organization.togglePin(entry.id)} />
                          {organization.order === "manual" && !needle ? (
                            <>
                              <IconButton colors={colors} icon="ArrowUp" label="Move chat up"
                                disabled={organization.busy || !above || !!above.archived || organization.pinned.has(above.id) !== isPinned}
                                onPress={() => organization.move(entry.id, -1)} />
                              <IconButton colors={colors} icon="ArrowDown" label="Move chat down"
                                disabled={organization.busy || !below || !!below.archived || organization.pinned.has(below.id) !== isPinned}
                                onPress={() => organization.move(entry.id, 1)} />
                            </>
                          ) : null}
                        </>
                      ) : null}
                    </View>
                  );
                })}
                {!history.loading && !history.error && !visibleChats.length ? <Muted colors={colors}>{needle ? "No chat title matches." : "No chats yet."}</Muted> : null}
                <Button label="Refresh chats" colors={colors} compact tone="secondary" onPress={history.refresh} />
              </>
            ) : dialog === "model" ? (
              <>
                <Text translate={false} selectable style={{ color: colors.foreground }}>{modelLabel}</Text>
                <Text translate={false} style={{ color: colors.foregroundMuted, fontSize: 12 }}>{execution.hostLabel}</Text>
                {agentId && onOpenAgent && <NavRow colors={colors} icon="ExternalLink" label="Review in Paseo"
                  onPress={() => { setDialog(null); onOpenAgent(agentId); }} />}
                <NavRow colors={colors} icon="SlidersHorizontal" label="Model for new chats"
                  onPress={() => { setDialog(null); onModelSettings(); }} />
              </>
            ) : dialog === "prompts" ? promptRows : (
              <BookmarksList colors={colors} bookmarks={bookmarks} onOpen={(bookmark) => {
                const id = remoteHostId ? remoteBookmarkAgentId(remoteHostId, bookmark.chatId) : bookmark.chatId;
                if (!id) return;
                chooseChat(id);
                setFindOpen(false);
                setFindQuery("");
                setFocus({ agentId: id, rowKey: bookmark.rowKey });
              }} onRemove={(bookmark) => void removeBookmark(bookmark)} />
            )}
          </Modal.Content>
        </Modal>
      ) : null}
      {!remoteHostId && agentId && save?.agentId === agentId ? <SaveMessageDialog bot={bot} agentId={agentId}
        kind={save.kind} text={save.text} colors={colors} onClose={() => setSave(null)} /> : null}
      {agentId && chat.agent?.pendingPermissions.length ? (
        <PermissionRequests key={agentId} colors={colors} requests={chat.agent.pendingPermissions}
          hostLabel={execution.hostLabel} onReview={onOpenAgent ? () => onOpenAgent(agentId) : undefined}
          onRespond={async (requestId, behavior) => {
            const handle = remoteHostId
              ? await remotePrivateAgent(execution, bot.id, agentId)
              : execution.requireApi().agents.ref(agentId);
            await handle.respondToPermission({ requestId, response: { behavior } });
            chat.refresh();
          }} />
      ) : null}
      {agentId && (findQuery || (!wideFind && findOpen)) ? (
        <Row style={{ width: "100%", maxWidth: width, alignSelf: "center", paddingHorizontal: inset, paddingVertical: 6 }}>
          {!wideFind ? <View style={{ flex: 1, minWidth: 100 }}>{finder(true)}</View> : null}
          {findQuery ? <Text accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted, fontSize: 12 }}>
            {matches.length ? `${selectedMatch + 1}/${matches.length}` : "No matches"}
          </Text> : null}
          {matches.length > 1 ? <>
            <IconButton colors={colors} icon="ChevronUp" label="Previous match" compact={compact} onPress={() => stepFind(-1)} />
            <IconButton colors={colors} icon="ChevronDown" label="Next match" compact={compact} onPress={() => stepFind(1)} />
          </> : null}
          <IconButton colors={colors} icon="X" label="Close search" compact={compact} onPress={closeFind} />
        </Row>
      ) : null}
      {agentId && missingBookmark && chat.agent && !chat.loading ? (
        <Row style={{ paddingHorizontal: inset }}>
          <Text style={{ flex: 1, color: colors.foregroundMuted }}>{chat.hasOlder ? "This bookmark is outside the loaded messages." : "This saved message is no longer in the chat."}</Text>
          {chat.hasOlder ? <Button label="Load older" colors={colors} compact tone="secondary" disabled={chat.loadingOlder}
            onPress={() => timeline.loadOlder(chat.loadOlder)} /> : null}
          <IconButton colors={colors} compact={compact} icon="X" label="Close" onPress={() => setFocus(null)} />
        </Row>
      ) : null}
      {agentId ? (
        <View style={{ flex: 1, minHeight: 0 }}>
        <ScrollView
          key={agentId}
          ref={timeline.scroll}
          onScroll={timeline.onScroll}
          scrollEventThrottle={32}
          onContentSizeChange={timeline.followTail}
          onLayout={timeline.followTail}
          style={{ flex: 1, minHeight: 0 }}
          keyboardShouldPersistTaps="handled"
        >
        <View ref={timeline.body} collapsable={false}
          style={{ paddingHorizontal: inset, paddingVertical: compact ? 14 : 24, maxWidth: width, width: "100%", alignSelf: "center", gap: compact ? 18 : 24 }}>
        {chat.loading ? <Muted colors={colors}>Loading chat…</Muted> : null}
        {chat.hasOlder && !missingBookmark ? (
          <Button label={chat.loadingOlder ? "Loading earlier messages…" : "Load older"} colors={colors} compact tone="secondary"
            disabled={chat.loadingOlder} onPress={() => timeline.loadOlder(chat.loadOlder)} />
        ) : null}
        {!chat.loading && !chat.entries.length && chat.agent && !running && !chat.error && !chat.agent.failed && !chat.hasOlder ?
          <Muted colors={colors}>No messages yet. Write a message or choose a quick prompt.</Muted> : null}
        {chat.entries.map((entry) => {
          if (entry.item.type === "proposal" || entry.item.type === "handoff") return null;
          const rowKey = `e${entry.seqStart}`;
          const text = itemText(entry.item);
          const stamp = dates?.get(entry.seqStart);
          return (
            <View
              key={entry.seqStart}
              collapsable={false}
              ref={entry === firstRow || rowKey === focusRow ? view => {
                if (entry === firstRow) timeline.first.current = view;
                if (rowKey === focusRow) timeline.match.current = view;
              } : undefined}
              style={
                focusRow === rowKey
                  ? { backgroundColor: colors.surface2, borderLeftWidth: 3, borderLeftColor: colors.accent, borderRadius: 8, padding: 4 }
                  : undefined
              }
            >
              {stamp?.day ? <Row style={{ marginBottom: 16, gap: 12 }}>
                <View style={{ flex: 1, height: 1, backgroundColor: colors.border }} />
                <Muted colors={colors}>{stamp.day}</Muted>
                <View style={{ flex: 1, height: 1, backgroundColor: colors.border }} />
              </Row> : null}
              <ChatRow
                entry={entry}
                colors={colors}
                bot={bot} compact={compact} time={stamp?.time} userLabel={localizePhrase(chat.agent?.delegated ? "Request" : "You", locale)}
                onCoding={canHandOff && !running ? () => offer(entry.seqStart) : undefined}
                onCopy={copy} onAppend={disabled ? undefined : appendDraft}
                onSave={fullChat ? (kind, text) => setSave({ agentId, kind, text }) : undefined}
                bookmarked={savedBookmarks.has(`${bookmarkChatId}\0${rowKey}`)}
                onToggleBookmark={text !== null ? () => void toggleBookmark(entry) : undefined}
                speaking={speech.reading === entry.seqStart}
                onSpeak={speech.available && entry.item.type === "assistant_message" && text
                  ? () => speech.reading === entry.seqStart ? speech.stop() : speech.speak(entry.seqStart, text) : undefined}
                onAddRoutine={onAddRoutine}
                pmBaseUrl={pmBaseUrl}
                onOpenPm={openPm}
                scope={remoteHostId ? EMPTY_PM_SCOPE : bot.pm}
              />
              {canHandOff && entry.item.type === "user_message" && <>
                {coding.data?.suggestions.filter(s => s.seq === entry.seqStart && !drafts.get(dismissedKey(s.seq))).map(s =>
                  <CodingOffer key={s.seq} suggestion={s} colors={colors} onPreview={() => offer(s.seq)}
                    onDismiss={() => drafts.set(dismissedKey(s.seq), "1")} />)}
                <CodingCards controller={coding} colors={colors} seq={entry.seqStart} open={onOpenAgent} />
              </>}
            </View>
          );
        })}
        {canHandOff && <CodingCards controller={coding} colors={colors} open={onOpenAgent} />}
        {fullChat && chat.agent ? <SavedPrivateCards key={agentId} bot={bot} bots={host.status === "ready" ? host.values.bots : []}
          agentId={agentId} colors={colors} pmBaseUrl={pmBaseUrl} onOpenPm={openPm} onOpenHandoff={onOpenHandoff}
          onOpenAgent={onOpenAgent} signal={lastSeq} allowApproval={pmStatus?.local === false} /> : null}
        {running ? <Muted colors={colors}>Working…</Muted> : null}
        </View>
        </ScrollView>
        {timeline.away ? <View style={{ position: "absolute", alignSelf: "center", bottom: 8, borderRadius: 9, borderWidth: 1, borderColor: colors.border }}>
          <Button label={timeline.hasNew ? "New messages · Go to latest" : "Go to latest"} colors={colors} compact tone="secondary"
            onPress={() => { closeFind(); timeline.latest(); }} />
        </View> : null}
        </View>
      ) : (
        <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ flexGrow: 1, alignItems: "center", justifyContent: "center", padding: inset, gap: 10 }}>
          {canHandOff && coding.data?.items.length ? <View style={{ width: "100%", maxWidth: width, gap: 12 }}>
            <CodingCards controller={coding} colors={colors} open={onOpenAgent} />
          </View> : <>
          <Avatar avatar={bot.avatar} size={compact ? 44 : 58} />
          <Text translate={false} style={{ color: colors.foreground, fontSize: 21, fontWeight: "600", textAlign: "center" }}>{bot.name}</Text>
          {bot.description || bot.title ? <Text translate={false} style={{ color: colors.foregroundMuted, fontSize: 14, lineHeight: 21, textAlign: "center", maxWidth: 460 }}>{bot.description || bot.title}</Text> : null}
          {bot.personalCode && <Muted colors={colors} style={{ textAlign: "center" }}>
            {bot.personalCode.login ? [bot.personalCode.repository, "@" + bot.personalCode.login, localizePhrase("Read only", locale)].join("  ·  ")
              : "Set a repository and username in Edit profile before enabling automations."}
          </Muted>}
          {remoteHostId ? <Muted colors={colors} style={{ textAlign: "center" }}>Remote private chat does not use PM, bot memory, MCP or Composio.</Muted> : null}
          {!disabled ? <View style={{ width: "100%", maxWidth: 480, marginTop: 12, gap: 6 }}>
            <Muted colors={colors} style={{ paddingHorizontal: 9 }}>Try a prompt · Edit before sending</Muted>
            {promptRows}
          </View> : null}
          </>}
        </ScrollView>
      )}
      <View style={{ flexShrink: 1, width: "100%", maxWidth: width, alignSelf: "center", paddingHorizontal: inset, paddingBottom: compact ? 10 : 18, paddingTop: 6, gap: 8 }}>
        {coding.current && <CodingDialog controller={coding} colors={colors} host={execution.owner}
          onConfirmed={source => {
            if (source.kind === "draft" && source.text === draft.trim()) {
              onDraftChange("");
              drafts.set(codingDraftKey, "");
            }
          }} />}
        {canHandOff && coding.error && <NavRow colors={colors} icon="RefreshCw" label="Refresh coding receipts" onPress={coding.refresh} />}
        {speech.error ? <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>The device could not read the message aloud.</Text> : null}
        {bot.archived || !execution.api ? (
          <Row>
            <Text accessibilityRole="alert" style={{ color: colors.statusWarning, flex: 1 }}>{bot.archived ? "Restore this assistant in settings to send a message." : REMOTE_EXECUTION_OFFLINE}</Text>
            <Button label="Bot settings" colors={colors} compact tone="secondary" onPress={onSettings} />
          </Row>
        ) : error || chat.error || chat.agent?.failed ? (
          <Row>
            <Text accessibilityRole="alert" style={{ color: colors.statusDanger, flex: 1 }}>{error ?? chat.error ?? "The bot could not finish. Review the conversation before continuing."}</Text>
            {error !== CHAT_TARGET_UNAVAILABLE ? <Button label={agentId ? "Refresh" : "Chat history"} colors={colors} compact tone="secondary" onPress={agentId ? refresh : openHistory} /> : null}
            {agentId && chat.agent?.failed && onOpenAgent ? <Button colors={colors} compact tone="secondary" label="Review in Paseo" onPress={() => onOpenAgent(agentId)} /> : null}
          </Row>
        ) : null}
        {tooLong ? <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Start a chat with 20,000 characters or fewer.</Text> : null}
        {canChooseText || (canHandOff && bot.personalCode && !!draft.trim()) || (fullChat && (!agentId || chat.agent)) ? <View pointerEvents={busy ? "none" : "auto"} style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
          {canChooseText && <Pressable accessibilityRole="checkbox" aria-checked={textOnly} accessibilityLabel={localizePhrase("Text only", locale)}
            disabled={disabled} onPress={() => { setCommandMenu(null); drafts.set(modeKey, textOnly ? "" : "on"); }}
            style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: compact ? 40 : 32, paddingHorizontal: 8, borderRadius: 8, backgroundColor: textOnly ? colors.surface2 : "transparent" }}>
            <Icon name={textOnly ? "SquareCheck" : "Square"} size={15} color={textOnly ? colors.accent : colors.foregroundMuted} />
            <Text style={{ color: textOnly ? colors.accent : colors.foregroundMuted, fontSize: 13 }}>{textOnly ? "Text only · No tools, projects or bot memory" : "Text only"}</Text>
          </Pressable>}
          {fullChat && <View style={{ minWidth: 0, flexShrink: 1 }}>
          <ChatProjectBar bot={bot} agentId={agentId} target={agentId ? null : target} onChange={next => {
            if (sending.current) return;
            if (error === CHAT_TARGET_UNAVAILABLE) setError(null);
            if (!target && next && draft) {
              const key = projectDraftKey(execution.channel, bot.id, next);
              if (!drafts.get(key)) {
                drafts.set(key, draft);
                changeBaseDraft("");
              }
            }
            setTarget(next);
          }} colors={colors} pmStatus={pmStatus} />
          </View>}
          {canHandOff && !running && !!draft.trim() && draft.trim().length <= 20_000 && !draft.trim().startsWith("/") &&
            <NavRow icon="CodeXml" label="Hand off to coding session" colors={colors} onPress={handOff} />}
        </View> : null}
        <ConversationComposer key={agentId ?? projectKey ?? "new"} colors={colors} recipient={bot.name} compact={compact}
          value={draft} inputRef={composer} onChangeText={text => { setCommandMenu(null); onDraftChange(text); }}
          placeholder={fullChat ? localizePhrase("Message {{name}} · Type / for commands", locale).replace("{{name}}", bot.name) : undefined}
          maxLength={DRAFT_LIMIT} disabled={disabled} sendBlocked={sendBlocked} onSend={() => void send()} sendLabel={agentId ? "Send" : "Start chat"}
          onStop={running ? () => void stopTurn() : undefined} stopping={stopping}
          menu={commands?.length ? {
            items: commands.map(({ id, label, icon }) => ({ id, icon, label: `${id}    ${localizePhrase(label, locale)}` })),
            onPick: pickCommand, onDismiss: () => setCommandMenu("dismissed"),
          } : undefined}
          actions={<>
            {textOnly && agentId && <Text style={{ color: colors.foregroundMuted, fontSize: 12, paddingHorizontal: 6 }}>Text only</Text>}
            {fullChat && <IconButton colors={colors} compact={compact} icon="SquareSlash" label="Insert command"
              active={!!commands?.length} disabled={disabled} onPress={() => {
                setCommandMenu(commands?.length ? "dismissed" : "open");
                composer.current?.focus();
              }} />}
            <IconButton colors={colors} compact={compact} icon="Lightbulb" label="Quick prompts" disabled={disabled}
              onPress={() => { setCommandMenu("dismissed"); setDialog("prompts"); }} />
            {modelLabel && <Pressable accessibilityRole="button"
              accessibilityLabel={`${localizePhrase(agentId ? "Chat model" : "Model for new chats", locale)}: ${modelLabel}`}
              onPress={() => { setCommandMenu("dismissed"); if (agentId) setDialog("model"); else onModelSettings(); }}
              style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, maxWidth: "100%", flexShrink: 1,
                minHeight: compact ? 36 : 30, borderRadius: 8, backgroundColor: colors.surface2, opacity: pressed ? 0.75 : 1 })}>
              <Text translate={false} numberOfLines={1} style={{ flexShrink: 1, fontSize: 12, fontWeight: "500", color: colors.foreground }}>{compact ? modelSource?.model ?? modelLabel : modelLabel}</Text>
              <Icon name="ChevronDown" size={14} color={colors.foregroundMuted} />
            </Pressable>}
            <DraftDictation colors={colors} compact={compact} disabled={disabled} chatKey={agentId} onTranscript={(text) => {
              const prefix = draft && !/\s$/.test(draft) ? `${draft} ` : draft;
              if (prefix.length + text.length > draftLimit) toast.error(localizePhrase("The draft is too long to add more dictation.", locale));
              else { setCommandMenu(null); onDraftChange(prefix + text); composer.current?.focus(); }
            }} />
          </>} />
      </View>
    </View>
  );
}

function BookmarksList({
  colors,
  bookmarks,
  onOpen,
  onRemove,
}: {
  colors: Colors;
  bookmarks: MessageBookmark[];
  onOpen(bookmark: MessageBookmark): void;
  onRemove(bookmark: MessageBookmark): void;
}) {
  return (
    <Card colors={colors}>
      {bookmarks.length === 0 ? <Muted colors={colors}>No saved messages yet.</Muted> : null}
      {bookmarks.slice(0, 30).map((bookmark) => (
        <View key={`${bookmark.chatId}\0${bookmark.rowKey}`} style={{ gap: 4 }}>
          <Muted colors={colors}>
            {bookmark.role === "user" ? "You" : "Bot"} · {bookmark.chatTitle ? displayPrivatePrompt(bookmark.chatTitle, true) : "Untitled chat"}
          </Muted>
          <Text translate={false} style={{ color: colors.foreground }}>
            {(bookmark.role === "user" ? displayPrivatePrompt(bookmark.text) : bookmark.text).slice(0, 160)}
          </Text>
          <Row>
            <Button label="Open" colors={colors} compact tone="secondary" onPress={() => onOpen(bookmark)} />
            <Button label="Remove" colors={colors} compact tone="danger" onPress={() => onRemove(bookmark)} />
          </Row>
        </View>
      ))}
    </Card>
  );
}

function PermissionRequests({ requests, colors, hostLabel, onReview, onRespond }: {
  requests: NonNullable<ChatState["agent"]>["pendingPermissions"];
  colors: Colors; hostLabel: string;
  onReview?(): void;
  onRespond(id: string, behavior: "allow" | "deny"): Promise<void>;
}) {
  const { locale } = useTranslation(messages);
  const [open, setOpen] = useState(false);
  const locked = useRef(new Set<string>());
  const [responses, setResponses] = useState<Map<string, "sending" | "sent" | "error">>(() => new Map());
  const respond = async (id: string, behavior: "allow" | "deny") => {
    if (locked.current.has(id)) return;
    locked.current.add(id);
    setResponses(current => new Map(current).set(id, "sending"));
    try {
      await onRespond(id, behavior);
      setResponses(current => new Map(current).set(id, "sent"));
    } catch {
      locked.current.delete(id);
      setResponses(current => new Map(current).set(id, "error"));
    }
  };
  const title = localizePhrase("Permission requests", locale);
  return <>
    <Pressable accessibilityRole="button" accessibilityLabel={`${title}: ${requests.length}`} onPress={() => setOpen(true)}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44, paddingHorizontal: 16, backgroundColor: pressed ? colors.surface2 : colors.surface1 })}>
      <Icon name="ShieldAlert" size={17} color={colors.statusWarning} />
      <Text accessibilityLiveRegion="polite" style={{ flex: 1, color: colors.foreground, fontSize: 14, fontWeight: "600" }}>{title} · {requests.length}</Text>
      <Icon name="ChevronRight" size={16} color={colors.foregroundMuted} />
    </Pressable>
    {open ? <Modal title={title} open onOpenChange={setOpen}>
      <Modal.Content>
        <Text translate={false} style={{ color: colors.foregroundMuted }}>{hostLabel}</Text>
        {requests.map(request => {
          const response = responses.get(request.id);
          return <Card key={request.id} colors={colors}>
            <Text style={{ color: colors.foreground, fontWeight: "700" }}>Agent permission request</Text>
            <Muted colors={colors}>{permissionImpacts[request.impact]}</Muted>
            {response === "error" ? <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Could not confirm the response. Check whether the request is still pending in Paseo.</Text> : null}
            {response === "sent" || response === "sending" ? <Muted colors={colors}>{response === "sent" ? "Response sent" : "Sending response…"}</Muted> : <Row>
              <Button label="Allow" colors={colors} compact onPress={() => void respond(request.id, "allow")} />
              <Button label="Deny" colors={colors} compact tone="secondary" onPress={() => void respond(request.id, "deny")} />
              {onReview ? <Button label="Review in Paseo" colors={colors} compact tone="secondary" onPress={onReview} /> : null}
            </Row>}
          </Card>;
        })}
      </Modal.Content>
    </Modal> : null}
  </>;
}

// Keep Markdown mounted (and selectable) while the composer and live status update.
const Answer = memo(Markdown);

function ChatRow({
  entry,
  colors,
  bot, compact, time, userLabel,
  onCopy, onAppend, onSave, onCoding,
  bookmarked,
  onToggleBookmark,
  onAddRoutine,
  pmBaseUrl,
  onOpenPm,
  scope,
  onSpeak,
  speaking,
}: {
  entry: { seqStart: number; item: ChatItem };
  colors: Colors;
  bot: Bot; compact: boolean; time?: string; userLabel: string;
  onCoding?(): void;
  onCopy(text: string): Promise<void>;
  onAppend?(text: string): void;
  onSave?(kind: SaveKind, text: string): void;
  bookmarked: boolean;
  onToggleBookmark?(): void;
  onAddRoutine(routine: Routine): Promise<void>;
  pmBaseUrl: string | null;
  onOpenPm(url: string): void;
  scope: Bot["pm"];
  onSpeak?(): void;
  speaking?: boolean;
}) {
  const { locale } = useTranslation(messages);
  const item = entry.item;
  const [showError, setShowError] = useState(false);
  switch (item.type) {
    case "user_message":
    case "assistant_message": {
      const outgoing = item.type === "user_message";
      if (!outgoing && item.text.startsWith("[System Error]")) {
        return <View style={{ gap: 6 }}>
          <Row>
            <Text style={{ color: colors.statusDanger }}>Could not finish this reply.</Text>
            <Button colors={colors} compact tone="secondary" label={showError ? "Hide error" : "Show error"} onPress={() => setShowError(v => !v)} />
          </Row>
          {showError && <Text translate={false} selectable style={{ color: colors.foregroundMuted }}>{item.text.slice("[System Error]".length).trim()}</Text>}
        </View>;
      }
      const action = (icon: string, label: string, onPress: () => void) => compact || outgoing
        ? <IconButton colors={colors} compact={compact} icon={icon} label={label} onPress={onPress} />
        : <Pressable accessibilityRole="button" accessibilityLabel={localizePhrase(label, locale)} onPress={onPress}
            style={({ pressed }) => ({ minHeight: 32, flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 7, borderRadius: 6, backgroundColor: pressed ? colors.surface1 : "transparent" })}>
            <Icon name={icon} size={14} color={colors.foregroundMuted} />
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{label}</Text>
          </Pressable>;
      return <View style={{ minWidth: 0, gap: 7, alignItems: outgoing ? "flex-end" : "stretch" }}>
        <Row style={{ flexWrap: "nowrap", gap: 8 }}>
          {!outgoing ? <Avatar avatar={bot.avatar} size={26} /> : null}
          <Text translate={false} numberOfLines={1} style={{ flexShrink: 1, fontSize: 14, fontWeight: "600", color: colors.foreground }}>{outgoing ? userLabel : bot.name}</Text>
          {!!time && <Text translate={false} style={{ fontSize: 12, color: colors.foregroundMuted }}>{time}</Text>}
          {!outgoing ? <View style={{ flex: 1 }} /> : null}
          {onSpeak ? <IconButton colors={colors} compact={compact} icon={speaking ? "Square" : "Volume2"} label={speaking ? "Stop reading" : "Read message aloud"} active={speaking} onPress={onSpeak} /> : null}
          {onToggleBookmark ? <IconButton colors={colors} compact={compact} icon="Bookmark" active={bookmarked} label={bookmarked ? "Remove bookmark" : "Save message"} onPress={onToggleBookmark} /> : null}
        </Row>
        {outgoing ? <View style={{ maxWidth: compact ? "94%" : "84%", paddingHorizontal: 14, paddingVertical: 10, backgroundColor: colors.surface1, borderRadius: 12 }}>
          <Text selectable translate={false} style={{ color: colors.foreground, fontSize: 15, lineHeight: 23 }}>{item.text}</Text>
        </View> : <Answer>{item.text}</Answer>}
        <Row style={{ gap: 2 }}>
          {action("Copy", "Copy", () => void onCopy(item.text))}
          {outgoing && onCoding && action("CodeXml", "Hand off to coding session", onCoding)}
          {onAppend && action("Quote", "Quote", () => onAppend(quoteMessage(item.text)))}
          {!outgoing && onAppend && action("Reply", "Follow up", () => onAppend(quoteMessage(item.text, localizePhrase("Follow-up question: ", locale))))}
          {!outgoing && onSave && action("ListPlus", "Create task", () => onSave("task", item.text))}
          {!outgoing && onSave && action("FilePlus2", "Save as document", () => onSave("document", item.text))}
        </Row>
      </View>;
    }
    default:
      return <PluginTimelineCard item={item} colors={colors} onAddRoutine={onAddRoutine} pmBaseUrl={pmBaseUrl}
        onOpenPm={onOpenPm} scope={scope} />;
  }
}
