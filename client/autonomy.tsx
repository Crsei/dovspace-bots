import { useTranslation } from "@getpaseo/plugin/client";
import { FlatList, Icon, Markdown, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import type { AutonomousWork, WorkEvidence, WorkStep } from "../shared/autonomy";
import type { Bot } from "../shared/bot";
import { localizePhrase, messages } from "./i18n";
import { TaskChoices } from "./team-room-forms";
import { CopyMessage, MemberName } from "./team-timeline";
import { Button, Card, Chip, Field, IconButton, Muted, NavRow, Row, SearchInput, Section, Text, type Colors } from "./ui";
import { workIssueText } from "./autonomy-i18n";
import { currentSteps, kinds, Status, statuses } from "./topic-work";
import type { WorkAction, WorkSource, WorkState } from "./use-autonomy";
const evidenceLabels = { source: "Source", file: "File", document: "Document", command: "Command" };
const events = {
  started: "Work started", planned: "Plan recorded", offered: "Dispatching", running: "Working now", completed: "Completed", failed: "Failed", blocked: "Blocked",
  help: "Coordination", rework: "Sent back for changes", retry: "Step retried", adjusted: "Requirements updated", paused: "Paused",
  resumed: "Work resumed", cancelled: "Cancelled", unknown: "Outcome unknown",
};
const actions = { pause: "Pause work", resume: "Resume work", cancel: "Cancel work", adjust: "Send update", retry: "Retry step" };
const confirmations = {
  pause: "No new steps will start. Runs already in progress can finish. Previous changes will not be undone.",
  resume: "The lead can start new steps again, using the latest requirements.",
  cancel: "No new steps will start. Runs already in progress can finish. Cancelling cannot be undone and will not roll back changes.",
  retry: "Run this failed step again? Check the previous result for changes it may have made.",
};
const filters = { all: "All", active: "Open work", attention: "Input needed", ended: "Finished work" };
const ended = (work: AutonomousWork) => work.status === "completed" || work.status === "cancelled";
const time = (value: string, locale: string) => new Date(value).toLocaleString(locale, {
  year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
});

type Links = {
  onOpenAgent?(id: string): void; onDelivery(taskRef: string, deliveryId?: string): void;
  onTask(id: string): void; onMessage(id: string): void;
};
type Props = Pick<WorkSource, "scope" | "selected"> & Links & {
  state: WorkState; colors: Colors; members: Bot[]; compact: boolean; recipient: string; leadRef: string;
};
type Control = Exclude<WorkAction, { kind: "adjust" }>;

function WorkPicker({ works, selected, choose, members, recipient, colors, close }: Pick<Props, "selected" | "members" | "recipient" | "colors"> & {
  works: AutonomousWork[]; choose(id: string): void; close(): void;
}) {
  const { locale } = useTranslation(messages);
  const [filter, setFilter] = useState<keyof typeof filters>("all"), [search, setSearch] = useState("");
  const needle = search.trim().toLocaleLowerCase(locale);
  const matches = works.filter(w => {
    if (filter === "attention" && w.status !== "attention" || filter === "active" && ended(w) || filter === "ended" && !ended(w)) return false;
    return !needle || [w.goal, w.task?.title].some(text => text?.toLocaleLowerCase(locale).includes(needle));
  });
  return <Modal title={localizePhrase("Project work", locale)} open onOpenChange={open => { if (!open) close(); }}>
    <Modal.Content scrollable={false} contentContainerStyle={{ flex: 1, padding: 14, gap: 10 }}>
      <Text translate={false} style={{ color: colors.foregroundMuted }}>{recipient}</Text>
      <SearchInput colors={colors} value={search} onChangeText={setSearch} label="Find a goal or task" />
      <Row>{(Object.keys(filters) as (keyof typeof filters)[]).map(f => <Chip key={f} colors={colors} label={filters[f]} selected={f === filter} onPress={() => setFilter(f)} />)}</Row>
      <FlatList style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" data={matches} keyExtractor={w => w.id}
        ListEmptyComponent={<Muted colors={colors}>No matching work in this project.</Muted>}
        renderItem={({ item }) => <NavRow colors={colors} dynamic active={selected === item.id} compact label={item.goal}
          icon={item.status === "attention" ? "CircleHelp" : "ListChecks"} onPress={() => choose(item.id)} hintLines={3}
          hint={[localizePhrase(statuses[item.status], locale), members.find(m => m.id === item.ownerRef)?.name,
            time(item.updatedAt, locale), item.task?.title].filter(Boolean).join(" · ")} />} />
    </Modal.Content>
  </Modal>;
}

function NewGoal({ scope, recipient, members, leadRef, colors, state, onMessage, onTask }: Props) {
  const { locale } = useTranslation(messages);
  const [picking, pick] = useState(false), [discarding, confirmDiscard] = useState(false);
  const { draft, edit, disabled, submit } = state;
  const { source, task } = draft;
  const length = draft.text.trim().length;
  const existing = source && state.page?.works.find(w => w.sourceRef === source.id);
  if (!state.canAssign) return <Muted colors={colors}>You can view work in this project but cannot assign it.</Muted>;
  return <Section colors={colors} title={source ? "Work from discussion" : "New goal"}>
    <Row><Muted colors={colors}>Team lead</Muted><MemberName members={members} id={leadRef} colors={colors} /></Row>
    <Text translate={false} style={{ color: colors.foregroundMuted, fontSize: 13 }}>{recipient}</Text>
    {source && <Row><Button colors={colors} compact tone="secondary" label="Original message" onPress={() => onMessage(source.id)} />
      <Muted colors={colors} style={{ flexShrink: 1 }}>Editing the goal does not change the message or start work.</Muted></Row>}
    <Field colors={colors} label="What should the team deliver?" placeholder="For example, add a date range to the weekly report export and verify it."
      value={draft.text} multiline minHeight={100} onChangeText={text => edit({ text: text.slice(0, 8000) })} />
    {length > 4000 && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Shorten the goal to 4,000 characters before starting.</Text>}
    {task && <Row><View style={{ flex: 1, minWidth: 0 }}>
      <NavRow colors={colors} compact dynamic icon="Link" label={task.title || localizePhrase("PM task", locale)} hint={task.id} onPress={() => onTask(task.id)} />
    </View>{!source?.taskRef && <IconButton colors={colors} label="Remove task link" icon="X" onPress={() => edit({ task: null })} />}</Row>}
    <Row><Chip colors={colors} label="Limit automatic assignments" selected={!!draft.limits}
      onPress={() => edit({ limits: draft.limits ? undefined : { maxRuns: 6, maxMinutes: 15, maxCostUsd: 1, maxReworks: 1 } })} /></Row>
    {draft.limits && <Muted colors={colors}>Up to 6 runs and 1 repair. Stop new assignments after 15 minutes, $1 in reported costs or a missing cost. Active runs can finish.</Muted>}
    {existing && <Muted colors={colors}>This message already has work or a collaboration.</Muted>}
    <Row>
      {!source?.taskRef && <Button colors={colors} tone="secondary" label={task ? "Choose task" : "Link a PM task (optional)"} onPress={() => pick(true)} />}
      {!!(source || task || draft.text || draft.limits) && <Button colors={colors} tone="secondary" label="Discard draft" onPress={() => confirmDiscard(true)} />}
      {existing ? <Button colors={colors} label="View work" onPress={() => state.choose(existing.id)} />
        : <Button colors={colors} label="Start work" disabled={disabled || !length || length > 4000} onPress={() => void submit()} />}
    </Row>
    {discarding && <Modal open title={localizePhrase("Discard draft", locale)} onOpenChange={confirmDiscard}>
      <Modal.Content>
        <Muted colors={colors}>Discard this goal? The original message and PM task will not change.</Muted>
        <Row><Button colors={colors} tone="secondary" label="Cancel" onPress={() => confirmDiscard(false)} />
          <Button colors={colors} tone="danger" label="Discard draft" onPress={() => { confirmDiscard(false); state.discard(); }} /></Row>
      </Modal.Content>
    </Modal>}
    <Muted colors={colors} style={{ lineHeight: 19 }}>The lead plans and assigns work. The host continues when you leave. This does not change the PM assignee, close the task or publish anything.</Muted>
    {picking && <Modal title={localizePhrase("Link a task", locale)} open onOpenChange={pick}>
      <Modal.Content>
        <Text translate={false} style={{ color: colors.foregroundMuted }}>{recipient}</Text>
        <TaskChoices scope={scope} colors={colors} selected={draft.task?.id ?? null} onSelect={task => { edit({ task }); pick(false); }} />
      </Modal.Content>
    </Modal>}
  </Section>;
}

function Pending({ state, colors, onMessage }: Pick<Props, "state" | "colors" | "onMessage">) {
  const { draft, busy, stale, submit, disabled, edit } = state;
  const [review, setReview] = useState(false);
  const action = draft.change?.action;
  return <Card colors={colors}>
    <Text accessibilityLiveRegion="polite" style={{ color: busy ? colors.foreground : colors.statusWarning, fontWeight: "600" }}>
      {busy ? "Sending…" : "Request not confirmed"} · {action ? actions[action.kind] : "Start work"}
    </Text>
    {!action || action.kind === "adjust" ? <Text selectable translate={false} style={{ color: colors.foreground }}>{draft.text}</Text> : null}
    {draft.task && <Text translate={false} style={{ color: colors.foregroundMuted }}>{draft.task.title || draft.task.id}</Text>}
    {draft.source && <Row><Button colors={colors} compact tone="secondary" label="Original message" onPress={() => onMessage(draft.source!.id)} /></Row>}
    {!busy && <>
      <Muted colors={colors}>{stale ? "The work changed. Check the history before clearing this request." : "Refresh and check the recorded work. Retrying uses the same request and will not create a second one."}</Muted>
      <Row>
        {!stale && <Button colors={colors} disabled={disabled} label="Retry same request" onPress={() => void submit()} />}
        {review ? <>
          <Button colors={colors} tone="secondary" label="Cancel" onPress={() => setReview(false)} />
          <Button colors={colors} tone="danger" label="Clear pending request" onPress={() => edit({})} />
        </> : <Button colors={colors} tone="secondary" label="Review pending request" onPress={() => setReview(true)} />}
      </Row>
      {review && <Muted colors={colors}>Clearing only removes the local request. Your text stays as a draft. Submitting again creates a new request.</Muted>}
    </>}
  </Card>;
}

function Evidence({ rows, colors }: { rows: WorkEvidence[]; colors: Colors }) {
  return <>{rows.map((e, i) => <View key={i} style={{ gap: 4, borderLeftWidth: 2, borderColor: colors.border, paddingLeft: 10 }}>
    <Muted colors={colors}>{evidenceLabels[e.kind]}</Muted>
    <Text selectable translate={false} style={{ color: colors.foreground }}>{e.label}</Text>
    {e.revision && <Text selectable translate={false} style={{ color: colors.foregroundMuted }}>{e.revision}</Text>}
    {e.kind !== "file" && e.detail && <Text selectable translate={false} style={{ color: colors.foreground, lineHeight: 20 }}>{e.detail}</Text>}
  </View>)}</>;
}

function Step({ step, work, members, colors, onOpenAgent, onDelivery }: Pick<Props, "members" | "colors" | "onOpenAgent" | "onDelivery"> & {
  step: WorkStep; work: AutonomousWork;
}) {
  const { locale } = useTranslation(messages);
  const [expanded, expand] = useState(false);
  const { runId, deliveryId } = step;
  const ownerStep = step.kind === "plan" || step.kind === "report";
  const pending = step.status === "waiting" || step.status === "queued" || step.status === "offered" || step.status === "running";
  const requester = step.kind === "help" ? work.steps.find(s => s.dependsOn.includes(step.id)) : undefined;
  return <View style={{ borderTopWidth: 1, borderColor: colors.border }}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => expand(v => !v)}
      style={({ pressed }) => ({ flexDirection: "row", gap: 8, alignItems: "center", paddingVertical: 12, minHeight: 48, backgroundColor: pressed ? colors.surface1 : "transparent" })}>
      <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={16} color={colors.foregroundMuted} />
      <View style={{ flex: 1, minWidth: 0, gap: 5 }}>
        <Text translate={ownerStep} style={{ color: colors.foreground, fontWeight: "600", lineHeight: 20 }}>{step.title}</Text>
        <Row><Status value={step.status} colors={colors} />{!ownerStep && <Muted colors={colors}>{kinds[step.kind]}</Muted>}<MemberName id={step.botRef} members={members} colors={colors} />
          {!step.id.startsWith("_") && <Text translate={false} style={{ color: colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}>{step.id}</Text>}</Row>
      </View>
    </Pressable>
    {expanded && <View style={{ paddingLeft: 24, paddingBottom: 14, gap: 8 }}>
      {requester && <Row><Muted colors={colors}>Requested by</Muted><MemberName id={requester.botRef} members={members} colors={colors} /></Row>}
      {([["Why this member", requester ? null : step.reason], ["Instructions", step.instruction], ["Expected output", step.output],
        ["Depends on", step.dependsOn.map(id => work.steps.find(s => s.id === id)?.title ?? id).join(" · ")], ["Candidate version", step.candidate]] as const).map(([label, value]) =>
        value ? <View key={label} style={{ gap: 3 }}><Muted colors={colors}>{label}</Muted>
          <Text selectable translate={ownerStep && (label === "Why this member" || label === "Expected output")} style={{ color: colors.foreground, lineHeight: 20 }}>{value}</Text></View> : null)}
      {step.attempts > 0 && <Muted colors={colors}>Attempts: {step.attempts}</Muted>}
      {step.startedAt && <Muted colors={colors}>Started: {time(step.startedAt, locale)}</Muted>}
      {step.finishedAt && <Muted colors={colors}>Finished: {time(step.finishedAt, locale)}</Muted>}
      {step.evidence.length > 0 && <><Muted colors={colors}>{pending ? "Previous evidence" : "Recorded evidence"}</Muted><Evidence rows={step.evidence} colors={colors} /></>}
      {step.result && <><Muted colors={colors}>{pending ? "Previous feedback" : step.evidence.length > 0 ? "Assistant notes" : "Step result"}</Muted><Markdown>{workIssueText(step.result, locale)}</Markdown></>}
      <Row>
        {runId && step.startedAt && onOpenAgent && <Button colors={colors} tone="secondary" label="Inspect run" onPress={() => onOpenAgent(runId)} />}
        {deliveryId && work.task && <Button colors={colors} tone="secondary" label="View delivery" onPress={() => onDelivery(work.task!.id, deliveryId)} />}
      </Row>
    </View>}
  </View>;
}

function Activity({ work, colors, members, onOpenAgent }: Pick<Props, "colors" | "members" | "onOpenAgent"> & { work: AutonomousWork }) {
  const { locale } = useTranslation(messages);
  const [count, setCount] = useState(0);
  const offered = useMemo(() => new Set(work.events.filter(e => e.kind === "offered").map(e => e.runId)), [work.events]);
  return <View style={{ gap: 10 }}>
    <Button colors={colors} tone="secondary" label={count ? "Hide history" : "Show execution history"} onPress={() => setCount(count ? 0 : 12)} />
    {count > 0 && <>
      <Muted colors={colors}>Started: {time(work.createdAt, locale)}</Muted>
      {work.events.slice(-count).reverse().map((e, index) => <View key={work.events.length - index} style={{ gap: 6, paddingVertical: 8, borderTopWidth: 1, borderColor: colors.border }}>
        <Row><Text style={{ color: colors.foreground, fontWeight: "600" }}>{events[e.kind]}</Text>
          {e.botRef && <MemberName id={e.botRef} members={members} colors={colors} />}<Muted colors={colors}>{time(e.at, locale)}</Muted></Row>
        {e.title && e.title !== e.text && <Text translate={e.stepId === "_plan" || e.stepId === "_report"} style={{ color: colors.foregroundMuted }}>{e.title}</Text>}
        <Text translate={e.title === e.text && (e.stepId === "_plan" || e.stepId === "_report")} selectable style={{ color: colors.foreground, lineHeight: 20 }}>
          {e.kind === "failed" || e.kind === "blocked" || e.kind === "unknown" || e.kind === "retry" && e.text !== e.title
            ? workIssueText(e.text, locale) : e.text}
        </Text>
        {e.evidence && <Evidence rows={e.evidence} colors={colors} />}
        {e.runId && offered.has(e.runId) && onOpenAgent && <Row><Button colors={colors} tone="secondary" label="Inspect run" onPress={() => onOpenAgent(e.runId!)} /></Row>}
      </View>)}
      {work.events.length > count && <Button colors={colors} tone="secondary" label="Show more" onPress={() => setCount(n => n + 12)} />}
    </>}
  </View>;
}

function FinalReport({ report, steps, members, colors }: Pick<Props, "members" | "colors"> & { report: string; steps: WorkStep[] }) {
  const [expanded, setExpanded] = useState(false);
  const checks = steps.filter(s => s.kind === "verify" && s.status === "completed" && s.evidence.length > 0);
  return <Section colors={colors} title="Final report">
    {checks.length > 0 && <>
      <Muted colors={colors}>The lead wrote this summary. Use the independent records to check what was actually tested.</Muted>
      <Row><Button colors={colors} tone="secondary" label={expanded ? "Hide independent records" : "View independent records"} onPress={() => setExpanded(v => !v)} /></Row>
      {expanded && checks.map(step => <View key={step.id} style={{ gap: 6 }}>
        <Row><MemberName id={step.botRef} members={members} colors={colors} />
          <Text translate={false} style={{ color: colors.foreground, fontWeight: "500", flexShrink: 1 }}>{step.title}</Text></Row>
        <Evidence rows={step.evidence} colors={colors} />
      </View>)}
    </>}
    <Markdown>{report}</Markdown><CopyMessage text={report} colors={colors} />
  </Section>;
}

function WorkDetail({ work, state, members, colors, onTask, onMessage, onDelivery, onOpenAgent }: Links & Pick<Props, "members" | "colors"> & { work: AutonomousWork; state: WorkState }) {
  const { locale } = useTranslation(messages);
  const [confirm, setConfirm] = useState<{ action: Control; version: number; title: string }>();
  const { draft, edit, submit, disabled, stale, canChange } = state;
  const pending = !!draft.request, attention = work.status === "attention", paused = work.status === "paused";
  const { active, next, blocked, delivery, unknown, needsInput } = currentSteps(work);
  const canRetry = !pending && !disabled && !unknown && attention;
  const completed = work.steps.filter(s => s.status === "completed").length;
  const ask = (action: Control, title = work.goal) => setConfirm({ action, version: work.version, title });
  return <>
    <View style={{ gap: 8 }}>
      <Row><Status value={work.status} colors={colors} /><Muted colors={colors}>v{work.version}</Muted>
        <Muted colors={colors}>Team lead</Muted><MemberName members={members} id={work.ownerRef} colors={colors} />
        <Muted colors={colors}>{time(work.updatedAt, locale)}</Muted></Row>
      {work.limits && <Row>
        <Muted colors={colors}>Assignment limits</Muted>
        <Text translate={false} style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          {work.events.filter(e => e.kind === "offered").length}/{work.limits.maxRuns} · {work.limits.maxMinutes} min · {work.costUnknown ? "?" : "$" + (work.spentUsd ?? 0).toFixed(4)}/${work.limits.maxCostUsd}
        </Text>
      </Row>}
      <Text translate={false} selectable numberOfLines={3} accessibilityRole="header" style={{ color: colors.foreground, fontSize: 18, lineHeight: 26, fontWeight: "600" }}>{work.goal}</Text>
      {work.updates.length > 0 && <><Muted colors={colors}>Latest requirement</Muted>
        <Text translate={false} selectable style={{ color: colors.foreground, lineHeight: 20 }}>{work.updates.at(-1)}</Text></>}
      {work.task && <NavRow colors={colors} compact dynamic icon="Link" label={work.task.title || localizePhrase("PM task", locale)}
        hint={[work.task.id, work.taskRevision].filter(Boolean).join(" · ")} hintLines={3} onPress={() => onTask(work.task!.id)} />}
    </View>
    {needsInput && <Card colors={colors}>
      <Text accessibilityRole="alert" style={{ color: colors.statusWarning, fontWeight: "500" }}>{unknown ? "Outcome unknown" : "Input needed"}</Text>
      {work.question && <Text translate={false} selectable style={{ color: colors.foreground, lineHeight: 21 }}>{workIssueText(work.question, locale)}</Text>}
      {unknown ? <Muted colors={colors}>Check the original run and receipt. Do not repeat a step with an unknown outcome.</Muted>
        : !work.question && canChange && <Muted colors={colors}>Review the latest result, then reply to the lead or retry a failed step.</Muted>}
      {blocked.map(step => <View key={step.id} style={{ gap: 6 }}>
        <Row><Status value={step.status} colors={colors} /><Muted colors={colors}>{kinds[step.kind]}</Muted>
          <MemberName id={step.botRef} members={members} colors={colors} />
          <Text translate={step.kind === "plan" || step.kind === "report"} style={{ color: colors.foreground, flexShrink: 1 }}>{step.title}</Text></Row>
        {step.result && step.result !== work.question && <Text translate={false} numberOfLines={4} style={{ color: colors.foregroundMuted, lineHeight: 18 }}>{workIssueText(step.result, locale)}</Text>}
        <Row>{step.startedAt && step.runId && onOpenAgent && <Button colors={colors} label="Inspect run" tone="secondary" onPress={() => onOpenAgent(step.runId!)} />}
          {canRetry && step.status === "failed" && <Button colors={colors} label="Retry step" tone="secondary" onPress={() => ask({ kind: "retry", stepId: step.id },
            step.kind === "plan" || step.kind === "report" ? localizePhrase(step.title, locale) : step.title)} />}</Row>
      </View>)}
    </Card>}
    {pending && <Pending state={state} colors={colors} onMessage={onMessage} />}
    {!ended(work) && !canChange && <Muted colors={colors}>{state.canAssign ? "Only the original requester can change this work." : "You can view work in this project but cannot assign it."}</Muted>}
    {!pending && state.busy && <Muted colors={colors}>Sending…</Muted>}
    {!ended(work) && !pending && !state.busy && canChange && <View style={{ gap: 8 }}>
      {!unknown && <>
        <Field colors={colors} label={needsInput ? "Reply to the lead" : "Adjust requirements"} placeholder="Clarify a constraint or describe what should change."
          value={draft.text} multiline minHeight={72} onChangeText={text => edit({ text: text.slice(0, 4000) })} />
        <Muted colors={colors}>This updates the work requirements. It does not grant permission, approve a PM decision or sign off a delivery.</Muted>
        {paused && <Muted colors={colors}>Sending an update will not resume paused work.</Muted>}
        {stale && <Row>
          <Text accessibilityRole="alert" style={{ color: colors.statusWarning, flexShrink: 1 }}>This work changed. Review it before confirming.</Text>
          <Button colors={colors} tone="secondary" label="Use current version" disabled={disabled} onPress={state.review} />
        </Row>}
      </>}
      <Row>
        {!unknown && <Button colors={colors} label="Send update" disabled={disabled || stale || !draft.text.trim()}
          onPress={() => void submit({ kind: "adjust", text: draft.text.trim() })} />}
        {!attention && <Button colors={colors} label={paused ? actions.resume : actions.pause} tone="secondary" disabled={disabled || unknown}
          onPress={() => ask({ kind: paused ? "resume" : "pause" })} />}
        <Button colors={colors} label={actions.cancel} tone="secondary" disabled={disabled} onPress={() => ask({ kind: "cancel" })} />
      </Row>
    </View>}
    {(ended(work) || unknown || !canChange) && !!draft.text && !pending && <View style={{ gap: 6 }}><Muted colors={colors}>Unsent update</Muted>
      <Text selectable translate={false} style={{ color: colors.foreground }}>{draft.text}</Text><CopyMessage text={draft.text} colors={colors} /></View>}
    {confirm && <Modal title={localizePhrase(actions[confirm.action.kind], locale)} open onOpenChange={open => { if (!open) setConfirm(undefined); }}>
      <Modal.Content>
        <Text translate={false} style={{ color: colors.foreground }}>{confirm.title}</Text>
        <Text style={{ color: colors.foregroundMuted, lineHeight: 20 }}>{confirmations[confirm.action.kind]}</Text>
        {work.version !== confirm.version && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>This work changed. Review it before confirming.</Text>}
        <Row><Button colors={colors} tone="secondary" label="Back" onPress={() => setConfirm(undefined)} />
          <Button colors={colors} tone={confirm.action.kind === "cancel" ? "danger" : "primary"} label={actions[confirm.action.kind]}
            disabled={disabled || confirm.version !== work.version} onPress={() => { setConfirm(undefined); void submit(confirm.action); }} /></Row>
      </Modal.Content>
    </Modal>}
    <Row>
      {work.task && <Button colors={colors} tone="secondary" label={delivery ? "View delivery" : "Deliveries for linked task"} onPress={() => onDelivery(work.task!.id, delivery)} />}
      <Button colors={colors} tone="secondary" label="Original message" onPress={() => onMessage(work.sourceRef)} />
    </Row>
    {work.report && <FinalReport key={work.id} report={work.report} steps={work.steps} members={members} colors={colors} />}
    {work.status === "completed" && <Muted colors={colors}>Completion does not mean human sign-off, merge, release or PM closure.</Muted>}
    {(paused || work.status === "cancelled") && <Muted colors={colors}>No new steps will start. Runs already in progress can finish. Previous changes will not be undone.</Muted>}
    {work.steps.length > 0 && <>
      <Muted colors={colors}>Steps completed: {completed} / {work.steps.length}</Muted>
      <View accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: work.steps.length, now: completed }}
        style={{ height: 4, borderRadius: 2, backgroundColor: colors.surface2, overflow: "hidden" }}>
        <View style={{ width: `${completed / work.steps.length * 100}%`, height: 4, backgroundColor: colors.accent }} />
      </View>
    </>}
    {!work.report && work.summary && <Markdown>{work.summary}</Markdown>}
    {active.map(s => <Row key={s.id}><Status colors={colors} value={s.status} /><MemberName id={s.botRef} members={members} colors={colors} />
      <Text translate={s.kind === "plan" || s.kind === "report"} style={{ color: colors.foreground, flexShrink: 1 }}>{s.title}</Text></Row>)}
    {!ended(work) && !paused && !attention && (work.replan ? <Muted colors={colors}>The lead is revising the plan.</Muted> : next ?
      <Row><Muted colors={colors}>Next action</Muted><Status colors={colors} value={next.status} /><MemberName members={members} id={next.botRef} colors={colors} />
        <Text translate={next.kind === "plan" || next.kind === "report"} style={{ color: colors.foreground, flexShrink: 1 }}>{next.title}</Text></Row> : null)}
    <Section colors={colors} title="Work plan">
      {!work.steps.length && <Muted colors={colors}>No steps recorded yet.</Muted>}
      {work.steps.map(step => <Step key={step.id} step={step} work={work} members={members} colors={colors} onOpenAgent={onOpenAgent} onDelivery={onDelivery} />)}
    </Section>
    <Activity work={work} members={members} colors={colors} onOpenAgent={onOpenAgent} />
  </>;
}

export function AutonomyPanel(props: Props) {
  const { state, selected, compact, colors, members, recipient } = props;
  const { work, page, choose, busy, error, reading, failed, refresh } = state;
  const [picker, setPicker] = useState(false);
  return <ScrollView key={selected ?? ""} style={{ flex: 1, minWidth: 0 }} keyboardShouldPersistTaps="handled"
    contentContainerStyle={{ gap: compact ? 12 : 18, padding: compact ? 12 : 22, paddingBottom: 32, width: "100%", maxWidth: 820, alignSelf: "center" }}>
    <Row style={{ gap: 6 }}>
      {!!page?.works.length && <Button colors={colors} tone="secondary" label="Project work" disabled={busy} onPress={() => setPicker(true)} />}
      {!!selected && state.canAssign && <Button colors={colors} tone="secondary" label="New goal" disabled={busy} onPress={() => choose(null)} />}
      <View style={{ flex: 1 }} />
      <IconButton colors={colors} compact={compact} icon="RefreshCw" label="Refresh" disabled={reading} onPress={refresh} />
    </Row>
    {failed && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Could not refresh work. Check project access and reconnect, then refresh.</Text>}
    {error && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>{error}</Text>}
    {!page && !failed && <Muted colors={colors}>Loading…</Muted>}
    {page && selected === null && (state.draft.request ? <Pending {...props} /> : <NewGoal {...props} />)}
    {page && !!selected && !work && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Work unavailable. Check this project and refresh.</Text>}
    {work && <WorkDetail {...props} work={work} />}
    {picker && page && <WorkPicker works={page.works} colors={colors} selected={selected} recipient={recipient} members={members}
      choose={id => { setPicker(false); choose(id); }} close={() => setPicker(false)} />}
  </ScrollView>;
}
