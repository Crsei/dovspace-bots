import { useCoding } from "./coding";
import { getPaseoClient, useHosts, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { View } from "react-native";
import { attentionRpc, botDirectory, requestSummary, type ChatRequest } from "../shared/attention";
import type { Bot, Team } from "../shared/bot";
import { onlineExecutionHost, remotePrivateLabels } from "../shared/execution-target";
import { workKey, type WorkScope } from "../shared/work-scope";
import type { Preview } from "./conversation-list";
import { riskLabels } from "./attention-i18n";
import { isExecutionChat } from "./bot-execution";
import { workIssueText } from "./autonomy-i18n";
import { localizePhrase, messages } from "./i18n";
import { Button, Muted, NavRow, Row, Section, Text, type Colors } from "./ui";

interface AttentionProps {
  colors: Colors;
  host: { id: string; label: string };
  bots: Bot[];
  teams: Team[];
  previews: Readonly<Record<string, Preview>>;
  onChat(botId: string, agentId: string | null): void;
  onAgent(agentId: string): void;
  onTeam(scope: WorkScope, recordId?: string): void;
  onRoutines(botId: string): void;
}

const issueLabels = {
  failed: "Run failed", partial: "Partial run · Check writeback", unknown: "Writeback unconfirmed · Check the receipt first",
  "scope-stale": "Check project access", "skipped-busy": "Skipped while busy", "skipped-missed": "Missed scheduled time",
};
const warnings = {
  chats: "Some chat requests are unavailable.", handoffs: "Some handoff requests are unavailable.",
  teams: "Some team projects are unavailable.", routines: "Automation results are unavailable.",
};

// Keep the remote and installation snapshots independent. A slow or offline execution
// host must not block local approvals, and a previous host's links must never survive a switch.
function useSnapshot<T>(load: () => Promise<T>, revision: number) {
  const [saved, setSaved] = useState<{ load: typeof load; data: T | null }>();
  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const data = await load();
        if (active) setSaved({ load, data });
      } catch {
        if (active) setSaved({ load, data: null });
      } finally {
        if (active) timer = setTimeout(read, 15_000);
      }
    }
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [load, revision]);
  return saved?.load === load ? saved.data : undefined;
}

export function Attention({ colors, host, bots, teams, previews, onChat, onAgent, onTeam, onRoutines }: AttentionProps) {
  const { locale } = useTranslation(messages);
  const phrase = (text: string) => localizePhrase(text, locale);
  const list = useRpc(attentionRpc);
  const hosts = useHosts();
  const [revision, refresh] = useState(0);
  const live = useMemo(() => new Map(bots.filter(b => !b.archived).map(b => [b.id, b])), [bots]);
  const local = useSnapshot(useCallback(() => list({}), [list, live, teams]), revision);
  const remote = useSnapshot(useCallback(async () => {
    const requests: (ChatRequest & { remote: true })[] = [];
    const offline: string[] = [];
    for (const bot of live.values()) {
      if (bot.execution?.mode !== "remote-private") continue;
      const remoteId = bot.execution.hostId;
      const api = onlineExecutionHost(host.id, remoteId, hosts.find(h => h.serverId === remoteId), getPaseoClient);
      if (!api) { offline.push(bot.name); continue; }
      try {
        const pages = botDirectory(remotePrivateLabels(host.id, bot.id), options => api.agents.list(options));
        for await (const page of pages) for (const { agent } of page) {
          if (agent.internal || agent.archivedAt || !agent.pendingPermissions?.length || !isExecutionChat(agent.labels, bot.id, host.id)) continue;
          requests.push({ botId: bot.id, agentId: agent.id, scope: null, at: agent.updatedAt, remote: true,
            ...requestSummary(agent.pendingPermissions, agent.title ?? "") });
        }
      } catch { offline.push(bot.name); }
    }
    return { requests, offline };
  }, [live, hosts, host.id]), revision);
  function room(scope: WorkScope) {
    const team = teams.find(t => t.id === scope.teamId);
    const lead = team?.leadBotId && live.get(team.leadBotId);
    if (!team || !lead || lead.pm.workspaceId !== scope.workspaceId || !lead.pm.projectIds.includes(scope.projectId)) return null;
    const project = previews[workKey(scope)]?.projectName ?? `${phrase("Project name unavailable")} (${lead.pm.projectIds.indexOf(scope.projectId) + 1})`;
    return `${team.name} · ${project}`;
  }
  function openLocal(bot: Bot, agentId: string) {
    if (bot.execution?.mode === "remote-private") onAgent(agentId);
    else onChat(bot.id, agentId);
  }
  const failed = local === null || remote === null || !!remote?.offline.length || !!local?.unavailable.length;
  const requests = [...(local?.chats ?? []), ...(remote?.requests ?? [])].sort((a, b) => b.at.localeCompare(a.at));
  const coding = useCoding(host.id, true);
  const arrow = <Icon name="ChevronRight" size={16} color={colors.foregroundMuted} />;
  return <>
    {!!coding.data?.items.length && <Section title="Coding handoffs" colors={colors}>
      {coding.data.items.map(item => <NavRow key={item.id} colors={colors} dynamic label={item.source}
        icon="CodeXml" hint={item.target.directory} onPress={() => onChat(item.origin.botId, item.origin.agentId)} />)}
    </Section>}
    {local === undefined || remote === undefined ? <Muted colors={colors}>Checking conversations and runs…</Muted> : null}
    {failed && <View style={{ gap: 6 }}>
      {local === null && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Could not load chats, handoffs or runs. Check the connection and refresh.</Text>}
      {local?.unavailable.map(source => <Text key={source} accessibilityRole="alert" style={{ color: colors.statusWarning }}>{warnings[source]}</Text>)}
      {remote === null || remote?.offline.length ? <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Remote chat requests unavailable<Text translate={false}>{remote ? ` · ${remote.offline.join(", ")}` : ""}</Text></Text> : null}
      <Row><Button colors={colors} tone="secondary" label="Refresh" onPress={() => refresh(n => n + 1)} /></Row>
    </View>}
    {requests.length > 0 && <Section title="Questions and permissions" colors={colors}>
      {requests.map(item => {
        const bot = live.get(item.botId);
        const team = item.scope && room(item.scope);
        if (!bot || (item.scope && !team)) return null;
        const isRemote = "remote" in item;
        const direct = item.scope || (!isRemote && bot.execution?.mode === "remote-private");
        const next = [item.questions && `${phrase("Questions")}: ${item.questions}`, item.permissions && `${phrase("Permissions")}: ${item.permissions}`,
          direct && phrase("Review in Paseo"), new Date(item.at).toLocaleString(locale)].filter(Boolean).join(" · ");
        return <NavRow key={JSON.stringify([isRemote, bot.id, item.agentId])} colors={colors} compact dynamic icon={item.questions ? "MessageCircle" : "ShieldCheck"}
          label={[bot.name, team || item.title].filter(Boolean).join(" · ")} hint={next} trailing={arrow}
          onPress={() => direct ? onAgent(item.agentId) : onChat(bot.id, item.agentId)} />;
      })}
    </Section>}
    {!!local?.handoffs.length && <Section title="Handoff requests" colors={colors}>
      {local.handoffs.map(item => {
        const bot = live.get(item.botId), team = item.scope && room(item.scope);
        if (!bot || (item.scope && !team)) return null;
        const action = item.status === "dispatching" ? "Dispatch unconfirmed; do not repeat this request." : "Review handoff";
        return <NavRow key={item.approvalId} colors={colors} icon="ArrowRightLeft" compact dynamic trailing={arrow}
          label={`${bot.name} → ${live.get(item.targetBotId)?.name ?? phrase("Archived member")}`}
          hint={[phrase(action), team].filter(Boolean).join(" · ")}
          onPress={() => item.scope ? onTeam(item.scope) : openLocal(bot, item.agentId)} />;
      })}
    </Section>}
    {[true, false].map(autonomous => {
      const items = local?.confirmations.filter(item => item.recordId.startsWith("autonomy:") === autonomous);
      if (!items?.length) return null;
      const title = autonomous ? "Autonomous work" : "Team results to confirm";
      return <Section key={title} title={title} colors={colors}>
        {items.map(item => {
          const team = room(item.scope);
          const risks = item.risks?.map(kind => phrase(riskLabels[kind])).join(" · ");
          return team && <NavRow key={workKey(item.scope) + item.recordId} colors={colors} icon={autonomous ? "ListChecks" : "Users"} compact dynamic trailing={arrow}
            label={item.topic || phrase("Check the original discussion")} hintLines={autonomous ? 3 : 1}
            hint={[risks, team, live.get(item.botId)?.name ?? phrase("Archived member"), autonomous ? workIssueText(item.task, locale) : item.task].filter(Boolean).join(" · ")}
            onPress={() => onTeam(item.scope, item.recordId)} />;
        })}
      </Section>;
    })}
    {!!local?.routines.length && <Section title="Automation issues" colors={colors}>
      {local.routines.map(({ botId, routineId, status, startedAt, agentId }) => {
        const bot = live.get(botId), routine = bot?.routines.find(r => r.id === routineId);
        if (!bot || !routine) return null;
        return <View key={`${botId}:${routineId}`} style={{ gap: 4 }}>
          <Text translate={false} style={{ color: colors.foreground, fontWeight: "600" }}>{bot.name} · {routine.name}</Text>
          <Muted colors={colors}>{issueLabels[status]} · {new Date(startedAt).toLocaleString(locale)}</Muted>
          <Row>
            <Button label="Review automation" colors={colors} tone="secondary" onPress={() => onRoutines(botId)} />
            {agentId && <Button label="Open run chat" colors={colors} tone="secondary" onPress={() => openLocal(bot, agentId)} />}
          </Row>
        </View>;
      })}
    </Section>}
    {!failed && local && remote && !coding.data?.items.length && !requests.length && !local.handoffs.length && !local.confirmations.length && !local.routines.length
      ? <Muted colors={colors}>No chat requests, team confirmations or automation issues.</Muted> : null}
  </>;
}
