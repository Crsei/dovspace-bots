import { useMemo, useRef, useState } from "react";
import type { Bot, Routine, RoutineSchedule } from "../shared/bot";
import { isReport } from "../shared/code-profile";
import { CRON_PRESETS, localTimeZone, scheduleAnchor } from "../shared/routines";
import type { BotChatHistory } from "./conversations";
import { chooseRoutineProject, routineDraft, routineFromDraft, RoutineTimingError, scheduleFromDraft, WEEKDAYS, type RoutineDraft } from "./routine-draft";
import { ScheduleSummary } from "./routine-display";
import { RoutinePicker, useRoutineItems, type RoutineProjects } from "./routine-picker";
import { Button, Card, Chip, Field, Muted, Row, Section, Text, type Colors } from "./ui";

const advancedTypes = ["cron", "webhook", "pm-event"] as const;
const cadenceLabels = { daily: "Selected days", interval: "Repeat every…", once: "Once", cron: "Cron", webhook: "Webhook", "pm-event": "Project change" };
const outputLabels = { none: "Chat only", comment: "Comment on a task", document: "Save a document", task: "Update task fields" };
const taskPriorities = { low: "Low", medium: "Medium", high: "High", urgent: "Urgent" };

function Timing({ draft, patch, hostTimeZone, colors, report }: {
  report?: boolean;
  draft: RoutineDraft; patch(change: Partial<RoutineDraft>): void; hostTimeZone?: string; colors: Colors;
}) {
  const { type } = draft;
  const [advanced, setAdvanced] = useState(() => advancedTypes.some((value) => value === type));
  const [customZone, setCustomZone] = useState(Boolean(draft.timeZone));
  const deviceZone = useMemo(localTimeZone, []);
  if (report === false) return <Muted colors={colors}>Webhook</Muted>;
  const cadence = (value: RoutineSchedule["kind"]) => (
    <Chip key={value} label={cadenceLabels[value]} selected={type === value} colors={colors} onPress={() => patch({ type: value })} />
  );
  return <>
    <Row>{cadence("daily")}{cadence("interval")}{cadence("once")}</Row>
    <Row><Button colors={colors} label={advanced ? "Hide advanced triggers" : "Advanced triggers"} tone="secondary" onPress={() => setAdvanced(!advanced)} /></Row>
    {advanced ? <Row>{advancedTypes.filter(type => !report || type === "cron").map(cadence)}</Row> : null}
    {type === "daily" ? <>
      <Row>
        <Chip label="Every day" colors={colors} selected={draft.weekdays.length === 7} onPress={() => patch({ weekdays: [0, 1, 2, 3, 4, 5, 6] })} />
        <Chip label="Weekdays" colors={colors} selected={draft.weekdays.length === 5 && !draft.weekdays.includes(0) && !draft.weekdays.includes(6)} onPress={() => patch({ weekdays: [1, 2, 3, 4, 5] })} />
      </Row>
      <Row>{WEEKDAYS.map((day, index) => <Chip key={day} label={day} colors={colors} selected={draft.weekdays.includes(index)} onPress={() => patch({
        weekdays: draft.weekdays.includes(index) ? draft.weekdays.filter((value) => value !== index) : [...draft.weekdays, index],
      })} />)}</Row>
      <Field label="Time (HH:MM)" colors={colors} value={draft.time} onChangeText={(time) => patch({ time })} autoCapitalize="none" />
    </> : null}
    {type === "interval" ? <Field label="Minutes between runs (5–1440)" colors={colors} value={draft.minutes} onChangeText={(minutes) => patch({ minutes })} autoCapitalize="none" /> : null}
    {type === "once" ? <Field label="Date and time (YYYY-MM-DD HH:MM)" colors={colors} value={draft.at} onChangeText={(at) => patch({ at })} autoCapitalize="none" /> : null}
    {type === "cron" && advanced ? <>
      <Row>{CRON_PRESETS.map(({ id, label, expression }) => <Chip key={id} label={label} selected={draft.expression.trim() === expression} colors={colors} onPress={() => patch({ expression })} />)}</Row>
      <Field label="Cron (minute, hour, day, month, weekday)" colors={colors} value={draft.expression} onChangeText={(expression) => patch({ expression })} autoCapitalize="none" />
    </> : null}
    {type === "daily" || type === "cron" || type === "once" ? <>
      <Muted colors={colors}>Time zone</Muted>
      <Row>
        <Chip label="Host time" colors={colors} selected={!draft.timeZone && !customZone} onPress={() => { setCustomZone(false); patch({ timeZone: "" }); }} />
        <Chip label="My time" colors={colors} selected={draft.timeZone === deviceZone && !customZone} onPress={() => { setCustomZone(false); patch({ timeZone: deviceZone }); }} />
        <Chip label="Other time zone" colors={colors} selected={customZone} onPress={() => setCustomZone(true)} />
      </Row>
      {customZone ? <Field label="IANA time zone (blank uses the host zone)" colors={colors} value={draft.timeZone} onChangeText={(timeZone) => patch({ timeZone })} placeholder="Europe/Prague" autoCapitalize="none" /> : null}
      {!draft.timeZone && hostTimeZone ? <Muted colors={colors}>Host time zone: {hostTimeZone}</Muted> : null}
    </> : null}
    {type === "webhook" ? <Muted colors={colors}>Save first, then copy the private webhook URL from this automation.</Muted> : null}
    {type === "pm-event" && advanced ? <>
      <Muted colors={colors}>Leave filters blank to include all changes in the selected project.</Muted>
      <Field label="Event types (comma separated)" colors={colors} value={draft.eventTypes} onChangeText={(eventTypes) => patch({ eventTypes })} placeholder="task.created, task.changed" autoCapitalize="none" />
      <Field label="Object types (comma separated)" colors={colors} value={draft.aggregateKinds} onChangeText={(aggregateKinds) => patch({ aggregateKinds })} placeholder="task, document" autoCapitalize="none" />
      <Field label="Group changes within (milliseconds)" colors={colors} value={draft.debounceMs} onChangeText={(debounceMs) => patch({ debounceMs })} autoCapitalize="none" />
    </> : null}
  </>;
}

function timingError(type: RoutineSchedule["kind"], error: unknown) {
  if (type === "cron") return "Check the five cron fields and time zone.";
  if (type === "once") return "Choose a real future date and time in the selected zone.";
  if (type === "interval") return "Enter a whole number from 5 to 1440.";
  return error instanceof Error ? error.message : "Upcoming runs are unavailable.";
}

function Preview({ draft, initial, routine, lastRunAt, hostTimeZone, colors }: {
  draft: RoutineDraft; initial: RoutineDraft; routine: Routine | null; lastRunAt?: string | null; hostTimeZone?: string; colors: Colors;
}) {
  const now = new Date();
  let schedule: RoutineSchedule;
  try {
    schedule = scheduleFromDraft(draft, initial, routine, now, hostTimeZone);
  } catch (error) {
    return <Text style={{ color: colors.statusDanger }}>{timingError(draft.type, error)}</Text>;
  }
  const since = routine && routine.schedule === schedule ? scheduleAnchor(routine, lastRunAt) : now;
  return <ScheduleSummary schedule={schedule} colors={colors} hostTimeZone={hostTimeZone} preview={{ since, now }} />;
}

export function RoutineEditor({ bot, projects, routine, lastRunAt, hostTimeZone, history, colors, busy, onSave, onCancel }: {
  bot: Bot;
  projects: RoutineProjects;
  routine: Routine | null;
  lastRunAt?: string | null;
  hostTimeZone?: string;
  history: BotChatHistory;
  colors: Colors;
  busy: boolean;
  onSave(routine: Routine): Promise<void>;
  onCancel?(): void;
}) {
  const [initial] = useState(() => {
    const item = routineDraft(routine, hostTimeZone, bot.pm);
    if (!routine && bot.personalCode && !isReport(bot.personalCode.role)) item.type = "webhook";
    return item;
  });
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [chooseChat, setChooseChat] = useState(Boolean(initial.resultsChatId));
  const [existingDoc, setExistingDoc] = useState(Boolean(initial.documentId));
  const saving = useRef(false);
  const patch = (change: Partial<RoutineDraft>) => { setError(null); setDraft((previous) => ({ ...previous, ...change })); };
  const { target, outputKind } = draft;
  const project = target && target.workspaceId === bot.pm.workspaceId ? projects.items.find((entry) => entry.id === target.projectId) : undefined;
  const taskOutput = outputKind === "comment" || outputKind === "task";
  const entity = taskOutput ? "work_item" : outputKind === "document" && existingDoc ? "document" : null;
  const selectedItem = taskOutput ? draft.taskId : draft.documentId;
  const choices = useRoutineItems(bot, project?.id, entity);
  const chats = history.chats.filter((chat) => !chat.archived);
  const save = async () => {
    if (saving.current || busy) return;
    saving.current = true;
    setError(null);
    try {
      if (target && !project) throw new Error("Saved selection unavailable. Choose another or refresh.");
      const retainedLegacyItem = target === undefined && outputKind === initial.outputKind && selectedItem === (taskOutput ? initial.taskId : initial.documentId);
      if (entity && !retainedLegacyItem && !choices.items.some((item) => item.id === selectedItem)) throw new Error(taskOutput ? "Choose a task first." : "Choose a document first.");
      if (draft.resultsChatId && (history.loading || history.error || !chats.some((chat) => chat.id === draft.resultsChatId))) throw new Error("Choose a result chat from this bot.");
      const result = routineFromDraft(draft, initial, routine, new Date(), hostTimeZone);
      if (bot.personalCode && !routine) result.enabled = false;
      await onSave(result);
    } catch (cause) {
      setError(cause instanceof RoutineTimingError ? timingError(cause.type, cause) : cause instanceof Error ? cause.message : String(cause));
    } finally {
      saving.current = false;
    }
  };
  const selectProject = (projectId: string | null) => {
    const next = chooseRoutineProject(draft, projectId && bot.pm.workspaceId ? { workspaceId: bot.pm.workspaceId, projectId } : null);
    if (next === draft) return;
    setDraft(next);
    setExistingDoc(false);
    setChooseChat(false);
    setError(null);
  };
  return (
    <Card colors={colors} style={{ gap: 16 }}>
      <Section title={routine ? "Edit automation" : "New automation"} colors={colors}>
        <Muted colors={colors}>Assistant</Muted>
        <Text translate={false} style={{ color: colors.foreground, fontWeight: "600" }}>{bot.name}</Text>
      </Section>
      <Section title="When should it run?" colors={colors}>
        <Timing report={bot.personalCode ? isReport(bot.personalCode.role) : undefined} draft={draft} patch={patch} hostTimeZone={hostTimeZone} colors={colors} />
        <Preview {...{ draft, initial, routine, lastRunAt, hostTimeZone, colors }} />
      </Section>
      <Section title="What should the assistant do?" colors={colors}>
        <Field label="Automation name" colors={colors} value={draft.name} onChangeText={(name) => patch({ name })} placeholder="Weekday progress report" />
        <Field label="Instructions" colors={colors} value={draft.prompt} onChangeText={(prompt) => patch({ prompt })} placeholder="Summarize changes, blockers and next steps." multiline minHeight={100} />
      </Section>
      {bot.personalCode ? <Muted colors={colors}>Run in a private chat</Muted> : <>
      <Section title="Which project?" colors={colors}>
        {projects.workspace ? <Text translate={false} style={{ color: colors.foregroundMuted }}>{projects.workspace}</Text> : null}
        {target === undefined ? <Muted colors={colors}>Uses the existing assistant scope. Choose a project to pin it.</Muted> : null}
        {draft.type !== "pm-event" ? <Row><Chip label="No project" colors={colors} selected={target === null} onPress={() => selectProject(null)} /></Row> : null}
        {bot.pm.workspaceId && bot.pm.projectIds.length ? <RoutinePicker {...projects} icon="Folder" colors={colors} label="Choose project" empty="No available projects." selected={target?.workspaceId === bot.pm.workspaceId ? target?.projectId : null} choose={selectProject} />
          : <Muted colors={colors}>Add a project in the assistant settings to use project data.</Muted>}
        {target && target.workspaceId !== bot.pm.workspaceId ? <Text style={{ color: colors.statusDanger }}>The saved workspace has changed. Choose the project again.</Text> : null}
        {draft.type === "pm-event" && target === null ? <Muted colors={colors}>Choose a project first.</Muted> : null}
        {draft.type === "pm-event" && target === undefined && draft.projectIds.length ? <>
          <Muted colors={colors}>Watching these projects</Muted>
          {draft.projectIds.map((id) => <Text key={id} translate={false} style={{ color: colors.foreground }}>{projects.items.find((item) => item.id === id)?.title ?? id}</Text>)}
        </> : null}
        {target || draft.resultsChatId ? <Muted colors={colors}>Changing projects clears the result destinations.</Muted> : null}
      </Section>
      <Section title="Where should results go?" colors={colors}>
        <Muted colors={colors}>Each run keeps its own chat in the history.</Muted>
        {project || outputKind !== "none" ? <Row>
          {(["none", "comment", "document", "task"] as const).map((value) => <Chip key={value} label={outputLabels[value]} selected={outputKind === value} colors={colors} onPress={() => patch({ outputKind: value })} />)}
        </Row> : null}
        {outputKind === "document" ? <>
          <Row>
            <Chip label="Create each time" colors={colors} selected={!existingDoc} onPress={() => { setExistingDoc(false); patch({ documentId: "" }); }} />
            <Chip label="Replace existing" colors={colors} selected={existingDoc} onPress={() => setExistingDoc(true)} />
          </Row>
          {existingDoc ? <Text style={{ color: colors.statusWarning }}>Each run replaces the document body with the new reply.</Text>
            : <Field label="Document title" colors={colors} placeholder={draft.name} value={draft.documentTitle} onChangeText={(documentTitle) => patch({ documentTitle })} />}
        </> : null}
        {entity && project ? <RoutinePicker key={`${project.id}:${entity}`} {...choices} colors={colors} icon={taskOutput ? "ListChecks" : "FileText"}
          label={taskOutput ? "Choose task" : "Choose document"} empty={taskOutput ? "No available tasks." : "No available documents."} selected={selectedItem}
          choose={(id) => patch(taskOutput ? { taskId: id } : { documentId: id })} /> : null}
        {outputKind === "task" ? <>
          <Muted colors={colors}>Each run applies these fixed changes. The generated reply stays in the chat.</Muted>
          <Field label="New title (blank keeps it)" colors={colors} value={draft.taskTitle} onChangeText={(taskTitle) => patch({ taskTitle })} />
          <Field label="New description (blank keeps it)" colors={colors} value={draft.taskDescription} onChangeText={(taskDescription) => patch({ taskDescription })} multiline />
          <Muted colors={colors}>Priority</Muted>
          <Row>
            <Chip label="Keep current" selected={!draft.taskPriority} colors={colors} onPress={() => patch({ taskPriority: "" })} />
            {Object.entries(taskPriorities).map(([value, label]) => <Chip key={value} label={label} selected={draft.taskPriority === value} colors={colors} onPress={() => patch({ taskPriority: value })} />)}
          </Row>
          <Field label="Due date (YYYY-MM-DD; blank keeps it)" colors={colors} value={draft.taskDueDate} onChangeText={(taskDueDate) => patch({ taskDueDate })} autoCapitalize="none" />
        </> : null}
        <Row>
          <Button label={chooseChat ? "Hide chat chooser" : "Also send to a chat"} colors={colors} tone="secondary" onPress={() => { if (!chooseChat) history.refresh(); setChooseChat(!chooseChat); }} />
          {draft.resultsChatId ? <Button label="Clear result chat" colors={colors} tone="secondary" onPress={() => patch({ resultsChatId: null })} /> : null}
        </Row>
        {chooseChat ? <RoutinePicker colors={colors} icon="MessageSquare" items={chats} selected={draft.resultsChatId} loading={history.loading} failed={Boolean(history.error)} refresh={history.refresh}
          label="Choose result chat" empty="No chats yet." choose={(resultsChatId) => patch({ resultsChatId })} /> : draft.resultsChatId ? <Text translate={false} style={{ color: colors.foreground }}>{chats.find((chat) => chat.id === draft.resultsChatId)?.title}</Text> : null}
      </Section>
      </>}
      <Muted colors={colors}>{routine?.enabled === false || (!routine && bot.personalCode) ? "Saving keeps this automation paused." : "Saving enables the schedule. You can try a real run after saving."}</Muted>
      {error ? <Text style={{ color: colors.statusDanger }}>{error}</Text> : null}
      <Row>
        <Button label={busy ? "Saving…" : "Save automation"} colors={colors} onPress={() => void save()} disabled={busy || !draft.name.trim() || !draft.prompt.trim()} />
        {onCancel ? <Button label="Cancel" colors={colors} tone="secondary" disabled={busy} onPress={onCancel} /> : null}
      </Row>
    </Card>
  );
}
