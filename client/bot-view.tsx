import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { presetFromBot, type Bot, type BotSettingsValues, type Routine } from "../shared/bot";
import { BOT_INSTRUCTIONS_MAX_CHARS } from "../shared/bot-setup";
import type { BotsStatus } from "../shared/rpc";
import { CODE_ACCESS, codeScopeError } from "../shared/code-profile";
import { CodeScopeFields } from "./code-profile";
import { Avatar } from "./avatar";
import { AgentSettingsFields } from "./agent-settings";
import { BotExecutionFields, type BotExecution } from "./bot-execution";
import { AUTOMATIC_EXECUTION_AGENT } from "../shared/execution-target";
import { BotMcpConnections } from "./mcp-connections";
import { BotComposioAccess } from "./composio";
import { AVATAR_PALETTE_COUNT, paletteSwatch } from "../shared/avatar";
import { AvatarPictureFields } from "./avatar-picture";
import { BotOrganizationActions } from "./bot-organization";
import { BotUsagePanel } from "./bot-usage";
import { BotChatPanel } from "./chat";
import { MemoryPanel, ProposalsPanel, RoutinesPanel } from "./panels";
import { BotSharePanel } from "./share";
import { BotPermissions } from "./bot-permissions";
import { BotHistoryPanel, BotOverviewDetails, ProfileProjects, profileProblem } from "./bot-setup";
import { BotPlaybooks } from "./playbooks";
import { BotSkills } from "./skill-library";
import { restoreBotSettingsVersion } from "../shared/settings-history";
import type { BotChatHistory, ChatOrganization } from "./conversations";
import { localizePhrase, messages } from "./i18n";
import { Button, Card, Chip, Field, IconButton, Muted, NavRow, PaneHeader, Row, SearchInput, Text, type Colors } from "./ui";

const GROUPS = [
  { label: "Assistant profile", entries: [
    { id: "identity", label: "Edit profile", icon: "IdCard", keywords: "identity name title role description avatar picture colour palette shape 名字 名称 职责 头像 配色" },
    { id: "soul", label: "Standing instructions", icon: "ScrollText", keywords: "soul prompt instructions 提示词" },
    { id: "overview", label: "Configuration summary", icon: "LayoutDashboard", keywords: "overview profile prompt preview chat setup 概览 对话设置 预览" },
  ] },
  { label: "Knowledge & memory", entries: [
    { id: "memory", label: "Memory", icon: "Brain", keywords: "notes files daily log history 日志 文件" },
    { id: "playbooks", label: "Playbooks", icon: "BookOpen", keywords: "triggers steps instructions 手册" },
  ] },
  { label: "Skills & tools", entries: [
    { id: "skills", label: "Skills", icon: "Puzzle", keywords: "library SKILL.md 知识" },
    { id: "connections", label: "Tool access", icon: "PlugZap", keywords: "mcp oauth composio account 应用 工具 授权" },
  ] },
  { label: "Work & automation", entries: [
    { id: "scope", label: "PM workspaces", icon: "FolderOpen", keywords: "workspace projects 工作区 项目" },
    { id: "routines", label: "Automations", icon: "CalendarClock", keywords: "schedule automation routines runs 例行任务 定时 计划" },
    { id: "proposals", label: "Proposals", icon: "Inbox", keywords: "approvals decisions audit PM changes 审批 变更" },
  ] },
  { label: "Permissions & safety", entries: [
    { id: "permissions", label: "Permissions", icon: "KeyRound", keywords: "delegation approval tools permission 授权 委派" },
    { id: "policy", label: "Write policy", icon: "Shield", keywords: "read propose write permission 只读 提案 直写" },
  ] },
  { label: "Advanced settings", entries: [
    { id: "model", label: "Model", icon: "Sparkles", keywords: "provider default agent mode thinking 提供商 思考" },
    { id: "execution", label: "Execution host and folder", icon: "Server", keywords: "working directory host remote 主机 工作目录" },
    { id: "usage", label: "Usage", icon: "ChartNoAxesColumn", keywords: "tokens cost chats 令牌 用量 费用" },
    { id: "history", label: "Configuration history", icon: "History", keywords: "earlier versions restore undo 设置 版本 恢复" },
    { id: "share", label: "Share", icon: "Upload", keywords: "import export copy json 导入 导出" },
    { id: "manage", label: "Manage assistant", icon: "SlidersHorizontal", keywords: "bot management pin unpin archive restore delete duplicate preset copy 置顶 归档 删除 复制 预设" },
  ] },
] as const;
const ENTRIES = GROUPS.flatMap((group) => [...group.entries]);

export type BotSettingsPage = "index" | (typeof ENTRIES)[number]["id"];

export function BotView({
  bot, values, colors, compact, split, page, onPage, onBack, onDeleted, saveBots, pmStatus, execution,
  agentId, onSelectChat, onStartChat, history, draft, onDraftChange, onOpenAgent, onOpenLocalAgent, onOpenHandoff, onSetup, onOpenLibrary, onOpenBot, chatOrganization,
}: {
  bot: Bot;
  values: BotSettingsValues;
  colors: Colors;
  compact: boolean;
  split: boolean;
  pmStatus: BotsStatus | null;
  execution: BotExecution;
  page: BotSettingsPage | null;
  onPage(page: BotSettingsPage | null): void;
  onBack?(): void;
  onDeleted(): void;
  saveBots(bots: Bot[], patch?: Partial<BotSettingsValues>): Promise<boolean>;
  agentId: string | null;
  onSelectChat(id: string | null): void;
  onStartChat(id: string): void;
  history: BotChatHistory;
  draft: string;
  onDraftChange(value: string): void;
  onOpenAgent?(agentId: string): void;
  onOpenLocalAgent?(agentId: string): void;
  onOpenHandoff?(botId: string, agentId: string): void;
  onSetup(): void;
  onOpenLibrary(): void;
  onOpenBot(id: string): void;
  chatOrganization?: ChatOrganization;
}) {
  const [error, setError] = useState<string | null>(null);

  const saveBot = async (patch: Partial<Bot>): Promise<boolean> => {
    const next: Bot = { ...bot, ...patch, updatedAt: new Date().toISOString() };
    const ok = await saveBots(values.bots.map((entry) => (entry.id === bot.id ? next : entry)));
    setError(ok ? null : "Could not save the bot. Another window may have changed it; reload and try again.");
    return ok;
  };

  return (
    <View style={{ flex: 1, minWidth: 0, flexDirection: "row", backgroundColor: colors.surface0 }}>
      <View style={{ flex: 1, minWidth: 0, display: page && !split ? "none" : "flex" }}>
        <BotChatPanel key={execution.channel} execution={execution}
          bot={bot} colors={colors} compact={compact} agentId={agentId} onSelectChat={onSelectChat} onStartChat={onStartChat}
          pmStatus={pmStatus}
          history={history} draft={draft} onDraftChange={onDraftChange} onOpenAgent={onOpenAgent}
          onOpenHandoff={onOpenHandoff}
          organization={chatOrganization}
          onBack={onBack} onSettings={() => onPage(page ? null : "index")} onModelSettings={() => onPage("model")} onScope={() => onPage("scope")}
          onAddRoutine={async (routine: Routine) => {
            if (bot.routines.some((entry) => entry.id === routine.id)) return;
            if (!await saveBot({ routines: [...bot.routines, routine] })) throw new Error("Could not save the bot settings.");
          }}
        />
      </View>
      <View style={{
        display: page ? "flex" : "none", minWidth: 0, backgroundColor: colors.surface0,
        ...(split ? { width: 330, borderLeftWidth: 1, borderLeftColor: colors.border } : { flex: 1 }),
      }}>
        <BotSettings bot={bot} execution={execution} values={values} colors={colors} compact={compact} page={page} onPage={onPage}
          localPm={pmStatus?.local === true}
          history={history} onSelectChat={onSelectChat}
          error={error} saveBot={saveBot} saveBots={saveBots} onDeleted={onDeleted} onOpenChat={execution.remote ? onOpenLocalAgent : onSelectChat}
          onSetup={onSetup} onOpenLibrary={onOpenLibrary} onOpenBot={onOpenBot} />
      </View>
    </View>
  );
}

function AssistantProfile({ bot, colors, history, onPage, onSelectChat, onSetup }: {
  bot: Bot;
  colors: Colors;
  history: BotChatHistory;
  onPage(page: BotSettingsPage): void;
  onSelectChat(id: string): void;
  onSetup?: () => void;
}) {
  const { locale } = useTranslation(messages);
  let latest: BotChatHistory["chats"][number] | undefined;
  const running = [];
  for (const chat of history.chats) {
    if (chat.archived) continue;
    if (chat.status === "running" || chat.status === "initializing") running.push(chat);
    else if (!latest || chat.updatedAt > latest.updatedAt) latest = chat;
  }
  const enabled = bot.routines.filter((routine) => routine.enabled);
  const t = (value: string) => localizePhrase(value, locale);
  const activity = running.length ? running : latest ? [latest] : [];
  return <>
    <Card colors={colors} style={{ gap: 12, padding: 14 }}>
      <Row style={{ flexWrap: "nowrap" }}>
        <Avatar avatar={bot.avatar} size={50} />
        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
          <Text translate={false} numberOfLines={2} style={{ color: colors.foreground, fontSize: 18, fontWeight: "600" }}>{bot.name}</Text>
          {bot.title ? <Text translate={false} numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: 13 }}>{bot.title}</Text> : null}
        </View>
        <IconButton compact colors={colors} icon="Pencil" label="Edit profile" onPress={() => onPage("identity")} />
      </Row>
      {bot.description || bot.soul ? <Text translate={false} numberOfLines={4} style={{ color: colors.foreground, fontSize: 14, lineHeight: 20 }}>
        {bot.description || bot.soul}
      </Text> : <Muted colors={colors}>Add responsibilities or standing instructions to guide this assistant.</Muted>}
      <Row>
        {onSetup ? <Button colors={colors} label="Set up in chat" disabled={bot.archived} onPress={onSetup} /> : null}
        <Button colors={colors} label="Instructions" tone="secondary" onPress={() => onPage("soul")} />
      </Row>
    </Card>
    <View style={{ gap: 2 }}>
      <Row style={{ justifyContent: "space-between", paddingLeft: 9 }}>
        <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 14 }}>{running.length ? "In progress" : "Recent work"}</Text>
        <IconButton compact colors={colors} icon="RefreshCw" label="Refresh" disabled={history.loading} onPress={history.refresh} />
      </Row>
      {history.error ? <Text translate={false} accessibilityRole="alert" style={{ color: colors.statusDanger }}>{history.error}</Text> : null}
      {activity.map((chat) => {
        const at = new Date(chat.updatedAt);
        return <NavRow compact colors={colors} dynamic key={chat.id} icon={chat.routineId ? "CalendarClock" : "MessageSquare"}
          label={chat.title || t("Untitled chat")} hint={[t(chat.status), Number.isNaN(at.getTime()) ? "" : at.toLocaleString(locale)].filter(Boolean).join(" · ")}
          trailing={<Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />} onPress={() => onSelectChat(chat.id)} />;
      })}
      {!activity.length && !history.error ? <Muted colors={colors} style={{ paddingHorizontal: 9, paddingBottom: 6 }}>
        {history.loading ? "Loading chats…" : "No chats yet."}
      </Muted> : null}
      {bot.personalCode ? <NavRow compact colors={colors} icon="GitBranch" label="GitHub repository"
        hint={bot.personalCode.login ? bot.personalCode.repository + " · @" + bot.personalCode.login : t("Edit profile")}
        onPress={() => onPage("identity")} /> : <ProfileProjects colors={colors} scope={bot.pm} onEdit={() => onPage("scope")} />}
      <NavRow compact colors={colors} icon="CalendarClock" label="Automations"
        hint={enabled.length ? `${enabled.length} ${t("enabled")} · ${enabled.map((routine) => routine.name).join(", ")}`
          : t(bot.routines.length ? "All automations paused" : "No automations yet")}
        trailing={<Icon name="ChevronRight" size={14} color={colors.foregroundMuted} />} onPress={() => onPage("routines")} />
    </View>
  </>;
}

function BotSettings({
  bot, values, execution, colors, compact, page, onPage, error, saveBot, saveBots, onDeleted, localPm, onOpenChat, onSetup, onOpenLibrary, onOpenBot,
  history, onSelectChat,
}: {
  history: BotChatHistory;
  onSelectChat(id: string): void;
  bot: Bot;
  values: BotSettingsValues;
  execution: BotExecution;
  colors: Colors;
  compact: boolean;
  localPm: boolean;
  page: BotSettingsPage | null;
  onPage(page: BotSettingsPage | null): void;
  error: string | null;
  saveBot(patch: Partial<Bot>): Promise<boolean>;
  saveBots(bots: Bot[], patch?: Partial<BotSettingsValues>): Promise<boolean>;
  onDeleted(): void;
  onOpenChat?(agentId: string): void;
  onSetup(): void;
  onOpenLibrary(): void;
  onOpenBot(id: string): void;
}) {
  const { locale } = useTranslation(messages);
  const [identity, setIdentity] = useState(() => ({ name: bot.name, title: bot.title, description: bot.description, avatar: bot.avatar }));
  const remoteTarget = bot.execution?.mode === "remote-private" ? bot.execution : null;
  const savedAgent = remoteTarget ? remoteTarget.agent ?? AUTOMATIC_EXECUTION_AGENT : bot;
  const { provider, model: savedModel, modeId, thinkingOptionId } = savedAgent;
  const [model, setModel] = useState(() => ({ provider, model: savedModel, modeId, thinkingOptionId }));
  const [code, setCode] = useState(bot.personalCode);
  const [soul, setSoul] = useState(bot.soul);
  const [writeMode, setWriteMode] = useState(bot.writeMode);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [pictureBusy, setPictureBusy] = useState(false);
  const [invalidPicture, setInvalidPicture] = useState(false);
  const [feedback, setFeedback] = useState<{ page: BotSettingsPage; error: boolean; text: string } | null>(null);

  useEffect(() => {
    if (page === "identity") setIdentity({ name: bot.name, title: bot.title, description: bot.description, avatar: bot.avatar });
  }, [page, bot.name, bot.title, bot.description, bot.avatar]);
  useEffect(() => {
    if (page === "model") setModel({ provider, model: savedModel, modeId, thinkingOptionId });
  }, [page, execution.channel, provider, savedModel, modeId, thinkingOptionId]);
  useEffect(() => { if (page === "identity") setCode(bot.personalCode); }, [page, bot.personalCode]);
  useEffect(() => { if (page === "soul") setSoul(bot.soul); }, [page, bot.soul]);
  useEffect(() => { if (page === "policy") setWriteMode(bot.writeMode); }, [page, bot.writeMode]);
  if (!page) return null;

  const save = async (patch: Partial<Bot>) => {
    setSaving(true);
    setFeedback(null);
    try {
      const ok = await saveBot(patch);
      if (ok) setFeedback({ page, error: false, text: "Saved." });
      return ok;
    } finally {
      setSaving(false);
    }
  };
  const saveButton = (patch: Partial<Bot>, disabled = false) => (
    <Button label={saving ? "Saving…" : "Save changes"} colors={colors} disabled={saving || disabled} onPress={() => void save(patch)} />
  );
  const remove = async () => {
    if (!confirmDelete) {
      setConfirmDelete(true);
      return;
    }
    setSaving(true);
    try {
      if (await saveBots(values.bots.filter((entry) => entry.id !== bot.id))) onDeleted();
      else setFeedback({ page, error: true, text: "Could not save the bot settings." });
    } finally {
      setSaving(false);
    }
  };

  const section = ENTRIES.find((entry) => entry.id === page);
  const avatar = identity.avatar;
  const identityError = page === "identity" ? profileProblem(identity) ?? (code && codeScopeError(code)) : null;
  const changedScope = code && (code.login !== bot.personalCode?.login || code.repository !== bot.personalCode?.repository || code.workspaceId !== bot.personalCode?.workspaceId);
  const setAvatar = (patch: Partial<Bot["avatar"]>) => setIdentity((current) => ({ ...current, avatar: { ...current.avatar, ...patch } }));
  let content: ReactNode;
  switch (page) {
    case "index": {
      const needle = query.trim().toLocaleLowerCase();
      const groups = GROUPS.map(({ label, entries }) => ({
        label, entries: entries.filter(entry => !bot.personalCode ||
          !["scope", "proposals", "policy", "permissions", "memory", "playbooks", "connections", "skills", "share", "execution"].includes(entry.id))
          .filter((entry) => !needle ||
          `${localizePhrase(label, locale)} ${label} ${localizePhrase(entry.label, locale)} ${entry.label} ${entry.keywords}`.toLocaleLowerCase().includes(needle)),
      }));
      content = <>
        <SearchInput colors={colors} label="Search settings" value={query} onChangeText={setQuery} />
        {!needle ? <AssistantProfile bot={bot} colors={colors} history={history} onPage={onPage} onSelectChat={onSelectChat}
          onSetup={execution.remote || bot.personalCode ? undefined : onSetup} /> : null}
        {groups.map(({ label, entries }) => entries.length ? (
          <View key={label} style={{ gap: 2 }}>
            <Text style={{ paddingHorizontal: 9, paddingVertical: 5, fontSize: 13, fontWeight: "600", color: colors.foreground }}>{label}</Text>
            {entries.map((entry) => (
              <NavRow key={entry.id} colors={colors} compact={compact} icon={entry.icon} label={entry.label}
                trailing={<Icon name="ChevronRight" color={colors.foregroundMuted} size={14} />}
                onPress={() => { setConfirmDelete(false); onPage(entry.id); }} />
            ))}
          </View>
        ) : null)}
        {groups.every(({ entries }) => !entries.length) ? <Muted colors={colors}>No settings match.</Muted> : null}
      </>;
      break;
    }
    case "overview":
      content = <>
        {bot.personalCode ? <Muted colors={colors}>{CODE_ACCESS}</Muted> : <NavRow colors={colors} icon="FolderOpen" label="PM workspaces" onPress={() => onPage("scope")} />}
        <NavRow colors={colors} icon="Sparkles" label="Model" hint={[provider, savedModel].filter(Boolean).join(" · ")} onPress={() => onPage("model")} />
        {!bot.personalCode && <NavRow colors={colors} icon="Shield" label="Write policy" hint={localizePhrase(localPm ? "Direct local writes" : bot.writeMode, locale)} onPress={() => onPage("policy")} />}
        {execution.remote ? <Muted colors={colors}>The configuration summary and prompt preview describe runs on the plugin host.</Muted> : null}
        <BotOverviewDetails bot={bot} values={values} colors={colors} onSetup={execution.remote || bot.personalCode ? undefined : onSetup} />
      </>;
      break;
    case "identity":
      content = <>
        <SettingsBlock title="Assistant profile" colors={colors}>
          <Field label="Name" value={identity.name} minHeight={44} onChangeText={(name) => setIdentity({ ...identity, name })} colors={colors} />
          <Field label="Role (one line)" value={identity.title} minHeight={44} onChangeText={(title) => setIdentity({ ...identity, title })} colors={colors} placeholder="Chief of Staff" />
          <Field label="Responsibilities" value={identity.description} onChangeText={(description) => setIdentity({ ...identity, description })} colors={colors} multiline minHeight={80} />
          {code && <CodeScopeFields value={code} onChange={setCode} colors={colors} />}
          {changedScope && bot.routines.some(r => r.enabled) ? <Muted colors={colors}>The automation will pause when the repository or username changes.</Muted> : null}
          {identityError ? <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{identityError}</Text> : null}
        </SettingsBlock>
        <Row>{saveButton({ name: identity.name.trim(), title: identity.title.trim(), description: identity.description.trim(),
          ...(code && { personalCode: code }),
          ...(changedScope && { routines: bot.routines.map(r => ({ ...r, enabled: false })) }),
          avatar: { ...avatar, imageUrl: avatar.imageUrl?.trim() || null } }, pictureBusy || invalidPicture || !!identityError)}</Row>
        <SettingsBlock title="Avatar" colors={colors}>
          <Avatar avatar={avatar} size={54} />
          <Muted colors={colors}>Style</Muted>
          <Row>
            {(["pixel", "modern", "orbital"] as const).map((style) => (
              <Chip key={style} label={style} selected={avatar.style === style} colors={colors} onPress={() => setAvatar({ style })} />
            ))}
          </Row>
          <Muted colors={colors}>Shape</Muted>
          <Row>
            {(["circle", "rounded", "square"] as const).map((shape) => (
              <Chip key={shape} label={shape} selected={avatar.shape === shape} colors={colors} onPress={() => setAvatar({ shape })} />
            ))}
          </Row>
          <Muted colors={colors}>Colour</Muted>
          <Row>
            {Array.from({ length: AVATAR_PALETTE_COUNT }, (_, index) => (
              <Pressable key={index} accessibilityRole="button" accessibilityLabel={`${localizePhrase("Palette", locale)} ${index + 1}`} accessibilityState={{ selected: avatar.palette === index }}
                onPress={() => setAvatar({ palette: avatar.palette === index ? null : index })}
                style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
                <View style={{ width: 26, height: 26, borderRadius: 13, backgroundColor: paletteSwatch(index), borderWidth: avatar.palette === index ? 2 : 1, borderColor: avatar.palette === index ? colors.foreground : colors.border }} />
              </Pressable>
            ))}
          </Row>
          <Muted colors={colors}>Palette (tap again for seed)</Muted>
          <AvatarPictureFields value={avatar} colors={colors} onChange={setAvatar} onUploadBusyChange={setPictureBusy}
            onValidationChange={setInvalidPicture} labels={{
            seed: "Seed", imageUrl: "Image URL (optional)", regenerate: "New face", upload: "Upload image", uploading: "Uploading…",
            remove: "Remove image", invalidImageUrl: "Enter an HTTP(S) image URL.",
            uploadError: "Choose a PNG, JPEG, WebP, or GIF image under 10 MB.",
          }} />
        </SettingsBlock>
      </>;
      break;
    case "soul":
      content = <>
        <SettingsBlock title="Standing instructions" colors={colors}>
          <Muted colors={colors}>The assistant receives these instructions in every chat.</Muted>
          <Field label="Standing instructions" value={soul} onChangeText={setSoul} colors={colors} multiline minHeight={190} />
          <Muted colors={colors}>{soul.length.toLocaleString(locale)} / {BOT_INSTRUCTIONS_MAX_CHARS.toLocaleString(locale)}</Muted>
          {soul.length > BOT_INSTRUCTIONS_MAX_CHARS ? (
            <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Standing instructions exceed the character limit.</Text>
          ) : null}
        </SettingsBlock>
        <Row>
          {saveButton({ soul }, soul === bot.soul || soul.length > BOT_INSTRUCTIONS_MAX_CHARS)}
          <Button label="Reset" tone="secondary" colors={colors} disabled={saving || soul === bot.soul} onPress={() => setSoul(bot.soul)} />
        </Row>
      </>;
      break;
    case "model":
      content = <>
        <SettingsBlock title="Agent" colors={colors}>
          <AgentSettingsFields colors={colors} value={model} onChange={setModel}
            api={execution.api} showProfiles={!execution.remote && !bot.personalCode} automaticProvider={!!execution.remote} personalCode={!!bot.personalCode} />
          {bot.personalCode && <Muted colors={colors}>{CODE_ACCESS}</Muted>}
        </SettingsBlock>
        <Row>{saveButton(remoteTarget ? { execution: { ...remoteTarget, agent: model } } : bot.personalCode ? { ...model, modeId: null } : model)}</Row>
      </>;
      break;
    case "execution":
      content = <BotExecutionFields key={execution.channel} colors={colors} bot={bot} execution={execution}
        onSave={(target) => save({ execution: target })} />;
      break;
    case "policy":
      content = localPm ? <SettingsBlock title="Write policy" colors={colors}>
        <Muted colors={colors}>Local PM writes go through without approval.</Muted>
      </SettingsBlock> : <>
        <SettingsBlock title="Write policy" colors={colors}>
          <Row>
            {(["read", "propose", "write"] as const).map((value) => (
              <Chip key={value} label={value} selected={writeMode === value} colors={colors} onPress={() => setWriteMode(value)} />
            ))}
          </Row>
          <Muted colors={colors}>Propose asks for approval before a change. Direct writes must name a PM project.</Muted>
        </SettingsBlock>
        <Row>{saveButton({ writeMode })}</Row>
      </>;
      break;
    case "scope":
      content = <ProfileProjects key={bot.id} scope={bot.pm} colors={colors} onUse={(pm) => saveBot({ pm })} />;
      break;
    case "skills":
      content = <BotSkills bot={bot} colors={colors} onOpenLibrary={onOpenLibrary} />;
      break;
    case "playbooks":
      content = <BotPlaybooks playbooks={bot.playbooks} colors={colors} onSave={(playbooks) => saveBot({ playbooks })} />;
      break;
    case "permissions":
      content = <>
      {!execution.remote && <Card colors={colors}>
        <Text style={{ color: colors.foreground, fontWeight: "600" }}>Coding handoffs</Text>
        <Muted colors={colors}>Allow this assistant to suggest coding sessions. Starting one always requires confirmation. Reopen the agent to update its tools.</Muted>
        <Button colors={colors} tone="secondary" disabled={saving}
          label={bot.codingSuggestions === false ? "Enable coding suggestions" : "Disable coding suggestions"}
          onPress={() => void save({ codingSuggestions: bot.codingSuggestions === false })} />
      </Card>}
      <BotPermissions bot={bot} colors={colors} onSave={async (next) => {
        if (!await saveBot(next)) throw new Error("Could not save permissions");
      }} /></>;
      break;
    case "connections":
      content = <>
        <Muted colors={colors}>{"Manage available servers and accounts in Settings → Plugins → Dovspace Bots → Tools & apps."}</Muted>
        {execution.remote ? <Muted colors={colors}>These grants are used only for runs on the plugin host, never on the remote host.</Muted> : null}
        <BotMcpConnections botId={bot.id} colors={colors} />
        <BotComposioAccess botId={bot.id} colors={colors} />
      </>;
      break;
    case "history":
      content = <BotHistoryPanel bot={bot} values={values} colors={colors}
        onRestore={async (entry) => saveBots(restoreBotSettingsVersion(values, bot.id, entry.id).bots)} />;
      break;
    case "memory":
      content = <MemoryPanel botId={bot.id} colors={colors} />;
      break;
    case "usage":
      content = <BotUsagePanel botId={bot.id} colors={colors} execution={execution} />;
      break;
    case "routines":
      content = <>
        {execution.remote ? <Muted colors={colors}>Routines still run on the plugin host.</Muted> : null}
        <RoutinesPanel bot={bot} values={values} colors={colors} saveBots={saveBots} onOpenChat={onOpenChat} />
      </>;
      break;
    case "proposals":
      content = <ProposalsPanel botId={bot.id} colors={colors} />;
      break;
    case "share":
      content = <BotSharePanel bot={bot} values={values} colors={colors} saveBots={saveBots} onImported={() => onPage(null)} />;
      break;
    case "manage":
      content = <SettingsBlock title="Manage assistant" colors={colors}>
        <NavRow colors={colors} icon="Pin" label={bot.pinned ? "Unpin" : "Pin"} onPress={() => { if (!saving) void save({ pinned: !bot.pinned }); }} />
        <NavRow colors={colors} icon={bot.archived ? "ArchiveRestore" : "Archive"} label={bot.archived ? "Restore" : "Archive"} onPress={() => { if (!saving) void save({ archived: !bot.archived }); }} />
        <BotOrganizationActions key={bot.id} bot={bot} values={values} colors={colors} saveBots={saveBots} onOpenBot={onOpenBot} />
        <NavRow colors={colors} icon="BookmarkPlus" label="Save as preset" onPress={() => {
          if (saving) return;
          setSaving(true);
          setFeedback(null);
          void saveBots(values.bots, { presets: [...values.presets, presetFromBot(bot)] }).then((ok) => {
            setFeedback({ page, error: !ok, text: ok ? "Preset saved. Find it under New assistant." : "Could not save the preset." });
          }).finally(() => setSaving(false));
        }} />
        <Row>
          <Button label={confirmDelete ? "Confirm deletion" : "Delete assistant"} colors={colors} tone="danger" disabled={saving} onPress={() => void remove()} />
          {confirmDelete ? <Button label="Cancel" colors={colors} tone="secondary" onPress={() => setConfirmDelete(false)} /> : null}
        </Row>
        {confirmDelete ? <Muted colors={colors}>Deleting removes this assistant from settings. Its folder and memory files stay on disk.</Muted> : null}
      </SettingsBlock>;
      break;
  }
  return (
    <>
      <PaneHeader colors={colors} compact={compact} title={section?.label ?? "Assistant profile"}
        onBack={section ? () => onPage("index") : compact ? () => onPage(null) : undefined}
        backLabel={section ? "Back to profile" : "Back to chat"}>
        {section || !compact ? <IconButton colors={colors} compact={compact} icon="X" label="Close assistant profile" onPress={() => onPage(null)} /> : null}
      </PaneHeader>
      <ScrollView key={page} style={{ flex: 1 }} keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: section ? 16 : 10, paddingBottom: 32, gap: section ? 16 : 12, width: "100%", maxWidth: 780, alignSelf: "center" }}>
        {error ? <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{error}</Text> : null}
        {content}
        {feedback?.page === page ? <Text accessibilityRole="alert" style={{ color: feedback.error ? colors.statusDanger : colors.statusSuccess, fontSize: 13 }}>{feedback.text}</Text> : null}
      </ScrollView>
    </>
  );
}

function SettingsBlock({ title, colors, children }: { title: string; colors: Colors; children: ReactNode }) {
  return (
    <View style={{ gap: 7 }}>
      <Muted colors={colors} style={{ paddingHorizontal: 3 }}>{title}</Muted>
      <Card colors={colors} style={{ gap: 12, padding: 14 }}>{children}</Card>
    </View>
  );
}
