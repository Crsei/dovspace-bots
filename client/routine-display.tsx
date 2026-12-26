import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useRef, useState } from "react";
import { View } from "react-native";
import { newRoutineId, type Routine, type RoutineSchedule } from "../shared/bot";
import { botsRoutineRunNowRpc } from "../shared/rpc";
import { upcomingRuns, validTimeZone } from "../shared/routines";
import type { RunStatus } from "../shared/run";
import { localizePhrase, messages } from "./i18n";
import { WEEKDAYS } from "./routine-draft";
import { Button, Muted, Row, Text, type Colors } from "./ui";

const statuses: Record<RunStatus, string> = {
  running: "Running", succeeded: "Completed", canceled: "Canceled", failed: "Failed",
  partial: "Result ready · Check delivery", "scope-stale": "Project unavailable",
  "skipped-busy": "Skipped · Already running", "skipped-missed": "Skipped · Missed schedule",
};

export function RunState({ status, colors }: { status: RunStatus; colors: Colors }) {
  const color = status === "succeeded" ? colors.statusSuccess
    : status === "failed" || status === "scope-stale" ? colors.statusDanger
    : status === "running" || status === "canceled" ? colors.foreground : colors.statusWarning;
  return <Text style={{ color, fontWeight: "600", fontSize: 13 }}>{statuses[status]}</Text>;
}

export function ScheduleSummary({ schedule, hostTimeZone, colors, preview }: {
  schedule: RoutineSchedule;
  hostTimeZone?: string;
  colors: Colors;
  preview?: { since: Date; now: Date };
}) {
  const { locale } = useTranslation(messages);
  const zone = ("timeZone" in schedule ? schedule.timeZone : undefined) || hostTimeZone;
  const knownZone = zone && validTimeZone(zone) ? zone : undefined;
  if (schedule.kind === "webhook") return <Muted colors={colors}>Runs when the webhook receives a request.</Muted>;
  if (schedule.kind === "pm-event") return <Muted colors={colors}>Runs when a matching project change arrives.</Muted>;
  const times = preview && knownZone ? upcomingRuns(
    schedule.kind === "daily" || schedule.kind === "cron" ? { ...schedule, timeZone: knownZone } : schedule,
    preview.since, preview.now, 3,
  ) : null;
  const format = (date: Date) => date.toLocaleString(locale, {
    timeZone: knownZone ?? "UTC", year: "numeric", month: "short", day: "numeric", weekday: "short",
    hour: "2-digit", minute: "2-digit", timeZoneName: "short",
  });
  const label = (() => {
    switch (schedule.kind) {
      case "once": return `${localizePhrase("Once", locale)} · ${format(new Date(schedule.at))}`;
      case "cron": return `Cron · ${schedule.expression}`;
      case "interval": return localizePhrase("Every {minutes} minutes", locale).replace("{minutes}", String(schedule.minutes));
      case "daily": {
        const days = [...schedule.weekdays].sort();
        const which = days.length === 7 ? localizePhrase("Every day", locale)
          : days.join(",") === "1,2,3,4,5" ? localizePhrase("Weekdays", locale)
          : days.map((day) => localizePhrase(WEEKDAYS[day]!, locale)).join(", ");
        return `${which} · ${schedule.time}`;
      }
    }
  })();
  return (
    <View style={{ gap: 4 }}>
      <Text translate={false} style={{ color: colors.foregroundMuted, fontSize: 13 }}>
        {label}{knownZone && schedule.kind !== "once" ? ` · ${knownZone}` : ""}
      </Text>
      {preview ? (
        times?.length ? <>
          <Muted colors={colors}>Upcoming runs</Muted>
          {times.map((date) => <Text key={date.getTime()} translate={false} style={{ color: colors.foreground, fontSize: 13 }}>{format(date)}</Text>)}
        </> : <Muted colors={colors}>{times ? "No upcoming runs." : "Upcoming runs are unavailable."}</Muted>
      ) : null}
    </View>
  );
}

/** A trial is a real manual run. On a lost response, inspect history rather than replaying the request. */
export function TrialRun({ botId, routine, colors, disabled, refresh }: {
  botId: string;
  routine: Routine;
  colors: Colors;
  disabled: boolean;
  refresh(): Promise<void>;
}) {
  const run = useRpc(botsRoutineRunNowRpc);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const pending = useRef(false);
  const submit = async () => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setConfirm(false);
    try {
      await run({ botId, routineId: routine.id, requestKey: newRoutineId() });
    } catch {
      setUncertain(true);
    } finally {
      await refresh();
      pending.current = false;
      setBusy(false);
    }
  };
  return (
    <View style={{ gap: 6, maxWidth: "100%" }}>
      {uncertain ? <Text style={{ color: colors.statusWarning }}>Start not confirmed. Check run history and project receipts before starting another run.</Text> : null}
      {confirm ? <>
        <Text style={{ color: colors.statusWarning }}>This starts a real run now, even when paused. It can use tools, send results and change project data. The schedule stays unchanged.</Text>
        <Muted colors={colors}>{routine.pmOutput.kind === "none" ? "The reply stays in the run chat." : "The configured project update will also run."}</Muted>
        {routine.resultsChatId ? <Muted colors={colors}>A result card will also go to the selected chat.</Muted> : null}
        <Row>
          <Button label="Run now" colors={colors} disabled={disabled || busy} onPress={() => void submit()} />
          <Button label="Cancel" colors={colors} tone="secondary" onPress={() => setConfirm(false)} />
        </Row>
      </> : <Row>
        <Button label={busy ? "Starting…" : "Trial run"} colors={colors} disabled={disabled || busy || uncertain} onPress={() => setConfirm(true)} />
        {uncertain ? <Button label="I checked the history" colors={colors} tone="secondary" disabled={busy} onPress={() => setUncertain(false)} /> : null}
      </Row>}
    </View>
  );
}
