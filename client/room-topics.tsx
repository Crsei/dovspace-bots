import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { FlatList, Icon } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import type { AutonomousWork } from "../shared/autonomy";
import type { Bot } from "../shared/bot";
import { teamTopicRpc, type Collaboration, type RoomTopic, type TeamMessage } from "../shared/team-chat";
import type { WorkScope } from "../shared/work-scope";
import { workIssueText } from "./autonomy-i18n";
import { localizePhrase, messages } from "./i18n";
import { requestKey } from "./team-draft";
import type { RoomActions } from "./team-timeline";
import { Button, Field, Muted, SearchInput, Text, type Colors } from "./ui";

export function TopicForm({ scope, participant, source, colors, saved }: {
  scope: WorkScope; participant?: string; source: TeamMessage; colors: Colors; saved(topic: RoomTopic): void;
}) {
  const save = useRpc(teamTopicRpc);
  const [title, setTitle] = useState(() => source.text.trim().replace(/\s+/g, " ").slice(0, 80));
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const pending = useRef<{ title: string; id: string } | null>(null);
  const locked = useRef(false);
  async function submit() {
    if (locked.current || !title.trim()) return;
    locked.current = true;
    setBusy(true); setFailed(false);
    if (pending.current?.title !== title.trim()) pending.current = { id: requestKey(), title: title.trim() };
    try {
      saved(await save({ scope, participant, title: pending.current.title, sourceRef: source.id, clientRequestId: pending.current.id }));
    } catch { setFailed(true); }
    finally { locked.current = false; setBusy(false); }
  }
  return <View style={{ gap: 12 }}>
    <Muted colors={colors}>Keep this thread in Work topics. No assistant will start and no PM task will be created.</Muted>
    <Text translate={false} numberOfLines={3} style={{ color: colors.foreground }}>{source.text}</Text>
    <Field colors={colors} label="Topic name" value={title} onChangeText={value => { if (!locked.current) setTitle(value.slice(0, 120)); }} />
    {failed && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Could not save this topic. Check access and retry.</Text>}
    <Button colors={colors} disabled={busy || !title.trim()} label={busy ? "Saving…" : "Save topic"} onPress={() => void submit()} />
  </View>;
}

interface Entry {
  id: string; title: string; kind: string; next?: string; owner?: string; task?: string; select(): void;
}
export function RoomTopics({ topics, works, records, actions, members, colors, failed, refresh }: {
  topics: RoomTopic[]; works: AutonomousWork[]; records: Collaboration[]; actions: RoomActions;
  members: Bot[]; colors: Colors; failed: boolean; refresh(): void;
}) {
  const { locale } = useTranslation(messages);
  const [search, setSearch] = useState("");
  const entries = useMemo(() => {
    const rows: Entry[] = [];
    const attached = new Set<string>();
    const names = new Map(members.map(m => [m.id, m.name]));
    const titles = new Map(topics.map(t => [t.root, t.title]));
    for (const work of works) {
      const root = work.threadRef ?? work.sourceRef;
      attached.add(root);
      rows.push({ id: `work:${work.id}`, title: titles.get(root) ?? work.goal, kind: "Autonomous work",
        next: work.question ? workIssueText(work.question, locale) : work.steps.find(step => step.status === "running")?.title ?? work.summary,
        owner: names.get(work.ownerRef), task: work.task?.title, select: () => actions.threadId(root) });
    }
    for (const record of records) {
      const root = record.threadRef ?? record.sourceRef;
      attached.add(root);
      rows.push({ id: `claim:${record.id}`, title: titles.get(root) ?? record.topic, kind: "Working together",
        next: record.conclusion ?? record.question, owner: names.get(record.ownerRef), task: record.task.title,
        select: () => actions.threadId(root) });
    }
    for (const topic of topics) if (!attached.has(topic.root)) {
      rows.push({ id: topic.root, title: topic.title, kind: "Discussion", select: () => actions.threadId(topic.root) });
    }
    const needle = search.trim().toLocaleLowerCase(locale);
    return needle ? rows.filter(r => [r.title, r.task, r.owner, r.next].some(text => text?.toLocaleLowerCase(locale).includes(needle))) : rows;
  }, [works, records, topics, search, locale, members, actions]);
  return <View style={{ flex: 1, minHeight: 0, paddingHorizontal: 12, gap: 10 }}>
    <SearchInput label="Find a topic, task or teammate" value={search} colors={colors} onChangeText={setSearch} />
    {failed && <Button label="Refresh" colors={colors} tone="secondary" onPress={refresh} />}
    <FlatList data={entries} keyExtractor={row => row.id} keyboardShouldPersistTaps="handled" style={{ flex: 1 }}
      ListEmptyComponent={<Muted colors={colors}>{search ? "No matching topics." : "Open a message menu and choose Save as topic, or start work from a discussion."}</Muted>}
      renderItem={({ item }) => <Pressable accessibilityRole="button" onPress={item.select}
        style={({ pressed }) => ({ paddingVertical: 12, gap: 6, borderBottomWidth: 1, borderColor: colors.border, backgroundColor: pressed ? colors.surface2 : colors.surface0 })}>
        <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
          <Icon name="MessagesSquare" size={15} color={colors.accent} />
          <Text translate={false} numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12, flex: 1 }}>{[localizePhrase(item.kind, locale), item.owner, item.task].filter(Boolean).join(" · ")}</Text>
        </View>
        <Text translate={false} numberOfLines={2} style={{ color: colors.foreground, fontWeight: "600" }}>{item.title}</Text>
        {!!item.next && <Text translate={false} numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: 13 }}>{item.next}</Text>}
      </Pressable>} />
  </View>;
}
