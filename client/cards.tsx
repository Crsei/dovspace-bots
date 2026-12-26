import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { View } from "react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Bot, Routine } from "../shared/bot";
import { pmEntityUrl, pmProjectUrl, pmWorkspaceUrl } from "../shared/pm-links";
import { botsPrivateRecordsRpc, type PrivateRecords } from "../shared/private-records";
import type { ChatItem, PrivateHandoff } from "../shared/private-chat";
import { ProposalReview } from "./proposal-review";
import { mergeProposalResult, proposalUrl } from "./proposal-state";
import { SavedHandoffApprovals } from "./bot-permissions";
import { SavedBotSetupProposals } from "./bot-setup";
import { SkillLearningCard } from "./skill-library";
import { Avatar } from "./avatar";
import { messages } from "./i18n";
import { Button, Card, Muted, Row, Section, Text, type Colors } from "./ui";

const handoffState: Record<PrivateHandoff["status"]["state"], string> = {
  running: "In progress", permission: "Needs permission", error: "Could not finish", finished: "Completed", archived: "Archived", busy: "Already busy",
};
const runState = {
  running: "In progress", succeeded: "Completed", failed: "Could not finish", partial: "Needs attention", canceled: "Canceled",
  "skipped-busy": "Skipped while busy", "skipped-missed": "Missed scheduled time", "scope-stale": "Check project access",
};
type Navigation = { pmBaseUrl: string | null; onOpenPm(url: string): void; onOpenAgent?(id: string): void };

type SavedPrivateCardsProps = Navigation & {
  bot: Bot; agentId: string; signal?: number; colors: Colors; allowApproval: boolean;
  bots: readonly Bot[];
  onOpenHandoff?(botId: string, agentId: string): void;
};

/** Reload from saved records, even when Paseo has discarded the corresponding plugin timeline rows. */
export function SavedPrivateCards(props: SavedPrivateCardsProps) {
  const { agentId, bot, colors, signal } = props;
  return <>
    <SavedPmAndHandoffCards {...props} />
    <SavedHandoffApprovals agentId={agentId} colors={colors} signal={signal} />
    <SavedBotSetupProposals botId={bot.id} agentId={agentId} colors={colors} signal={signal} />
  </>;
}

function SavedPmAndHandoffCards({ bot, bots, agentId, signal, colors, pmBaseUrl, onOpenPm, onOpenAgent, onOpenHandoff, allowApproval }: SavedPrivateCardsProps) {
  const { locale } = useTranslation(messages);
  const list = useRpc(botsPrivateRecordsRpc);
  const [saved, setSaved] = useState<PrivateRecords | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const version = ++generation.current;
    try {
      const next = await list({ botId: bot.id, agentId });
      if (version !== generation.current) return null;
      setSaved(next);
      setUnavailable(false);
      return next;
    } catch (error) {
      if (version === generation.current) { setUnavailable(true); setSaved(null); }
      throw error;
    }
  }, [list, bot.id, agentId]);
  useEffect(() => {
    const read = () => { void refresh().catch(() => {}); };
    read();
    const timer = setInterval(read, 15000);
    return () => { generation.current++; clearInterval(timer); };
  }, [refresh, signal]);
  const targetAction = (card: PrivateHandoff) => {
    const target = card.targetBotId && bots.find(candidate => candidate.id === card.targetBotId && !candidate.archived);
    if (target && target.execution?.mode !== "remote-private" && onOpenHandoff) {
      return () => onOpenHandoff(target.id, card.targetAgentId);
    }
    // Handoff records always belong to the installation host, not a bot's new remote channel.
    return onOpenAgent ? () => onOpenAgent(card.targetAgentId) : undefined;
  };
  const open = async (targetAgentId: string) => {
    const current = await refresh().catch(() => null);
    const card = current?.handoffs.find(record => record.targetAgentId === targetAgentId);
    if (card) targetAction(card)?.();
  };
  if (unavailable) return <Card colors={colors}><Muted colors={colors}>Could not load saved handoffs and requests. Check access and refresh.</Muted>
    <Button label="Refresh" colors={colors} compact tone="secondary" onPress={() => void refresh().catch(() => {})} /></Card>;
  if (!saved || (!saved.handoffs.length && !saved.proposals.length)) return null;
  return <Section title="Saved handoffs and requests" colors={colors}>
    {saved.handoffs.map(card => {
      const created = Date.parse(card.createdAt);
      return <Card key={card.targetAgentId} colors={colors} style={{ width: "100%", maxWidth: 454, borderLeftWidth: 3, borderLeftColor: colors.accent, padding: 14 }}>
        <Row>
          <Icon name="GitBranch" size={16} color={colors.accent} />
          <Text style={{ flexGrow: 1, color: colors.foreground, fontSize: 12, fontWeight: "700" }}>Bot handoff</Text>
          <Text style={{ color: colors.foregroundMuted, backgroundColor: colors.surface2, borderRadius: 4, paddingHorizontal: 6, paddingVertical: 2, fontSize: 12 }}>{handoffState[card.status.state]}</Text>
        </Row>
        {card.request ? <Text selectable translate={false} style={{ color: colors.foreground, fontSize: 16, lineHeight: 23, fontWeight: "600" }}>{card.request}</Text> : null}
        {card.status.reply ? <Text selectable translate={false} style={{ color: colors.foreground, lineHeight: 21 }}>{card.status.reply}</Text> : null}
        {Number.isFinite(created) ? <Muted colors={colors}>{new Date(created).toLocaleString(locale)}</Muted> : null}
        <View style={{ height: 1, backgroundColor: colors.border }} />
        <Row>
          <Avatar avatar={bot.avatar} size={22} />
          <Text translate={false} style={{ flexShrink: 1, color: colors.foregroundMuted, fontSize: 13 }}>{bot.name} → {card.targetName}</Text>
          {targetAction(card) ? <Button label="Open handed-off chat" colors={colors} compact tone="secondary" onPress={() => void open(card.targetAgentId)} /> : null}
        </Row>
      </Card>;
    })}
    {saved.proposals.map(p => {
      const url = proposalUrl(p, pmBaseUrl);
      return <ProposalReview key={p.id} colors={colors} proposal={p} onRefresh={async () => { await refresh(); }} allowApproval={allowApproval}
        onOpenTarget={url ? () => onOpenPm(url) : undefined}
        onChanged={updated => {
          generation.current++;
          setSaved(current => current && { ...current, proposals: mergeProposalResult(current.proposals, p.id, updated) });
        }} />;
    })}
  </Section>;
}

export function PluginTimelineCard({ item, colors, scope, onAddRoutine, pmBaseUrl, onOpenPm }: Pick<Navigation, "pmBaseUrl" | "onOpenPm"> & {
  item: ChatItem; colors: Colors; scope: Bot["pm"]; onAddRoutine(routine: Routine): Promise<void>;
}) {
  switch (item.type) {
    case "receipt": return <Card colors={colors}><Muted colors={colors}>{item.status === "succeeded" ? "Applied in PM" : "Result unconfirmed"}</Muted></Card>;
    case "note": return <Card colors={colors}><Text translate={false} style={{ color: colors.foreground }}>{item.text}</Text></Card>;
    case "run": return <Card colors={colors}><Text translate={false} style={{ color: colors.foreground, fontWeight: "700" }}>{item.routineName}</Text>
      <Muted colors={colors}>{runState[item.status]} · {new Date(item.startedAt).toLocaleString()}</Muted></Card>;
    case "routine": return <RoutineRequest colors={colors} routine={item.routine} onAdd={onAddRoutine} />;
    case "skill-learning": return <SkillLearningCard proposal={item.proposal} colors={colors} />;
    case "links": {
      if (!pmBaseUrl) return null;
      const card = item.card;
      if (scope.workspaceId !== card.workspaceId || (card.projectId && !scope.projectIds.includes(card.projectId))) return <Muted colors={colors}>This source is no longer in the bot’s project scope.</Muted>;
      return <Card colors={colors}><Text style={{ color: colors.foreground, fontWeight: "700" }}>PM sources</Text><Row>
        <Button label="Open workspace in PM" colors={colors} compact tone="secondary" onPress={() => onOpenPm(pmWorkspaceUrl(pmBaseUrl, card.workspaceId))} />
        {card.projectId ? <Button label="Open project in PM" colors={colors} compact tone="secondary" onPress={() => onOpenPm(pmProjectUrl(pmBaseUrl, card.workspaceId, card.projectId!))} /> : null}
        {card.links.map(link => {
          const project = link.projectId ?? card.projectId;
          if (project && !scope.projectIds.includes(project)) return null;
          return <Button key={`${link.kind}-${link.id}`} label={link.title && link.title !== link.id ? link.title : "View in PM"} colors={colors} compact
            onPress={() => onOpenPm(pmEntityUrl(pmBaseUrl, card.workspaceId, project, link.id))} />;
        })}
      </Row></Card>;
    }
    default: return null;
  }
}

function RoutineRequest({ colors, routine, onAdd }: { colors: Colors; routine: Routine; onAdd(routine: Routine): Promise<void> }) {
  const locked = useRef(false);
  const [state, setState] = useState<"ready" | "saving" | "saved" | "error">("ready");
  const add = async () => {
    if (locked.current) return;
    locked.current = true; setState("saving");
    try { await onAdd(routine); setState("saved"); } catch { locked.current = false; setState("error"); }
  };
  return <Card colors={colors}><Text style={{ color: colors.foreground, fontWeight: "700" }}>Routine proposal</Text>
    <Text translate={false} style={{ color: colors.foreground }}>{routine.name}</Text>
    <Text translate={false} style={{ color: colors.foreground }}>{routine.prompt}</Text>
    {state === "error" ? <Muted colors={colors}>Could not confirm the routine. Check the bot’s routines before adding it again.</Muted> : null}
    <Button label={state === "saved" ? "Saved" : "Add routine"} colors={colors} compact disabled={state === "saving" || state === "saved"} onPress={() => void add()} />
  </Card>;
}
