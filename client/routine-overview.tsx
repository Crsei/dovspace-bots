import { Icon } from "@getpaseo/plugin/client/ui";
import { DEFAULT_CHANGE_THRESHOLD } from "../shared/code-profile";
import { useState } from "react";
import { View } from "react-native";
import type { Bot } from "../shared/bot";
import { RunState, ScheduleSummary, TrialRun } from "./routine-display";
import { useRoutineStatus } from "./routine-status";
import { Button, Card, Chip, Muted, NavRow, Row, SearchInput, Section, Text, type Colors } from "./ui";

export function RoutineOverview({ bots, colors, onOpen, onCreateBot }: {
  bots: readonly Bot[]; colors: Colors; onOpen(botId: string): void; onCreateBot?(): void;
}) {
  const { snapshot, failed, refresh } = useRoutineStatus(15_000);
  const [query, setQuery] = useState("");
  const [botFilter, setBotFilter] = useState<string | null>(null);
  const [showBots, setShowBots] = useState(false);
  const [creating, setCreating] = useState(false);
  const [assistantQuery, setAssistantQuery] = useState("");
  const active = bots.filter((bot) => !bot.archived);
  const selectedBot = active.find((bot) => bot.id === botFilter);
  const search = query.trim().toLowerCase();
  const hasRoutines = active.some((bot) => bot.routines.length > 0);
  const routines = (selectedBot ? [selectedBot] : active).flatMap((bot) => {
    const botMatches = !search || bot.name.toLowerCase().includes(search);
    return bot.routines.flatMap((routine) =>
      botMatches || routine.name.toLowerCase().includes(search) || routine.prompt.toLowerCase().includes(search) ? [{ bot, routine }] : []);
  });
  const candidates = active.filter((bot) => bot.name.toLowerCase().includes(assistantQuery.trim().toLowerCase()));
  return (
    <View style={{ gap: 12 }}>
      {!hasRoutines || creating ? <Card colors={colors}>
        <Section title="Who should run this automation?" colors={colors}>
          {!active.length ? <Muted colors={colors}>Create an assistant to run your first automation.</Muted> : <>
            <Muted colors={colors}>Choose an assistant, then set the timing, instructions and result destination.</Muted>
            {active.length > 5 ? <SearchInput colors={colors} label="Search assistants" value={assistantQuery} onChangeText={setAssistantQuery} /> : null}
            {candidates.map((bot) => <NavRow key={bot.id} colors={colors} label={bot.name} hint={bot.title || bot.description} icon="Bot" dynamic onPress={() => onOpen(bot.id)} />)}
            {!candidates.length ? <Muted colors={colors}>No matching names.</Muted> : null}
          </>}
          <Row>
            {onCreateBot ? <Button colors={colors} label="Create assistant" tone={active.length ? "secondary" : "primary"} onPress={onCreateBot} /> : null}
            {hasRoutines ? <Button colors={colors} label="Cancel" tone="secondary" onPress={() => setCreating(false)} /> : null}
          </Row>
        </Section>
      </Card> : <Row><Button label="New automation" colors={colors} onPress={() => setCreating(true)} /></Row>}
      {hasRoutines ? <>
        <SearchInput colors={colors} label="Search automations or assistants" value={query} onChangeText={setQuery} />
        <Row>
          <Button label={showBots ? "Hide filter" : "Filter by assistant"} colors={colors} tone="secondary" onPress={() => setShowBots(!showBots)} />
          {selectedBot ? <Text translate={false} style={{ color: colors.foreground, flexShrink: 1 }}>{selectedBot.name}</Text> : <Muted colors={colors}>All assistants</Muted>}
        </Row>
        {showBots ? <View style={{ gap: 4 }}>
          <Row><Chip label="All assistants" colors={colors} selected={!selectedBot} onPress={() => { setBotFilter(null); setShowBots(false); }} /></Row>
          {active.map((bot) => <NavRow key={bot.id} colors={colors} label={bot.name} icon="Bot" dynamic active={bot.id === selectedBot?.id} onPress={() => { setBotFilter(bot.id); setShowBots(false); }} />)}
        </View> : null}
        {!routines.length ? <Muted colors={colors}>No automations match your search or filter.</Muted> : null}
      </> : null}
      {failed ? <Text style={{ color: colors.statusDanger }}>Check the host connection and try again.</Text> : null}
      {routines.map(({ bot, routine }) => {
        const runs = snapshot?.status.routines[routine.id]?.runs;
        const running = runs?.find((run) => run.status === "running");
        const last = running ?? runs?.at(-1);
        return (
          <Card key={`${bot.id}:${routine.id}`} colors={colors}>
            <Row>
              <Icon name="CalendarClock" size={16} color={colors.foregroundMuted} />
              <Text translate={false} style={{ color: colors.foreground, flexShrink: 1, fontWeight: "600" }}>{routine.name}</Text>
              <Muted colors={colors}>{routine.enabled ? "Enabled" : "Paused"}</Muted>
            </Row>
            <Text translate={false} style={{ color: colors.foreground }}>{bot.name}</Text>
            {bot.personalCode?.watchGithub && routine.schedule.kind === "webhook"
              ? <Muted colors={colors}>Checks public GitHub activity every 15 minutes.</Muted>
              : <ScheduleSummary schedule={routine.schedule} hostTimeZone={snapshot?.status.timeZone} colors={colors} />}
            {bot.personalCode?.role === "code-changes" && <Muted colors={colors}><Text>Changed lines threshold</Text> · {bot.personalCode.threshold ?? DEFAULT_CHANGE_THRESHOLD}</Muted>}
            {last ? <RunState status={last.status} colors={colors} /> : null}
            <Row>
              <Button label="Manage and view history" colors={colors} tone="secondary" onPress={() => onOpen(bot.id)} />
              {bot.personalCode && routine.schedule.kind === "webhook" ? null :
                <TrialRun botId={bot.id} routine={routine} colors={colors} refresh={refresh}
                  disabled={!snapshot?.status.scheduler || !!running || failed || (!!bot.personalCode && (!bot.personalCode.login || !bot.personalCode.repository))} />}
            </Row>
          </Card>
        );
      })}
    </View>
  );
}
