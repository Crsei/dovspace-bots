import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useContext, useRef, useState } from "react";
import { View } from "react-native";
import { MAX_ACTIVE_PARTICIPANTS, TEAM_DUTY_LIMIT, type AgentSettings, type Bot, type BotDefaults, type Team } from "../shared/bot";
import { EMPTY_PM_SCOPE } from "../shared/pm";
import { AUTOMATIC_AGENT, teamPresetBatch, teamPresetDraft, type TeamPresetDraft } from "../shared/presets";
import { TEAM_TEMPLATES } from "../shared/team-templates";
import { AgentSettingsFields } from "./agent-settings";
import { Avatar } from "./avatar";
import { ProfileProjects, profileProblem } from "./bot-setup";
import { EMPTY_FILTER, TemplateBrowser, useCreationSettings } from "./catalog";
import { localizePhrase, messages } from "./i18n";
import { Button, CompactLayout, Field, Muted, NavRow, Row, Text, type Colors } from "./ui";

function presetProblem(draft: TeamPresetDraft, bots: readonly Bot[], teams: readonly Team[]) {
  const name = draft.name.trim();
  if (!name) return "Give the team a name.";
  if (name.length > 120 || draft.sharedInstructions.length > 20_000) return "Use up to 120 characters for the team name and 20,000 for shared instructions.";
  if (teams.some(team => team.name.toLowerCase() === name.toLowerCase())) return "Choose a different team name.";
  const used = new Set(bots.map(bot => bot.name.toLowerCase()));
  for (const { bot, duty } of draft.members) {
    const problem = profileProblem(bot);
    if (problem) return problem;
    const key = bot.name.trim().toLowerCase();
    if (used.has(key)) return "Choose distinct assistant names not already in use.";
    used.add(key);
    if (duty.trim().length > TEAM_DUTY_LIMIT) return "Use up to 500 characters for each duty.";
  }
  return null;
}

function Roster({ draft, colors, edit }: {
  draft: TeamPresetDraft; colors: Colors; edit(change: Partial<TeamPresetDraft>): void;
}) {
  const { locale } = useTranslation(messages);
  const [expanded, setExpanded] = useState<string | null>(null);
  const full = draft.members.filter(member => member.active).length >= MAX_ACTIVE_PARTICIPANTS;
  return <View style={{ gap: 6 }}>
    <Text style={{ color: colors.foreground, fontWeight: "500" }}>New assistants</Text>
    <Muted colors={colors}>Review each assistant’s role and instructions.</Muted>
    {draft.members.map(member => {
      const { bot, duty, active } = member;
      const lead = draft.leadBotId === bot.id;
      const open = expanded === bot.id;
      const status = lead ? "Team lead" : active ? "Receives new topics" : "On mention";
      const change = (patch: Partial<typeof member>, makeLead = false) => edit({
        leadBotId: makeLead ? bot.id : draft.leadBotId,
        members: draft.members.map(item => item === member ? { ...item, ...patch } : item),
      });
      return <View key={bot.id} style={{ borderRadius: 10, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 }}>
        <NavRow colors={colors} compact dynamic label={bot.name || bot.title} leading={<Avatar avatar={bot.avatar} size={32} />}
          hint={`${localizePhrase(status, locale)} · ${duty || bot.title}`} hintLines={3}
          trailing={<Icon name={open ? "ChevronUp" : "ChevronDown"} color={colors.foregroundMuted} size={16} />}
          onPress={() => setExpanded(open ? null : bot.id)} />
        {open && <View style={{ padding: 10, gap: 10 }}>
          {!lead && <Row>
            <Button colors={colors} tone="secondary" compact label="Make lead" onPress={() => change({ active: false }, true)} />
            <Button colors={colors} tone="secondary" compact disabled={full && !active}
              label={active ? "Active participation: on" : "Active participation: off"} onPress={() => change({ active: !active })} />
            {full && !active && <Muted colors={colors}>Two participants selected</Muted>}
          </Row>}
          <Muted colors={colors}>{lead ? "Default recipient" : active ? "Also receives new topics" : "Mentions, replies and assignments only"}</Muted>
          <Field label="Name" colors={colors} value={bot.name} onChangeText={name => change({ bot: { ...bot, name } })} />
          <Field label="Duty on this team" colors={colors} value={duty} onChangeText={duty => change({ duty })} />
          <Field label="Standing instructions" colors={colors} value={bot.soul} multiline minHeight={110}
            onChangeText={soul => change({ bot: { ...bot, soul } })} />
        </View>}
      </View>;
    })}
  </View>;
}

export function TeamPresetsDialog({ colors, teams, bots, defaults, localPm, onImported, onCreated, onClose }: {
  colors: Colors; teams: Team[]; bots: Bot[]; defaults?: BotDefaults; localPm: boolean;
  onImported(bots: Bot[], teams: Team[]): Promise<boolean>;
  onCreated(teamId: string): void; onClose(): void;
}) {
  const { locale } = useTranslation(messages);
  const t = (phrase: string) => localizePhrase(phrase, locale);
  const compact = useContext(CompactLayout);
  const resolveSettings = useCreationSettings();
  const [filter, setFilter] = useState(EMPTY_FILTER);
  const [draft, setDraft] = useState<TeamPresetDraft | null>(null);
  const [pm, setPm] = useState(EMPTY_PM_SCOPE);
  const [projects, setProjects] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [agent, setAgent] = useState<AgentSettings>();
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const problem = draft && presetProblem(draft, bots, teams);
  const { provider, model, modeId, thinkingOptionId = null } = agent ?? defaults ?? AUTOMATIC_AGENT;
  const policy = defaults?.writeMode ?? "propose";
  const policyLabel = policy === "read" ? "Read only" : policy === "write" ? "Write directly" : "Propose changes";

  function edit(change: Partial<TeamPresetDraft>) {
    if (busy.current || !draft) return;
    setError(null);
    setDraft({ ...draft, ...change });
  }
  async function save() {
    if (busy.current || !draft || problem) return;
    busy.current = true;
    setSaving(true);
    setError(null);
    try {
      const result = await resolveSettings({ defaults, agent }, pm);
      if (!result.settings) {
        setError(result.error);
        if (result.field === "agent") setAdvanced(true);
        else setProjects(true);
        return;
      }
      const batch = teamPresetBatch(draft, result.settings, pm);
      if (await onImported(batch.bots, batch.teams)) onCreated(batch.teams[0].id);
      else setError("Could not save the bot settings.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }
  return <Modal title={t(draft ? "Preview team" : "Team presets")} open onOpenChange={open => { if (!open && !busy.current) onClose(); }}>
    <Modal.Content key={draft ? "preview" : "browse"} scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
      <CompactLayout.Provider value={compact}>
        <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: compact ? 12 : 18, gap: 14 }}>
          {draft ? <>
            <Muted colors={colors}>Creates independent assistants. Existing profiles and teams stay unchanged.</Muted>
            <Field label="Team name" colors={colors} value={draft.name} onChangeText={name => edit({ name })} />
            <Roster draft={draft} colors={colors} edit={edit} />
            <Field label="Shared instructions" colors={colors} value={draft.sharedInstructions} multiline minHeight={100}
              onChangeText={sharedInstructions => edit({ sharedInstructions })} />
            <NavRow colors={colors} compact icon="FolderOpen" label="PM project (optional)" hintLines={3}
              hint={t("Use the same PM projects for all new assistants. You can also set them later in each profile.")}
              trailing={<Icon name={projects ? "ChevronUp" : "ChevronDown"} color={colors.foregroundMuted} size={16} />}
              onPress={() => setProjects(!projects)} />
            {(projects || !!pm.workspaceId) && <ProfileProjects scope={pm} colors={colors} expanded={projects}
              onBrowse={id => { if (!busy.current && pm.workspaceId !== id) setPm(EMPTY_PM_SCOPE); }}
              onUse={async next => {
                if (busy.current) return false;
                setError(null);
                setPm(next.projectIds.length ? next : EMPTY_PM_SCOPE);
                return true;
              }} />}
            <NavRow colors={colors} compact icon="SlidersHorizontal" label="Advanced settings" hintLines={2}
              hint={[provider || t("Automatic"), model, localPm ? t("Local PM writes go through without approval.") : t(policyLabel)].filter(Boolean).join(" · ")}
              trailing={<Icon name={advanced ? "ChevronUp" : "ChevronDown"} color={colors.foregroundMuted} size={16} />}
              onPress={() => setAdvanced(!advanced)} />
            {advanced && <AgentSettingsFields colors={colors} automaticProvider value={{ provider, model, modeId, thinkingOptionId }}
              onChange={value => { if (!busy.current) { setAgent(value); setError(null); } }} />}
          </> : <TemplateBrowser colors={colors} items={TEAM_TEMPLATES} filter={filter} onFilter={setFilter}
            onSelect={template => setDraft(teamPresetDraft(template, bots, teams, t))} />}
        </ScrollView>
        {draft && <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingHorizontal: 16, paddingVertical: 12, gap: 8 }}>
          {(error || problem) && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{error ?? problem}</Text>}
          <Row style={{ justifyContent: "flex-end" }}>
            <Button label="Back" colors={colors} tone="secondary" disabled={saving} onPress={() => {
              setDraft(null); setError(null); setProjects(false); setAdvanced(false); setAgent(undefined); setPm(EMPTY_PM_SCOPE);
            }} />
            <Button label={saving ? "Saving…" : "Create team and assistants"} colors={colors} disabled={saving || !!problem} onPress={() => void save()} />
          </Row>
        </View>}
      </CompactLayout.Provider>
    </Modal.Content>
  </Modal>;
}
