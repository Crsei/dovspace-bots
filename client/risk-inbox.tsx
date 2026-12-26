import { useRpc, useSubscription, useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { AppState, View } from "react-native";
import type { Team } from "../shared/bot";
import { acknowledgeRiskRpc, riskChanges, riskInboxRpc, type RiskAlert, type RiskType } from "../shared/risk-watch";
import { workKey } from "../shared/work-scope";
import { riskLabels } from "./attention-i18n";
import type { Preview } from "./conversation-list";
import { localizePhrase, messages } from "./i18n";
import { watchTime } from "./risk-watch";
import { Button, Muted, NavRow, Row, Text, type Colors } from "./ui";

const reasons: Record<RiskType, string> = {
  ...riskLabels, stale: "PM task version changed", overdue: "Review overdue", regression: "Open regressions",
};

interface InboxState {
  snapshot?: { alerts: RiskAlert[]; unavailable: boolean };
  failed: boolean;
  refresh(): Promise<unknown>;
}

/** One installation owns its query cache. A change is an invalidation, never a title or a permission grant. */
export function useRiskInbox(): InboxState {
  const list = useRpc(riskInboxRpc);
  const stream = useSubscription(riskChanges, {}, () => { void refresh(); });
  const { data, isError, refetch: refresh } = useQuery({
    queryKey: ["team-risk-inbox"], queryFn: () => list({}), retry: false,
    enabled: stream.status !== "connecting",
    gcTime: 0,
    // Recheck access to visible titles even if a PM revocation produces no room event.
    refetchInterval: query => stream.status !== "live" || query.state.data?.alerts.length || query.state.data?.unavailable ? 30_000 : false,
  });
  useEffect(() => {
    const sub = AppState.addEventListener("change", state => { if (state === "active") void refresh(); });
    return () => sub.remove();
  }, [refresh]);
  const failed = isError || stream.status === "error" || stream.status === "closed";
  const snapshot = isError || stream.status === "connecting" ? undefined : data;
  return { snapshot, failed, refresh };
}

export function RiskCount({ colors, count }: {colors: Colors; count: number}) {
  const { locale } = useTranslation(messages);
  if (!count) return null;
  return <View accessibilityLabel={`${localizePhrase("Unread risk reminders", locale)}: ${count}`}
    style={{ minWidth: 18, height: 18, borderRadius: 9, backgroundColor: colors.accent, paddingHorizontal: 5, alignItems: "center", justifyContent: "center" }}>
    <Text translate={false} style={{ color: colors.accentForeground, fontSize: 11, fontWeight: "600" }}>{count > 99 ? "99+" : count}</Text>
  </View>;
}

export function RiskInbox({ inbox, colors, teams, previews, onOpen }: {
  inbox: InboxState; colors: Colors; teams: Team[]; previews: Readonly<Record<string, Preview>>;
  onOpen(alert: RiskAlert): void;
}) {
  const { locale } = useTranslation(messages);
  const acknowledge = useRpc(acknowledgeRiskRpc);
  const { snapshot, failed, refresh } = inbox;
  const mark = useMutation({
    mutationFn: ({scope, alertId}: RiskAlert) => acknowledge({scope, alertId}), retry: false,
    onSettled: () => refresh(),
  });
  return <View style={{ gap: 12 }}>
    <Row style={{ justifyContent: "space-between" }}>
      <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: 16, fontWeight: "600" }}>Unread risk reminders</Text>
      <Button colors={colors} compact tone="secondary" label="Refresh" onPress={() => { void refresh(); }} />
    </Row>
    {failed || snapshot?.unavailable ? <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Some reminders are unavailable. Check the host and project access.</Text> : !snapshot ? <Muted colors={colors}>Loading…</Muted> :
      !snapshot.alerts.length ? <Muted colors={colors}>No unread reminders. Set up background checks in Team lessons & risks.</Muted> : null}
    {!!snapshot?.alerts.length && <Muted colors={colors}>Marking a reminder seen updates all devices on this host. It does not resolve the underlying work.</Muted>}
    {mark.isError && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Could not mark this reminder seen. Refresh and check access.</Text>}
    {mark.data?.acknowledged === false && <Muted colors={colors}>The reminder changed. Review the current list.</Muted>}
    {snapshot?.alerts.map(alert => {
      const team = teams.find(t => t.id === alert.scope.teamId);
      const project = previews[workKey(alert.scope)]?.projectName;
      const details = [team?.name, project || alert.scope.projectId, watchTime(alert.at, locale)].join(" · ");
      return <View key={alert.alertId} style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 12, gap: 4 }}>
        <Row style={{ gap: 6 }}>
          <Icon name="TriangleAlert" size={15} color={colors.statusWarning} />
          <Text translate={false} style={{ color: colors.statusWarning, fontWeight: "500", flexShrink: 1, fontSize: 13 }}>{alert.reasons.map(r => localizePhrase(reasons[r], locale)).join(" · ")}</Text>
        </Row>
        <NavRow icon={alert.target.kind === "work" ? "ListChecks" : "Package"} colors={colors} dynamic label={alert.title} hint={details} hintLines={2}
          trailing={<Icon name="ChevronRight" size={16} color={colors.foregroundMuted} />} onPress={() => onOpen(alert)} />
        <Row style={{ justifyContent: "flex-end" }}>
          <Button compact colors={colors} tone="secondary" label="Mark seen" disabled={mark.isPending} onPress={() => mark.mutate(alert)} />
        </Row>
      </View>;
    })}
  </View>;
}
