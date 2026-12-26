import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { Pressable, View } from "react-native";
import type { Bot } from "../shared/bot";
import { TeamMessageSchema, teamClaimRpc, type Collaboration, type TeamMessage } from "../shared/team-chat";
import type { WorkScope } from "../shared/work-scope";
import { useWorkTasks } from "./work-scope";
import { localizePhrase, messages } from "./i18n";
import { requestKey } from "./team-draft";
import { MemberName } from "./team-timeline";
import { Button, Field, Muted, Row, Text, type Colors } from "./ui";

export type TaskChoice = NonNullable<TeamMessage["task"]>;

/** Names and task titles are product data, not phrases to translate. */
export function Choice({ label, selected, onPress, colors }: { label: string; selected: boolean; onPress(): void; colors: Colors }) {
  return <Pressable accessibilityRole="button" accessibilityState={{ selected }} accessibilityLabel={label} onPress={onPress}
    style={({ pressed }) => ({ maxWidth: "100%", minHeight: 44, justifyContent: "center", backgroundColor: selected ? colors.accent : colors.surface2,
      opacity: pressed ? 0.8 : 1, paddingVertical: 6, paddingHorizontal: 10, borderRadius: 8 })}>
    <Text translate={false} style={{ color: selected ? colors.accentForeground : colors.foreground }}>{label}</Text>
  </Pressable>;
}

export function TaskChoices({ scope, selected, onSelect, colors }: { scope: WorkScope; selected: string | null; onSelect(task: TaskChoice): void; colors: Colors }) {
  const { tasks, loading, error, refresh } = useWorkTasks(scope);
  const [query, setQuery] = useState("");
  const { locale } = useTranslation(messages);
  const needle = query.trim().toLocaleLowerCase(locale);
  const filtered = needle ? tasks.filter(t => t.title.toLocaleLowerCase(locale).includes(needle)) : tasks;
  return <View style={{ gap: 6 }}>
    <Field colors={colors} label="Find a project task" value={query} onChangeText={setQuery} />
    {loading ? <Muted colors={colors}>Loading…</Muted> : error ? <><Muted colors={colors}>Project tasks are unavailable. Check your project access.</Muted>
      <Button colors={colors} tone="secondary" label="Refresh" onPress={refresh} /></> : !filtered.length ? <Muted colors={colors}>No matching project tasks.</Muted> : null}
    {!loading && !error && <Row>{filtered.slice(0, 25).map(t => <Choice colors={colors} key={t.id}
      label={t.title || localizePhrase("PM task", locale)} selected={t.id === selected} onPress={() => onSelect(t)} />)}</Row>}
    {filtered.length > 25 && <Muted colors={colors}>Refine the search to find another task.</Muted>}
  </View>;
}

const AssignmentDraft = z.object({
  topic: z.string().max(500), question: z.string().max(2000), owner: z.string(), others: z.array(z.string()).max(12),
  task: TeamMessageSchema.shape.task, request: z.string().nullable(),
});
type Assignment = z.infer<typeof AssignmentDraft>;

export function ClaimForm({ source, scope, participant, members, leadRef, colors, records, stored, persist, onSaved, onCheck }: {
  participant?: string;
  source: TeamMessage; scope: WorkScope; members: Bot[]; leadRef: string; colors: Colors; records: Collaboration[];
  stored: string; persist(value: string): void; onSaved(c: Collaboration): void; onCheck(): void;
}) {
  const claim = useRpc(teamClaimRpc);
  const draft = useMemo<Assignment>(() => {
    if (stored) {
      try {
        const parsed = AssignmentDraft.safeParse(JSON.parse(stored));
        if (parsed.success) return parsed.data;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    return { topic: "", question: "", owner: leadRef, others: [], task: source.task, request: null };
  }, [stored, leadRef, source.task]);
  const { topic, question, owner, others, task, request } = draft;
  const [picking, pick] = useState(!task), [busy, setBusy] = useState(false);
  const lock = useRef(false), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const missing = others.filter(id => !members.some(b => b.id === id));
  const valid = !!task && !!topic.trim() && !!question.trim() && members.some(m => m.id === owner) && !missing.length;
  const occupied = records.findLast(c => c.task.id === task?.id);
  const assigned = occupied?.status === "assigned" || occupied?.status === "working";
  function update(patch: Partial<Assignment>) {
    if (lock.current) return;
    persist(JSON.stringify({ ...draft, ...patch, request: null }));
  }
  async function submit() {
    if (lock.current || !valid || !task) return;
    lock.current = true;
    setBusy(true);
    const clientRequestId = request ?? requestKey();
    if (!request) persist(JSON.stringify({ ...draft, request: clientRequestId }));
    try {
      const { collaboration } = await claim({ sourceRef: source.id, taskRef: task.id, topic: topic.trim(), question: question.trim(),
        ownerRef: owner, memberRefs: others.filter(id => id !== owner).sort(), scope, participant, clientRequestId });
      if (mounted.current) { persist(""); onSaved(collaboration); }
    } catch {
      // Keep the exact request across room switches; reconnecting only refreshes receipts.
      if (mounted.current) onCheck();
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return <View style={{ gap: 10 }}>
    <Muted colors={colors}>Assign team work without changing the official PM assignee.</Muted>
    <Text translate={false} numberOfLines={3} style={{ color: colors.foregroundMuted }}>{source.text}</Text>
    <Field colors={colors} label="Collaboration topic" value={topic} onChangeText={v => update({ topic: v.slice(0, 500) })} />
    <Field colors={colors} label="Question to resolve" multiline minHeight={80} value={question} onChangeText={v => update({ question: v.slice(0, 2000) })} />
    {task && <Text translate={!task.title} style={{ color: colors.foreground }}>{task.title || "PM task"}</Text>}
    {source.task ? null : picking ? <TaskChoices colors={colors} scope={scope} selected={task?.id ?? null} onSelect={t => { if (task?.id !== t.id) update({ task: t }); pick(false); }} /> :
      <Button colors={colors} label="Choose task" tone="secondary" onPress={() => pick(true)} />}
    <Text style={{ color: colors.foreground }}>Responsible teammate</Text>
    <Row>{members.map(b => <Choice key={b.id} colors={colors} label={b.name} selected={b.id === owner}
      onPress={() => { if (b.id !== owner) update({ owner: b.id, others: others.filter(id => id !== b.id) }); }} />)}</Row>
    {!members.some(m => m.id === owner) && <Muted colors={colors}>The previous owner is unavailable. Choose a new owner.</Muted>}
    <Text style={{ color: colors.foreground }}>Other participants</Text>
    <Row>{members.filter(b => b.id !== owner).map(b => <Choice key={b.id} colors={colors} label={b.name} selected={others.includes(b.id)}
      onPress={() => {
        if (others.includes(b.id)) update({ others: others.filter(id => id !== b.id) });
        else if (others.length < 12) update({ others: [...others, b.id] });
      }} />)}</Row>
    {members.length === 1 && <Muted colors={colors}>Review project access in Members to add more participants.</Muted>}
    {!!missing.length && <Button colors={colors} label="Remove unavailable recipients" tone="secondary"
      onPress={() => update({ others: others.filter(id => !missing.includes(id)) })} />}
    {others.length === 12 && <Muted colors={colors}>Up to twelve teammates can be selected.</Muted>}
    {occupied && <><Muted colors={colors}>Recorded handler for this task:</Muted><MemberName id={occupied.ownerRef} members={members} colors={colors} />
      <Button colors={colors} label="View collaboration" tone="secondary" onPress={() => onSaved(occupied)} /></>}
    {!!request && !busy && <>
      <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Could not confirm the assignment. Check the recorded handler and retry the same request.</Text>
      <Button colors={colors} tone="secondary" label="Check recorded work" onPress={onCheck} />
    </>}
    {assigned && !request && <Muted colors={colors}>This task already has an active collaboration. Review it or choose another task.</Muted>}
    <Button colors={colors} label={busy ? "Assigning…" : request ? "Retry assignment" : "Assign collaboration"}
      disabled={!valid || busy || (assigned && !request)} onPress={() => void submit()} />
  </View>;
}
