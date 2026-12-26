import { openExternalUrl, useRpc, useSettings, useTranslation, useWorkspace, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { botSettings, type Bot } from "../shared/bot";
import { CHAT_TARGET_UNAVAILABLE } from "../shared/chat-target";
import { pmEntityUrl, pmProjectUrl, pmWorkspaceUrl } from "../shared/pm-links";
import { botsRoutineStatusRpc, botsStatusRpc, botsWorkspaceOverviewRpc, type BotRunStatus, type BotsStatus, type BotsWorkspaceOverview } from "../shared/rpc";
import { Avatar } from "./avatar";
import { ProjectPicker, type ProjectChoice, useStartChat } from "./chat-project";
import { useBotDrafts, type DeviceDrafts } from "./conversations";
import { localizePhrase, messages } from "./i18n";
import { Button, Chip, CompactLayout, Field, IconButton, Muted, NavRow, Row, SearchInput, Section, Text } from "./ui";

export function BotWorkspacePanel(props: PluginWorkspacePanelProps) {
  const { theme: { colors }, layout, workspaceId } = props;
  const settings = useSettings(botSettings);
  const workspace = useWorkspace(workspaceId);
  const drafts = useBotDrafts();
  const [selectedId, select] = useState<string>();
  if (settings.status !== "ready") return <Muted colors={colors}>{settings.status === "loading" ? "Loading…" : "Bot settings unavailable. Check the host connection."}</Muted>;
  const bots = settings.values.bots.filter(bot => !bot.archived && bot.execution?.mode !== "remote-private");
  const inferred = bots.find(bot => workspace?.directory.endsWith(`/Dovspace Bots/${bot.id}`));
  const selected = selectedId ? bots.find(bot => bot.id === selectedId) : inferred ?? bots[0];
  return <CompactLayout.Provider value={layout.compact}>
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ width: "100%", maxWidth: 760, alignSelf: "center", padding: layout.compact ? 14 : 20, gap: 20 }}>
      <Section title="Assistant for this workspace" colors={colors}>
        {!bots.length && <Muted colors={colors}>No local assistants yet. Create one in My assistants.</Muted>}
        <Row>{bots.map(bot => <Chip key={bot.id} label={bot.name} colors={colors} selected={selected === bot} onPress={() => select(bot.id)} />)}</Row>
      </Section>
      {selected && <WorkspaceRequest key={JSON.stringify([props.host.id, workspaceId, selected.id])} {...props} bot={selected} drafts={drafts} />}
    </ScrollView>
  </CompactLayout.Provider>;
}

function WorkspaceRequest({ bot, workspaceId, host, theme: { colors }, navigation, drafts }: PluginWorkspacePanelProps & { bot: Bot; drafts: DeviceDrafts }) {
  const { locale } = useTranslation(messages);
  const overviewRpc = useRpc(botsWorkspaceOverviewRpc);
  const statusRpc = useRpc(botsRoutineStatusRpc);
  const botStatusRpc = useRpc(botsStatusRpc);
  const startChat = useStartChat(drafts, JSON.stringify([host.id, workspaceId]));
  const [routines, setRoutines] = useState<BotRunStatus | null>(null);
  const [pm, setPm] = useState<BotsStatus | null>(null);
  const [picker, setPicker] = useState(false);
  const [target, choose] = useState<ProjectChoice | null>(() => {
    const projectId = bot.pm.defaultProjectId ?? bot.pm.projectIds[0];
    return bot.pm.workspaceId && projectId ? { workspaceId: bot.pm.workspaceId, projectId } : null;
  });
  const [search, setSearch] = useState("");
  const [version, refresh] = useState(0);
  const [snapshot, setOverview] = useState<{ key: string; data: BotsWorkspaceOverview | null }>();
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState<string>();
  const pmWorkspace = target?.workspaceId, projectId = target?.projectId;
  const key = JSON.stringify([host.id, workspaceId, bot.id, pmWorkspace, projectId, version]);
  const overview = snapshot?.key === key ? snapshot.data : undefined;
  const draftKey = JSON.stringify(["workspace", host.id, workspaceId, bot.id, pmWorkspace, projectId, target?.taskId]);
  const prompt = drafts.get(draftKey);
  const task = overview?.tasks.find(t => t.id === target?.taskId);
  const missing = target && (overview === null || overview?.error || (target.taskId && overview && !task));
  const setTarget = (next: ProjectChoice | null) => {
    choose(next); setSearch(""); setError(null); setStarted(undefined); setPicker(false);
  };
  useEffect(() => {
    let live = true;
    void botStatusRpc({}).then(r => { if (live) setPm(r); }, () => { if (live) setPm(null); });
    if (bot.routines.length) void statusRpc({}).then(r => { if (live) setRoutines(r); }, () => { if (live) setRoutines(null); });
    return () => { live = false; };
  }, [botStatusRpc, statusRpc, bot.routines.length, version]);
  useEffect(() => {
    if (!pmWorkspace || !projectId) return;
    let live = true;
    void overviewRpc({ botId: bot.id, workspaceId: pmWorkspace, projectId }).then(data => { if (live) setOverview({ key, data }); }, () => { if (live) setOverview({ key, data: null }); });
    return () => { live = false; };
  }, [overviewRpc, key, bot.id, pmWorkspace, projectId]);
  const start = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true); setError(null);
    try {
      const { agentId } = await startChat({ botId: bot.id, prompt, target: target ?? undefined });
      drafts.set(draftKey, "");
      setStarted(agentId);
      navigation?.openAgent({ agentId, serverId: host.id });
    } catch (cause) {
      setError(cause instanceof Error && cause.message.includes(CHAT_TARGET_UNAVAILABLE) ? CHAT_TARGET_UNAVAILABLE : "The host could not start this chat. Your draft is still here.");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  const matches = overview?.tasks.filter(t => t.title.toLowerCase().includes(search.trim().toLowerCase()));
  const project = overview?.projects.find(p => p.id === projectId);
  return <View style={{ gap: 18 }} pointerEvents={busy ? "none" : "auto"}>
    <Row><Avatar avatar={bot.avatar} size={38} /><View style={{ flex: 1 }}>
      <Text translate={false} style={{ fontSize: 16, fontWeight: "600", color: colors.foreground }}>{bot.name}</Text>
      {!!(bot.title || bot.description) && <Text translate={false} style={{ color: colors.foregroundMuted }}>{bot.title || bot.description}</Text>}
    </View></Row>
    <Section title="Projects" colors={colors}>
      <Row>
        <Button label={target ? "Change project" : "Link a project"} colors={colors} compact tone="secondary" onPress={() => setPicker(true)} />
        {target && <Button label="Remove link" colors={colors} compact tone="secondary" onPress={() => setTarget(null)} />}
      </Row>
      {picker && <Modal open title={localizePhrase("Choose a project", locale)} onOpenChange={setPicker}><Modal.Content>
        <ProjectPicker bot={bot} initial={target} colors={colors} projectsOnly onPick={setTarget} onCancel={() => setPicker(false)} />
        <Button label="Cancel" colors={colors} tone="secondary" onPress={() => setPicker(false)} />
      </Modal.Content></Modal>}
      {target && <>
        <Row><Text translate={false} style={{ color: colors.foreground, flex: 1 }}>{project?.name || target.projectName || localizePhrase(overview === undefined ? "Loading…" : "Project name unavailable", locale)}</Text>
          {pm?.baseUrl && project && <><IconButton label="Open workspace in PM" colors={colors} icon="Layers" onPress={() => void openExternalUrl(pmWorkspaceUrl(pm.baseUrl, target.workspaceId))} />
            <IconButton label="Open project in PM" colors={colors} icon="ExternalLink" onPress={() => void openExternalUrl(pmProjectUrl(pm.baseUrl, target.workspaceId, target.projectId))} /></>}
        </Row>
        {missing && <Row><Text accessibilityRole="alert" style={{ flex: 1, color: colors.statusWarning }}>{CHAT_TARGET_UNAVAILABLE}</Text>
          <Button colors={colors} compact tone="secondary" label="Refresh" onPress={() => refresh(v => v + 1)} /></Row>}
        {overview && !overview.error && <>
          <NavRow icon="Folder" label="Project only" active={!target.taskId} colors={colors} onPress={() => setTarget({ workspaceId: target.workspaceId, projectId: target.projectId })} />
          {overview.tasks.length > 6 && <SearchInput colors={colors} label="Search tasks" value={search} onChangeText={setSearch} />}
          <ScrollView style={{ maxHeight: 220 }} nestedScrollEnabled keyboardShouldPersistTaps="handled">
            {matches?.map(t => <NavRow key={t.id} dynamic icon="SquareCheck" label={t.title || localizePhrase("Unnamed task", locale)} hint={t.status ?? undefined} colors={colors}
              active={t.id === target.taskId} onPress={() => setTarget({ ...target, taskId: t.id, taskName: t.title })} />)}
            {!matches?.length && <Muted colors={colors}>{search ? "No matching tasks." : "No tasks in this project."}</Muted>}
          </ScrollView>
        </>}
      </>}
    </Section>
    <Section title="Ask your assistant" colors={colors}>
      {task && target && <Row><Text translate={false} style={{ flex: 1, color: colors.foreground }}>{task.title}</Text>
        {pm?.baseUrl && <IconButton icon="ExternalLink" label="Open task in PM" colors={colors} onPress={() => void openExternalUrl(pmEntityUrl(pm.baseUrl, target.workspaceId, target.projectId, task.id))} />}</Row>}
      <Field label="What should the assistant do?" multiline minHeight={90} value={prompt} colors={colors} onChangeText={text => drafts.set(draftKey, text)} />
      {target && !prompt && <Button colors={colors} compact tone="secondary" label={task ? "Review this task and suggest the next step." : "Summarize open tasks and identify blockers."}
        onPress={() => drafts.set(draftKey, localizePhrase(task ? "Review this task and suggest the next step." : "Summarize open tasks and identify blockers.", locale))} />}
      {prompt.trim().length > 20000 && <Muted colors={colors}>Start a chat with 20,000 characters or fewer.</Muted>}
      {error && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{error}</Text>}
      <Row><Button colors={colors} label={busy ? "Starting…" : "Start chat"} disabled={busy || !prompt.trim() || prompt.trim().length > 20000 || !!(target && (!overview || missing))} onPress={() => void start()} />
        {started && navigation && <Button colors={colors} label="Open conversation" tone="secondary" onPress={() => navigation.openAgent({ agentId: started, serverId: host.id })} />}</Row>
    </Section>
    {bot.routines.length > 0 && <Section title="Automations" colors={colors}>
      {bot.routines.map(routine => {
        const last = routines?.routines[routine.id]?.runs.at(-1);
        return <Row key={routine.id}><Text translate={false} style={{ flex: 1, color: colors.foreground }}>{routine.name}</Text>
          <Muted colors={colors}>{routine.enabled ? last?.status ?? "enabled" : "paused"}</Muted>
          {last?.agentId && navigation && <IconButton icon="ArrowUpRight" label="Open conversation" colors={colors} onPress={() => navigation.openAgent({ agentId: last.agentId!, serverId: host.id })} />}</Row>;
      })}
    </Section>}
  </View>;
}
