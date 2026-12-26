import { usePaseo, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import type { z } from "zod";
import { BOT_LABEL, ROUTINE_LABEL, type Bot, type BotSettingsValues, type Routine } from "../shared/bot";
import { CODE_UNBOUND } from "../shared/code-profile";
import { routineScope, scheduleAnchor } from "../shared/routines";
import {
  botsEventsStatusRpc,
  botsMemoryDeleteRpc,
  botsMemoryHistoryRpc,
  botsMemoryListRpc,
  botsMemoryLogDeleteRpc,
  botsMemoryLogRpc,
  botsMemoryReadRpc,
  botsMemoryUndoRpc,
  botsMemoryWriteRpc,
  botsRoutineCancelRpc,
  botsRoutineWebhookRpc,
  type BotRunStatus,
} from "../shared/rpc";
import { ProposalInbox } from "./inbox";
import { useBotChatHistory } from "./conversations";
import { messages } from "./i18n";
import { RoutineEditor } from "./routine-editor";
import { RunState, ScheduleSummary, TrialRun } from "./routine-display";
import { useRoutineProjects } from "./routine-picker";
import { useRoutineStatus } from "./routine-status";
import { Button, Card, Field, Muted, Pre, Row, Section, Text, type Colors } from "./ui";

type MemoryList = z.infer<typeof botsMemoryListRpc.output>;
type MemoryHistory = z.infer<typeof botsMemoryHistoryRpc.output>;
type EventsStatus = z.infer<typeof botsEventsStatusRpc.output>;
type MemoryLogs = z.infer<typeof botsMemoryLogRpc.output>;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function MemoryPanel({ botId, colors }: { botId: string; colors: Colors }) {
  const listRpc = useRpc(botsMemoryListRpc);
  const readRpc = useRpc(botsMemoryReadRpc);
  const writeRpc = useRpc(botsMemoryWriteRpc);
  const deleteRpc = useRpc(botsMemoryDeleteRpc);
  const historyRpc = useRpc(botsMemoryHistoryRpc);
  const undoRpc = useRpc(botsMemoryUndoRpc);
  const logRpc = useRpc(botsMemoryLogRpc);
  const logDeleteRpc = useRpc(botsMemoryLogDeleteRpc);
  const [list, setList] = useState<MemoryList | null>(null);
  const [history, setHistory] = useState<MemoryHistory["entries"]>([]);
  const [logs, setLogs] = useState<MemoryLogs>({ days: [], text: null });
  const [selected, setSelected] = useState("MEMORY.md");
  const [text, setText] = useState("");
  const [revision, setRevision] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [logDay, setLogDay] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [folderCopied, setFolderCopied] = useState(false);

  const refresh = async () => {
    try {
      const [next, nextHistory, nextLogs] = await Promise.all([
        listRpc({ botId }),
        historyRpc({ botId }),
        logRpc({ botId }),
      ]);
      setList(next);
      setHistory(nextHistory.entries);
      setLogs(nextLogs);
    } catch (cause) {
      setError(errorText(cause));
    }
  };

  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId]);

  const open = async (name: string) => {
    setError(null);
    setConfirmDelete(false);
    try {
      const file = await readRpc({ botId, name });
      setSelected(name);
      setText(file.text);
      setRevision(file.revision);
    } catch (cause) {
      setError(errorText(cause));
    }
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await writeRpc({ botId, name: selected, text, expectedRevision: revision });
      setRevision(result.revision);
      await refresh();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const createFile = async () => {
    const name = newName.trim();
    if (!name) return;
    setBusy(true);
    setError(null);
    try {
      const result = await writeRpc({ botId, name, text: "", expectedRevision: null });
      setNewName("");
      setSelected(name);
      setText("");
      setRevision(result.revision);
      await refresh();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await deleteRpc({ botId, name: selected, expectedRevision: revision });
      setConfirmDelete(false);
      setSelected("MEMORY.md");
      setText("");
      setRevision(null);
      await refresh();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const undo = async (id: string) => {
    setError(null);
    try {
      await undoRpc({ botId, id });
      await refresh();
      await open(selected);
    } catch (cause) {
      setError(errorText(cause));
    }
  };

  const openLog = async (day: string) => {
    setError(null);
    try {
      const next = await logRpc({ botId, day });
      setLogs(next);
      setLogDay(day);
    } catch (cause) {
      setError(errorText(cause));
    }
  };

  const deleteLog = async (day: string) => {
    setError(null);
    try {
      await logDeleteRpc({ botId, day });
      setLogDay(null);
      await refresh();
    } catch (cause) {
      setError(errorText(cause));
    }
  };

  return (
    <View style={{ gap: 14 }}>
      <Section title="Memory files" colors={colors}>
        <Muted colors={colors}>
          Injected: {list?.injectedLines ?? 0} lines / {list?.injectedBytes ?? 0} bytes
          {list?.truncated ? " (truncated at the 200-line or 24 KB budget)" : ""}
        </Muted>
        {list?.folder ? (
          <Row>
            <Button label="Copy memory folder path" colors={colors} compact tone="secondary" onPress={() => {
              setError(null);
              setFolderCopied(false);
              void copyText(list.folder).then(() => setFolderCopied(true), () => setError("Could not copy the memory folder path."));
            }} />
            {folderCopied ? <Text accessibilityLiveRegion="polite" style={{ color: colors.statusSuccess }}>Memory folder path copied.</Text> : null}
          </Row>
        ) : null}
        {list?.files.map((file) => (
          <Pressable
            key={file.name}
            accessibilityRole="button"
            onPress={() => void open(file.name)}
            style={{
              padding: 8,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: file.name === selected ? colors.accent : colors.border,
              backgroundColor: colors.surface1,
            }}
          >
            <Text style={{ color: colors.foreground }}>{file.name}</Text>
            <Muted colors={colors}>
              {file.lines} lines · {file.bytes} bytes
            </Muted>
          </Pressable>
        ))}
        <Row>
          <Field label="New topic file" value={newName} onChangeText={setNewName} colors={colors} placeholder="release-notes.md" />
          <Button label="Create" colors={colors} compact onPress={() => void createFile()} disabled={busy || !newName.trim()} />
        </Row>
      </Section>

      <Section title={selected} colors={colors}>
        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>Revision {revision ?? "missing"}</Text>
        <Field label="Contents" value={text} onChangeText={setText} colors={colors} multiline minHeight={220} />
        <Row>
          <Button label={busy ? "Saving…" : "Save"} colors={colors} onPress={() => void save()} disabled={busy} />
          <Button
            label={confirmDelete ? "Confirm delete" : "Delete"}
            colors={colors}
            tone="danger"
            onPress={() => void remove()}
            disabled={busy}
          />
          <Button label="Reload" colors={colors} tone="secondary" onPress={() => void open(selected)} />
        </Row>
        {error ? <Text style={{ color: colors.statusDanger }}>{error}</Text> : null}
      </Section>

      <Section title="History" colors={colors}>
        {history.length === 0 ? <Muted colors={colors}>No edits recorded yet.</Muted> : null}
        {history
          .slice()
          .reverse()
          .slice(0, 20)
          .map((entry) => (
            <Card key={entry.id} colors={colors}>
              <Row>
                <Text style={{ color: colors.foreground }}>{entry.file}</Text>
                <Muted colors={colors}>
                  {entry.by} · +{entry.added} -{entry.removed} · {new Date(entry.at).toLocaleString()}
                </Muted>
              </Row>
              <Button
                label="Undo"
                colors={colors}
                compact
                tone="secondary"
                disabled={!entry.canUndo}
                onPress={() => void undo(entry.id)}
              />
            </Card>
          ))}
      </Section>

      <Section title="Daily log" colors={colors}>
        {logs.days.length === 0 ? <Muted colors={colors}>No log entries yet.</Muted> : null}
        {logs.days.map((day) => (
          <Row key={day.day}>
            <Button label={`${day.day} (${day.lines})`} colors={colors} compact tone="secondary" onPress={() => void openLog(day.day)} />
            <Button label="Delete" colors={colors} compact tone="danger" onPress={() => void deleteLog(day.day)} />
          </Row>
        ))}
        {logDay && logs.text ? <Pre colors={colors} text={logs.text} /> : null}
      </Section>
    </View>
  );
}

interface RoutinesPanelProps {
  bot: Bot;
  values: BotSettingsValues;
  colors: Colors;
  saveBots(bots: Bot[]): Promise<boolean>;
  onOpenChat?(agentId: string): void;
}

export function RoutinesPanel(props: RoutinesPanelProps) {
  return <BotRoutines key={props.bot.id} {...props} />;
}

function BotRoutines({ bot, values, colors, saveBots, onOpenChat }: RoutinesPanelProps) {
  const paseo = usePaseo();
  const {locale} = useTranslation(messages);
  const projects = useRoutineProjects(bot);
  const cancelRpc = useRpc(botsRoutineCancelRpc);
  const eventsRpc = useRpc(botsEventsStatusRpc);
  const { snapshot, failed, refresh } = useRoutineStatus(5_000);
  const history = useBotChatHistory(bot.id);
  const [events, setEvents] = useState<EventsStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [changingRun, setChangingRun] = useState(false);
  const chatRequest = useRef(0);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const [creating, setCreating] = useState(bot.routines.length === 0);
  const savePending = useRef(false);
  const editing = bot.routines.find((routine) => routine.id === editId);
  const status = snapshot?.status;

  useEffect(() => () => { chatRequest.current++; }, []);

  useEffect(() => {
    let active = true;
    const refreshEvents = () => void eventsRpc({}).then(
      (next) => { if (active) setEvents(next); },
      () => { if (active) setEvents(null); },
    );
    refreshEvents();
    const timer = setInterval(refreshEvents, 5_000);
    return () => { active = false; clearInterval(timer); };
  }, [eventsRpc]);

  const saveRoutines = async (routines: Routine[]) => {
    if (savePending.current) throw new Error("Another change is being saved.");
    savePending.current = true;
    setSaving(true);
    setError(null);
    try {
      const next = { ...bot, routines, updatedAt: new Date().toISOString() };
      if (!await saveBots(values.bots.map((entry) => entry.id === bot.id ? next : entry))) {
        throw new Error("Could not save the automation.");
      }
    } finally {
      savePending.current = false;
      setSaving(false);
    }
  };

  const saveRoutine = async (routine: Routine) => {
    if (editing) {
      await saveRoutines(bot.routines.map((entry) => entry.id === routine.id ? routine : entry));
      setEditId(null);
    } else {
      await saveRoutines([...bot.routines, routine]);
      setCreating(false);
    }
    void refresh();
  };

  const toggle = (routine: Routine) => {
    void saveRoutines(bot.routines.map((entry) => entry.id === routine.id ? {
      ...entry, enabled: !entry.enabled,
      ...(!entry.enabled ? { scheduledFrom: new Date().toISOString() } : {}),
    } : entry))
      .catch((cause: unknown) => setError(errorText(cause)));
  };

  const remove = async (routine: Routine) => {
    if (confirmId !== routine.id) {
      setConfirmId(routine.id);
      return;
    }
    try {
      await saveRoutines(bot.routines.filter((entry) => entry.id !== routine.id));
      setConfirmId(null);
      if (editing?.id === routine.id) setEditId(null);
    } catch (cause) {
      setError(errorText(cause));
    }
  };

  const cancelRun = async (routineId: string, runId: string) => {
    setError(null);
    setChangingRun(true);
    try {
      await cancelRpc({ botId: bot.id, routineId, runId });
      await refresh();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setChangingRun(false);
    }
  };

  const openRunChat = async (routineId: string, agentId: string) => {
    const request = ++chatRequest.current;
    setError(null);
    try {
      const { agent } = await paseo.agents.ref(agentId).refresh() ?? {};
      if (request !== chatRequest.current) return;
      if (agent?.labels?.[BOT_LABEL] !== bot.id || agent.labels[ROUTINE_LABEL] !== routineId) {
        setError("This run's chat is no longer available.");
        return;
      }
      onOpenChat?.(agentId);
    } catch (cause) {
      if (request === chatRequest.current) setError(errorText(cause));
    }
  };

  return (
    <View style={{ gap: 14 }}>
      <Section title="Scheduler" colors={colors}>
        <Muted colors={colors}>
          {status ? status.scheduler ? "Automatic tasks available" : "Automatic tasks paused" : "Checking scheduler…"}
        </Muted>
        {status ? (
          <Muted colors={colors}>
            {status.scheduler
              ? "Unattended schedules keep running while the app is closed."
              : "Start the daemon or open Paseo so the scheduler can connect."}
          </Muted>
        ) : null}
        {events && bot.pm.workspaceId && events.connections[bot.pm.workspaceId] ? (
          <Muted colors={colors}>
            {events.connections[bot.pm.workspaceId] === "connected" ? "Project updates connected" : "Check the project connection"}
          </Muted>
        ) : null}
      </Section>
      {failed || error ? <Text style={{ color: colors.statusDanger }}>{error ?? "Check the host connection and try again."}</Text> : null}
      {!creating && !editing ? <Row>
        <Button label="New automation" colors={colors} disabled={saving} onPress={() => { setConfirmId(null); setCreating(true); }} />
      </Row> : null}
      {creating ? <RoutineEditor bot={bot} projects={projects} routine={null} hostTimeZone={status?.timeZone} colors={colors} history={history}
        busy={saving} onSave={saveRoutine} onCancel={() => setCreating(false)} /> : null}
      {bot.routines.map((routine) => {
        const record = status?.routines[routine.id];
        const running = record?.runs.find((run) => run.status === "running");
        const project = routine.target?.workspaceId === bot.pm.workspaceId
          ? projects.items.find((item) => item.id === routine.target?.projectId) : undefined;
        const unbound = !!bot.personalCode && (!bot.personalCode.login || !bot.personalCode.repository || (bot.personalCode.role === "code-changes" && !bot.personalCode.workspaceId));
        const unavailable = unbound || !routineScope(bot.pm, routine) || (!!routine.target && !project);
        const locked = saving || creating || !!editing || !!running;
        const resultChat = routine.resultsChatId ? history.chats.find((chat) => chat.id === routine.resultsChatId) : null;
        return (
          <Card key={routine.id} colors={colors}>
            <Row>
              <Text translate={false} style={{ color: colors.foreground, fontWeight: "700", flexShrink: 1 }}>{routine.name}</Text>
              <Muted colors={colors}>{routine.enabled ? "Enabled" : "Paused"}</Muted>
            </Row>
            <Text translate={false} style={{ color: colors.foregroundMuted, fontSize: 13 }}>{routine.prompt.slice(0, 300)}</Text>
            {project ? <Text translate={false} style={{ color: colors.foreground }}>{project.title}</Text> : null}
            {bot.personalCode?.watchGithub && routine.schedule.kind === "webhook" ? <Muted colors={colors}>Checks public GitHub activity every 15 minutes.</Muted> : null}
            {record?.scan && <Muted colors={colors}><Text>Last scan</Text> · {new Date(record.scan.at).toLocaleString(locale)}</Muted>}
            {record?.scan?.problem && <Text style={{ color:colors.statusWarning }}>{record.scan.problem}</Text>}
            {record?.scan?.changes && <Muted colors={colors}>+{record.scan.changes.added} · −{record.scan.changes.deleted} · {record.scan.changes.files} <Text>files</Text></Muted>}
            {unbound ? <Muted colors={colors}>{CODE_UNBOUND}</Muted> : unavailable && !projects.loading ? <Text style={{ color: colors.statusWarning }}>Project unavailable. Edit this automation to choose another project.</Text> : null}
            {resultChat && onOpenChat ? <Row>
              <Text translate={false} style={{ flexShrink: 1, color: colors.foreground }}>{resultChat.title}</Text>
              <Button colors={colors} tone="secondary" label="Open result chat" onPress={() => onOpenChat(resultChat.id)} />
            </Row> : routine.resultsChatId && !history.loading ? <Muted colors={colors}>Saved result chat is unavailable.</Muted> : null}
            <Row>
              {bot.personalCode && routine.schedule.kind === "webhook"
                ? <Muted colors={colors}>Send a matching link or #number in a new chat to try this assistant.</Muted>
                : <TrialRun colors={colors} botId={bot.id} routine={routine} refresh={refresh}
                    disabled={locked || changingRun || failed || !status?.scheduler || unavailable} />}
              <Button label="Edit" colors={colors} tone="secondary" disabled={locked} onPress={() => { setConfirmId(null); setEditId(routine.id); }} />
              <Button label={routine.enabled ? "Pause" : "Enable"} colors={colors} tone="secondary" disabled={saving || !!editing || (!routine.enabled && unavailable)} onPress={() => toggle(routine)} />
              <Button label={confirmId === routine.id ? "Confirm delete" : "Delete"} colors={colors} tone="danger" disabled={locked} onPress={() => void remove(routine)} />
              {confirmId === routine.id ? <Button label="Cancel" colors={colors} tone="secondary" disabled={saving} onPress={() => setConfirmId(null)} /> : null}
              {running ? (
                <Button label="Cancel run" colors={colors} tone="danger" disabled={changingRun} onPress={() => void cancelRun(routine.id, running.id)} />
              ) : null}
            </Row>
            {routine.schedule.kind === "webhook" ? <WebhookControls routineId={routine.id} colors={colors} /> : null}
            {editing?.id !== routine.id ? (
              <RoutineDetails
                routine={routine} record={record} colors={colors} now={snapshot?.now} hostTimeZone={status?.timeZone}
                onOpenChat={onOpenChat ? (agentId) => void openRunChat(routine.id, agentId) : undefined}
              />
            ) : null}
            {editing?.id === routine.id ? (
              <RoutineEditor bot={bot} projects={projects} routine={routine} lastRunAt={record?.lastRunAt} hostTimeZone={status?.timeZone} colors={colors} history={history} busy={saving}
                onSave={saveRoutine} onCancel={() => setEditId(null)} />
            ) : null}
          </Card>
        );
      })}
    </View>
  );
}

function RoutineDetails({ routine, record, now, hostTimeZone, colors, onOpenChat }: {
  routine: Routine;
  record?: BotRunStatus["routines"][string];
  now?: Date;
  hostTimeZone?: string;
  colors: Colors;
  onOpenChat?(agentId: string): void;
}) {
  const { locale } = useTranslation(messages);
  const [showUpcoming, setShowUpcoming] = useState(false);
  const [fullHistory, setFullHistory] = useState(false);
  const { schedule } = routine;
  const canPreview = routine.enabled && schedule.kind !== "pm-event" && schedule.kind !== "webhook";
  const runs = record?.runs;
  const triggers = { github:"GitHub", manual: "Manual run", schedule: "Scheduled run", webhook: "Webhook", "pm-event": "Project change" };
  return (
    <>
      <ScheduleSummary schedule={schedule} colors={colors} hostTimeZone={hostTimeZone}
        preview={canPreview && showUpcoming && now ? { since: scheduleAnchor(routine, record?.lastRunAt), now } : undefined} />
      {canPreview ? (
        <Row>
          <Button colors={colors} label={showUpcoming ? "Hide upcoming runs" : "Upcoming runs"} tone="secondary" compact onPress={() => setShowUpcoming(!showUpcoming)} />
        </Row>
      ) : null}
      {runs?.length ? (
        <View style={{ gap: 5 }}>
          <Muted colors={colors}>Run history</Muted>
          {runs.slice(fullHistory ? 0 : -5).reverse().map((run) => (
            <View key={run.id} style={{ gap: 4, paddingVertical: 6, borderTopWidth: 1, borderTopColor: colors.border }}>
              <Row>
                <Muted colors={colors}>{new Date(run.startedAt).toLocaleString(locale, { timeZoneName: "short" })} · {triggers[run.trigger]}</Muted>
                <RunState status={run.status} colors={colors} />
              </Row>
              {run.status === "partial" ? <Muted colors={colors}>Open the original result and check project receipts or approvals before running again.</Muted> : null}
              {run.agentId && onOpenChat ? <Row>
                <Button label="Open run chat" colors={colors} tone="secondary" onPress={() => onOpenChat(run.agentId!)} />
              </Row> : null}
            </View>
          ))}
          {runs.length > 5 ? (
            <Row>
              <Button label={fullHistory ? "Show recent runs" : "Show all run history"} colors={colors} compact tone="secondary" onPress={() => setFullHistory(!fullHistory)} />
            </Row>
          ) : null}
        </View>
      ) : null}
    </>
  );
}

function WebhookControls({ routineId, colors }: { routineId: string; colors: Colors }) {
  const webhookRpc = useRpc(botsRoutineWebhookRpc);
  const request = useRef(0);
  const [isOpen, setOpen] = useState(false);
  const [pending, setPending] = useState<"url" | "copy" | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  useEffect(() => () => { request.current++; }, []);

  const load = async (rotate: boolean) => {
    const id = ++request.current;
    setUrl(null);
    setMessage(null);
    setConfirmRotate(false);
    setPending("url");
    try {
      const result = await webhookRpc({ routineId, rotate });
      if (id === request.current) setUrl(result.url);
    } catch (cause) {
      if (id === request.current) setMessage({ text: errorText(cause), error: true });
    } finally {
      if (id === request.current) setPending(null);
    }
  };

  const toggle = () => {
    setOpen(!isOpen);
    if (isOpen) {
      request.current++;
      setUrl(null);
      setPending(null);
      setConfirmRotate(false);
      setMessage(null);
    } else {
      void load(false);
    }
  };

  const copy = async (text: string) => {
    const id = ++request.current;
    setPending("copy");
    setMessage(null);
    try {
      await copyText(text);
      if (id === request.current) setMessage({ text: "Webhook URL copied.", error: false });
    } catch {
      if (id === request.current) setMessage({ text: "Could not copy the webhook URL.", error: true });
    } finally {
      if (id === request.current) setPending(null);
    }
  };

  return (
    <View style={{ gap: 6 }}>
      <Row>
        <Button label={isOpen ? "Hide webhook URL" : "Webhook URL"} colors={colors} compact tone="secondary" disabled={pending === "copy"} onPress={toggle} />
        {isOpen && url ? (
          <>
            <Button label="Copy webhook URL" colors={colors} compact tone="secondary" disabled={pending !== null || confirmRotate} onPress={() => void copy(url)} />
            <Button label={confirmRotate ? "Confirm rotation" : "Rotate webhook URL"} colors={colors} compact tone="danger" disabled={pending !== null} onPress={() => {
              if (confirmRotate) void load(true);
              else setConfirmRotate(true);
            }} />
            {confirmRotate ? <Button label="Cancel" colors={colors} compact tone="secondary" onPress={() => setConfirmRotate(false)} /> : null}
          </>
        ) : null}
        {isOpen && !url && !pending ? <Button label="Refresh" colors={colors} compact tone="secondary" onPress={() => void load(false)} /> : null}
      </Row>
      {isOpen && pending === "url" ? <Muted colors={colors}>Loading webhook URL…</Muted> : null}
      {isOpen && url ? <Pre colors={colors} text={url} /> : null}
      {confirmRotate ? <Muted colors={colors}>The previous webhook URL will stop working.</Muted> : null}
      {message ? <Text style={{ color: message.error ? colors.statusDanger : colors.foregroundMuted }}>{message.text}</Text> : null}
    </View>
  );
}

export function ProposalsPanel({ botId, colors }: { botId: string; colors: Colors }) {
  return <ProposalInbox key={botId} colors={colors} botId={botId} />;
}
