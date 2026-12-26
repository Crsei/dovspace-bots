import { useRpc, useSubscription, useTranslation } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { redactSecrets } from "../shared/activity";
import type { Bot } from "../shared/bot";
import { deliveryChanges, deliveryListRpc } from "../shared/delivery";
import {
  changeTeamFollowupRpc, LESSON_LENGTH, LESSON_LIMIT, teamFollowupRpc, watchConditions,
  type TeamFollowupChange, type TeamFollowupSnapshot,
} from "../shared/team-followup";
import { workKey, type WorkScope } from "../shared/work-scope";
import { riskLabels } from "./attention-i18n";
import { RiskWatch } from "./risk-watch";
import { localizePhrase, messages } from "./i18n";
import { Button, Chip, Field, Muted, NavRow, Row, Section, Text, type Colors } from "./ui";

type Props = {
  scope: WorkScope; colors: Colors; version: number; members: Bot[];
  onWork(id: string): void;
  onDelivery(taskRef: string, deliveryId: string): void;
};
type Source = Pick<TeamFollowupSnapshot["lessons"][number], "workId" | "version" | "goal">;
type Editor = Source & { revision: number; text: string; kind: "confirm" | "withdraw" };

function useSnapshot<T>(load: () => Promise<T>, revision: number, enabled = true) {
  const [result, setResult] = useState<{ load: typeof load; data: T | null }>();
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    void load().then(data => { if (active) setResult({ load, data }); }, () => { if (active) setResult({ load, data: null }); });
    return () => { active = false; };
  }, [load, revision, enabled]);
  return enabled && result?.load === load ? result.data : undefined;
}

function DeliveryRisks({ scope, colors, onDelivery, retry }: Pick<Props, "scope" | "colors" | "onDelivery"> & { retry(): void }) {
  const { locale } = useTranslation(messages);
  const list = useRpc(deliveryListRpc);
  const [after, page] = useState<string>();
  const [revision, refresh] = useState(0);
  const stream = useSubscription(deliveryChanges, { scope }, () => { page(undefined); refresh(n => n + 1); });
  const load = useCallback(() => list({ scope, filter: "risk", after, limit: 10 }), [list, scope, after]);
  const data = useSnapshot(load, revision, stream.status === "live");
  if (data === null || stream.status === "error" || stream.status === "closed") return <>
    <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Delivery data is unavailable. Check project access and refresh.</Text>
    <Row><Button label="Refresh" colors={colors} compact tone="secondary" onPress={retry} /></Row>
  </>;
  if (!data) return <Muted colors={colors}>Loading deliveries…</Muted>;
  return <>
    {!data.items.length && <Muted colors={colors}>No overdue reviews or open regressions</Muted>}
    {data.items.map(row => {
      const labels = [row.due && localizePhrase("Review overdue", locale),
        row.unresolved > 0 && `${localizePhrase("Open regressions", locale)}: ${row.unresolved}`, `v${row.version}`];
      return <NavRow key={row.id} colors={colors} compact dynamic icon="TriangleAlert" label={row.goal}
        hint={labels.filter(Boolean).join(" · ")} hintLines={2} onPress={() => onDelivery(row.taskRef, row.id)} />;
    })}
    {(after || data.next) && <Row>
      {after && <Button colors={colors} compact tone="secondary" label="First page" onPress={() => page(undefined)} />}
      {data.next && <Button colors={colors} compact tone="secondary" label="Next risks" onPress={() => page(data.next ?? undefined)} />}
    </Row>}
  </>;
}

function LessonEditor({ colors, editor, stale, busy, setEditor, submit }: {
  colors: Colors; editor: Editor; stale: boolean; busy: boolean; setEditor(next?: Editor): void;
  submit(action: TeamFollowupChange["action"]): void;
}) {
  const { kind, text, workId, version } = editor;
  const sensitive = text !== redactSecrets(text);
  const invalid = kind === "confirm" && (!text.trim() || text.length > LESSON_LENGTH || sensitive);
  return <View style={{ gap: 6 }}>
    {editor.goal && <Text translate={false} style={{ color: colors.foreground }}>{editor.goal}</Text>}
    <Muted colors={colors}><Text translate={false}>{workId} · v{version}</Text></Muted>
    {kind === "withdraw" ? <Muted colors={colors}>Remove this lesson from future work?</Muted> : <>
      <Field colors={colors} multiline minHeight={80} label="Lesson for this project" value={text}
        placeholder="Summarize the lesson without private details or credentials."
        onChangeText={value => { if (!busy) setEditor({ ...editor, text: value }); }} />
      <Muted colors={colors}>{text.length} / {LESSON_LENGTH}</Muted>
      {sensitive && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Remove credentials before sharing work with the team.</Text>}
    </>}
    {stale && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>This list changed. Cancel and reopen the source before saving.</Text>}
    <Row>
      <Button colors={colors} disabled={busy || invalid || stale} tone={kind === "withdraw" ? "danger" : "primary"}
        label={kind === "withdraw" ? "Withdraw lesson" : "Confirm and share"}
        onPress={() => submit(kind === "withdraw" ? { kind, workId, version } : { kind, workId, version, text })} />
      <Button colors={colors} disabled={busy} tone="secondary" label="Cancel" onPress={() => setEditor()} />
    </Row>
  </View>;
}

export function TeamFollowup(props: Props) {
  return <RoomFollowup key={workKey(props.scope)} {...props} />;
}

function RoomFollowup({ scope, version, members, colors, onWork, onDelivery }: Props) {
  const { locale } = useTranslation(messages);
  const list = useRpc(teamFollowupRpc), change = useRpc(changeTeamFollowupRpc);
  const [revision, refresh] = useState(0);
  const load = useCallback(() => list({ scope }), [list, scope]);
  const data = useSnapshot(load, version + revision);
  const [editor, setEditor] = useState<Editor>();
  const [stopping, setStopping] = useState<number>();
  const [limit, show] = useState(5);
  const [saving, setSaving] = useState(false), [failed, setFailed] = useState(false);
  const pending = useRef(false);
  const retry = () => refresh(n => n + 1);
  async function submit(action: TeamFollowupChange["action"]) {
    if (!data || pending.current) return;
    pending.current = true; setSaving(true); setFailed(false);
    try {
      await change({ scope, revision: data.revision, action });
      setEditor(undefined);
      setStopping(undefined);
    } catch { setFailed(true); }
    finally { pending.current = false; setSaving(false); retry(); }
  }
  if (data === null) return <>
    <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Could not load team follow-up. Check project access and refresh.</Text>
    <Row><Button colors={colors} tone="secondary" label="Refresh" onPress={retry} /></Row>
  </>;
  if (!data) return <Muted colors={colors}>Loading…</Muted>;
  const { tracking, risks, lessons, candidates } = data;
  const watching = tracking.length > 0;
  const full = lessons.length >= LESSON_LIMIT;
  function track(next: TeamFollowupSnapshot["tracking"]) {
    if (!data || saving) return;
    if (!next.length && data.watch) setStopping(data.revision);
    else void submit({ kind: "track", tracking: next });
  }
  const start = (source: Source, kind: Editor["kind"], text = "") => {
    setEditor({ workId: source.workId, version: source.version, goal: source.goal, revision: data.revision, text, kind });
    setFailed(false);
  };
  return <View style={{ gap: 16, minWidth: 0 }}>
    <Row>
      <Button label="Refresh" colors={colors} compact tone="secondary" disabled={saving} onPress={retry} />
      {saving && <Muted colors={colors}>Saving changes...</Muted>}
    </Row>
    {failed && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Change not confirmed. Refresh and check the source, access and current version.</Text>}
    {editor ? <Section title="Team lessons" colors={colors}>
      <Muted colors={colors}>Only this team and project. Notes you confirm can guide future work. They do not grant PM approval.</Muted>
      <LessonEditor colors={colors} editor={editor} busy={saving} stale={data.revision !== editor.revision} setEditor={setEditor} submit={submit} />
    </Section> : <>
    <Section colors={colors} title="Risk tracking">
      <Muted colors={colors}>Track changes in this team project without starting assistants. Required replies and reviews stay in Needs You.</Muted>
      {stopping !== undefined ? <>
        <Text style={{ color: colors.foreground }}>Stop tracking and remove the schedule and its reminders? Pause checks instead to keep them.</Text>
        {data.revision !== stopping && <Muted colors={colors}>Settings changed. Cancel and reopen to review them.</Muted>}
        <Row>
          <Button colors={colors} compact tone="danger" disabled={saving || data.revision !== stopping} label="Remove schedule" onPress={() => submit({ kind: "track", tracking: [] })} />
          <Button colors={colors} compact tone="secondary" disabled={saving} label="Cancel" onPress={() => setStopping(undefined)} />
        </Row>
      </> : <Row>
        <Button label={watching ? "Stop tracking" : "Track risks"} colors={colors} tone="secondary" compact disabled={saving}
          onPress={() => track(watching ? [] : [...watchConditions])} />
      </Row>}
      {watching && stopping === undefined && <>
        <Row>{watchConditions.map(kind => {
          const selected = tracking.includes(kind);
          return <Chip key={kind} label={riskLabels[kind]} colors={colors} selected={selected} onPress={() => {
            track(selected ? tracking.filter(item => item !== kind) : [...tracking, kind]);
          }} />;
        })}</Row>
        <RiskWatch scope={scope} members={members} colors={colors} snapshot={data} disabled={saving} refresh={retry} />
        {tracking.some(k => k !== "delivery") && !risks.length && <Muted colors={colors}>No matching execution issues</Muted>}
        {risks.map(risk => {
          const reasons = risk.reasons.map(k => localizePhrase(k === "stale" ? "PM task version changed at last check" : riskLabels[k], locale));
          return <NavRow colors={colors} key={risk.workId} compact dynamic label={risk.goal} icon="TriangleAlert" hintLines={3}
            hint={[...reasons, `v${risk.version}`, new Date(risk.updatedAt).toLocaleString(locale)].join(" · ")}
            onPress={() => onWork(risk.workId)} />;
        })}
        {tracking.includes("delivery") && <DeliveryRisks key={revision} scope={scope} colors={colors} onDelivery={onDelivery} retry={retry} />}
      </>}
    </Section>
    <Section title="Team lessons" colors={colors}>
      <Muted colors={colors}>Only this team and project. Notes you confirm can guide future work. They do not grant PM approval.</Muted>
      {!lessons.length && <Muted colors={colors}>No lessons saved</Muted>}
      {lessons.map(lesson => <View key={lesson.workId} style={{ gap: 6 }}>
        {lesson.text ? <Text selectable translate={false} style={{ color: colors.foreground }}>{lesson.text}</Text>
          : <Muted colors={colors}>Source unavailable or changed · not in use</Muted>}
        {lesson.goal ? <NavRow colors={colors} compact dynamic label={lesson.goal} icon="ListChecks" hintLines={2}
          hint={`${lesson.workId} · v${lesson.version} · ${new Date(lesson.confirmedAt).toLocaleString(locale)}`} onPress={() => onWork(lesson.workId)} />
          : <Muted colors={colors}><Text translate={false}>{lesson.workId} · v{lesson.version}</Text></Muted>}
        <Row>
          {lesson.text && <Button colors={colors} tone="secondary" compact disabled={saving} label="Edit lesson" onPress={() => start(lesson, "confirm", lesson.text ?? "")} />}
          <Button colors={colors} tone="secondary" compact disabled={saving} label="Withdraw lesson" onPress={() => start(lesson, "withdraw")} />
        </Row>
      </View>)}
    </Section>
    <Section title="Independent checks recorded" colors={colors}>
      {!candidates.length && <Muted colors={colors}>No other completed work with independent checks</Muted>}
      {full && <Muted colors={colors}>Withdraw a lesson before saving another.</Muted>}
      {candidates.slice(0, limit).map(source => <View key={source.workId} style={{ gap: 4 }}>
        <NavRow colors={colors} compact dynamic label={source.goal} icon="ListChecks" hint={`${source.workId} · v${source.version}`} hintLines={2} onPress={() => onWork(source.workId)} />
        <Row><Button colors={colors} compact tone="secondary" label="Write lesson" disabled={saving || full} onPress={() => start(source, "confirm")} /></Row>
      </View>)}
      {candidates.length > limit && <Button colors={colors} tone="secondary" compact label="Load more" onPress={() => show(n => n + 5)} />}
    </Section>
    </>}
  </View>;
}
