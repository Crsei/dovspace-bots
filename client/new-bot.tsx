import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useContext, useRef, useState } from "react";
import { View } from "react-native";
import type { AgentSettings, Bot, BotDefaults, Preset } from "../shared/bot";
import { BOT_INSTRUCTIONS_MAX_CHARS } from "../shared/bot-setup";
import { EMPTY_PM_SCOPE } from "../shared/pm";
import { AUTOMATIC_AGENT, roleDraft } from "../shared/presets";
import { BOT_TEMPLATES, newBot, privateCodeCopy, rolePrompts } from "../shared/templates";
import { CODE_ACCESS, codeScopeError } from "../shared/code-profile";
import { CodeScopeFields } from "./code-profile";
import { AgentSettingsFields } from "./agent-settings";
import { EMPTY_FILTER, TemplateBrowser, useCreationSettings } from "./catalog";
import { Avatar } from "./avatar";
import { ProfileProjects, profileProblem } from "./bot-setup";
import { localizePhrase, messages } from "./i18n";
import { finishBotDuplicate } from "./organization";
import { Button, Chip, CompactLayout, Field, Muted, NavRow, Row, SearchInput, Text, type Colors } from "./ui";

const INITIAL_SETTINGS = { ...AUTOMATIC_AGENT, writeMode: "propose" } as const;
const PM_WRITE_POLICIES = [
  { value: "read", label: "Read only" },
  { value: "propose", label: "Propose changes" },
  { value: "write", label: "Write directly" },
] as const;
type Draft = { kind: "role" | "describe" | "custom" | "copy" | "preset"; bot: Bot };

export function NewBotDialog({ colors, defaults, presets, bots, onDeletePreset, localPm, onSaveDefaults, onSave, onClose }: {
  colors: Colors;
  defaults?: BotDefaults;
  presets: readonly Preset[];
  bots: readonly Bot[];
  onDeletePreset(id: string): Promise<boolean>;
  localPm: boolean;
  onSaveDefaults(defaults: BotDefaults): Promise<boolean>;
  onSave(bot: Bot): Promise<boolean>;
  onClose(): void;
}) {
  const resolveSettings = useCreationSettings();
  const compact = useContext(CompactLayout);
  const [filter, setFilter] = useState(EMPTY_FILTER);
  const { locale } = useTranslation(messages);
  const t = (text: string) => localizePhrase(text, locale);
  const [savedDefaults, setSavedDefaults] = useState(defaults);
  const [editingDefaults, setEditingDefaults] = useState<BotDefaults | null>(null);
  const [agentOverride, setAgentOverride] = useState<AgentSettings>();
  const [policyOverride, setPolicyOverride] = useState<Bot["writeMode"]>();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [copying, setCopying] = useState(false);
  const [query, setQuery] = useState("");
  const [confirmPreset, setConfirmPreset] = useState<string | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [projects, setProjects] = useState(false);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const bot = draft?.bot;
  const search = query.trim().toLocaleLowerCase();
  const sources = copying && !bot && search
    ? bots.filter((source) => `${source.name} ${source.title}`.toLocaleLowerCase().includes(search))
    : bots;
  const describe = draft?.kind === "describe";
  const code = bot?.personalCode;
  const codeAgent = code ? agentOverride ?? (savedDefaults && ["codex", "opencode"].includes(savedDefaults.provider)
    ? { ...savedDefaults, thinkingOptionId: savedDefaults.thinkingOptionId ?? null } : { ...AUTOMATIC_AGENT, provider: "codex" }) : undefined;
  const writeMode = editingDefaults?.writeMode ?? policyOverride ?? savedDefaults?.writeMode ?? bot?.writeMode ?? "propose";
  const { provider, model, modeId, thinkingOptionId = null } = editingDefaults ?? codeAgent ?? agentOverride ?? savedDefaults ?? AUTOMATIC_AGENT;
  const problem = bot && !editingDefaults ? profileProblem(bot) ?? (code ? codeScopeError(code) : null) ?? (describe && !bot.description.trim() ? "Describe the work first." : null) : null;

  function start(kind: Draft["kind"], bot: Bot) {
    if (busy.current) return;
    setDraft({ kind, bot });
    setAdvanced(false);
    setProjects(false);
    setConfirmPreset(null);
    setError(null);
  }
  function edit(patch: Partial<Bot>) {
    if (!draft || busy.current) return;
    setDraft({ ...draft, bot: { ...draft.bot, ...patch } });
    setError(null);
  }
  function cancel() {
    if (busy.current) return;
    setError(null);
    if (editingDefaults) setEditingDefaults(null);
    else onClose();
  }
  async function save() {
    if (busy.current || problem) return;
    busy.current = true;
    setSaving(true);
    setError(null);
    try {
      if (editingDefaults) {
        if (await onSaveDefaults(editingDefaults)) {
          setSavedDefaults(editingDefaults);
          setEditingDefaults(null);
        } else setError("Could not save new bot defaults.");
        return;
      }
      if (!bot) return;
      const result = await resolveSettings({
        defaults: savedDefaults, agent: codeAgent ?? agentOverride, writeMode: code ? "read" : policyOverride, rolePolicy: bot.writeMode,
      }, bot.pm);
      if (!result.settings) {
        setError(result.error);
        if (result.field === "agent") setAdvanced(true);
        else setProjects(true);
        return;
      }
      const { settings } = result;
      if (code) settings.modeId = null;
      const description = bot.description.trim();
      if (!await onSave({ ...bot, ...settings, name: bot.name.trim(), title: bot.title.trim(), description,
        soul: describe ? description : bot.soul })) setError("Could not save the bot settings.");
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }
  async function deletePreset(id: string) {
    if (busy.current) return;
    if (confirmPreset !== id) {
      setConfirmPreset(id);
      return;
    }
    busy.current = true;
    setSaving(true);
    setError(null);
    try {
      if (await onDeletePreset(id)) setConfirmPreset(null);
      else setError("Could not delete the preset.");
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  const defaultsButton = <Button label="New assistant defaults" tone="secondary" colors={colors} disabled={saving} onPress={() => {
    setError(null);
    setEditingDefaults(savedDefaults ?? INITIAL_SETTINGS);
  }} />;
  const step = editingDefaults ? "New assistant defaults" : bot ? "Assistant profile" : copying ? "Copy an assistant" : "New assistant";
  return <Modal title={t(step)} open onOpenChange={(open) => { if (!open) cancel(); }}>
    <Modal.Content key={step} scrollable={false} contentContainerStyle={{ padding: 0, gap: 0 }}>
      <CompactLayout.Provider value={compact}>
      <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 18, gap: 14 }}>
      {editingDefaults ? <Muted colors={colors}>Defaults apply to all new assistants. Without a saved policy, each role uses its own write policy.</Muted>
        : bot ? <>
          <Row style={{ flexWrap: "nowrap" }}>
            <Avatar avatar={bot.avatar} size={44} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Field label="Name" value={bot.name} minHeight={44} colors={colors} onChangeText={(name) => edit({ name })} />
            </View>
          </Row>
          {code && <CodeScopeFields colors={colors} value={code} onChange={personalCode => edit({ personalCode })} />}
          {describe ? <>
            <Field label="Describe the work" value={bot.description} onChangeText={(description) => edit({ description })}
              placeholder="Organize my interview notes into themes and cite an example for each." colors={colors} multiline minHeight={120} />
            <Muted colors={colors}>Your description becomes the profile summary and standing instructions for every chat.</Muted>
          </> : <>
            <Field label="Role (one line)" value={bot.title} onChangeText={(title) => edit({ title })} colors={colors} minHeight={44} />
            <Field label="Responsibilities" value={bot.description} onChangeText={(description) => edit({ description })} colors={colors} multiline minHeight={64} />
            <Field label="Standing instructions" value={bot.soul} onChangeText={(soul) => edit({ soul })} colors={colors} multiline minHeight={96}
              placeholder="How should this assistant work with you?" />
            {bot.soul.length > BOT_INSTRUCTIONS_MAX_CHARS * 0.9 ? <Muted colors={colors}>{bot.soul.length.toLocaleString(locale)} / {BOT_INSTRUCTIONS_MAX_CHARS.toLocaleString(locale)}</Muted> : null}
          </>}
          {draft?.kind === "role" && <View style={{ gap: 5 }}>
            <Muted colors={colors}>Starter prompts</Muted>
            {rolePrompts(bot).map(([label, prompt]) => <View key={label} style={{ paddingVertical: 4, gap: 3 }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "500" }}>{label}</Text>
              <Text selectable style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>{prompt}</Text>
            </View>)}
          </View>}
          {draft?.kind === "copy" ? <Muted colors={colors}>Copies the profile, skills and playbooks only. Chats, memory, credentials, permissions, projects and automations stay separate.</Muted> : null}
          {code ? <Muted colors={colors}>{CODE_ACCESS}</Muted> : <>
          <NavRow compact colors={colors} icon="FolderOpen" label="PM project (optional)" hint={t("You can chat without a project.")}
            trailing={<Icon name={projects ? "ChevronUp" : "ChevronDown"} color={colors.foregroundMuted} size={16} />}
            onPress={() => { if (!saving) setProjects(!projects); }} />
          {projects || bot.pm.workspaceId ? <ProfileProjects scope={bot.pm} colors={colors} expanded={projects}
            onBrowse={(workspaceId) => { if (bot.pm.workspaceId && workspaceId !== bot.pm.workspaceId) edit({ pm: EMPTY_PM_SCOPE }); }}
            onUse={async (pm) => { edit({ pm: pm.projectIds.length ? pm : EMPTY_PM_SCOPE }); return true; }} /> : null}
          </>}
          <NavRow compact colors={colors} icon="SlidersHorizontal" label="Advanced settings" hint={code ? provider : t("Provider, model and write policy")}
            trailing={<Icon name={advanced ? "ChevronUp" : "ChevronDown"} color={colors.foregroundMuted} size={16} />}
            onPress={() => { if (!saving) setAdvanced(!advanced); }} />
          {advanced ? <Row>
            {!code && defaultsButton}
            {agentOverride || policyOverride ? <Button label="Reset overrides" tone="secondary" colors={colors} disabled={saving} onPress={() => {
              setError(null);
              setAgentOverride(undefined);
              setPolicyOverride(undefined);
            }} /> : null}
          </Row> : null}
        </> : copying ? <>
          <Muted colors={colors}>Copies the profile, skills and playbooks only. Chats, memory, credentials, permissions, projects and automations stay separate.</Muted>
          <SearchInput colors={colors} label="Search assistants" value={query} onChangeText={setQuery} />
          {!sources.length ? <Muted colors={colors}>No matching assistants.</Muted> : null}
          {sources.map((source) => (
            <NavRow key={source.id} colors={colors} compact dynamic leading={<Avatar avatar={source.avatar} size={32} />}
              label={source.name} hint={source.title || source.description} onPress={() => {
                const profile = finishBotDuplicate({ ...source, routines: [] }, bots, t("Copy"));
                start("copy", privateCodeCopy(source, newBot(INITIAL_SETTINGS, profile)));
              }} />
          ))}
        </> : <>
          <Row>
            <Button colors={colors} tone="secondary" disabled={saving} label="Describe the work" onPress={() => start("describe", { ...newBot(INITIAL_SETTINGS), name: t("My assistant") })} />
            {bots.length ? <Button colors={colors} tone="secondary" label="Copy an assistant" disabled={saving} onPress={() => setCopying(true)} /> : null}
            <Button colors={colors} tone="secondary" label="Custom" disabled={saving} onPress={() => start("custom", newBot(INITIAL_SETTINGS))} />
          </Row>
          {presets.length ? <View style={{ gap: 6 }}>
            <Muted colors={colors}>Your presets</Muted>
            {presets.map((entry) => <Row key={entry.id} style={{ flexWrap: "nowrap" }}>
              <View style={{ flex: 1, minWidth: 0 }}>
                <NavRow compact colors={colors} label={entry.name} hint={entry.title || entry.description} icon="Bookmark" dynamic
                  onPress={() => start("preset", newBot(INITIAL_SETTINGS, entry))} />
              </View>
              <Button label={confirmPreset === entry.id ? "Confirm delete preset" : "Delete preset"} colors={colors}
                tone="secondary" disabled={saving} onPress={() => void deletePreset(entry.id)} />
            </Row>)}
          </View> : null}
          <Text style={{ color: colors.foreground, fontSize: 16, fontWeight: "600" }}>Choose a role</Text>
          <TemplateBrowser colors={colors} items={BOT_TEMPLATES} filter={filter} onFilter={setFilter}
            onSelect={role => start("role", roleDraft(role, bots, t))} />
        </>}
      {editingDefaults || (advanced && bot) ? <>
        <AgentSettingsFields colors={colors} value={{ provider, model, modeId, thinkingOptionId }} automaticProvider={!code} personalCode={!!code} onChange={(value) => {
          if (saving) return;
          setError(null);
          if (editingDefaults) setEditingDefaults({ ...value, writeMode: editingDefaults.writeMode });
          else setAgentOverride(value);
        }} />
        {!code && localPm ? <Muted colors={colors}>{editingDefaults
          ? "Local PM writes go through without approval. The saved policy applies only with a remote PM connection."
          : "Local PM writes go through without approval."}</Muted> : null}
        {editingDefaults || (!localPm && !code) ? <Row>
          <Muted colors={colors}>Write policy</Muted>
          {PM_WRITE_POLICIES.map(({ value, label }) => <Chip key={value} colors={colors} label={label} selected={value === writeMode} onPress={() => {
            if (saving) return;
            if (editingDefaults) setEditingDefaults({ ...editingDefaults, writeMode: value });
            else setPolicyOverride(value);
          }} />)}
        </Row> : null}
      </> : null}
      </ScrollView>
      <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingHorizontal: 18, paddingVertical: 12, gap: 8 }}>
      {error || problem ? <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{error ?? problem}</Text> : null}
      <Row style={{ justifyContent: !editingDefaults && !bot && !copying ? "space-between" : "flex-end" }}>
        {!editingDefaults && !bot && !copying && defaultsButton}
        {!editingDefaults && (bot || copying) ? <Button colors={colors} tone="secondary" label="Back" disabled={saving} onPress={() => {
          if (bot) setDraft(null);
          else setCopying(false);
          setError(null);
          setAgentOverride(undefined);
          setPolicyOverride(undefined);
        }} /> : <Button label="Cancel" tone="secondary" colors={colors} disabled={saving} onPress={cancel} />}
        {editingDefaults || bot ? <Button label={saving ? "Saving…" : editingDefaults ? "Save defaults" : "Create assistant"}
          colors={colors} disabled={saving || !!problem} onPress={() => void save()} /> : null}
      </Row>
      </View>
      </CompactLayout.Provider>
    </Modal.Content>
  </Modal>;
}
