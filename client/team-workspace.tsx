import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import type { Bot, Team } from "../shared/bot";
import { scopeAllows } from "../shared/pm";
import { activeParticipantIds, teamBots, teamLogoOf } from "../shared/team";
import { RoomIdentityButton, useRoomIdentity } from "./room-participant";
import { workProjectsRpc, workKey, type WorkScope } from "../shared/work-scope";
import { TeamChat } from "./team-chat";
import { teamDraftKey } from "./team-draft";
import { TeamMembers } from "./teams";
import { DeliveryInbox, DeliveryPanel } from "./delivery";
import { TeamAvatar } from "./avatar";
import { roomProjectLabels, roomScopes, type Preview } from "./conversation-list";
import { ConversationHeading } from "./conversation-ui";
import { localizePhrase, messages } from "./i18n";
import { Button, IconButton, Muted, Row, Text, type Colors } from "./ui";

const views = [
  { id: "chat", label: "Chat", icon: "MessagesSquare" },
  { id: "autonomy", label: "Autonomous work", icon: "ListChecks" },
  { id: "work", label: "Working together", icon: "Workflow" },
  { id: "delivery", label: "Deliverables", icon: "PackageCheck" },
  { id: "members", label: "Members", icon: "Users" },
] as const;
export type TeamView = typeof views[number]["id"];
type Location = {
  route: string; scope?: WorkScope; view: TeamView; record?: string; autonomyId?: string;
  delivery?: { taskRef?: string; deliveryId?: string }; picked?: boolean;
};

export function TeamWorkspace({ teamId, teams, bots, colors, compact, initialScope, initialTask, deliveryId, hostId, getDraft, setDraft,
  onBack, onTeamMap = onBack, initialRecord, onScopeChange, onSaveTeams, onOpenBot, onOpenAgent }: {
  teamId: string; teams: Team[]; bots: Bot[]; colors: Colors; compact: boolean; initialScope?: WorkScope; initialTask?: string;
  deliveryId?: string; hostId: string; getDraft(key: string): string; setDraft(key: string, text: string): void; onBack(): void; onTeamMap?(): void;
  initialRecord?: string; onScopeChange?(scope: WorkScope): void;
  onSaveTeams?(teams: Team[]): Promise<boolean>; onOpenBot?(botId: string): void; onOpenAgent?(agentId: string): void;
}) {
  const { locale } = useTranslation(messages);
  const phrase = (text: string) => localizePhrase(text, locale);
  const projects = useRpc(workProjectsRpc), team = teams.find(t => t.id === teamId);
  const roster = useMemo(() => team ? teamBots(team, bots) : null, [team, bots]);
  const lead = roster?.lead;
  const scopes = useMemo(() => team ? roomScopes(team, bots) : [], [team, bots]);
  const [names, setNames] = useState<Record<string, string | null> | null>(null);
  const [picker, setPicker] = useState(false), [revision, refresh] = useState(0);
  const [narrow, setNarrow] = useState(compact);
  const stacked = compact || narrow;
  const route = JSON.stringify([hostId, teamId, initialScope && workKey(initialScope), initialRecord, initialTask, deliveryId]);
  const preferred = scopes.find(s => s.projectId === lead?.pm.defaultProjectId) ?? scopes[0];
  const initial = (): Location => {
    if (initialRecord?.startsWith("autonomy:")) {
      return { route, scope: initialScope, view: "autonomy", autonomyId: initialRecord.slice("autonomy:".length) };
    }
    const view = initialRecord?.startsWith("message:") ? "chat" : initialRecord ? "work" : initialTask || deliveryId ? "delivery" : "chat";
    return { route, scope: initialScope ?? preferred, view, record: initialRecord,
      delivery: view === "delivery" || initialTask || deliveryId ? { taskRef: initialTask, deliveryId } : undefined };
  };
  const [location, navigate] = useState(initial);
  // Reconcile navigation before children render. Never briefly open a record in the previous room.
  if (location.route !== route) {
    const localPick = location.picked && location.scope && initialScope && workKey(location.scope) === workKey(initialScope)
      && !initialRecord && !initialTask && !deliveryId;
    navigate(localPick ? { ...location, route, picked: false } : initial());
    setPicker(false);
  } else if (!location.scope && preferred) {
    navigate({ ...location, scope: preferred });
  }
  const { view, scope: chosen } = location;
  // An explicit or previously resolved target stays pinned even if the lead's defaults change.
  const scope = chosen && scopes.some(s => s.teamId === chosen.teamId && s.workspaceId === chosen.workspaceId && s.projectId === chosen.projectId) ? chosen : null;
  const members = useMemo(() => lead && scope && roster ? [lead, ...roster.members].filter(b => scopeAllows(b.pm, scope)) : [], [lead, scope, roster]);
  const viewer = useRoomIdentity(scope);
  const memberId = viewer?.member.id;
  const draftId = scope ? teamDraftKey(hostId, scope, memberId) : "";
  const listeners = useMemo(() => team ? activeParticipantIds(team, members) : [], [team, members]);
  const hasProjects = scopes.length > 0;
  useEffect(() => {
    if (!hasProjects) return;
    let live = true;
    setNames(null);
    void projects({ teamId }).then(({ projects: rows }) => {
      if (live) setNames(Object.fromEntries(rows.map(r => [workKey(r.scope), r.name])));
    }, () => { if (live) setNames({}); });
    return () => { live = false; };
  }, [teamId, lead?.updatedAt, projects, hasProjects, revision]);
  const projectNames = useMemo(() => roomProjectLabels(scopes, key => names?.[key],
    localizePhrase(names ? "Project name unavailable" : "Loading projects…", locale)), [scopes, names, locale]);
  function selectProject(next: WorkScope) {
    setPicker(false);
    if (scope && workKey(scope) === workKey(next)) return;
    navigate({ route, view, scope: next, picked: true, delivery: view === "delivery" ? {} : undefined });
    onScopeChange?.(next);
  }
  function selectView(next: TeamView) {
    navigate(old => ({ ...old, view: next, delivery: old.delivery ?? (next === "delivery" ? {} : undefined) }));
  }
  const title = team?.name ?? phrase("Team conversation");
  const project = scope ? projectNames.get(workKey(scope))! : phrase("Project scope unavailable");
  const subtitle = viewer ? `${project} · ${viewer.member.name} (PM)` : project;
  function heading(actions?: ReactNode, status?: string, back?: () => void, changeView = selectView) {
    return <>
      <ConversationHeading colors={colors} compact={stacked} title={title} badge="Group chat"
        subtitle={status ? `${subtitle} · ${phrase(status)}` : subtitle} onBack={back ?? onBack}
        avatar={<TeamAvatar logo={team ? teamLogoOf(team) : null} size={stacked ? 32 : 44} />}>
        {hasProjects && <IconButton colors={colors} compact={stacked} icon="FolderOpen" label="Choose project" onPress={() => setPicker(true)} />}
        {scope && <RoomIdentityButton key={workKey(scope)} scope={scope} colors={colors} compact={stacked} />}
        {actions}
      </ConversationHeading>
      <ScrollView horizontal accessibilityRole="tablist" showsHorizontalScrollIndicator={false}
        style={{ flexGrow: 0, flexShrink: 0, borderBottomWidth: 1, borderColor: colors.border }}
        contentContainerStyle={{ flexGrow: 1, paddingHorizontal: stacked ? 4 : 12 }}>
        {views.map(item => {
          if (viewer && (item.id === "delivery" || item.id === "members")) return null;
          const selected = item.id === currentView;
          return <Pressable key={item.id} accessibilityRole="tab" accessibilityState={{ selected }} accessibilityLabel={phrase(item.label)}
            onPress={() => changeView(item.id)} style={({ pressed }) => ({ flexGrow: 1, minWidth: 44, minHeight: 46, flexDirection: "row", gap: 6,
              paddingHorizontal: stacked ? 8 : 12, paddingVertical: 5, alignItems: "center", justifyContent: "center", borderBottomWidth: 2,
              borderBottomColor: selected ? colors.accent : "transparent", backgroundColor: pressed ? colors.surface1 : "transparent" })}>
            {!stacked && <Icon name={item.icon} size={16} color={selected ? colors.accent : colors.foregroundMuted} />}
            <Text style={{ color: selected ? colors.foreground : colors.foregroundMuted, fontSize: stacked ? 12 : 14,
              fontWeight: selected ? "600" : "500", textAlign: "center", flexShrink: 1 }}>{item.label}</Text>
          </Pressable>;
        })}
      </ScrollView>
    </>;
  }
  const currentView = viewer && (view === "members" || view === "delivery") ? "chat" : view;
  const memberList = team && <TeamMembers team={team} teams={teams} bots={bots} scope={scope} projectName={project}
    colors={colors} compact={stacked} onTeamMap={onTeamMap} onOpenBot={onOpenBot} onSaveTeams={onSaveTeams} />;
  return <View style={{ flex: 1, minHeight: 0, minWidth: 0, backgroundColor: colors.surface0 }}
    onLayout={({ nativeEvent }) => setNarrow(nativeEvent.layout.width < 680)}>
    {picker && <Modal title={phrase("Choose project")} open onOpenChange={setPicker}>
      <Modal.Content>
        {scopes.map(target => {
          const selected = !!scope && workKey(target) === workKey(scope);
          return <Pressable key={workKey(target)} accessibilityRole="button" accessibilityState={{ selected }} onPress={() => selectProject(target)}
            style={({ pressed }) => ({ minHeight: 48, padding: 10, gap: 10, flexDirection: "row", alignItems: "center", borderRadius: 8,
              backgroundColor: selected || pressed ? colors.surface2 : colors.surface1 })}>
            <Icon name={selected ? "Check" : "Folder"} color={selected ? colors.accent : colors.foregroundMuted} size={16} />
            <Text translate={false} style={{ flex: 1, color: colors.foreground }}>{projectNames.get(workKey(target))}</Text>
          </Pressable>;
        })}
        {names && scopes.some(s => !names[workKey(s)]) && <Button colors={colors} tone="secondary" label="Refresh" onPress={() => refresh(n => n + 1)} />}
      </Modal.Content>
    </Modal>}
    {viewer?.expired ? <>
      {heading()}
      <View style={{ padding: 16 }}>
        <Muted colors={colors}>Recheck your PM account and project access using Room identity.</Muted>
      </View>
    </> : scope && lead ? <TeamChat key={JSON.stringify([draftId, location.route, viewer?.expiresAt])} view={currentView} onView={selectView} scope={scope} colors={colors} compact={stacked}
      viewer={viewer} listeners={listeners}
      topicDrafts={{ get: root => getDraft(JSON.stringify(["topic", draftId, root])), set: (root, value) => setDraft(JSON.stringify(["topic", draftId, root]), value) }}
      members={members} directory={bots} leadRef={lead.id} recipient={`${title} · ${project}`} heading={heading} initialRecord={location.record}
      draft={getDraft(draftId)} onDraftChange={text => setDraft(draftId, text)} memberList={memberList}
      initialWorkId={location.autonomyId} onOpenAgent={viewer ? undefined : onOpenAgent}
      workDrafts={{ get: id => getDraft(JSON.stringify(["autonomy", draftId, id])), set: (id, value) => setDraft(JSON.stringify(["autonomy", draftId, id]), value) }}
      getClaim={id => getDraft(JSON.stringify(["claim", draftId, id]))} setClaim={(id, value) => setDraft(JSON.stringify(["claim", draftId, id]), value)}
      delivery={location.delivery && <DeliveryPanel scope={scope} colors={colors} compact={stacked} members={members} {...location.delivery} />}
      onOpenDelivery={(taskRef, deliveryId) => navigate(old => ({ ...old, view: "delivery", delivery: { taskRef, deliveryId } }))} /> : <>
      {heading()}
      {view === "members" && team ? memberList : <View style={{ padding: 16, gap: 12 }}>
        <Muted colors={colors}>{chosen ? "This conversation’s project is no longer in scope." : "Choose an active team lead and a PM project to open a conversation."}</Muted>
        <Row>
          {hasProjects && <Button label="Choose project" colors={colors} onPress={() => setPicker(true)} />}
          {team && <Button label="Review members" colors={colors} tone="secondary" onPress={() => selectView("members")} />}
          {lead && onOpenBot && <Button label="Open lead settings" colors={colors} tone="secondary" onPress={() => onOpenBot(lead.id)} />}
          <Button label="Team map" colors={colors} tone="secondary" onPress={onTeamMap} />
        </Row>
      </View>}
    </>}
  </View>;
}

export function TeamInboxProjects({ teams, bots, colors, previews, onOpen }: {
  teams: Team[]; bots: Bot[]; colors: Colors; previews: Readonly<Record<string, Preview>>;
  onOpen(scope: WorkScope, taskRef: string, deliveryId: string): void;
}) {
  const { locale } = useTranslation(messages);
  return <View style={{ gap: 16 }}>{teams.flatMap(team => {
    const scopes = roomScopes(team, bots);
    const labels = roomProjectLabels(scopes, key => previews[key]?.projectName, localizePhrase("Project name unavailable", locale));
    return scopes.map(scope => {
      const key = workKey(scope);
      return <DeliveryInbox key={key} scope={scope} source={`${team.name} · ${labels.get(key)}`} colors={colors} onOpen={onOpen} />;
    });
  })}</View>;
}
