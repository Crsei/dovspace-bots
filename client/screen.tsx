import { useRpc, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Platform, View, type LayoutChangeEvent } from "react-native";
import { botSettings, type Bot, type BotSettingsValues } from "../shared/bot";
import { draftKey } from "../shared/drafts";
import { executionChannel, LOCAL_EXECUTION_REQUIRED, remoteDraftKey } from "../shared/execution-target";
import { BOT_SETUP_PROMPT } from "../shared/bot-setup";
import { recordBotSettingsHistory } from "../shared/settings-history";
import { withoutBot } from "../shared/team";
import { botsStatusRpc, type BotsStatus } from "../shared/rpc";
import { Attention } from "./attention";
import { RiskInbox, useRiskInbox } from "./risk-inbox";
import { NewBotDialog } from "./new-bot";
import { AgentImportPanel } from "./agent-import";
import { directoryProject, type MemberProject } from "./project-members";
import { ChatBinding, ChatDraftContext, chatTargetKey, readChatTarget, useBinding } from "./chat-project";
import { useBotExecution } from "./bot-execution";
import { BOT_PAGES, BotSidebar, type BotPage } from "./bot-sidebar";
import { contactKey, conversationRows, roomScopes, samePreview, visibleRows, type ConversationRow, type Preview } from "./conversation-list";
import { BotPreviewSource, TeamPreviewSource } from "./conversation-sources";
import { PairContactDialog, PersonConversation, usePeople } from "./people-chat";
import type { PersonProfile } from "../shared/people-chat";
import { BotView, type BotSettingsPage } from "./bot-view";
import { useBotChatHistory, useBotDrafts, type ChatOrganization } from "./conversations";
import { localizePhrase, messages } from "./i18n";
import { changeChatList, chatListFor, DEFAULT_LIST_UI, orderedChats, pruneChatLists } from "./organization";
import { TeamsPanel } from "./teams";
import { TeamWorkspace, TeamInboxProjects } from "./team-workspace";
import { RoomIdentities } from "./room-participant";
import { workKey, type WorkScope } from "../shared/work-scope";
import { ProposalInbox } from "./inbox";
import { PmConnectionPanel } from "./pm-connection";
import { RoutineOverview } from "./routine-overview";
import { SkillLibrary } from "./skill-library";
import { Button, Chip, CompactLayout, Muted, PaneHeader, Row, Text } from "./ui";

const HOME = { view: "bots" } as const;
type BotRoute = { view: "bot"; botId: string; channel: string; agentId: string | null; page: BotSettingsPage | null; resume?: boolean };
type TeamRoute = {
  view: "teamWork"; teamId: string; scope?: WorkScope; taskRef?: string; deliveryId?: string;
  from?: "teams" | "inbox"; recordId?: string;
};
type Route = typeof HOME | { view: BotPage } | BotRoute | TeamRoute | { view: "person"; peer: PersonProfile };

type BotsScreenProps = PluginScreenProps & { Sidebar?: ComponentType<{ children: ReactNode }>; headerActions?: ReactNode; openReminders?: boolean; onConnections(): void };

export function BotsScreen(props: BotsScreenProps) {
  return <HostBotsScreen key={props.host.id} {...props} />;
}

function HostBotsScreen({ theme, layout, params, navigation, host, Sidebar, headerActions, onConnections, openReminders = false }: BotsScreenProps) {
  const settings = useSettings(botSettings);
  const { locale } = useTranslation(messages);
  const probePm = useRpc(botsStatusRpc);
  const [pmStatus, setPmStatus] = useState<BotsStatus | null>(null);
  const [route, setRoute] = useState<Route>(openReminders ? { view: "inbox" } : HOME);
  const [reminders, showReminders] = useState(openReminders);
  const riskInbox = useRiskInbox();
  const unreadRisks = riskInbox.snapshot?.alerts.length ?? 0;
  const checkingConnection = route.view === "connection";
  useEffect(() => {
    let active = true;
    setPmStatus(null);
    void probePm({}).then((result) => { if (active) setPmStatus(result); }).catch(() => {});
    return () => { active = false; };
  }, [probePm, checkingConnection]);
  const localPm = pmStatus?.local === true;
  const colors = theme.colors;
  const [returnTo, setReturnTo] = useState<Exclude<Route, BotRoute>>(HOME);
  const [creating, setCreating] = useState(false);
  const [localOnlyAction, setLocalOnlyAction] = useState(false);
  const [pairing, setPairing] = useState<boolean | string>(false);
  const [memberProject, selectMemberProject] = useState<MemberProject>();
  const people = usePeople(host.id);
  const [previews, setPreviews] = useState<Record<string, Preview>>({});
  const publish = useCallback((key: string, preview: Preview) => {
    setPreviews(old => samePreview(old[key], preview) ? old : { ...old, [key]: preview });
  }, []);
  const autoOpened = useRef(false);
  const lastRoom = useRef(new Map<string, WorkScope>());
  useEffect(() => {
    if (route.view === "teamWork" && route.scope) lastRoom.current.set(route.teamId, route.scope);
  }, [route]);
  const [width, setWidth] = useState(0);
  const [organizationSaving, setOrganizationSaving] = useState(false);
  const [organizationError, setOrganizationError] = useState<string | null>(null);
  const compact = layout.compact || (!Sidebar && width > 0 && width < 720);
  const split = !compact && width >= 1100;
  const values = settings.status === "ready" ? settings.values : null;
  const bot = route.view === "bot" ? values?.bots.find((entry) => entry.id === route.botId) : undefined;
  const botRoute = bot && route.view === "bot" ? route : null;
  const execution = useBotExecution(bot?.execution, host);
  const activeAgentId = botRoute?.channel === execution.channel ? botRoute.agentId : null;
  const page = BOT_PAGES.find(({ id }) => id === route.view);
  const history = useBotChatHistory(bot?.id ?? null, execution);
  useEffect(() => {
    if (!botRoute?.resume || history.loading || history.error) return;
    let latest: (typeof history.chats)[number] | undefined;
    for (const chat of history.chats) if (!chat.archived && (!latest || chat.updatedAt > latest.updatedAt)) latest = chat;
    setRoute(current => current === botRoute ? { ...botRoute, resume: false, agentId: latest?.id ?? null } : current);
  }, [botRoute, history.chats, history.loading, history.error]);
  const listUi = values?.ui ?? DEFAULT_LIST_UI;
  const botId = bot?.id ?? null;
  const rows = useMemo(() => values ? conversationRows(host.id, values.bots, values.teams, people.contacts, previews, listUi, botId) : [], [values, people.contacts, previews, listUi, botId, host.id]);
  const remoteHostId = execution.remote?.hostId;
  const organizedChats = useMemo(() => {
    if (!botId) return null;
    const list = chatListFor(listUi, botId, history.chats, remoteHostId);
    const order = remoteHostId ? list.remoteOrder ?? "activity" : listUi.chatOrder;
    return { chats: orderedChats(history.chats, list, order), pinned: new Set(list.pinned), order };
  }, [botId, history.chats, listUi, remoteHostId]);
  const drafts = useBotDrafts();
  const { get: getDraft, set: setDraft } = drafts;
  const chatDraftKey = bot ? execution.remote
    ? remoteDraftKey(host.id, execution.remote.hostId, bot.id, activeAgentId)
    : draftKey(bot.id, activeAgentId) : null;
  const binding = useBinding(botId ?? "", execution.remote ? null : activeAgentId);
  const prefill = params.pmQuery ? `/pm ${params.pmQuery}` : params.learn ? `/learn ${params.learn}` : null;
  const requestedBot = params.botId ?? null;
  const request = prefill || requestedBot ? JSON.stringify([requestedBot, prefill]) : null;
  const handledRequest = useRef<string | null>(null);

  useEffect(() => {
    if (!request) {
      handledRequest.current = null;
      return;
    }
    if (!values || handledRequest.current === request) return;
    const target = requestedBot
      ? values.bots.find((entry) => entry.id === requestedBot)
      : (prefill ? values.bots.find((entry) => !entry.archived && entry.execution?.mode !== "remote-private") : undefined)
        ?? values.bots.find((entry) => !entry.archived) ?? values.bots[0];
    if (!target) return;
    handledRequest.current = request;
    if (prefill) {
      if (target.execution?.mode === "remote-private") setLocalOnlyAction(true);
      else {
        setDraft(chatTargetKey(executionChannel(host.id, target.execution), target.id), "");
        setDraft(draftKey(target.id, null), prefill);
      }
    }
    setReturnTo(HOME);
    setRoute({ view: "bot", botId: target.id, channel: executionChannel(host.id, target.execution), agentId: null, page: null });
  }, [host.id, prefill, request, requestedBot, setDraft, values]);

  useEffect(() => {
    if (!botId) return;
    setRoute((current) => current.view === "bot" && current.botId === botId && current.channel !== execution.channel
      ? { ...current, channel: execution.channel, agentId: null } : current);
  }, [botId, execution.channel]);

  const saveBots = async (nextBots: Bot[], patch: Partial<BotSettingsValues> = {}): Promise<boolean> => {
    if (settings.status !== "ready") return false;
    const ids = new Set(nextBots.map((entry) => entry.id));
    const teams = patch.teams ?? settings.values.bots.reduce(
      (current, entry) => ids.has(entry.id) ? current : withoutBot(current, entry.id),
      settings.values.teams,
    );
    const ui = patch.ui ?? settings.values.ui;
    const values = recordBotSettingsHistory(settings.values, {
      ...settings.values, ...patch, bots: nextBots, teams, ...(ui && { ui: pruneChatLists(ui, ids) }),
    });
    return settings.save(values, settings.revision);
  };

  const saveListUi = async (ui: BotSettingsValues["ui"] | null, bots = values?.bots) => {
    if (!values || organizationSaving) return;
    setOrganizationSaving(true);
    setOrganizationError(null);
    try {
      if (!ui || !bots || !await saveBots(bots, { ui })) throw new Error();
    } catch {
      setOrganizationError("Could not update organization.");
    } finally {
      setOrganizationSaving(false);
    }
  };
  let chatOrganization: ChatOrganization | undefined;
  if (bot && organizedChats) {
    const change = (operation: Parameters<typeof changeChatList>[3]) => {
      if (!history.loading && !history.error) void saveListUi(changeChatList(listUi, bot.id, history.chats, operation, remoteHostId));
    };
    chatOrganization = {
      ...organizedChats,
      busy: organizationSaving || history.loading || !!history.error,
      error: organizationError,
      toggleOrder: () => change({ kind: "order" }),
      togglePin: (id) => change({ kind: "pin", id }),
      move: (id, direction) => change({ kind: "move", id, direction }),
    };
  }

  const openBot = (botId: string, settingsPage: BotSettingsPage | null = null) => {
    if (route.view !== "bot") setReturnTo(route.view === "person" ? HOME : route);
    const channel = executionChannel(host.id, values?.bots.find((entry) => entry.id === botId)?.execution);
    setRoute({
      view: "bot", botId, page: settingsPage, channel,
      agentId: route.view === "bot" && route.botId === botId && route.channel === channel ? route.agentId : null,
    });
  };
  const openChat = (botId: string, agentId: string | null) => {
    if (route.view !== "bot") setReturnTo(route.view === "person" ? HOME : route);
    const channel = executionChannel(host.id, values?.bots.find((entry) => entry.id === botId)?.execution);
    setRoute((current) => ({
      view: "bot", botId, agentId, channel,
      page: current.view === "bot" && current.botId === botId && split ? current.page : null,
    }));
  };
  const leaveBot = () => setRoute(returnTo);
  const measure = (event: LayoutChangeEvent) => setWidth(event.nativeEvent.layout.width);
  const personDraftKey = route.view === "person" && people.profile ? JSON.stringify(["person", host.id, people.profile.id, route.peer.id]) : null;
  const openConversation = (row: ConversationRow, fresh = false) => {
    autoOpened.current = true;
    if (row.kind === "bot") {
      if (!fresh && route.view === "bot" && route.botId === row.bot.id) return;
      if (!fresh && (!row.ready || row.unavailable)) setRoute({ view: "bot", botId: row.bot.id, channel: executionChannel(host.id, row.bot.execution), agentId: null, page: null, resume: true });
      else openChat(row.bot.id, fresh ? null : row.agentId ?? null);
      setReturnTo(HOME);
    } else if (row.kind === "group") setRoute({ view: "teamWork", teamId: row.team.id, scope: row.scope });
    else setRoute({ view: "person", peer: row.person });
  };
  useEffect(() => {
    if (autoOpened.current || request || creating || pairing || route.view !== "bots" || compact || !width || !people.ready || !rows.length || rows.some(r => !r.ready)) return;
    const first = visibleRows(rows, "bot", "", false).find(r => r.kind === "bot" && !r.unavailable && !r.bot.archived);
    if (first) openConversation(first);
  }, [rows, people.ready, compact, creating, pairing, width, route.view, request]);

  if (!values) {
    return (
      <View onLayout={measure} style={{ flex: 1, backgroundColor: colors.surface0 }}>
        <PaneHeader colors={colors} compact={compact} title="Bots">{headerActions}</PaneHeader>
        <Muted colors={colors} style={{ padding: 20 }}>{settings.status === "loading" ? "Loading settings…" : "Bot settings unavailable. Check the host connection."}</Muted>
      </View>
    );
  }

  // An existing chat's binding takes precedence over the directory picker. While it
  // is unknown, never show a different project's people under that conversation.
  const canReadMembers = localPm && Platform.OS === "web" && !execution.remote
    && !botRoute?.resume && (!activeAgentId || !!binding.data);
  let linked: MemberProject | undefined;
  if (route.view === "teamWork") linked = route.scope;
  else if (bot && canReadMembers) {
    if (activeAgentId && binding.data?.target) linked = { ...binding.data.target, projectName: binding.data.projectName };
    if (!activeAgentId) linked = readChatTarget(getDraft(chatTargetKey(execution.channel, bot.id))) ?? undefined;
  }
  const directory = canReadMembers ? {
    linked,
    browsing: memberProject ?? directoryProject(bot, values.bots),
    select: selectMemberProject,
    pair: (name: string) => setPairing(name),
  } : undefined;
  const sidebar = (
    <BotSidebar colors={colors} compact={compact} docked={!!Sidebar} directory={directory} rows={rows}
      page={page?.id ?? null} headerActions={headerActions} unreadRisks={unreadRisks}
      chats={{ host, listUi, getDraft, personId: people.profile?.id, saving: organizationSaving,
        current: bot ? { botId: bot.id, agentId: activeAgentId, history } : undefined,
        select: (id, chat) => { autoOpened.current = true; openChat(id, chat); setReturnTo(HOME); },
        settings: id => { autoOpened.current = true; openBot(id, "index"); },
        pin: item => void saveListUi(listUi, values.bots.map(b => b.id === item.id ? { ...b, pinned: !b.pinned, updatedAt: new Date().toISOString() } : b)),
      }}
      selectedKey={bot ? contactKey("bot", bot.id) : route.view === "teamWork" ? (route.scope ? workKey(route.scope) : contactKey("group", route.teamId)) : route.view === "person" ? contactKey("person", route.peer.id) : undefined}
      peopleError={people.failed} hasArchived={values.bots.some(b => b.archived)} showArchived={listUi.showArchived}
      manualOrder={listUi.botOrder === "manual"} organizationSaving={organizationSaving} organizationError={organizationError}
      onToggleArchived={() => void saveListUi({ ...listUi, showArchived: !listUi.showArchived })}
      onToggleBotOrder={() => void saveListUi({ ...listUi, botOrder: listUi.botOrder === "manual" ? "name" : "manual" })}
      onPage={view => { autoOpened.current = true; setRoute({ view }); }} onHome={() => { if (compact || page) setRoute(HOME); }}
      onCreate={() => setCreating(true)} onOpen={openConversation} onPeople={() => setPairing(true)} />
  );
  return (
    <CompactLayout.Provider value={compact}>
    <RoomIdentities hostId={host.id} local={localPm}>
    <View onLayout={measure} style={{ flex: 1, minHeight: 0, flexDirection: "row", backgroundColor: colors.surface0 }}>
      {rows.map(row => row.kind === "bot" ? <BotPreviewSource key={row.key} host={host} bot={row.bot} publish={publish} /> : null)}
      {values.teams.map(team => <TeamPreviewSource key={team.id} teamId={team.id} scopes={roomScopes(team, values.bots)} inbox={page?.id === "inbox"} publish={publish} />)}
      {Sidebar ? <Sidebar>{sidebar}</Sidebar> : (
        <View style={{ display: compact && (botRoute || page || route.view === "teamWork" || route.view === "person") ? "none" : "flex",
          ...(compact ? { flex: 1 } : { width: 310, flexShrink: 0 }) }}>
          {sidebar}
        </View>
      )}
      {bot && botRoute?.resume ? (
        <View style={{ flex: 1, padding: 16, gap: 8 }}>
          <PaneHeader colors={colors} compact={compact} dynamicTitle title={bot.name} onBack={compact ? leaveBot : undefined} />
          <Muted colors={colors}>{history.error ? "Conversation unavailable" : "Loading…"}</Muted>
          {history.error && <Row><Button colors={colors} label="Refresh" onPress={history.refresh} /><Button colors={colors} tone="secondary" label="Bot settings" onPress={() => openBot(bot.id, "index")} /></Row>}
        </View>
      ) : bot && botRoute && chatDraftKey ? (
        <ChatBinding.Provider value={binding}>
        <ChatDraftContext.Provider value={drafts}>
        <BotView key={bot.id} bot={bot} values={values} colors={colors} compact={compact} split={split} execution={execution}
          pmStatus={pmStatus}
          page={botRoute.page} onPage={(next) => setRoute((current) => current.view === "bot" ? { ...current, page: next } : current)}
          onBack={compact ? leaveBot : undefined} onDeleted={leaveBot} saveBots={saveBots}
          onOpenBot={openBot} onOpenHandoff={openChat} chatOrganization={chatOrganization}
          agentId={activeAgentId} history={history} onSelectChat={(id) => openChat(bot.id, id)}
          onStartChat={(id) => {
            history.refresh();
            setRoute((current) => current.view === "bot" && current.botId === bot.id && current.channel === execution.channel && !current.agentId
              ? { ...current, agentId: id }
              : current);
          }}
          draft={getDraft(chatDraftKey)} onDraftChange={(text) => setDraft(chatDraftKey, text)}
          onSetup={() => {
            if (execution.remote) { setLocalOnlyAction(true); return; }
            setDraft(chatTargetKey(execution.channel, bot.id), "");
            const key = draftKey(bot.id, null);
            if (!getDraft(key).trim()) setDraft(key, localizePhrase(BOT_SETUP_PROMPT, locale));
            setRoute({ view: "bot", botId: bot.id, channel: execution.channel, agentId: null, page: null });
          }}
          onOpenLibrary={() => setRoute({ view: "skills" })}
          onOpenAgent={navigation ? (agentId) => navigation.openAgent({ agentId, serverId: execution.remote?.hostId ?? host.id }) : undefined}
          onOpenLocalAgent={navigation ? (agentId) => navigation.openAgent({ agentId, serverId: host.id }) : undefined} />
        </ChatDraftContext.Provider>
        </ChatBinding.Provider>
      ) : route.view === "person" && people.token && people.profile && personDraftKey ? (
        <PersonConversation key={personDraftKey} colors={colors} compact={compact}
          profile={people.profile} peer={route.peer} token={people.token} latestSequence={people.contacts.find(p => p.id === route.peer.id)?.latestSequence}
          draft={getDraft(personDraftKey)} onDraft={text => setDraft(personDraftKey, text)}
          refreshContacts={people.refresh} onBack={compact ? () => setRoute(HOME) : undefined} />
      ) : route.view === "person" ? (
        <View style={{ flex: 1, padding: 16, gap: 10 }}><Muted colors={colors}>{people.failed ? "Contacts could not be refreshed." : "Loading…"}</Muted>
          <Button colors={colors} label="Refresh" onPress={people.refresh} /><Button colors={colors} label="Back" tone="secondary" onPress={() => setRoute(HOME)} /></View>
      ) : route.view === "teamWork" ? (
        <TeamWorkspace key={JSON.stringify([host.id,route.teamId])} teamId={route.teamId}
          initialRecord={route.recordId}
          onOpenAgent={navigation ? agentId => navigation.openAgent({ agentId, serverId: host.id }) : undefined}
          onSaveTeams={teams => saveBots(values.bots, { teams })} onOpenBot={id => openBot(id, "index")}
          onScopeChange={scope => setRoute({ view: "teamWork", teamId: scope.teamId, scope, from: route.from })}
          hostId={host.id} bots={values.bots} teams={values.teams} colors={colors} compact={compact} initialScope={route.scope}
          initialTask={route.taskRef} deliveryId={route.deliveryId} getDraft={getDraft} setDraft={setDraft}
          onTeamMap={() => setRoute({ view: "teams" })} onBack={() => setRoute(route.from ? { view: route.from } : HOME)} />
      ) : page ? (
        <View style={{ flex: 1, minWidth: 0 }}>
          <PaneHeader colors={colors} compact={compact} title={page.label} onBack={compact ? () => setRoute(HOME) : undefined} />
          <ScrollView key={page.id} style={{ flex: 1 }} keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ padding: compact ? 12 : 22, gap: 16, width: "100%", maxWidth: 880, alignSelf: "center" }}>
            {page.id === "imports" && <AgentImportPanel colors={colors} hostName={host.label} bots={values.bots} defaults={values.defaults}
              onConnections={onConnections} onLibrary={() => setRoute({ view: "skills" })}
              onCreate={async next => {
                if (!await saveBots([...values.bots, next])) return false;
                openBot(next.id);
                return true;
              }}
              onDraft={(id, text) => {
                const target = values.bots.find(b => b.id === id && !b.archived && b.execution?.mode !== "remote-private");
                if (!target || !drafts.ready || getDraft(draftKey(id, null)).trim()) return false;
                setDraft(chatTargetKey(executionChannel(host.id, target.execution), id), "");
                setDraft(draftKey(id, null), text);
                openChat(id, null);
                return true;
              }} />}
            {page.id === "teams" ? <TeamsPanel teams={values.teams} bots={values.bots} defaults={values.defaults} localPm={localPm} colors={colors} stacked={compact || width < 820}
              onTeam={teamId => setRoute({ view: "teamWork", teamId, scope: lastRoom.current.get(teamId), from: "teams" })}
              onSave={(teams) => saveBots(values.bots, { teams })} onOpenBot={openBot}
              onImported={(bots, teams) => saveBots([...values.bots, ...bots], { teams: [...values.teams, ...teams] })} /> : null}
            {page.id === "routines" ? <RoutineOverview bots={values.bots} colors={colors} onCreateBot={() => setCreating(true)} onOpen={(botId) => openBot(botId, "routines")} /> : null}
            {page.id === "inbox" && <Row>
              <Chip colors={colors} label="All pending" selected={!reminders} onPress={() => showReminders(false)} />
              <Chip colors={colors} label={`${localizePhrase("Risk reminders", locale)}${unreadRisks ? ` · ${unreadRisks}` : ""}`} selected={reminders}
                onPress={() => { showReminders(true); void riskInbox.refresh(); }} />
            </Row>}
            {page.id === "inbox" && reminders && <RiskInbox inbox={riskInbox} colors={colors} teams={values.teams} previews={previews}
              onOpen={({ scope, target }) => setRoute({ view: "teamWork", teamId: scope.teamId, scope, from: "inbox",
                ...(target.kind === "work" ? { recordId: `autonomy:${target.workId}` } : { taskRef: target.taskRef, deliveryId: target.deliveryId }) })} />}
            {page.id === "inbox" && !reminders && <Attention host={host} colors={colors} bots={values.bots} teams={values.teams} previews={previews} onChat={openChat}
              onAgent={agentId => navigation?.openAgent({ agentId, serverId: host.id })}
              onTeam={(scope, recordId) => setRoute({ view: "teamWork", teamId: scope.teamId, scope, recordId, from: "inbox" })}
              onRoutines={id => openBot(id, "routines")} />}
            {page.id === "skills" ? <SkillLibrary colors={colors} /> : null}
            {page.id === "inbox" && !reminders ? <ProposalInbox colors={colors} bots={values.bots} onOpenBot={(botId) => openBot(botId, "proposals")} /> : null}
            {page.id === "inbox" && !reminders ? <TeamInboxProjects bots={values.bots} teams={values.teams} colors={colors} previews={previews}
              onOpen={(scope,taskRef,deliveryId)=>setRoute({view:"teamWork",teamId:scope.teamId,scope,taskRef,deliveryId,from:"inbox"})}/> : null}
            {page.id === "connection" ? <PmConnectionPanel colors={colors} /> : null}
          </ScrollView>
        </View>
      ) : !compact ? (
        <View style={{ flex: 1, minWidth: 0 }}>
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 28, gap: 12 }}>
            <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: 21, fontWeight: "600", textAlign: "center" }}>{botId || rows.some(r => r.kind === "bot") ? "Choose an assistant" : "What would you like help with?"}</Text>
            <Muted colors={colors} style={{ textAlign: "center", maxWidth: 390 }}>Give an assistant a role like research or testing. Start a conversation now and connect a project when you need it.</Muted>
            <Button label="New assistant" colors={colors} onPress={() => setCreating(true)} />
          </View>
        </View>
      ) : null}
      {pairing && <PairContactDialog member={typeof pairing === "string" ? pairing : undefined} colors={colors} token={people.token} profile={people.profile} deviceReady={people.settings.status === "ready"}
        saveToken={people.saveToken} refresh={people.refresh} onClose={() => setPairing(false)}
        onPaired={peer => { autoOpened.current = true; setPairing(false); setRoute({ view: "person", peer }); }} />}
      {localOnlyAction ? <Modal title={localizePhrase("Local execution required", locale)} open
        onOpenChange={(open) => { if (!open) setLocalOnlyAction(false); }}>
        <Modal.Content>
          <Muted colors={colors}>{LOCAL_EXECUTION_REQUIRED}</Muted>
          <Button colors={colors} label="Close" onPress={() => setLocalOnlyAction(false)} />
        </Modal.Content>
      </Modal> : null}
      {creating ? <NewBotDialog
        key={host.id}
        colors={colors}
        defaults={values.defaults}
        bots={values.bots}
        presets={values.presets}
        onDeletePreset={(id) => saveBots(values.bots, { presets: values.presets.filter((preset) => preset.id !== id) })}
        localPm={localPm}
        onClose={() => setCreating(false)}
        onSaveDefaults={async (defaults) => settings.status === "ready"
          && settings.save({ ...settings.values, defaults }, settings.revision)}
        onSave={async (bot) => {
          if (!await saveBots([...values.bots, bot])) return false;
          setCreating(false);
          openBot(bot.id);
          return true;
        }}
      /> : null}
    </View>
    </RoomIdentities>
    </CompactLayout.Provider>
  );
}
