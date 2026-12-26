import { openExternalUrl, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { z } from "zod";
import type { Bot } from "../shared/bot";
import { ChatTargetSchema, chatTargetRpc, saveMessageRpc, type ChatTarget } from "../shared/chat-target";
import { botsChatStartRpc, botsPmItemsRpc, botsPmWorkspacesRpc, type BotsStatus } from "../shared/rpc";
import type { DeviceDrafts } from "./conversations";
import { localizePhrase, messages } from "./i18n";
import { requestKey } from "./team-draft";
import { Button, Field, IconButton, Muted, NavRow, Row, SearchInput, Text, type Colors } from "./ui";

// Display names are device-only. The start RPC takes references and resolves them again on the host.
const choice = ChatTargetSchema.extend({ projectName: z.string().optional(), taskName: z.string().optional() });
export type ProjectChoice = z.infer<typeof choice>;
export const ChatDraftContext = createContext<DeviceDrafts | null>(null);
export const chatTargetKey = (channel: string, botId: string) => JSON.stringify(["chat-target", channel, botId]);

export function useStartChat(drafts: DeviceDrafts, origin: string) {
  const start = useRpc(botsChatStartRpc);
  return async ({ botId, prompt, target, textOnly }: { botId: string; prompt: string; target?: ChatTarget; textOnly?: true }) => {
    const key = JSON.stringify([textOnly ? "text-start" : "chat-start", origin, botId, target?.workspaceId, target?.projectId, target?.taskId]);
    const pending = drafts.get(key);
    const split = pending.indexOf("\n");
    const token = split > 0 && pending.slice(split + 1) === prompt ? pending.slice(0, split) : requestKey();
    drafts.set(key, `${token}\n${prompt}`);
    const result = await start({ botId, prompt, target, textOnly, requestKey: token });
    drafts.set(key, "");
    return result;
  };
}

export function readChatTarget(raw: string) {
  return raw ? choice.parse(JSON.parse(raw)) : null;
}

export function useChatTarget(botId: string, channel: string) {
  const drafts = useContext(ChatDraftContext)!;
  const key = chatTargetKey(channel, botId);
  const raw = drafts.get(key);
  const target = useMemo(() => readChatTarget(raw), [raw]);
  return [target, (next: ProjectChoice | null) => drafts.set(key, next ? JSON.stringify(next) : "")] as const;
}

type Directory = z.infer<typeof botsPmWorkspacesRpc.output>;
type Binding = z.infer<typeof chatTargetRpc.output>;
export const ChatBinding = createContext<ReturnType<typeof useBinding> | null>(null);
export function useBinding(botId: string, agentId: string | null) {
  const read = useRpc(chatTargetRpc);
  const [revision, refresh] = useState(0);
  const [result, setResult] = useState<{ key: string; data: Binding | null }>();
  const key = JSON.stringify([botId, agentId, revision]);
  useEffect(() => {
    if (!agentId) return;
    let active = true;
    void read({ botId, agentId }).then(data => { if (active) setResult({ key, data }); }, () => { if (active) setResult({ key, data: null }); });
    return () => { active = false; };
  }, [read, botId, agentId, key]);
  return { data: result?.key === key ? result.data : undefined, refresh: () => refresh(n => n + 1) };
}

/** Each step is keyed by the parent selection. Late results cannot populate a different project. */
export function ProjectPicker({ bot, initial, colors, projectsOnly, onPick, onCancel }: {
  bot?: Bot; initial?: ChatTarget | null; colors: Colors; projectsOnly?: boolean;
  onPick(target: ProjectChoice): void; onCancel(): void;
}) {
  const { locale } = useTranslation(messages);
  const directory = useRpc(botsPmWorkspacesRpc);
  const [workspace, select] = useState<string | undefined>(initial?.workspaceId ?? bot?.pm.workspaceId ?? undefined);
  const [project, setProject] = useState<ProjectChoice | null>(null);
  const [query, setQuery] = useState("");
  const [version, retry] = useState(0);
  const [page, setPage] = useState<{ key: string; result: Directory | null }>();
  const key = JSON.stringify([workspace, version]);
  const data = page?.key === key ? page.result : undefined;
  useEffect(() => {
    let active = true;
    void directory({ workspaceId: workspace }).then(result => { if (active) setPage({ key, result }); }, () => { if (active) setPage({ key, result: null }); });
    return () => { active = false; };
  }, [directory, workspace, key]);
  const back = () => { setQuery(""); if (project) setProject(null); else if (workspace) select(undefined); else onCancel(); };
  const caption = project ? "Task (optional)" : workspace ? "Select a project" : "Select a workspace";
  const workspaces = data?.workspaces.filter(w => data.local || w.id === bot?.pm.workspaceId) ?? [];
  const current = workspaces.find(w => w.id === workspace);
  const projects = current && data ? data.projects.filter(p => (data.local || bot?.pm.projectIds.includes(p.id)) && (!current.projectIds || current.projectIds.includes(p.id))) : [];
  const matches = projects.filter(p => p.name.toLowerCase().includes(query.trim().toLowerCase()));
  return <View style={{ gap: 10 }}>
    <Row><IconButton icon="ArrowLeft" label="Back" colors={colors} onPress={back} />
      <View style={{ flex: 1 }}><Text style={{ fontWeight: "600", color: colors.foreground }}>{caption}</Text>
        {current && <Text translate={false} numberOfLines={1} style={{ fontSize: 12, color: colors.foregroundMuted }}>{[current.name, project?.projectName].filter(Boolean).join(" · ")}</Text>}
      </View></Row>
    {data === undefined ? <Muted colors={colors}>Loading…</Muted> : !data || data.error ? <>
      <Muted colors={colors}>Connect PM to link a project. You can chat without one.</Muted>
      <Button label="Refresh" colors={colors} tone="secondary" onPress={() => retry(n => n + 1)} />
    </> : project && bot ? <TaskPicker key={project.projectId} project={project} botId={bot.id} colors={colors} onPick={onPick} /> : <>
      {workspace && projects.length > 6 && <SearchInput colors={colors} label="Search projects" value={query} onChangeText={setQuery} />}
      <ScrollView style={{ maxHeight: 300 }} keyboardShouldPersistTaps="handled">
        {workspace ? matches.map(p => <NavRow key={p.id} colors={colors} dynamic icon="Folder" active={initial?.workspaceId === workspace && initial.projectId === p.id}
          label={p.name === p.id ? localizePhrase("Untitled project", locale) : p.name} onPress={() => {
            const target = { workspaceId: workspace, projectId: p.id, projectName: p.name === p.id ? "" : p.name };
            if (projectsOnly) onPick(target); else setProject(target);
          }} />) : workspaces.map(w => <NavRow key={w.id} dynamic icon="Layers" colors={colors} label={w.name} onPress={() => select(w.id)} />)}
        {!(workspace ? matches.length : workspaces.length) && <Muted colors={colors}>{query.trim() ? "No matching projects." : "No projects available for this assistant."}</Muted>}
      </ScrollView>
    </>}
  </View>;
}

function TaskPicker({ project, botId, colors, onPick }: { project: ProjectChoice; botId: string; colors: Colors; onPick(target: ProjectChoice): void }) {
  const { locale } = useTranslation(messages);
  const read = useRpc(botsPmItemsRpc);
  const [items, setItems] = useState<{ id: string; title: string }[] | null>();
  const [query, setQuery] = useState("");
  const [version, retry] = useState(0);
  const { workspaceId, projectId } = project;
  useEffect(() => {
    let active = true;
    setItems(undefined);
    void read({ botId, workspaceId, projectId, entity: "work_item" }).then(r => { if (active) setItems(r.items); }, () => { if (active) setItems(null); });
    return () => { active = false; };
  }, [read, botId, workspaceId, projectId, version]);
  const matches = items?.filter(item => item.title.toLowerCase().includes(query.trim().toLowerCase()));
  return <>
    <NavRow colors={colors} label="Project only" icon="Folder" onPress={() => onPick(project)} />
    {items === undefined ? <Muted colors={colors}>Loading…</Muted> : !items ? <Row><Muted colors={colors}>Project records unavailable.</Muted>
      <Button colors={colors} label="Refresh" compact tone="secondary" onPress={() => retry(n => n + 1)} /></Row> : <>
      {items.length > 6 && <SearchInput label="Search tasks" colors={colors} value={query} onChangeText={setQuery} />}
      <ScrollView style={{ maxHeight: 260 }} keyboardShouldPersistTaps="handled">
        {matches?.map(item => <NavRow key={item.id} colors={colors} icon="SquareCheck" dynamic label={item.title || localizePhrase("Unnamed task", locale)} onPress={() => onPick({ ...project, taskId: item.id, taskName: item.title })} />)}
        {!matches?.length && <Muted colors={colors}>{items.length ? "No matching tasks." : "No tasks in this project."}</Muted>}
      </ScrollView>
    </>}
  </>;
}

export function ChatProjectBar({ bot, agentId, target, onChange, colors, pmStatus }: {
  bot: Bot; agentId: string | null; target: ProjectChoice | null; onChange(target: ProjectChoice | null): void; colors: Colors; pmStatus: BotsStatus | null;
}) {
  const { locale } = useTranslation(messages);
  const [open, setOpen] = useState(false);
  const { data, refresh } = useContext(ChatBinding)!;
  if (agentId) {
    if (data === null) return <NavRow colors={colors} label="This chat’s project is unavailable." icon="RefreshCw" onPress={refresh} />;
    if (!data?.target || !data.url) return null;
    return <NavRow dynamic icon="ExternalLink" colors={colors} label={[data.projectName, data.taskName].filter(Boolean).join(" · ") || localizePhrase("Open in PM", locale)}
      hint={localizePhrase("Start a new chat to change projects.", locale)} onPress={() => void openExternalUrl(data.url!)} />;
  }
  if (!target && !pmStatus?.configured) return null;
  const label = target ? [target.projectName, target.taskName].filter(Boolean).join(" · ") || localizePhrase("Change project", locale) : localizePhrase("Link a project", locale);
  return <View style={{ flexDirection: "row", alignItems: "center" }}>
    <View style={{ flexShrink: 1 }}><NavRow dynamic icon={target ? "Folder" : "Link2"} colors={colors} label={label} onPress={() => setOpen(true)} /></View>
    {target && <IconButton colors={colors} icon="X" label="Remove link" onPress={() => onChange(null)} />}
    {open && <Modal open title={localizePhrase("Link a project", locale)} onOpenChange={setOpen}><Modal.Content>
      <ProjectPicker bot={bot} colors={colors} initial={target} onPick={next => { onChange(next); setOpen(false); }} onCancel={() => setOpen(false)} />
      <Button colors={colors} label="Cancel" tone="secondary" onPress={() => setOpen(false)} />
    </Modal.Content></Modal>}
  </View>;
}

export function SaveMessageDialog({ bot, agentId, kind, text, colors, onClose }: {
  bot: Bot; agentId: string; kind: "task" | "document"; text: string; colors: Colors; onClose(): void;
}) {
  const { locale } = useTranslation(messages);
  const save = useRpc(saveMessageRpc);
  const binding = useBinding(bot.id, agentId);
  const [selected, select] = useState<ProjectChoice | null>(null);
  const [body, setBody] = useState(text);
  const [title, setTitle] = useState(() => text.trim().split(/\r?\n/, 1)[0]!.replace(/^#+\s*/, "").slice(0, 100));
  const [result, setResult] = useState<z.infer<typeof saveMessageRpc.output> | null>(null);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [requestId] = useState(requestKey);
  const submitting = useRef(false);
  const target = binding.data?.target ?? selected;
  const task = kind === "task";
  const tooLong = title.length > 300 || body.length > 24000;
  const submit = async () => {
    if (!target || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      const response = await save({ botId: bot.id, agentId, kind, requestId, title, body, target: { workspaceId: target.workspaceId, projectId: target.projectId } });
      setResult(response);
    } catch {
      setUncertain(true);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  return <Modal open title={localizePhrase(task ? "Create task" : "Save as document", locale)} onOpenChange={open => { if (!open && !submitting.current) onClose(); }}><Modal.Content>
    {result ? <>
      <Text style={{ color: colors.foreground }}>{result.status === "succeeded" ? task ? "Task created" : "Document saved"
        : result.status === "pending" ? "The change is pending review in Needs you."
        : result.status === "failed" || result.status === "rejected" ? "Not saved. Review the project and try again." : "Check the receipt in Needs you before trying again."}</Text>
      {result.url && <Button colors={colors} label="Open in PM" onPress={() => void openExternalUrl(result.url!)} />}
    </> : binding.data === undefined ? <Muted colors={colors}>Loading…</Muted> : !binding.data ? <>
      <Muted colors={colors}>This chat’s project is unavailable.</Muted><Button label="Refresh" colors={colors} onPress={binding.refresh} />
    </> : !target ? <ProjectPicker bot={bot} colors={colors} projectsOnly onPick={select} onCancel={onClose} /> : <>
      <View pointerEvents={busy || uncertain ? "none" : "auto"} style={{ gap: 10 }}>
        <Row><Text translate={false} style={{ flex: 1, color: colors.foreground }}>{binding.data.projectName || selected?.projectName || localizePhrase("Untitled project", locale)}</Text>
          {selected && <Button colors={colors} compact tone="secondary" label="Change project" onPress={() => select(null)} />}</Row>
        {uncertain || busy ? <Text translate={false} style={{ color: colors.foreground }}>{title}</Text> : <>
          <Field colors={colors} label="Title" value={title} onChangeText={setTitle} />
          <Field colors={colors} multiline minHeight={120} label={task ? "Task description" : "Document content"} value={body} onChangeText={setBody} />
        </>}
      </View>
      {tooLong && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Limit the title to 300 characters and the content to 24,000.</Text>}
      {uncertain && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Could not confirm the save. Check the receipt or retry the same request.</Text>}
      <Button colors={colors} label={busy ? "Saving…" : uncertain ? "Retry" : task ? "Create task" : "Save document"}
        disabled={busy || tooLong || !body.trim() || !title.trim()} onPress={() => void submit()} />
    </>}
    <Button colors={colors} tone="secondary" disabled={busy} label={result || uncertain ? "Close" : "Cancel"} onPress={onClose} />
  </Modal.Content></Modal>;
}
