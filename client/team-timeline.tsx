import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "@getpaseo/plugin/client";
import { FlatList, Icon, Markdown, copyText } from "@getpaseo/plugin/client/ui";
import { View, type FlatList as NativeFlatList } from "react-native";
import type { Bot } from "../shared/bot";
import type { AutonomousWork } from "../shared/autonomy";
import { TopicWorkCard } from "./topic-work";
import { reviewSummary } from "../shared/delivery";
import type { Collaboration, TeamMessage, TeamPage } from "../shared/team-chat";
import { feedbackQuote } from "./feedback-quote";
import type { WorkScope } from "../shared/work-scope";
import { TeamHistory } from "./team-history";
import { Avatar } from "./avatar";
import { ConversationBubble } from "./conversation-ui";
import { localizePhrase, messages } from "./i18n";
import { Button, Card, IconButton, Muted, Row, Text, type Colors } from "./ui";

export const statusPhrase = { assigned: "Assigned", offered: "Dispatching", working: "In progress", unknown: "Outcome unknown", confirmation: "Awaiting confirmation", completed: "Completed", contributed: "Contribution recorded" } as const;
const statusIcon = { assigned: "UserCheck", offered: "Send", working: "Clock", unknown: "CircleHelp", confirmation: "CircleHelp", completed: "CircleCheck" } as const;
export type RoomActions = {
  scope: WorkScope;
  viewerId?: string; canAssign: boolean; canDiscuss: boolean;
  works: ReadonlyMap<string, AutonomousWork>; topics: ReadonlyMap<string, string>;
  activeTasks: ReadonlyMap<string, string>;
  answers: ReadonlyMap<string, TeamMessage[]>;
  threadId(root: string): void; saveTopic(m: TeamMessage): void; startWork(m: TeamMessage): void;
  openWork(id: string): void;
  thread(m: TeamMessage): void; reply: ((m: TeamMessage) => void) | null; claim(m: TeamMessage): void; record(c: Collaboration): void;
  task(id: string): void; delivery(id: string): void; message(id: string): void;
};
export function Actor({ actor, members, colors }: { actor: TeamMessage["author"]; members: Bot[]; colors: Colors }) {
  const name = actor.kind === "bot" ? members.find(b => b.id === actor.botRef)?.name ?? actor.name : actor.name;
  return <Text translate={!name} style={{ color: colors.foreground, flexShrink: 1, fontWeight: "600" }}>{name ?? (actor.kind === "bot" ? "Unavailable teammate" : "Host operator")}</Text>;
}
export function MemberName({ id, members, colors }: { id: string; members: Bot[]; colors: Colors }) {
  const member = members.find(b => b.id === id);
  return <Text translate={!member} style={{ color: colors.foreground, flexShrink: 1 }}>{member?.name ?? "Unavailable teammate"}</Text>;
}

export function CopyMessage({ text, colors, label = "Copy text" }: { text: string; colors: Colors; label?: string }) {
  const [result, setResult] = useState<"copied" | "error" | null>(null);
  return <Row>
    <Button colors={colors} tone="secondary" label={result === "copied" ? "Copied" : label}
      onPress={() => { void copyText(text).then(() => setResult("copied"), () => setResult("error")); }} />
    {result === "error" && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Could not copy text.</Text>}
  </Row>;
}
export function MessageCard({ m, colors, members, actions, records, notices, inThread = false }: {
  m: TeamMessage; colors: Colors; members: Bot[]; actions: RoomActions; records: Collaboration[]; notices: TeamPage["notices"]; inThread?: boolean;
}) {
  const [menu, setMenu] = useState(false);
  const { locale } = useTranslation(messages);
  const host = m.author.kind === "host";
  const summary = host ? reviewSummary(m.clientRequestId, m.text) : null;
  const [expanded, setExpanded] = useState(false);
  const bot = !host ? members.find(b => b.id === m.author.botRef) : undefined;
  const human = m.author.memberId ? `${m.author.name} · PM` : localizePhrase("Host operator", locale);
  const sender = host ? human : `${bot?.name ?? m.author.name ?? localizePhrase("Unavailable teammate", locale)} · ${localizePhrase("Assistant", locale)}`;
  const mine = host && m.author.memberId === actions.viewerId;
  const work = actions.works.get(m.id);
  const title = actions.topics.get(m.threadRef ?? m.id);
  const answers = actions.answers.get(m.id);
  const relatedWork = !work && m.task ? actions.activeTasks.get(m.task.id) : undefined;
  const quote = menu && actions.canDiscuss ? feedbackQuote(actions.scope, m) : undefined;
  const canStart = !work && !relatedWork && !records.length && actions.canAssign && m.discussionOnly && host;
  const time = useMemo(() => new Date(m.at).toLocaleString(locale, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }), [m.at, locale]);
  return <View style={{ gap: 6 }}><ConversationBubble colors={colors} outgoing={mine} sender={sender} time={time}
    avatar={bot ? <Avatar avatar={bot.avatar} size={32} /> : <View style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center", borderRadius: host ? 16 : 8, backgroundColor: colors.surface2 }}>
      <Icon name={host ? "UserRound" : "Bot"} size={18} color={colors.foregroundMuted} /></View>}
    footer={<View style={{ alignItems: mine ? "flex-end" : "flex-start", gap: 4 }}>
      <Row style={{ gap: 2 }}>
        {!inThread && title && <Button label="Open work topic" compact colors={colors} tone="secondary" onPress={() => actions.thread(m)} />}
        {canStart && <Button label="Start work" compact colors={colors} tone="secondary" onPress={() => actions.startWork(m)} />}
        {relatedWork && m.discussionOnly && <Button label="View work" compact colors={colors} tone="secondary" onPress={() => actions.openWork(relatedWork)} />}
        <IconButton colors={colors} icon="Reply" label="Reply" disabled={!actions.reply} onPress={() => actions.reply?.(m)} />
        <IconButton colors={colors} compact icon="Ellipsis" label="Message actions" active={menu} onPress={() => setMenu(v => !v)} />
      </Row>
      {menu && <Row><CopyMessage colors={colors} text={m.text} />
        {quote && <CopyMessage colors={colors} text={quote} label="Copy feedback reference" />}
        {!inThread && <Button colors={colors} tone="secondary" label="Open thread" onPress={() => { setMenu(false); actions.thread(m); }} />}
        {!title && actions.canDiscuss && <Button colors={colors} tone="secondary" label="Save as topic" onPress={() => { setMenu(false); actions.saveTopic(m); }} />}
        {!work && !relatedWork && actions.canAssign && <Button colors={colors} tone="secondary" label="Start collaboration" onPress={() => { setMenu(false); actions.claim(m); }} />}</Row>}
    </View>}>
    {m.discussionOnly && <Muted colors={colors}>Discussion only</Muted>}
    {m.replyTo && <Button colors={colors} compact tone="secondary" label="View replied-to message" onPress={() => actions.message(m.replyTo!)} />}
    {m.sourceRefs && m.sourceRefs.length > 1 && <Row>
      <Muted colors={colors}>Combined reply</Muted>
      {m.sourceRefs.map(ref => <Button key={ref} colors={colors} compact tone="secondary" label={`#${ref.slice(ref.lastIndexOf(".") + 1)}`} onPress={() => actions.message(ref)} />)}
    </Row>}
    {host ? <Text translate={false} selectable style={{ color: colors.foreground, fontSize: 14, lineHeight: 22 }}>{summary ?? m.text}</Text> :
      <View style={{ minWidth: 0 }}><Markdown>{m.text}</Markdown></View>}
    {summary && <>
      <Button colors={colors} tone="secondary" compact label={expanded ? "Hide details" : "Review details"} onPress={() => setExpanded(v => !v)} />
      {expanded && <Markdown>{m.text.slice(summary.length)}</Markdown>}
    </>}
    {m.mentionRefs.length > 0 && <Row><Muted colors={colors}>Mentioned:</Muted>{m.mentionRefs.map(id => <MemberName key={id} id={id} colors={colors} members={members} />)}</Row>}
    {m.task && <View style={{ gap: 4 }}><Text translate={!m.task.title} style={{ color: colors.foreground }}>{m.task.title || "PM task"}</Text>
      <Row><Button colors={colors} compact tone="secondary" label="Linked PM task" onPress={() => actions.task(m.task!.id)} />
      {!actions.viewerId && <Button colors={colors} compact tone="secondary" label="View delivery" onPress={() => actions.delivery(m.task!.id)} />}</Row></View>}
    {notices.map((n, i) => <Row key={i}><Icon name={statusIcon[n.state]} size={14} color={colors.foregroundMuted} />
      <MemberName id={n.botRef} colors={colors} members={members} /><Muted colors={colors}>{statusPhrase[n.state]}</Muted></Row>)}
    {answers?.map(answer => <Row key={answer.id} style={{ gap: 5 }}>
      <Icon name="MessageCircle" size={14} color={colors.foregroundMuted} />
      <Actor actor={answer.author} members={members} colors={colors} />
      <Button label="View reply" compact tone="secondary" colors={colors} onPress={() => actions.message(answer.id)} />
    </Row>)}
    {records.map(c => <Card key={c.id} colors={colors} style={{ backgroundColor: colors.surface2 }}>
      <Text translate={false} style={{ color: colors.foreground, fontWeight: "600" }}>{c.topic}</Text>
      <Row><Actor actor={c.author} members={members} colors={colors} /><Muted colors={colors}>{new Date(c.at).toLocaleString(locale)}</Muted></Row>
      <Row><Icon name={statusIcon[c.status]} size={14} color={colors.accent} /><Muted colors={colors}>{statusPhrase[c.status]}</Muted>
        <MemberName id={c.ownerRef} colors={colors} members={members} /></Row>
      <Button colors={colors} compact tone="secondary" label="View collaboration" onPress={() => actions.record(c)} />
    </Card>)}
  </ConversationBubble>
    {work && <TopicWorkCard work={work} colors={colors} members={members} onOpen={() => actions.openWork(work.id)} onDelivery={actions.delivery} />}
  </View>;
}

function bySource<T>(rows: T[], key: (row: T) => string) {
  const map = new Map<string, T[]>();
  for (const row of rows) { const k = key(row), group = map.get(k); if (group) group.push(row); else map.set(k, [row]); }
  return map;
}

/** An inverted list loads older rows at the far end. While reading older messages, defer inserting new rows at the near end. */
export function Timeline({ history, colors, members, actions, compact = false, inThread, onFollowing }: {
  history: TeamHistory; colors: Colors; members: Bot[]; actions: RoomActions; compact?: boolean; inThread: boolean; onFollowing?(value: boolean): void;
}) {
  const page = useSyncExternalStore(history.subscribe, history.snapshot);
  const [ceiling, setCeiling] = useState<number | null>(null);
  const latest = page.messages.at(-1)?.sequence ?? 0;
  const rows = useMemo(() => {
    const last = ceiling === null ? page.messages.length : page.messages.findIndex(m => m.sequence > ceiling);
    return page.messages.slice(0, last === -1 ? undefined : last).reverse();
  }, [ceiling, page.messages]);
  const records = useMemo(() => bySource(page.collaborations, c => c.sourceRef), [page.collaborations]);
  const notices = useMemo(() => bySource(page.notices, n => n.sourceRef), [page.notices]);
  const list = useRef<NativeFlatList<TeamMessage>>(null);
  return <View style={{ flex: 1, minHeight: 0, gap: 6 }}>
    {page.failed && <View accessibilityRole="alert" style={{ padding: 8, gap: 5 }}><Text style={{ color: colors.statusDanger }}>
      {page.through === null ? "Cannot load this room. Check project access and try again." : "Conversation unavailable. Saved messages remain visible."}
    </Text>
      <Button colors={colors} compact tone="secondary" label="Refresh" onPress={() => void history.refresh()} /></View>}
    <FlatList ref={list} inverted data={rows} style={{ flex: 1 }} contentContainerStyle={{ width: "100%", maxWidth: 896, alignSelf: "center", gap: 12, paddingHorizontal: compact || inThread ? 10 : 22, paddingVertical: 14 }}
      keyboardShouldPersistTaps="handled" scrollEventThrottle={32} keyExtractor={m => m.id}
      onScroll={({ nativeEvent }) => { const atEnd = Math.abs(nativeEvent.contentOffset.y) < 48;
        if (atEnd && ceiling !== null) { setCeiling(null); onFollowing?.(true); }
        else if (!atEnd && ceiling === null) { setCeiling(latest); onFollowing?.(false); } }}
      renderItem={({ item }) => <MessageCard m={item} colors={colors} members={members} actions={actions} inThread={inThread}
        records={records.get(item.id) ?? []} notices={notices.get(item.id) ?? []} />}
      ListEmptyComponent={!page.failed ? <Muted colors={colors}>{page.through === null ? "Loading…" : "No messages yet. Start the team conversation."}</Muted> : null}
      ListFooterComponent={page.older ? <View>{page.olderFailed && <Muted colors={colors}>Earlier messages could not be loaded.</Muted>}
        <Button colors={colors} compact tone="secondary" label={page.fetchingOlder ? "Loading…" : "Load earlier messages"} disabled={page.fetchingOlder} onPress={() => void history.previous()} /></View> : null} />
    {ceiling !== null && latest > ceiling && <Button colors={colors} compact label="New messages · Go to latest" onPress={() => {
      list.current?.scrollToOffset({ offset: 0, animated: false }); setCeiling(null); onFollowing?.(true);
    }} />}
  </View>;
}
