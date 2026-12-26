import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { View } from "react-native";
import type { Bot } from "../shared/bot";
import { intervals, riskWatchRpc, type RiskReceipt, type WatchCommand, type WatchOptions } from "../shared/risk-watch";
import type { TeamFollowupSnapshot } from "../shared/team-followup";
import type { WorkScope } from "../shared/work-scope";
import { localizePhrase, messages } from "./i18n";
import { Button, Card, Chip, Muted, Row, Text, type Colors } from "./ui";

const periods: Record<WatchOptions["interval"], string> = {
  15: "Every 15 minutes", 60: "Hourly", 360: "Every 6 hours", 1440: "Every 24 hours",
};
const destinations = { inbox: "Needs you only", devices: "Needs you + device push" };
const outcomes: Record<RiskReceipt["notification"], string> = {
  none: "No new reminders", muted: "Saved to inbox · push muted", inbox: "Saved to inbox",
  submitted: "Device push requested", unavailable: "Saved to inbox · push unavailable",
};
const muteOptions = [1, 8, 24] as const;
const muteLabels = { 1: "1 hour", 8: "8 hours", 24: "24 hours" };
const defaults: WatchOptions = { interval: 60, botRef: null, destination: "inbox", staleEvidence: false };

export function watchTime(at: string, locale: string) {
  return new Date(at).toLocaleString(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function Receipt({ item, colors }: { item: RiskReceipt; colors: Colors }) {
  const { locale } = useTranslation(messages);
  const failed = item.outcome === "unavailable";
  return <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 8, gap: 4 }}>
    <Row style={{ justifyContent: "space-between" }}>
      <Text style={{ color: failed ? colors.statusWarning : colors.foreground, fontSize: 13, fontWeight: "500" }}>
        {item.trigger === "manual" ? "Manual check" : "Scheduled check"}
      </Text>
      <Muted colors={colors}>{watchTime(item.at, locale)}</Muted>
    </Row>
    {failed ? <Text style={{ color: colors.statusWarning, fontSize: 13 }}>Check incomplete. Verify project access. Previous risks are not cleared.</Text> : <>
      <Row style={{ gap: 12 }}>
        <Muted colors={colors}>Active risks: {item.active}</Muted>
        <Muted colors={colors}>New: {item.added}</Muted>
        <Muted colors={colors}>Cleared: {item.resolved}</Muted>
      </Row>
      <Muted colors={colors} style={item.notification === "unavailable" ? { color: colors.statusWarning } : undefined}>{outcomes[item.notification]}</Muted>
    </>}
  </View>;
}

function WatchEditor({ initial, members, devicesAvailable, busy, stale, colors, save, cancel }: {
  initial: WatchOptions; members: Bot[]; devicesAvailable: boolean; busy: boolean; stale: boolean; colors: Colors;
  save(settings: WatchOptions): void; cancel(): void;
}) {
  const [options, change] = useState(initial);
  const missing = options.botRef !== null && !members.some(bot => bot.id === options.botRef);
  const toggle = (patch: Partial<WatchOptions>) => { if (!busy) change(old => ({ ...old, ...patch })); };
  return <View style={{ gap: 8 }}>
    <Muted colors={colors}>Whose work</Muted>
    <Row style={{ gap: 4 }}>
      <Chip colors={colors} label="All teammates" selected={options.botRef === null} onPress={() => toggle({ botRef: null })} />
      {members.map(bot => <Chip key={bot.id} label={bot.name} colors={colors} selected={options.botRef === bot.id} onPress={() => toggle({ botRef: bot.id })} />)}
    </Row>
    {missing && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Choose a teammate with current project access.</Text>}
    <Muted colors={colors}>Check frequency</Muted>
    <Row style={{ gap: 4 }}>{intervals.map(interval => <Chip key={interval} colors={colors} label={periods[interval]} selected={options.interval === interval} onPress={() => toggle({ interval })} />)}</Row>
    <Muted colors={colors}>Additional check</Muted>
    <Row><Chip colors={colors} label="PM task version changed" selected={options.staleEvidence} onPress={() => toggle({ staleEvidence: !options.staleEvidence })} /></Row>
    <Muted colors={colors}>Send new reminders to</Muted>
    <Row style={{ gap: 4 }}>
      <Chip colors={colors} label={destinations.inbox} selected={options.destination === "inbox"} onPress={() => toggle({ destination: "inbox" })} />
      {devicesAvailable && <Chip colors={colors} label={destinations.devices} selected={options.destination === "devices"} onPress={() => toggle({ destination: "devices" })} />}
    </Row>
    {!devicesAvailable ? <Muted colors={colors}>Update the host to enable device push.</Muted> : options.destination === "devices" &&
      <Muted colors={colors}>All devices subscribed to this host can receive a generic reminder. No project names or messages are sent.</Muted>}
    {stale && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Settings changed. Cancel and reopen to review them.</Text>}
    <Row>
      <Button compact colors={colors} label="Save schedule" disabled={busy || missing || stale || (!devicesAvailable && options.destination === "devices")} onPress={() => save(options)} />
      <Button compact colors={colors} tone="secondary" label="Cancel" disabled={busy} onPress={cancel} />
    </Row>
  </View>;
}

export function RiskWatch({ scope, members, colors, snapshot, refresh, disabled }: {
  scope: WorkScope; members: Bot[]; colors: Colors; snapshot: TeamFollowupSnapshot; refresh(): void; disabled: boolean;
}) {
  const { locale } = useTranslation(messages);
  const { watch, devicesAvailable, revision } = snapshot;
  const change = useRpc(riskWatchRpc);
  const [editing, edit] = useState<number>();
  const [history, expand] = useState(false);
  const [choosingMute, showMute] = useState(false);
  const mutation = useMutation({
    mutationFn: (action: WatchCommand) => change({ scope, revision, action }),
    retry: false,
    onSuccess() { edit(undefined); showMute(false); },
    onSettled: refresh,
  });
  const busy = disabled || mutation.isPending;
  const issue = (command: WatchCommand) => { if (!busy) mutation.mutate(command); };
  const [, reevaluateMute] = useState(0);
  const until = watch?.mutedUntil;
  useEffect(() => {
    if (!until || Date.parse(until) <= Date.now()) return;
    const timer = setTimeout(() => reevaluateMute(n => n + 1), Date.parse(until) - Date.now());
    return () => clearTimeout(timer);
  }, [until]);
  const muted = !!until && Date.parse(until) > Date.now();
  const name = watch?.options.botRef ? members.find(m => m.id === watch.options.botRef)?.name : undefined;
  return <Card colors={colors}>
    <Row style={{ gap: 6 }}>
      <Icon name="CalendarClock" color={colors.foregroundMuted} size={16} />
      <Text accessibilityRole="header" style={{ color: colors.foreground, flex: 1, fontWeight: "600" }}>Background checks</Text>
      <Text style={{ color: !watch ? colors.foregroundMuted : watch.paused ? colors.statusWarning : colors.statusSuccess, fontSize: 12, fontWeight: "500" }}>
        {!watch ? "Not scheduled" : watch.paused ? "Paused" : "Scheduled"}
      </Text>
    </Row>
    {mutation.isError && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Change not confirmed. Refresh and check the source, access and current version.</Text>}
    {editing !== undefined ? <WatchEditor initial={watch?.options ?? defaults} devicesAvailable={devicesAvailable} colors={colors} members={members}
      busy={busy} stale={editing !== revision} save={options => issue({ kind: "configure", options })} cancel={() => edit(undefined)} /> : watch ? <>
      <Text translate={false} style={{ color: colors.foreground, fontSize: 13, lineHeight: 19 }}>{[
        name ?? localizePhrase(watch.options.botRef ? "Unavailable teammate" : "All teammates", locale),
        localizePhrase(periods[watch.options.interval], locale), localizePhrase(destinations[watch.options.destination], locale),
      ].join(" · ")}</Text>
      {watch.options.staleEvidence && <Muted colors={colors}>PM task version changed</Muted>}
      {watch.paused ? <Muted colors={colors}>No checks while paused. Existing reminders stay in Needs you.</Muted> : watch.nextAt &&
        <Muted colors={colors}>Next check: {watchTime(watch.nextAt, locale)}</Muted>}
      <Row style={{ gap: 6 }}>
        {!watch.paused && <Button colors={colors} compact label={mutation.isPending && mutation.variables?.kind === "check" ? "Checking…" : "Check now"} disabled={busy} onPress={() => issue({ kind: "check" })} />}
        <Button colors={colors} compact tone={watch.paused ? "primary" : "secondary"} label={watch.paused ? "Resume checks" : "Pause checks"} disabled={busy} onPress={() => issue({ kind: watch.paused ? "resume" : "pause" })} />
        <Button colors={colors} compact tone="secondary" label="Edit schedule" disabled={busy} onPress={() => edit(revision)} />
      </Row>
      {watch.options.destination === "devices" && (!devicesAvailable ? <Muted colors={colors}>Update the host to enable device push.</Muted> : <>
        {muted && <Muted colors={colors}>Push muted until {watchTime(until, locale)}</Muted>}
        <Row style={{ gap: 4 }}>
          {muted ? <Button colors={colors} tone="secondary" compact label="Unmute push" disabled={busy} onPress={() => issue({ kind: "mute", hours: 0 })} /> :
            <Button colors={colors} tone="secondary" compact label={choosingMute ? "Cancel" : "Mute push"} disabled={busy} onPress={() => showMute(!choosingMute)} />}
          {!muted && choosingMute && muteOptions.map(hours => <Button colors={colors} tone="secondary" compact key={hours} label={muteLabels[hours]} disabled={busy} onPress={() => issue({ kind: "mute", hours })} />)}
        </Row>
      </>)}
      {!watch.receipts.length && <Muted colors={colors}>No checks yet</Muted>}
      {(history ? watch.receipts : watch.receipts.slice(0, 1)).map((item, index) => <Receipt key={`${item.at}-${index}`} colors={colors} item={item} />)}
      {watch.receipts.length > 1 && <Row><Button colors={colors} compact tone="secondary" label={history ? "Collapse history" : "Recent checks"} onPress={() => expand(!history)} /></Row>}
    </> : <>
      <Muted colors={colors}>Check on the host even when this page is closed. Unchanged risks do not send another reminder.</Muted>
      <Row><Button colors={colors} label="Schedule checks" compact disabled={busy} onPress={() => edit(revision)} /></Row>
    </>}
  </Card>;
}
