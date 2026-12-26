import { useTranslation } from "@getpaseo/plugin/client";
import { useState } from "react";
import { View } from "react-native";
import type { AutonomousWork, WorkStep } from "../shared/autonomy";
import type { Bot } from "../shared/bot";
import { workIssueText } from "./autonomy-i18n";
import { messages } from "./i18n";
import { Button, Card, Muted, Row, Text, type Colors } from "./ui";

export const statuses = {
  planning: "Planning", running: "In progress", attention: "Input needed", paused: "Paused", completed: "Completed", cancelled: "Cancelled",
  waiting: "Waiting", queued: "Queued", offered: "Dispatching", blocked: "Blocked", failed: "Failed", unknown: "Outcome unknown",
};
export const kinds = { plan: "Planning step", research: "Research", implement: "Implementation", verify: "Independent check", help: "Coordination", report: "Final report" };

export function Status({ value, colors }: { value: keyof typeof statuses; colors: Colors }) {
  const color = value === "completed" ? colors.statusSuccess : value === "failed" ? colors.statusDanger
    : value === "attention" || value === "unknown" || value === "blocked" ? colors.statusWarning : colors.foregroundMuted;
  return <Text style={{ color, fontSize: 13, fontWeight: "500" }}>{statuses[value]}</Text>;
}

export function currentSteps(work: AutonomousWork) {
  const ended = work.status === "completed" || work.status === "cancelled";
  const needsInput = !ended && (work.status === "attention" || !!work.question);
  const planner = work.steps.find(s => s.kind === "plan");
  // During replanning the previous steps are retained for evidence, not actionable.
  const blocked = work.steps.filter(s => s.status === "unknown" || (needsInput && (!planner || s === planner) &&
    (s.status === "failed" || s.status === "blocked")));
  const active = work.steps.filter(s => s.status === "running" || s.status === "offered");
  const next = ended || needsInput || work.replan || work.status === "paused" ? undefined :
    work.steps.find(s => s.status === "queued") ?? (planner ? undefined : work.steps.find(s => s.status === "waiting"));
  const delivery = work.steps.find(s => s.deliveryId)?.deliveryId;
  return { active, blocked, next, needsInput, ended, unknown: blocked.some(s => s.status === "unknown"),
    delivery: delivery && !work.steps.some(s => s.deliveryId && s.deliveryId !== delivery) ? delivery : undefined };
}

type Props = {
  work: AutonomousWork; colors: Colors; members: Bot[];
  onOpen(): void; onDelivery(taskRef: string, id?: string): void;
};

export function TopicWorkCard({ work, colors, members, onOpen, onDelivery }: Props) {
  const [expanded, expand] = useState(false);
  const { locale } = useTranslation(messages);
  const { active, blocked, next, needsInput, ended, unknown, delivery } = currentSteps(work);
  const { task } = work;
  const visible = [...blocked, ...active];
  const member = (ref: string) => {
    const name = members.find(m => m.id === ref)?.name;
    return <Text translate={!name} style={{ color: colors.foreground, fontSize: 13, flexShrink: 1 }}>{name ?? "Unavailable teammate"}</Text>;
  };
  const row = (step: WorkStep) => {
    const requester = step.kind === "help" && work.steps.find(s => s.dependsOn.includes(step.id));
    return <View key={step.id} style={{ gap: 4, borderTopWidth: 1, borderColor: colors.border, paddingTop: 8 }}>
      <Row>{step === next && <Muted colors={colors}>Next action</Muted>}<Status value={step.status} colors={colors} />
        <Muted colors={colors}>{kinds[step.kind]}</Muted>{member(step.botRef)}
        {!step.id.startsWith("_") && <Text translate={false} style={{ color: colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}>{step.id}</Text>}
        {requester && <><Muted colors={colors}>Requested by</Muted>{member(requester.botRef)}</>}
      </Row>
      <Text translate={step.kind === "plan" || step.kind === "report"} numberOfLines={2} style={{ color: colors.foreground, lineHeight: 20 }}>{step.title}</Text>
    </View>;
  };
  return <Card colors={colors} style={{ minWidth: 0 }}>
    <Row><Muted colors={colors}>Autonomous work</Muted><Status value={work.status} colors={colors} /><Muted colors={colors}>v{work.version}</Muted></Row>
    <Text translate={false} numberOfLines={2} style={{ color: colors.foreground, fontWeight: "500", lineHeight: 20 }}>{work.goal}</Text>
    <Row><Muted colors={colors}>Team lead</Muted>{member(work.ownerRef)}
      <Muted colors={colors}>Steps completed: {work.steps.filter(s => s.status === "completed").length} / {work.steps.length}</Muted></Row>
    {task && <View style={{ gap: 4 }}>
      <Muted colors={colors}>Linked PM task</Muted>
      <Text translate={false} selectable numberOfLines={2} style={{ color: colors.foreground, fontSize: 13 }}>{[task.title, task.id, work.taskRevision?.slice(0, 12)].filter(Boolean).join(" · ")}</Text>
    </View>}
    {work.updates.length > 0 && <Row><Muted colors={colors}>Latest requirement</Muted>
      <Text translate={false} style={{ color: colors.foregroundMuted, fontSize: 13, flexShrink: 1 }} numberOfLines={2}>{work.updates.at(-1)}</Text></Row>}
    {needsInput && <View style={{ gap: 4 }}>
      {unknown && <Text style={{ color: colors.statusWarning, fontWeight: "500" }}>Outcome unknown</Text>}
      {work.question && <Text translate={false} selectable numberOfLines={4} style={{ color: colors.foreground, lineHeight: 20 }}>{workIssueText(work.question, locale)}</Text>}
      {unknown && <Muted colors={colors}>Check the original run and receipt. Do not repeat a step with an unknown outcome.</Muted>}
    </View>}
    {(expanded || visible.length <= 2 ? visible : visible.slice(0, 2)).map(row)}
    {visible.length > 2 && <Row><Button colors={colors} compact tone="secondary" label={expanded ? "Show fewer steps" : "Show all active steps"} onPress={() => expand(!expanded)} /></Row>}
    {next && row(next)}
    {!ended && work.replan && work.status !== "paused" && !needsInput && <Muted colors={colors}>The lead is revising the plan.</Muted>}
    {work.status === "completed" && <Muted colors={colors}>Completion does not mean human sign-off, merge, release or PM closure.</Muted>}
    <Row>
      <Button colors={colors} compact tone="secondary" label={unknown ? "Review outcome" : blocked.some(s => s.status === "failed") ? "Review failure" : needsInput ? "Review question" : ended ? "View work" : "View or adjust work"} onPress={onOpen} />
      {task && <Button colors={colors} compact tone="secondary" label={delivery ? "View delivery" : "Deliveries for linked task"} onPress={() => onDelivery(task.id, delivery)} />}
    </Row>
  </Card>;
}
