import { useTranslation } from "@getpaseo/plugin/client";
import { FlatList, Icon, Markdown, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMemo, useState, useSyncExternalStore } from "react";
import { Pressable, View } from "react-native";
import type { Bot } from "../shared/bot";
import type { Collaboration, TeamMessage } from "../shared/team-chat";
import { localizePhrase, messages } from "./i18n";
import type { TeamHistory } from "./team-history";
import { Actor, CopyMessage, MemberName, statusPhrase, type RoomActions } from "./team-timeline";
import { Button, Card, IconButton, Muted, Row, SearchInput, Text, type Colors } from "./ui";

type Room = { colors: Colors; members: Bot[]; actions: RoomActions };
const nextStep = {
  assigned: "Waiting for teammates to start. Check the original request and who was assigned.",
  working: "Review incoming contributions. The owner will summarize the answers.",
  confirmation: "Check the original thread, project access and recorded results before assigning again.",
  completed: "Review the conclusion against the task and check delivery evidence before accepting it.",
};

function Status({ status, colors }: { status: Collaboration["status"]; colors: Colors }) {
  const color = status === "confirmation" ? colors.statusWarning : status === "completed" ? colors.foregroundMuted : colors.accent;
  return <Row style={{ gap: 5 }}>
    <Icon name={status === "confirmation" ? "CircleHelp" : status === "completed" ? "CircleCheck" : status === "working" ? "Clock" : "UserCheck"} size={14} color={color} />
    <Text style={{ color, fontSize: 12, fontWeight: "600" }}>{statusPhrase[status]}</Text>
  </Row>;
}

function RecordDetail({ record: c, members, colors, actions, messagesById }: Room & { record: Collaboration; messagesById: Map<string, TeamMessage> }) {
  const { locale } = useTranslation(messages);
  const source = messagesById.get(c.sourceRef);
  return <View style={{ gap: 14 }}>
    <Status colors={colors} status={c.status} />
    <Text translate={false} accessibilityRole="header" style={{ color: colors.foreground, fontWeight: "600", fontSize: 18 }}>{c.topic}</Text>
    <Row><Actor colors={colors} members={members} actor={c.author} /><Muted colors={colors}>{new Date(c.at).toLocaleString(locale)}</Muted></Row>
    <View style={{ gap: 6 }}>
      <Row><Muted colors={colors}>Responsible teammate</Muted><MemberName id={c.ownerRef} colors={colors} members={members} /></Row>
      {!!c.memberRefs.length && <Row><Muted colors={colors}>Other participants</Muted>
        {c.memberRefs.map(id => <MemberName key={id} id={id} members={members} colors={colors} />)}</Row>}
    </View>
    <Card colors={colors}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>Question to resolve</Text>
      <Text translate={false} selectable style={{ color: colors.foreground, lineHeight: 22 }}>{c.question}</Text>
      <Muted colors={colors}>Next action</Muted>
      <Text style={{ color: colors.foreground, lineHeight: 21 }}>{nextStep[c.status]}</Text>
    </Card>
    <View style={{ gap: 6 }}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>Source</Text>
      <Text translate={!c.task.title} style={{ color: colors.foreground }}>{c.task.title || "PM task"}</Text>
      {source && <Text translate={false} numberOfLines={3} style={{ color: colors.foregroundMuted, lineHeight: 20 }}>{source.text}</Text>}
      <Row>
        <Button colors={colors} tone="secondary" label="Original message" onPress={() => actions.message(c.sourceRef)} />
        {source && <Button colors={colors} tone="secondary" label="Open thread" onPress={() => actions.thread(source)} />}
        <Button colors={colors} tone="secondary" label="Linked PM task" onPress={() => actions.task(c.task.id)} />
        {!actions.viewerId && <Button colors={colors} tone="secondary" label="Delivery evidence" onPress={() => actions.delivery(c.task.id)} />}
      </Row>
    </View>
    {c.conclusion && <Card colors={colors} style={{ minWidth: 0 }}>
      <Row><Text style={{ color: colors.foreground, fontWeight: "600" }}>Conclusion</Text><CopyMessage colors={colors} text={c.conclusion} /></Row>
      <Markdown>{c.conclusion}</Markdown>
    </Card>}
    <View style={{ gap: 6 }}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>Contributions and activity</Text>
      <Muted colors={colors}>Team replies are not independent acceptance evidence.</Muted>
      {c.events.map((event, index) => {
        const ref = event.messageRef;
        const message = ref && messagesById.get(ref);
        return <View key={index} style={{ gap: 6, paddingVertical: 10, alignItems: "flex-start", borderBottomWidth: 1, borderColor: colors.border }}>
          <Row>{event.botRef ? <MemberName members={members} colors={colors} id={event.botRef} /> : <Actor colors={colors} members={members} actor={c.author} />}
            <Muted colors={colors}>{statusPhrase[event.kind]}</Muted>
            <Muted colors={colors}>{new Date(event.at).toLocaleString(locale)}</Muted>
          </Row>
          {event.kind === "contributed" && message && <Text translate={false} numberOfLines={4} style={{ color: colors.foreground, lineHeight: 21 }}>{message.text}</Text>}
          {ref && event.kind !== "assigned" && <Button colors={colors} tone="secondary" label="View contribution" onPress={() => actions.message(ref)} />}
        </View>;
      })}
    </View>
  </View>;
}

export function TeamWork({ history, colors, members, actions, compact, selected, select, start }: Room & {
  history: TeamHistory; compact: boolean; selected?: string; select(id?: string): void; start(): void;
}) {
  const page = useSyncExternalStore(history.subscribe, history.snapshot);
  const refresh = () => void history.refresh();
  const { locale } = useTranslation(messages);
  const [query, setQuery] = useState("");
  const needle = query.trim().toLocaleLowerCase(locale);
  const records = useMemo(() => {
    const matching = page.collaborations.filter(c => !needle || [c.topic, c.question, c.task.title, c.conclusion, localizePhrase(statusPhrase[c.status], locale),
      ...[c.ownerRef, ...c.memberRefs].map(id => members.find(m => m.id === id)?.name)].join(" ").toLocaleLowerCase(locale).includes(needle));
    return matching.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [page.collaborations, needle, locale, members]);
  const record = selected ? page.collaborations.find(c => c.id === selected) : undefined;
  const messagesById = useMemo(() => new Map(page.messages.map(m => [m.id, m])), [page.messages]);
  return <View style={{ flex: 1, minHeight: 0, flexDirection: compact ? "column" : "row" }}>
    {(!compact || !selected) && <View style={{ flex: !compact && selected ? 0.7 : 1, minWidth: 0, minHeight: 0, gap: 8, padding: 12 }}>
      <Row>
        {actions.canAssign && <Button colors={colors} label="Start collaboration" onPress={start} />}
        <IconButton colors={colors} icon="RefreshCw" compact={compact} label="Refresh" onPress={refresh} />
      </Row>
      <SearchInput colors={colors} label="Find a topic, task or teammate" value={query} onChangeText={setQuery} />
      <FlatList data={records} keyExtractor={c => c.id} keyboardShouldPersistTaps="handled" style={{ flex: 1 }}
        ListEmptyComponent={<Muted colors={colors}>{page.through === null ? page.failed ? "Room unavailable" : "Loading…" : needle ? "No matching collaborations." : "No collaborations yet. Start from a team message and a PM task."}</Muted>}
        renderItem={({ item: c }) => <Pressable accessibilityRole="button" accessibilityState={{ selected: selected === c.id }} onPress={() => select(c.id)}
          style={({ pressed }) => ({ padding: 12, borderRadius: 9, gap: 6, backgroundColor: selected === c.id || pressed ? colors.surface2 : colors.surface0 })}>
          <Row><Status status={c.status} colors={colors} /><Muted colors={colors}>{new Date(c.updatedAt).toLocaleDateString(locale)}</Muted></Row>
          <Text translate={false} numberOfLines={2} style={{ color: colors.foreground, fontWeight: "600", lineHeight: 21 }}>{c.topic}</Text>
          <Text translate={false} numberOfLines={2} style={{ color: colors.foregroundMuted, lineHeight: 19 }}>{c.task.title || c.question}</Text>
          <Row><Muted colors={colors}>Responsible teammate</Muted><MemberName id={c.ownerRef} members={members} colors={colors} /></Row>
        </Pressable>} />
    </View>}
    {!!selected && <ScrollView key={selected} style={{ flex: 1, minWidth: 0, borderLeftWidth: compact ? 0 : 1, borderColor: colors.border }}
      keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: compact ? 12 : 18, gap: 14 }}>
      <Row><Button colors={colors} tone="secondary" label="All collaborations" onPress={() => select()} />
        <IconButton colors={colors} compact={compact} label="Refresh" icon="RefreshCw" onPress={refresh} /></Row>
      {record ? <RecordDetail record={record} colors={colors} members={members} actions={actions} messagesById={messagesById} /> :
        <Muted colors={colors}>{page.through === null && !page.failed ? "Loading…" : "Collaboration unavailable. Check the project and refresh."}</Muted>}
    </ScrollView>}
  </View>;
}

type Artifact = { kind: "conclusion"; record: Collaboration; at: string; text: string } | { kind: "reply"; message: TeamMessage; at: string; text: string };

export function TeamArtifacts({ history, colors, members, actions }: Room & { history: TeamHistory }) {
  const page = useSyncExternalStore(history.subscribe, history.snapshot);
  const { locale } = useTranslation(messages);
  const items = useMemo(() => {
    const results: Artifact[] = [], conclusions = new Set<string>();
    // The owner's last reply also appears as the conclusion, even outside the loaded message window.
    for (const record of page.collaborations) {
      if (!record.conclusion) continue;
      const answer = record.events.findLast(e => e.kind === "completed");
      if (answer?.messageRef) conclusions.add(answer.messageRef);
      results.push({ kind: "conclusion", record, at: answer?.at ?? record.updatedAt, text: record.conclusion });
    }
    for (const message of page.messages) {
      if (message.author.kind === "bot" && !conclusions.has(message.id)) results.push({ kind: "reply", message, at: message.at, text: message.text });
    }
    return results.sort((a, b) => b.at.localeCompare(a.at));
  }, [page.collaborations, page.messages]);
  return <FlatList data={items} style={{ flex: 1 }} keyboardShouldPersistTaps="handled"
    contentContainerStyle={{ alignSelf: "center", width: "100%", maxWidth: 720, padding: 12, gap: 12 }}
    keyExtractor={item => item.kind === "conclusion" ? item.record.id : item.message.id}
    ListHeaderComponent={<Muted colors={colors}>Share a conclusion or reply without creating a release. Team replies are not acceptance results.</Muted>}
    ListEmptyComponent={<Muted colors={colors}>{page.through === null ? page.failed ? "Room unavailable" : "Loading…" : "No conclusions or replies in the loaded history."}</Muted>}
    ListFooterComponent={page.older ? <View>
      {page.olderFailed && <Muted colors={colors}>Earlier messages could not be loaded.</Muted>}
      <Button colors={colors} tone="secondary" label={page.fetchingOlder ? "Loading…" : "Load earlier messages"} disabled={page.fetchingOlder} onPress={() => void history.previous()} />
    </View> : null}
    renderItem={({ item }) => {
      const task = item.kind === "conclusion" ? item.record.task : item.message.task;
      const source = item.kind === "conclusion" ? item.record.sourceRef : item.message.replyTo ?? item.message.id;
      return <Card colors={colors} style={{ minWidth: 0 }}>
        <Row>
          <Muted colors={colors}>{item.kind === "conclusion" ? "Conclusion" : "Team reply"}</Muted>
          {item.kind === "conclusion" ? <MemberName colors={colors} members={members} id={item.record.ownerRef} /> : <Actor colors={colors} members={members} actor={item.message.author} />}
          <Muted colors={colors}>{new Date(item.at).toLocaleString(locale)}</Muted>
        </Row>
        {item.kind === "conclusion" && <Text translate={false} style={{ color: colors.foreground, fontWeight: "600" }}>{item.record.topic}</Text>}
        <Markdown>{item.text}</Markdown>
        {task && <Text translate={!task.title} style={{ color: colors.foregroundMuted }}>{task.title || "PM task"}</Text>}
        <Row>
          <CopyMessage colors={colors} text={item.text} />
          <Button colors={colors} tone="secondary" label="Original message" onPress={() => actions.message(source)} />
          {item.kind === "conclusion" ? <Button colors={colors} tone="secondary" label="View collaboration" onPress={() => actions.record(item.record)} /> :
            <Button colors={colors} tone="secondary" label="Open thread" onPress={() => actions.thread(item.message)} />}
          {task && <Button colors={colors} tone="secondary" label="Linked PM task" onPress={() => actions.task(task.id)} />}
        </Row>
      </Card>;
    }} />;
}
