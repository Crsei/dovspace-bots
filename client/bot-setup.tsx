import { useRpc, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { View } from "react-native";
import type { RpcOutput } from "@getpaseo/plugin";
import { botSettings, type Bot, type BotHistoryEntry, type BotSettingsValues } from "../shared/bot";
import {
  applyBotSetupDecision, BOT_INSTRUCTIONS_MAX_CHARS, botsSetupPrepareDecisionRpc, botsSetupProposalsRpc,
  type BotSetupChoice, type BotSetupProposal,
} from "../shared/bot-setup";
import { EMPTY_PM_SCOPE, normalizeScope } from "../shared/pm";
import { botsPmWorkspacesRpc, botsPromptPreviewRpc, type BotsPmWorkspaces } from "../shared/rpc";
import { changedBotSettings, recordBotSettingsHistory } from "../shared/settings-history";
import { isTeamMember, teamDuty } from "../shared/team";
import { localizePhrase, messages } from "./i18n";
import { Button, Card, Muted, NavRow, Row, Section, Text, type Colors } from "./ui";

const FIELD_LABELS = {
  name: "Name", title: "Title", description: "Description", soul: "Standing instructions", avatar: "Avatar",
  provider: "Provider", model: "Model", modeId: "Provider approval", thinkingOptionId: "Thinking",
  personalCode: "GitHub repository", pm: "PM scope", writeMode: "Write policy", contactBots: "Bot delegation", skillIds: "Skills",
  playbooks: "Playbooks", routines: "Routines", pinned: "Pin", archived: "Archive status",
} as const;
const WRITE_POLICY = { read: "Read only", propose: "Propose changes", write: "Write directly" } as const;
const DELEGATION = { ask: "Ask first", allow: "Allow", off: "Off" } as const;

function Literal({ colors, children }: { colors: Colors; children: ReactNode }) {
  return <Text translate={false} selectable style={{ color: colors.foreground }}>{children}</Text>;
}

function Detail({ label, children, colors }: { label: string; children: ReactNode; colors: Colors }) {
  return <View style={{ gap: 2 }}><Muted colors={colors}>{label}</Muted>
    <Text style={{ color: colors.foreground }}>{children}</Text></View>;
}

function Problem({ colors, children }: { colors: Colors; children: ReactNode }) {
  return <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{children}</Text>;
}

export function profileProblem(profile: Pick<Bot, "name" | "title" | "description"> & { soul?: string }): string | null {
  if (!profile.name.trim()) return "Enter an assistant name.";
  if (profile.name.trim().length > 120) return "Use 120 characters or fewer for the name.";
  if (profile.title.trim().length > 200) return "Use 200 characters or fewer for the role.";
  if (profile.description.trim().length > 4000) return "Use 4,000 characters or fewer for the description.";
  if (profile.soul && profile.soul.length > BOT_INSTRUCTIONS_MAX_CHARS) return "Standing instructions exceed the character limit.";
  return null;
}

export function ProfileProjects({ scope, colors, onEdit, onUse, onBrowse, expanded = true }: {
  scope: Bot["pm"];
  colors: Colors;
  onEdit?(): void;
  onBrowse?(workspaceId: string): void;
  onUse?(pm: Bot["pm"]): Promise<boolean>;
  expanded?: boolean;
}) {
  const { locale } = useTranslation(messages);
  const discover = useRpc(botsPmWorkspacesRpc);
  const [selected, setSelected] = useState(scope.workspaceId);
  const [refresh, setRefresh] = useState(0);
  const [updating, setUpdating] = useState(false);
  const [directory, setDirectory] = useState<{ workspaceId: string | null; result?: BotsPmWorkspaces; error?: string } | null>(null);
  const editing = !!onUse && expanded;
  const workspaceId = editing ? selected : scope.workspaceId;
  const load = editing || !!workspaceId;
  useEffect(() => {
    if (!load) return;
    let active = true;
    setDirectory(null);
    void discover(workspaceId ? { workspaceId } : {}).then(
      (result) => { if (active) setDirectory({ workspaceId, result }); },
      (cause: unknown) => { if (active) setDirectory({ workspaceId, error: String(cause) }); },
    );
    return () => { active = false; };
  }, [discover, workspaceId, refresh, load]);

  const current = directory?.workspaceId === workspaceId ? directory : null;
  const result = current?.result;
  const failure = current?.error ?? result?.error?.message;
  const workspace = result?.workspaces.find((item) => item.id === workspaceId);
  const saved = workspaceId === scope.workspaceId;
  const projectIds = saved ? scope.projectIds : [];
  const unavailable = !!result && !!workspaceId && (!workspace || projectIds.some((id) => !result.projects.some((p) => p.id === id)));
  const save = async (next: Bot["pm"]) => {
    if (!onUse || updating) return;
    setUpdating(true);
    try {
      if (await onUse(next)) setSelected(next.workspaceId);
    } finally {
      setUpdating(false);
    }
  };
  const saveProjects = (ids: string[], defaultProjectId: string | null) => {
    if (workspaceId) void save(normalizeScope({ workspaceId, projectIds: ids, defaultProjectId, snapshotAt: new Date().toISOString() }));
  };
  const projectNames = projectIds.map((id) => {
    const name = result?.projects.find((project) => project.id === id)?.name || id;
    return scope.defaultProjectId === id && projectIds.length > 1 ? `${name} (${localizePhrase("Default project", locale)})` : name;
  });
  const summary = workspaceId ? [workspace?.name || workspaceId, ...projectNames].join(" · ") : localizePhrase("No projects selected", locale);

  return <View style={{ gap: 6 }}>
    {editing ? <>
      {result?.local ? <Muted colors={colors}>Local chats can access all PM workspaces and projects. No setup needed.</Muted> : null}
      <Muted colors={colors}>PM workspaces</Muted>
      {result?.workspaces.map((item) => <NavRow key={item.id} compact colors={colors} icon="Layers" dynamic
        label={item.name || item.id} hint={item.id} active={item.id === workspaceId}
        onPress={() => {
          if (updating) return;
          onBrowse?.(item.id);
          setSelected(item.id);
        }} />)}
      {result && !result.workspaces.length && !failure ? <Muted colors={colors}>No PM workspaces yet.</Muted> : null}
      {workspace && !failure ? <>
        <Muted colors={colors}>Projects</Muted>
        {result?.local ? <Muted colors={colors}>Choose projects here only to set targets for team work and routines.</Muted> : null}
        {!saved && scope.workspaceId ? <Muted colors={colors}>Choosing a project here replaces the current workspace and projects.</Muted> : null}
        {!result?.projects.length ? <Muted colors={colors}>No PM projects yet.</Muted> : null}
        {result?.projects.map((project) => {
          const used = projectIds.includes(project.id);
          const isDefault = saved && scope.defaultProjectId === project.id;
          return <View key={project.id} style={{ gap: 2 }}>
            <NavRow compact colors={colors} icon={used ? "Check" : "Folder"} label={project.name || project.id}
              hint={isDefault ? `${localizePhrase("Default project", locale)} · ${project.id}` : project.id} dynamic
              active={used} onPress={() => saveProjects(used ? projectIds.filter((id) => id !== project.id) : [...projectIds, project.id],
                saved ? scope.defaultProjectId : null)} />
            {used && !isDefault ? <Row><Button colors={colors} label="Set as default project" tone="secondary"
              disabled={updating} onPress={() => saveProjects(projectIds, project.id)} /></Row> : null}
          </View>;
        })}
      </> : null}
      <Row>
        {scope.workspaceId ? <Button colors={colors} tone="secondary" label="Clear PM scope" disabled={updating}
          onPress={() => void save({ ...EMPTY_PM_SCOPE, projectIds: [] })} /> : null}
        <Button label="Refresh" colors={colors} tone="secondary" disabled={updating} onPress={() => setRefresh((n) => n + 1)} />
      </Row>
    </> : onEdit ? <NavRow compact colors={colors} icon="FolderOpen" label="Projects" hint={summary}
      trailing={<Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />} onPress={onEdit} />
      : <Detail colors={colors} label="PM scope"><Literal colors={colors}>{summary}</Literal></Detail>}
    {load && !current ? <Muted colors={colors}>Loading PM workspaces…</Muted> : null}
    {failure ? <Problem colors={colors}><Literal colors={colors}>{failure}</Literal></Problem>
      : unavailable ? <Problem colors={colors}>A saved workspace or project is unavailable. Check the PM connection or choose a different project.</Problem> : null}
  </View>;
}

export function BotOverviewDetails({ bot, values, colors, onSetup }: {
  bot: Bot; values: BotSettingsValues; colors: Colors; onSetup?(): void;
}) {
  const [preview, setPreview] = useState(false);
  const teams = values.teams.filter(team => isTeamMember(team, bot.id));
  const skills = values.library?.skills.filter((skill) => skill.enabled && bot.skillIds.includes(skill.id)) ?? [];
  return <>
    <Section title="Configuration summary" colors={colors}>
      <Card colors={colors}>
        <Detail label="Provider" colors={colors}><Literal colors={colors}>{bot.provider}</Literal></Detail>
        <Detail label="Model" colors={colors}>{bot.model ? <Literal colors={colors}>{bot.model}</Literal> : "Provider default"}</Detail>
        <Detail label="Provider approval" colors={colors}>{bot.modeId ? <Literal colors={colors}>{bot.modeId}</Literal> : "Provider default"}</Detail>
        <Detail label="Thinking" colors={colors}>{bot.thinkingOptionId ? <Literal colors={colors}>{bot.thinkingOptionId}</Literal> : "Provider default"}</Detail>
        <ProfileProjects scope={bot.pm} colors={colors} />
        <Detail label="Saved PM write policy" colors={colors}>{WRITE_POLICY[bot.writeMode]}</Detail>
        <Detail label="Bot delegation" colors={colors}>{DELEGATION[bot.contactBots]}</Detail>
        <Detail label="Teams" colors={colors}>{teams.length
          ? <Literal colors={colors}>{teams.map(team => [team.name, teamDuty(team, bot.id)].filter(Boolean).join(" · ")).join("\n")}</Literal>
          : "None"}</Detail>
        {teams.length > 1 && <Muted colors={colors}>Open a team room to use its duties and handoffs. Private chats do not select a team.</Muted>}
        <Detail label="Enabled skills" colors={colors}>{skills.length ? <Literal colors={colors}>{skills.map((skill) => skill.id).join(", ")}</Literal> : "None"}</Detail>
        <Row>
          <Muted colors={colors}>Playbooks: {bot.playbooks.length}</Muted>
          <Muted colors={colors}>Enabled routines: {bot.routines.filter((routine) => routine.enabled).length}</Muted>
        </Row>
      </Card>
      <Row>
        <Button label="Preview system prompt" colors={colors} tone="secondary" onPress={() => setPreview(true)} />
        {onSetup ? <Button label="Set up in chat" colors={colors} disabled={bot.archived} onPress={onSetup} /> : null}
      </Row>
    </Section>
    {preview ? <PromptPreview botId={bot.id} colors={colors} onClose={() => setPreview(false)} /> : null}
  </>;
}

function PromptPreview({ botId, colors, onClose }: { botId: string; colors: Colors; onClose(): void }) {
  const { locale } = useTranslation(messages);
  const get = useRpc(botsPromptPreviewRpc);
  const [preview, setPreview] = useState<RpcOutput<typeof botsPromptPreviewRpc> | null>(null);
  const [failed, setFailed] = useState(false);
  const [request, setRequest] = useState(0);
  useEffect(() => {
    let active = true;
    setPreview(null);
    setFailed(false);
    void get({ botId }).then((result) => { if (active) setPreview(result); }, () => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [botId, get, request]);

  return <Modal title={localizePhrase("System prompt preview", locale)} open onOpenChange={(open) => { if (!open) onClose(); }}>
    <Modal.Content>
      <Muted colors={colors}>Preview of a new chat using saved settings and current context.</Muted>
      {failed || preview?.error ? <>
        <Problem colors={colors}>{preview?.error ? <Literal colors={colors}>{preview.error.message}</Literal> : "Could not load the system prompt preview."}</Problem>
        <Button label="Retry preview" colors={colors} tone="secondary" onPress={() => setRequest((value) => value + 1)} />
      </> : preview ? <>
        <Row>
          <Muted colors={colors}>Memory lines: {preview.memory.injectedLines}</Muted>
          <Muted colors={colors}>Memory bytes: {preview.memory.injectedBytes}</Muted>
          {preview.memory.truncated ? <Muted colors={colors}>Memory truncated</Muted> : null}
        </Row>
        <Muted colors={colors}>{preview.snapshot ? "PM snapshot included" : "No PM snapshot available"}</Muted>
        <Literal colors={colors}>{preview.systemPrompt}</Literal>
      </> : <Muted colors={colors}>Loading system prompt…</Muted>}
      <Button label="Close preview" colors={colors} tone="secondary" onPress={onClose} />
    </Modal.Content>
  </Modal>;
}

export function BotHistoryPanel({ bot, values, colors, onRestore }: {
  bot: Bot; values: BotSettingsValues; colors: Colors; onRestore(entry: BotHistoryEntry): Promise<boolean>;
}) {
  const { locale } = useTranslation(messages);
  const [confirmation, setConfirmation] = useState<{ id: string; reviewed: Bot } | null>(null);
  const history = values.history?.filter((entry) => entry.botId === bot.id && entry.snapshot.id === bot.id) ?? [];
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [restored, setRestored] = useState(false);
  const selected = history.find((entry) => entry.id === confirmation?.id);
  const changedSinceReview = confirmation && changedBotSettings(confirmation.reviewed, bot).length > 0;
  const locked = useRef(false);
  const restore = async () => {
    if (!selected || changedSinceReview || locked.current) return;
    locked.current = true;
    setSaving(true);
    setFailed(false);
    try {
      if (await onRestore(selected)) {
        setConfirmation(null);
        setRestored(true);
      } else setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      locked.current = false;
      setSaving(false);
    }
  };

  return <Section title="Configuration history" colors={colors}>
    <Muted colors={colors}>Previous bot settings are kept separately from memory history.</Muted>
    {restored ? <Muted colors={colors}>Configuration restored.</Muted> : null}
    {!history.length ? <Muted colors={colors}>No previous configuration yet.</Muted> : null}
    {history.map((entry) => {
      const fields = changedBotSettings(bot, entry.snapshot);
      return <Card key={entry.id} colors={colors}>
        <Muted colors={colors}>{new Date(entry.at).toLocaleString(locale)}</Muted>
        {fields.length ? <>
          <Literal colors={colors}>{fields.map((field) => localizePhrase(FIELD_LABELS[field as keyof typeof FIELD_LABELS] ?? field, locale)).join(" · ")}</Literal>
          <Button label="Review restore" colors={colors} compact tone="secondary" onPress={() => {
            setConfirmation({ id: entry.id, reviewed: bot });
            setFailed(false);
            setRestored(false);
          }} />
        </> : <Muted colors={colors}>Matches current settings</Muted>}
      </Card>;
    })}
    {confirmation ? <Modal title={localizePhrase("Restore bot configuration", locale)} open onOpenChange={(open) => {
      if (!open && !locked.current) setConfirmation(null);
    }}>
      <Modal.Content>
        {selected ? <>
          <Muted colors={colors}>{new Date(selected.at).toLocaleString(locale)}</Muted>
          <Literal colors={colors}>{changedBotSettings(bot, selected.snapshot).map((field) =>
            localizePhrase(FIELD_LABELS[field as keyof typeof FIELD_LABELS] ?? field, locale)).join(" · ")}</Literal>
          <Muted colors={colors}>This can restore earlier permissions and enabled schedules. Your current configuration is saved as an undo version; memory and messages are unchanged.</Muted>
        </> : <Problem colors={colors}>This version is no longer available.</Problem>}
        {failed ? <Problem colors={colors}>Could not restore this version. Check for settings changes and try again.</Problem> : null}
        {changedSinceReview ? <Problem colors={colors}>Settings changed while you reviewed this version. Close and review it again.</Problem> : null}
        <Row>
          <Button label="Cancel" colors={colors} tone="secondary" disabled={saving} onPress={() => setConfirmation(null)} />
          <Button label={saving ? "Restoring…" : "Confirm restore"} colors={colors} disabled={saving || !selected || !!changedSinceReview || !changedBotSettings(bot, selected.snapshot).length} onPress={() => void restore()} />
        </Row>
      </Modal.Content>
    </Modal> : null}
  </Section>;
}

const PROPOSAL_STATUS = { pending: "Needs a decision", stale: "Settings changed since this proposal", applied: "Setup applied", rejected: "Setup rejected" } as const;

export function BotSetupProposalCard({ record, colors, onDecide }: {
  record: BotSetupProposal; colors: Colors; onDecide(decision: BotSetupChoice): Promise<boolean>;
}) {
  const { locale } = useTranslation(messages);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const locked = useRef(false);
  const decided = record.status === "applied" || record.status === "rejected";
  const decide = async (decision: BotSetupChoice) => {
    if (locked.current || decided || (decision === "apply" && record.status !== "pending")) return;
    locked.current = true;
    setBusy(true);
    setFailed(false);
    try { setFailed(!await onDecide(decision)); }
    catch { setFailed(true); }
    finally { locked.current = false; setBusy(false); }
  };

  return <Card colors={colors}>
    <Text style={{ color: colors.foreground, fontWeight: "700" }}>Bot setup proposal</Text>
    <Muted colors={colors}>{PROPOSAL_STATUS[record.status]} · {new Date(record.createdAt).toLocaleString(locale)}</Muted>
    {(Object.entries(record.changes) as [keyof typeof record.changes, string][]).map(([key, value]) => <View key={key} style={{ gap: 4 }}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>{FIELD_LABELS[key]}</Text>
      <Detail label="Before proposal" colors={colors}>{record.before[key] ? <Literal colors={colors}>{record.before[key]}</Literal> : "Empty"}</Detail>
      <Detail label="Proposed value" colors={colors}>{value ? <Literal colors={colors}>{value}</Literal> : "Empty"}</Detail>
    </View>)}
    {record.status === "stale" ? <Muted colors={colors}>Ask the bot for a new proposal to apply changes.</Muted> : null}
    {failed && !decided ? <Problem colors={colors}>Could not save the decision. Check the latest proposal state and try again.</Problem> : null}
    {!decided ? <Row>
      <Button label={busy ? "Saving…" : "Apply setup"} colors={colors} compact disabled={busy || record.status !== "pending"} onPress={() => void decide("apply")} />
      <Button label="Reject setup" colors={colors} compact tone="secondary" disabled={busy} onPress={() => void decide("reject")} />
    </Row> : null}
  </Card>;
}

export function SavedBotSetupProposals({ botId, agentId, signal, colors }: { botId: string; agentId: string; signal?: number; colors: Colors }) {
  const list = useRpc(botsSetupProposalsRpc);
  const prepare = useRpc(botsSetupPrepareDecisionRpc);
  const settings = useSettings(botSettings);
  const currentSettings = useRef(settings);
  currentSettings.current = settings;
  const [proposals, setProposals] = useState<BotSetupProposal[]>([]);
  const [failed, setFailed] = useState(false);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++generation.current;
    try {
      const result = await list({ botId, agentId });
      if (generation.current === version) { setProposals(result.proposals); setFailed(false); }
    } catch {
      if (generation.current === version) setFailed(true);
    }
  }, [agentId, botId, list]);
  const revision = settings.status === "ready" ? settings.revision : null;
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 15_000);
    return () => { generation.current++; clearInterval(timer); };
  }, [refresh, revision, signal]);

  const decide = async (proposalId: string, choice: BotSetupChoice): Promise<boolean> => {
    try {
      const decision = await prepare({ botId, agentId, proposalId, decision: choice });
      const current = currentSettings.current;
      if (current.status !== "ready" || current.revision !== decision.revision) return false;
      const next = applyBotSetupDecision(current.values, decision);
      return await current.save(recordBotSettingsHistory(current.values, next), decision.revision);
    } finally {
      void refresh();
    }
  };

  if (failed) return <Card colors={colors}><Problem colors={colors}>Could not load saved setup proposals.</Problem>
    <Button label="Refresh setup proposals" colors={colors} compact tone="secondary" onPress={() => void refresh()} />
  </Card>;
  if (!proposals.length) return null;
  return <Section title="Saved setup proposals" colors={colors}>
    {proposals.map((record) => <BotSetupProposalCard key={record.proposalId} record={record} colors={colors} onDecide={(choice) => decide(record.proposalId, choice)} />)}
  </Section>;
}
