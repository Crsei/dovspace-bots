import { openExternalUrl, useRpc, useSubscription, useTranslation } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ScrollView, View } from "react-native";
import type { Bot } from "../shared/bot";
import {
  CandidateSchema, DeliveryActionSchema, DeliveryPlanSchema, deliveryChangeRpc, deliveryChanges,
  deliveryCreateRpc, deliveryDraft, deliveryGetRpc, deliveryHistoryRpc, deliveryListRpc,
  documentCandidate, documentId, reviewRequest, type DeliveryAction,
  type DeliveryDetail, type DeliveryEvent, type DeliveryPlan, type DeliveryProof, type DeliveryStage, type DeliverySummary,
} from "../shared/delivery";
import { teamListRpc, teamSendRpc } from "../shared/team-chat";
import { workCandidatesRpc, workDocumentRpc, workDocumentsRpc, workKey, type WorkDocument, type WorkScope } from "../shared/work-scope";
import { localizePhrase, messages } from "./i18n";
import { Button, Card, Chip, Field, Muted, NavRow, Row, SearchInput, Section, Text, type Colors } from "./ui";
import { useWorkTaskPlan, useWorkTasks, WorkTaskDetail } from "./work-scope";

type Common = { scope: WorkScope; colors: Colors };
type PanelProps = Common & { compact: boolean; members: Bot[]; taskRef?: string; deliveryId?: string };
type InboxProps = Common & { source: string; onOpen(scope: WorkScope, taskRef: string, deliveryId: string): void };
type Filter = "all" | "due" | "todo" | "risk";
type Link = DeliveryDetail["task"];
type Measure = NonNullable<DeliveryEvent["measurement"]>;
const stages: Record<DeliveryStage, string> = {
  draft: "Delivery draft", implementation: "In implementation", acceptance: "Independent acceptance", ready: "Ready for release",
  observing: "Post-release observation", complete: "Delivery complete",
};
const filters: Record<Filter, string> = { all: "All deliveries", todo: "Needs action", risk: "At risk", due: "Reviews due" };
const outcomes = { pending: "Awaiting verification", passed: "Passed", failed: "Not passed" };
const eventLabels: Record<DeliveryEvent["kind"], string> = {
  create: "Created the delivery draft", edit: "Updated the delivery plan", implement: "Started implementation",
  accept: "Submitted a candidate for acceptance", ready: "Confirmed readiness for release", rework: "Returned to implementation",
  stage: "Verified staging evidence", publish: "Recorded production release", passed: "Verified a passing check",
  failed: "Reported a failed check", due: "Marked the review due", reviewPassed: "Confirmed the post-release review",
  reviewFailed: "Returned a failed review for rework",
  finishDocument: "Completed independent document acceptance",
};

// Adapted from Cumora's featureProgress: no denominator means no acceptance plan, not zero percent complete.
function progress(row: DeliverySummary, locale: string) {
  if (!row.required) return localizePhrase("No acceptance conditions set", locale);
  return [
    `${localizePhrase("Passed / required", locale)}: ${row.passed} / ${row.required}`,
    `${localizePhrase("Missing evidence", locale)}: ${row.missing}`,
    `${localizePhrase("Not passed", locale)}: ${row.failed}`,
  ].join(" · ");
}
function useStableScope(s: WorkScope) {
  return useMemo(() => ({ teamId: s.teamId, workspaceId: s.workspaceId, projectId: s.projectId }), [s.teamId, s.workspaceId, s.projectId]);
}
function DeliveryWatch({ scope, onChange, onStatus }: { scope: WorkScope; onChange(): void; onStatus(live: boolean): void }) {
  const stream = useSubscription(deliveryChanges, { scope }, onChange);
  useEffect(() => {
    if (stream.status === "live") { onStatus(true); onChange(); }
    else if (stream.status === "error" || stream.status === "closed") onStatus(false);
  }, [stream.status, onStatus, onChange]);
  return null;
}
function useUpdates(scope: WorkScope, colors: Colors) {
  const [revision, setRevision] = useState(0), [live, setLive] = useState(true), [attempt, setAttempt] = useState(0);
  const refresh = useCallback(() => setRevision(v => v + 1), []);
  const watcher = <><DeliveryWatch key={attempt} scope={scope} onChange={refresh} onStatus={setLive} />
    {!live ? <View><Muted colors={colors}>Live updates paused. Reconnect to check the latest delivery state.</Muted>
      <Button label="Reconnect" colors={colors} tone="secondary" onPress={() => { setAttempt(n => n + 1); refresh(); }} /></View> : null}</>;
  return { revision, refresh, watcher };
}

type Page<T, C> = { items: T[]; next: C | null };
function usePages<T, C extends string | number>(load: (cursor?: C) => Promise<Page<T, C>>, revision: number) {
  const [page, setPage] = useState<Page<T, C> | null>(null);
  const [failed, fail] = useState(false), [busy, setBusy] = useState(false);
  const token = useRef(0), reading = useRef(false);
  const fetch = useCallback(async (cursor?: C) => {
    if (cursor !== undefined && reading.current) return;
    const v = ++token.current;
    reading.current = true; setBusy(true); fail(false);
    try {
      const p = await load(cursor);
      if (v === token.current) setPage(prev => cursor !== undefined && prev ? { items: [...prev.items, ...p.items], next: p.next } : p);
    } catch {
      if (v === token.current) { fail(true); setPage(null); }
    } finally { if (v === token.current) { reading.current = false; setBusy(false); } }
  }, [load]);
  useEffect(() => { void fetch(); return () => { token.current++; }; }, [fetch, revision]);
  return { page, failed, busy, refresh: () => void fetch(), more: () => { if (page?.next != null) void fetch(page.next); } };
}
function Feedback({ colors, children }: { colors: Colors; children: ReactNode }) {
  return <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>{children}</Text>;
}
function DataError({ colors, refresh }: { colors: Colors; refresh(): void }) {
  return <><Feedback colors={colors}>Delivery data is unavailable. Check project access and refresh.</Feedback>
    <Button colors={colors} label="Refresh" compact tone="secondary" onPress={refresh} /></>;
}
function DeliveryRows({ scope, colors, revision, filter, taskRef, selected, onOpen, inbox }: Common & {
  revision: number; filter: Filter; taskRef?: string; selected?: string; onOpen(row: DeliverySummary): void; inbox?: string;
}) {
  const list = useRpc(deliveryListRpc), { locale } = useTranslation(messages);
  const load = useCallback((after?: string) => list({ scope, filter: filter === "all" ? undefined : filter, taskRef, after, limit: 25 }), [list, scope, filter, taskRef]);
  const { page, busy, failed, refresh, more } = usePages(load, revision);
  const rows = <>{failed ? <DataError colors={colors} refresh={refresh} /> : !page ? <Muted colors={colors}>Loading deliveries…</Muted> : null}
    {page && !page.items.length && !inbox ? <Muted colors={colors}>{filter === "all" ? "No deliveries yet. Create a draft for a linked PM task." : "No deliveries match this filter. Choose another filter."}</Muted> : null}
    {page?.items.map(row => {
      const parts = [progress(row, locale), localizePhrase(stages[row.stage], locale), row.implementerName || localizePhrase("Archived member", locale)];
      if (row.due) parts.unshift(localizePhrase("Review overdue", locale));
      if (row.unresolved) parts.push(`${localizePhrase("Open regressions", locale)}: ${row.unresolved}`);
      parts.push(new Date(row.updatedAt).toLocaleString(locale));
      return <NavRow key={row.id} colors={colors} label={row.goal} dynamic active={row.id === selected} icon={row.due ? "Clock" : row.unresolved ? "TriangleAlert" : "ClipboardList"}
        hint={parts.join(" · ")} hintLines={4} onPress={() => onOpen(row)} />;
    })}
    {page?.next != null ? <Button label="Load more" compact tone="secondary" colors={colors} disabled={busy} onPress={more} /> : null}</>;
  if (inbox) return page && !page.items.length ? null : <Section title={filter === "due" ? "Reviews due" : "Deliveries needing action"} colors={colors}>
    <Text translate={false} style={{ fontSize: 13, color: colors.foregroundMuted }}>{inbox}</Text>
    {rows}
  </Section>;
  return rows;
}
function ScopedInbox({ scope, colors, source, onOpen }: InboxProps) {
  const updates = useUpdates(scope, colors);
  return <>{updates.watcher}{(["todo", "due"] as const).map(f => <DeliveryRows key={f} scope={scope} colors={colors} filter={f} revision={updates.revision} inbox={source} onOpen={r => onOpen(scope, r.taskRef, r.id)} />)}</>;
}
export function DeliveryInbox(props: InboxProps) {
  const scope = useStableScope(props.scope);
  return <ScopedInbox key={workKey(scope)} {...props} scope={scope} />;
}

function MeasureValue({ measurement, colors }: { measurement: Measure; colors: Colors }) {
  return <Text translate={false} style={{ color: colors.foreground }}>{measurement.metric}: {measurement.value} {measurement.unit}</Text>;
}
function UserText({ value, colors }: { value: string; colors: Colors }) {
  return <Text translate={false} selectable style={{ color: colors.foreground }}>{value}</Text>;
}
function Evidence({ link, colors, open }: { link: Link; colors: Colors; open(ref: string): void }) {
  return <NavRow colors={colors} icon="Link" label={link.title || "PM task"} dynamic={!!link.title} onPress={() => open(link.id)} />;
}
function Report({ proof, colors }: { proof: DeliveryProof; colors: Colors }) {
  const [failed, fail] = useState(false);
  return <><NavRow colors={colors} icon="ExternalLink" dynamic label={proof.title} onPress={() => { fail(false); void openExternalUrl(proof.url).catch(() => fail(true)); }} />
    {failed ? <Feedback colors={colors}>Could not open the report. Check access and try again.</Feedback> : null}</>;
}
function History({ scope, id, colors, revision, open }: Common & { id: string; revision: number; open(ref: string): void }) {
  const history = useRpc(deliveryHistoryRpc), { locale } = useTranslation(messages);
  const load = useCallback((before?: number) => history({ scope, id, before, limit: 20 }), [scope, id, history]);
  const { page, failed, busy, refresh, more } = usePages(load, revision);
  return <Section colors={colors} title="Delivery history">{failed ? <DataError colors={colors} refresh={refresh} /> : !page ? <Muted colors={colors}>Loading…</Muted> : null}
    {page?.items.map(e => <Card key={e.version} colors={colors}>
      <Text style={{ color: colors.foreground }}>{eventLabels[e.kind]}</Text>
      <UserText colors={colors} value={`${e.actor === "bot" ? e.actorName || localizePhrase("Archived member", locale) : localizePhrase(e.actor === "host" ? "Host operator" : "Review reminder", locale)} · ${new Date(e.at).toLocaleString(locale)}`} />
      {e.subject ? <UserText colors={colors} value={e.subject} /> : null}
      {e.candidate ? <UserText colors={colors} value={e.candidate} /> : null}
      {e.measurement ? <MeasureValue measurement={e.measurement} colors={colors} /> : null}
      {e.evidence ? <Evidence link={e.evidence} colors={colors} open={open} /> : null}
      {e.proof ? <Report proof={e.proof} colors={colors} /> : null}
    </Card>)}
    {page?.next != null ? <Button colors={colors} label="Older events" compact tone="secondary" disabled={busy} onPress={more} /> : null}</Section>;
}

// Keep the exact id on response loss. A different plan/action or base version is a different intent.
function useSubmission<T>(send: (value: T, requestId: string) => Promise<DeliveryDetail>, saved: (d: DeliveryDetail) => void, version?: number) {
  const [busy, setBusy] = useState(false), [failed, fail] = useState(false);
  const pending = useRef(false), intent = useRef<{ fingerprint: string; id: string } | null>(null), mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function submit(value: T) {
    if (pending.current) return;
    pending.current = true; setBusy(true); fail(false);
    try {
      const fingerprint = JSON.stringify([version, value]);
      if (intent.current?.fingerprint !== fingerprint) intent.current = { fingerprint, id: globalThis.crypto?.randomUUID?.() ?? `delivery-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}` };
      const d = await send(value, intent.current.id);
      if (mounted.current) { intent.current = null; saved(d); }
    } catch { if (mounted.current) fail(true); }
    finally { pending.current = false; if (mounted.current) setBusy(false); }
  }
  return { busy, failed, submit };
}
function SelectTask({ tasks, value, onSelect, colors }: { tasks: Link[]; value: string; onSelect(id: string): void; colors: Colors }) {
  const [query, setQuery] = useState(""), [limit, setLimit] = useState(12);
  const matches = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return normalized ? tasks.filter(t => t.title.toLowerCase().includes(normalized)) : tasks;
  }, [tasks, query]);
  const chosen = tasks.find(t => t.id === value);
  const [expanded, setExpanded] = useState(false);
  if (chosen && !expanded) return <Section colors={colors} title="Linked PM task">
    <NavRow colors={colors} icon="CircleCheck" dynamic label={chosen.title || chosen.id} hint={chosen.id} onPress={() => setExpanded(true)} />
    <Button colors={colors} label="Change task" tone="secondary" onPress={() => setExpanded(true)} />
  </Section>;
  return <Section colors={colors} title="Linked PM task">
    {chosen ? <UserText colors={colors} value={chosen.title || "PM task"} /> : null}
    {tasks.length > 12 ? <SearchInput colors={colors} label="Find project task" value={query} onChangeText={s => { setQuery(s); setLimit(12); }} /> : null}
    {matches.slice(0, limit).map(t => <NavRow colors={colors} key={t.id} label={t.title || "PM task"} dynamic={!!t.title} active={t.id === value}
      icon={t.id === value ? "CircleCheck" : "Circle"} hint={t.id} onPress={() => { onSelect(t.id); setExpanded(false); }} />)}
    {query && !matches.length ? <Muted colors={colors}>No matching project tasks.</Muted> : null}
    {matches.length > limit ? <Button compact colors={colors} label="Load more" tone="secondary" onPress={() => setLimit(n => n + 12)} /> : null}
  </Section>;
}
function SelectPerson({ colors, members, value, onSelect }: { colors: Colors; members: Bot[]; value: string; onSelect(id: string): void }) {
  return <View>{members.map(b => <NavRow key={b.id} label={b.name} dynamic colors={colors} active={b.id === value} icon={b.id === value ? "CircleCheck" : "Circle"} onPress={() => onSelect(b.id)} />)}</View>;
}
function PlanForm({ scope, colors, members, initial, reviewersOnly = false, busy, save, cancel }: Common & {
  members: Bot[]; initial: Partial<DeliveryPlan>; reviewersOnly?: boolean; busy: boolean; save(plan: DeliveryPlan): void; cancel(): void;
}) {
  const work = useWorkTasks(scope);
  const [taskRef, selectTask] = useState(initial.taskRef ?? "");
  const [drafts, setDrafts] = useState<Record<string, Partial<DeliveryPlan>>>(() => ({ [taskRef]: initial }));
  const selected = work.tasks.some(t => t.id === taskRef);
  const source = useWorkTaskPlan(scope, !reviewersOnly && selected ? taskRef : "");
  const edits = drafts[taskRef] ?? {};
  const plan = deliveryDraft(taskRef, edits, source.data);
  const reviewers = members.filter(b => b.id !== plan.implementerRef), conditions = plan.conditions;
  const change = (fields: Partial<DeliveryPlan>) => setDrafts(prev => ({
    ...prev, [taskRef]: { ...prev[taskRef], ...fields },
  }));
  const chooseTask = (next: string) => {
    if (!taskRef) setDrafts(prev => ({ ...prev, [next]: edits }));
    selectTask(next);
  };
  const patchCondition = (index: number, fields: Partial<DeliveryPlan["conditions"][number]>) => change({ conditions: conditions.map((c, i) => i === index ? { ...c, ...fields } : c) });
  const valid = !work.loading && !work.error && selected && (reviewersOnly || !!source.data || source.isError) && members.some(b => b.id === plan.implementerRef) &&
    conditions.every(c => reviewers.some(b => b.id === c.reviewerRef)) && DeliveryPlanSchema.safeParse(plan).success;
  return <Card colors={colors}><Section title={reviewersOnly ? "Reassign reviewers" : "Delivery plan"} colors={colors}>
    {!reviewersOnly ? <><SelectTask colors={colors} tasks={work.tasks} value={taskRef} onSelect={chooseTask} />
      {selected && source.isError ? <><Feedback colors={colors}>Could not load the PM requirements.</Feedback>
        <Button colors={colors} label="Refresh" tone="secondary" onPress={source.refetch} /></>
        : selected && !source.data ? <Muted colors={colors}>Loading PM requirements…</Muted>
        : source.data ? <>
          <Muted colors={colors}>PM fills untouched fields. Review and edit the plan before saving.</Muted>
          {source.data.truncated ? <Feedback colors={colors}>Some PM text exceeds the plan limits. Review the full task in PM.</Feedback> : null}
          {(!plan.requirement && source.data.requirement || !conditions.length && source.data.conditions.length) ?
            <Button colors={colors} label="Fill empty fields from PM" tone="secondary" onPress={() => change({
              requirement: plan.requirement || source.data!.requirement,
              conditions: conditions.length ? conditions : source.data!.conditions.map(title => ({ title, reviewerRef: "" })),
            })} /> : null}
        </> : taskRef && !work.loading ? <Feedback colors={colors}>Task unavailable. Check project access and try again.</Feedback> : null}
      <Row><Chip colors={colors} label="Code" selected={plan.kind !== "document"} onPress={() => change({ kind: "code" })} />
        <Chip colors={colors} label="PM document" selected={plan.kind === "document"} onPress={() => change({ kind: "document" })} /></Row>
      {plan.kind === "document" ? <Muted colors={colors}>Choose a PM document after implementation. No Git revision or release is needed.</Muted> : null}
      <Field colors={colors} label="Delivery goal" value={plan.goal} onChangeText={goal => change({ goal })} />
      <Field colors={colors} label="Requirement" value={plan.requirement} onChangeText={requirement => change({ requirement })} multiline minHeight={90} />
      {!work.loading && !work.error && !work.tasks.length ? <Muted colors={colors}>Create a task in this PM project, then refresh.</Muted> : null}
      <Section title="Implementer" colors={colors}><SelectPerson colors={colors} members={members} value={plan.implementerRef} onSelect={implementerRef => change({ implementerRef,
        ...(conditions.some(c => c.reviewerRef === implementerRef)
          ? { conditions: conditions.map(c => c.reviewerRef === implementerRef ? { ...c, reviewerRef: "" } : c) } : {}) })} /></Section></> : null}
    {work.loading ? <Muted colors={colors}>Loading project tasks…</Muted> : work.error ? <DataError colors={colors} refresh={work.refresh} /> : !work.tasks.length ? <Button colors={colors} label="Refresh" tone="secondary" onPress={work.refresh} /> : null}
    <Section title="Acceptance conditions" colors={colors}>{conditions.length === 0 ? <Muted colors={colors}>No acceptance conditions set</Muted> : null}
      {conditions.map((c, i) => <Card colors={colors} key={i}>{reviewersOnly ? <UserText value={c.title} colors={colors} /> : <Field label="Verifiable condition" colors={colors} value={c.title} onChangeText={title => patchCondition(i, { title })} />}
        <Muted colors={colors}>Independent reviewer</Muted><SelectPerson colors={colors} members={reviewers} value={c.reviewerRef} onSelect={reviewerRef => patchCondition(i, { reviewerRef })} />
        {!reviewersOnly ? <Button label="Remove condition" tone="secondary" colors={colors} compact onPress={() => change({ conditions: conditions.filter((_, j) => i !== j) })} /> : null}</Card>)}
      {!reviewersOnly && conditions.length < 32 ? <Button label="Add acceptance condition" tone="secondary" colors={colors} onPress={() => change({ conditions: [...conditions, { title: "", reviewerRef: "" }] })} /> : null}
      {!reviewers.length ? <Muted colors={colors}>Assign another active project member for independent verification.</Muted> : null}</Section>
    {!valid ? <Muted colors={colors}>Choose a task and implementer, enter a goal, and give every condition a title and independent reviewer.</Muted> : null}
    <Row><Button label={busy ? "Saving…" : "Save delivery plan"} colors={colors} disabled={busy || !valid} onPress={() => save(plan)} />
      <Button label="Cancel" colors={colors} tone="secondary" disabled={busy} onPress={cancel} /></Row></Section></Card>;
}
function CreateForm({ scope, colors, members, taskRef, saved, cancel }: Common & { members: Bot[]; taskRef?: string; saved(d: DeliveryDetail): void; cancel(): void }) {
  const create = useRpc(deliveryCreateRpc);
  const mutation = useSubmission((plan: DeliveryPlan, requestId) => create({ scope, requestId, plan }), saved);
  return <>{mutation.failed ? <Feedback colors={colors}>Draft not confirmed. Retry the same plan to check the original request.</Feedback> : null}
    <PlanForm scope={scope} colors={colors} members={members} initial={{ taskRef }} save={mutation.submit} cancel={cancel} busy={mutation.busy} /></>;
}
function nextStep(d: DeliveryDetail): string {
  switch (d.stage) {
    case "draft": return !d.plan.requirement || !d.required ? "Add a requirement and at least one verifiable condition before starting work." : "Start implementation when the delivery plan is agreed.";
    case "implementation": return d.plan.kind === "document" ? "Choose the project document for independent verification." : "Submit the exact candidate version for independent verification.";
    case "acceptance": return d.unresolved ? "Resolve failed checks and have an independent reviewer verify each regression." : d.missing ? "Request a check for each gap. Only the assigned reviewer can submit evidence." : d.plan.kind === "document" ? "All checks passed. Confirm document completion." : "All required checks passed. Confirm readiness for release.";
    case "ready": return !d.staging ? d.availability.staging ? "Link successful staging evidence for the accepted candidate." : "Waiting for a verifiable staging source for this project." : d.availability.production ? "Record an independently approved production release and baseline." : "Waiting for valid independent production approval.";
    case "observing": return "An assigned independent reviewer must compare the production measurement with the original baseline.";
    case "complete": return d.plan.kind === "document" ? "Document accepted. No release is required." : "The post-release review passed. No further action is required.";
  }
}
type PickerProps = Common & { value: string; select(value: string): void };
function CodePicker({ scope, colors, taskRef, value, select }: PickerProps & { taskRef: string }) {
  const read = useRpc(workCandidatesRpc), { locale } = useTranslation(messages);
  const load = useCallback((cursor?: string) => read({ scope, taskRef, cursor }), [read, scope, taskRef]);
  const { page, failed, busy, more, refresh } = usePages(load, 0);
  return <Section colors={colors} title="Recorded pull request revisions">
    {failed ? <Feedback colors={colors}>Could not load Git evidence. Enter a known revision or refresh.</Feedback>
      : !page ? <Muted colors={colors}>Loading…</Muted>
      : !page.items.length ? <Muted colors={colors}>No matching revisions on this page. Enter a known revision below.</Muted> : null}
    {page?.items.map(item => <NavRow colors={colors} key={`${item.sha}:${item.observedAt}`} dynamic
      icon="GitCommitHorizontal" active={value === item.sha} label={`${item.sha.slice(0, 12)} · ${item.source}`}
      hint={`${localizePhrase(item.currentTask ? "Current task revision" : "Earlier task revision", locale)} · ${new Date(item.observedAt).toLocaleString(locale)}`}
      onPress={() => select(item.sha)} />)}
    <Row>{page?.next ? <Button colors={colors} label="Load more" disabled={busy} tone="secondary" onPress={more} /> : null}
      <Button colors={colors} label="Refresh" disabled={busy} tone="secondary" onPress={refresh} /></Row>
    <Field colors={colors} label="Candidate version" autoCapitalize="none" value={value} onChangeText={select} />
    <Muted colors={colors}>Use the full immutable revision (40 or 64 hexadecimal characters).</Muted>
  </Section>;
}
function DocumentPicker({ scope, colors, value, select }: PickerProps) {
  const list = useRpc(workDocumentsRpc);
  const load = useCallback(async () => ({ items: (await list(scope)).documents, next: null }), [scope, list]);
  const { page, failed, busy, refresh } = usePages(load, 0);
  const [query, setQuery] = useState(""), [limit, setLimit] = useState(12);
  const matches = page?.items.filter(doc => `${doc.title} ${doc.id}`.toLowerCase().includes(query.toLowerCase())) ?? [];
  return <Section colors={colors} title="PM document">
    {failed ? <Feedback colors={colors}>Could not load project documents.</Feedback> : !page ? <Muted colors={colors}>Loading…</Muted>
      : !page.items.length ? <Muted colors={colors}>Save the document in this PM project, then refresh.</Muted> : null}
    {page && page.items.length > 12 ? <SearchInput colors={colors} label="Find document" value={query} onChangeText={setQuery} /> : null}
    {matches.slice(0, limit).map(doc => <NavRow key={doc.id} colors={colors} label={doc.title || doc.id} dynamic icon="FileText"
      hint={doc.id} active={value === documentCandidate(doc)} onPress={() => select(documentCandidate(doc))} />)}
    <Row>{matches.length > limit ? <Button colors={colors} label="Load more" tone="secondary" onPress={() => setLimit(n => n + 12)} /> : null}
      <Button colors={colors} label="Refresh" disabled={busy} tone="secondary" onPress={() => { select(""); refresh(); }} /></Row>
  </Section>;
}

function DocumentLink({ scope, colors, candidate, revision }: Common & { candidate: string; revision: number }) {
  const read = useRpc(workDocumentRpc), [error, setError] = useState(false);
  const [doc, setDoc] = useState<WorkDocument>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let live = true;
    setError(false);
    void read({ scope, documentRef: documentId(candidate) }).then(value => {
      if (live) setDoc(value);
    }, () => { if (live) { setDoc(undefined); setError(true); } });
    return () => { live = false; };
  }, [read, scope, candidate, revision, attempt]);
  return <>{doc ? <>
    <UserText colors={colors} value={doc.title || doc.id} />
    {documentCandidate(doc) !== candidate ? <Feedback colors={colors}>The PM document has changed since submission. This link opens the current version.</Feedback> : null}
    <NavRow colors={colors} icon="FileText" label="Open document in PM" hint={doc.id} onPress={() => void openExternalUrl(doc.url).catch(() => setError(true))} />
  </> : !error ? <Muted colors={colors}>Loading…</Muted> : null}
    {error ? <><Feedback colors={colors}>Could not open the PM document.</Feedback>
      <Button label="Refresh" colors={colors} tone="secondary" onPress={() => retry(n => n + 1)} /></> : null}</>;
}

function Transitions({ scope, d, colors, busy, disabled, change }: Common & { d: DeliveryDetail; busy: boolean; disabled: boolean; change(a: DeliveryAction): void }) {
  const [candidate, setCandidate] = useState(""), [record, setRecord] = useState(""), [notes, setNotes] = useState(""), [rollback, setRollback] = useState("");
  const [metric, setMetric] = useState(""), [amount, setAmount] = useState(""), [unit, setUnit] = useState("");
  const locked = disabled || busy;
  const act = (label: string, action: DeliveryAction, ok = true) => <Button label={busy ? "Saving…" : label} colors={colors} disabled={locked || !ok} onPress={() => change(action)} />;
  const publish = { kind: "publish" as const, recordRef: record.trim(), notes, rollback, baseline: { metric, unit, value: Number(amount) } };
  switch (d.stage) {
    case "draft": return act("Start implementation", { kind: "implement" }, !!d.plan.requirement && d.required > 0);
    case "implementation": return d.plan.kind === "document" ? <>
      <DocumentPicker scope={scope} colors={colors} value={candidate} select={setCandidate} />
      {act("Send for independent acceptance", { kind: "accept", candidate }, !!candidate)}</>
      : <><CodePicker scope={scope} colors={colors} taskRef={d.taskRef} value={candidate} select={setCandidate} />
        {act("Send for independent acceptance", { kind: "accept", candidate: candidate.trim().toLowerCase() }, CandidateSchema.safeParse(candidate.trim().toLowerCase()).success)}</>;
    case "acceptance": return <Row>{d.plan.kind === "document"
      ? act("Complete document delivery", { kind: "finishDocument" }, d.required > 0 && d.passed === d.required && !d.unresolved)
      : act("Mark ready for release", { kind: "ready" }, d.required > 0 && d.passed === d.required && !d.unresolved)}
      <Button colors={colors} tone="secondary" label="Return to implementation" disabled={locked} onPress={() => change({ kind: "rework" })} /></Row>;
    case "ready": return <>
      {!d.staging && d.availability.staging ? <><Field colors={colors} label="Staging deployment number" value={record} onChangeText={setRecord} autoCapitalize="none" />
        {act("Verify staging record", { kind: "stage", recordRef: record.trim() }, /^[1-9][0-9]{0,15}$/.test(record.trim()))}</> : null}
      {!d.availability.production ? <Muted colors={colors}>Waiting for valid independent production approval.</Muted> : !d.staging ? <Muted colors={colors}>Verify staging for this candidate before recording production.</Muted> : <>
        <Muted colors={colors}>Recording reads verified release evidence. It does not deploy or approve changes.</Muted>
        <Field colors={colors} label="Production release reference" value={record} onChangeText={setRecord} autoCapitalize="none" />
        <Field colors={colors} label="Release notes" value={notes} onChangeText={setNotes} multiline />
        <Field colors={colors} label="Rollback plan" value={rollback} onChangeText={setRollback} multiline />
        <Field colors={colors} label="Baseline metric" value={metric} onChangeText={setMetric} />
        <Row><Field colors={colors} label="Measured value" value={amount} onChangeText={setAmount} /><Field colors={colors} label="Measurement unit" value={unit} onChangeText={setUnit} /></Row>
        {act("Record verified release", publish, !!amount.trim() && DeliveryActionSchema.safeParse(publish).success)}</>}
      <Button colors={colors} tone="secondary" label="Return to implementation" disabled={locked} onPress={() => change({ kind: "rework" })} /></>;
    default: return null;
  }
}
function ReleaseSection({ d, colors, open }: { d: DeliveryDetail; colors: Colors; open(ref: string): void }) {
  const { locale } = useTranslation(messages);
  return <Section colors={colors} title="Release and review">{d.staging ? <Card colors={colors}><Muted colors={colors}>Staging evidence</Muted><Report proof={d.staging} colors={colors} /></Card> : <Muted colors={colors}>No verified staging record yet.</Muted>}
    {!d.releases.length ? <Muted colors={colors}>No verified production release recorded.</Muted> : null}
    {d.releases.map(r => <Card key={r.production.recordRef} colors={colors}>
      <Muted colors={colors}>Candidate version</Muted><UserText colors={colors} value={r.production.candidate} />
      <Muted colors={colors}>Staging evidence</Muted><Report colors={colors} proof={r.staging} />
      <Muted colors={colors}>Production release</Muted><Report colors={colors} proof={r.production} />
      <Muted colors={colors}>Production check</Muted><Report colors={colors} proof={r.check} />
      <Muted colors={colors}>Independent approval</Muted><UserText colors={colors} value={`${r.approverName} · ${new Date(r.approvedAt).toLocaleString(locale)}`} />
      <Muted colors={colors}>Release notes</Muted><UserText colors={colors} value={r.notes} />
      <Muted colors={colors}>Rollback plan</Muted><UserText colors={colors} value={r.rollback} />
      <Muted colors={colors}>Production baseline</Muted><MeasureValue measurement={r.baseline} colors={colors} />
      <UserText colors={colors} value={new Date(r.baselineAt).toLocaleString(locale)} /><Evidence colors={colors} link={r.baselineEvidence} open={open} />
      <Muted colors={colors}>Review deadline</Muted><UserText colors={colors} value={new Date(r.reviewDueAt).toLocaleString(locale)} />
      {r.review ? <><Text style={{ color: colors.foreground }}>{outcomes[r.review.outcome]}</Text><UserText colors={colors} value={new Date(r.review.at).toLocaleString(locale)} />
        <MeasureValue colors={colors} measurement={r.review.measurement} /><Evidence colors={colors} link={r.review.evidence} open={open} /></> : <Muted colors={colors}>{d.due ? "Review overdue" : "Awaiting post-release review"}</Muted>}
    </Card>)}</Section>;
}
const reviewInstructions = "Independently recheck only this condition. Use read_delivery first. Stop if the candidate, version or assignment changed. Inspect the original work and prior evidence; never infer a pass from chat. Use verify_delivery with your measured outcome, measurement (metric, unit, value) and accessible PM evidenceTaskRef. If evidence is missing, report the gap instead. Preserve prior evidence.";

function RequestCheck({ scope, colors, d, conditionId, disabled, refresh }: Common & {
  d: DeliveryDetail; conditionId: string; disabled: boolean; refresh(): void;
}) {
  const { locale } = useTranslation(messages);
  const send = useRpc(teamSendRpc), read = useRpc(deliveryGetRpc), history = useRpc(teamListRpc);
  const lock = useRef(false), mounted = useRef(false);
  const [status, setStatus] = useState<"idle" | "pending" | "sent" | "unknown" | "missing" | "unavailable">("idle");
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function request() {
    if (disabled || lock.current || status === "sent") return;
    lock.current = true;
    setStatus("pending");
    let offered = false;
    try {
      const fresh = await read({ scope, id: d.id });
      if (!mounted.current) return;
      if (fresh.version !== d.version || fresh.taskRef !== d.taskRef) { setStatus("unavailable"); refresh(); return; }
      const payload = reviewRequest(scope, fresh, conditionId, localizePhrase(reviewInstructions, locale));
      if (status === "unknown") {
        // An ambiguous send is never replayed automatically. Check the original room receipt.
        const page = await history({ scope, limit: 100 });
        const found = page.messages.some(m => m.author.kind === "host" && m.clientRequestId === payload.clientRequestId);
        setStatus(found ? "sent" : "missing");
        return;
      }
      offered = true;
      await send(payload);
      setStatus("sent");
    } catch { setStatus(offered || status === "unknown" ? "unknown" : "unavailable"); }
    finally { lock.current = false; }
  }
  return status === "sent" ? <Muted colors={colors}>Requested in team chat. Waiting for independent evidence.</Muted> : <>
    {status === "unknown" ? <Feedback colors={colors}>Send not confirmed. Check team chat for the original request.</Feedback>
      : status === "missing" ? <Muted colors={colors}>No recent receipt found. Retry with the same request ID.</Muted>
      : status === "unavailable" ? <Feedback colors={colors}>Refresh the delivery before requesting verification.</Feedback> : null}
    <Button colors={colors} tone="secondary" disabled={disabled || status === "pending"} onPress={() => void request()}
      label={status === "unknown" ? "Check request status" : status === "pending" ? "Checking…" : "Request independent recheck"} />
  </>;
}

function DeliveryContents({ d, colors, scope, members, revision, refresh, changed }: Common & {
  d: DeliveryDetail; members: Bot[]; revision: number; refresh(): void; changed(d: DeliveryDetail): void;
}) {
  const { locale } = useTranslation(messages), rpc = useRpc(deliveryChangeRpc);
  const [base, setBase] = useState(d), [editing, setEditing] = useState(false), [history, showHistory] = useState(false), [evidence, open] = useState("");
  const [formKey, resetForm] = useState(0);
  const [releaseOpen, setReleaseOpen] = useState(false);
  const adopt = (fresh: DeliveryDetail) => { setBase(fresh); setEditing(false); resetForm(i => i + 1); };
  const mutation = useSubmission((action: DeliveryAction, requestId) => rpc({ scope, id: d.id, version: base.version, requestId, action }), fresh => { adopt(fresh); changed(fresh); }, base.version);
  const stale = base.version !== d.version;
  if (evidence) return <WorkTaskDetail scope={scope} taskRef={evidence} colors={colors} onBack={() => open("")} />;
  return <><Card colors={colors}><UserText colors={colors} value={d.goal} />
    <Text style={{ color: colors.foreground }}>{stages[d.stage]}</Text>
    <Muted colors={colors}>{d.plan.kind === "document" ? "PM document" : "Code"}</Muted>
    <Muted colors={colors}>Implementer</Muted><UserText colors={colors} value={d.implementerName || localizePhrase("Archived member", locale)} />
    <Text translate={false} style={{ color: colors.foreground }}>{progress(d, locale)}</Text>
    <Text style={{ color: colors.foreground, fontWeight: "600" }}>Next action</Text><Muted colors={colors}>{nextStep(d)}</Muted>
    {d.due ? <Feedback colors={colors}>Review overdue</Feedback> : null}</Card>
    {stale ? <Card colors={colors}><Feedback colors={colors}>This delivery changed. Load the latest version before taking action.</Feedback>
      <Button colors={colors} label="Use latest version" disabled={mutation.busy} onPress={() => adopt(d)} /></Card> : null}
    {mutation.failed ? <Card colors={colors}><Feedback colors={colors}>Change not confirmed. Refresh the delivery and check the requirements or evidence before retrying.</Feedback>
      {d.plan.kind === "document" ? <Muted colors={colors}>If the document changed, return to implementation and submit its current version.</Muted> : null}
      <Button colors={colors} label="Refresh" tone="secondary" onPress={refresh} /></Card> : null}
    <Section colors={colors} title="Goal and acceptance"><Card colors={colors}><Muted colors={colors}>Requirement</Muted>
      {d.plan.requirement ? <UserText colors={colors} value={d.plan.requirement} /> : <Muted colors={colors}>No requirement recorded.</Muted>}
      <Muted colors={colors}>Linked PM task</Muted><Evidence colors={colors} link={d.task} open={open} />
      {d.candidate ? d.plan.kind === "document" ? <DocumentLink key={d.candidate} colors={colors} scope={scope} candidate={d.candidate} revision={revision} />
        : <><Muted colors={colors}>Candidate version</Muted><UserText colors={colors} value={d.candidate} /></> : null}
      {!d.conditions.length ? <Muted colors={colors}>No acceptance conditions set</Muted> : null}
      {d.conditions.map(c => <Card colors={colors} key={c.id}><UserText colors={colors} value={c.title} />
        <Text style={{ color: c.outcome === "passed" ? colors.statusSuccess : c.outcome === "failed" ? colors.statusDanger : colors.statusWarning }}>
          {c.outcome === "pending" && d.stage === "acceptance" ? "Missing evidence" : outcomes[c.outcome]}</Text>
        <Muted colors={colors}>Independent reviewer</Muted><UserText colors={colors} value={c.reviewerName || localizePhrase("Archived member", locale)} />
        {c.measurement ? <MeasureValue colors={colors} measurement={c.measurement} /> : null}{c.evidence ? <Evidence colors={colors} link={c.evidence} open={open} /> : null}
        {d.stage === "acceptance" && c.outcome !== "passed" ? <RequestCheck key={d.version} scope={scope} colors={colors} d={d} conditionId={c.id}
          disabled={stale || mutation.busy || !members.some(m => m.id === c.reviewerRef && !m.archived)} refresh={refresh} /> : null}</Card>)}
      {editing && !stale ? <PlanForm key={formKey} scope={scope} colors={colors} members={members} initial={base.plan} reviewersOnly={base.stage === "implementation"}
        busy={mutation.busy} save={plan => { void mutation.submit({ kind: "edit", plan }); }} cancel={() => setEditing(false)} /> : null}
      {!editing && (d.stage === "draft" || d.stage === "implementation") ? <Button label={d.stage === "draft" ? "Edit delivery plan" : "Reassign reviewers"} colors={colors} tone="secondary" disabled={stale || mutation.busy} onPress={() => setEditing(true)} /> : null}
      {!editing && (d.stage === "draft" || d.stage === "implementation" || d.stage === "acceptance") ? <Transitions key={formKey} scope={scope} d={base} colors={colors} busy={mutation.busy} disabled={stale} change={mutation.submit} /> : null}</Card></Section>
    {d.plan.kind !== "document" && (d.stage === "ready" || d.staging || d.releases.length > 0) ? <>
      {d.reviewDueAt ? <UserText colors={colors} value={`${localizePhrase("Review deadline", locale)} · ${new Date(d.reviewDueAt).toLocaleString(locale)}`} /> : null}
      <Button colors={colors} tone="secondary" label={releaseOpen ? "Hide release details" : "Show release and rollback details"} onPress={() => setReleaseOpen(v => !v)} />
      <View style={{ display: releaseOpen ? "flex" : "none", gap: 10 }}>
        {releaseOpen ? <ReleaseSection d={d} colors={colors} open={open} /> : null}
        {d.stage === "ready" ? <Card colors={colors}><Transitions key={formKey} scope={scope} d={base} colors={colors} busy={mutation.busy} disabled={stale} change={mutation.submit} /></Card> : null}
      </View>
    </> : null}
    {d.issues.length ? <Section colors={colors} title="Issues and regression checks">
      {d.issues.map(i => <Card colors={colors} key={i.id}><UserText colors={colors} value={i.title} /><Text style={{ color: colors.foreground }}>{i.resolved ? "Regression verified" : "Needs regression check"}</Text>
        <Muted colors={colors}>Candidate version</Muted><UserText colors={colors} value={i.candidate} />
        <UserText colors={colors} value={new Date(i.at).toLocaleString(locale)} /><Evidence colors={colors} link={i.evidence} open={open} /></Card>)}</Section> : null}
    <Button label={history ? "Hide history" : "Show delivery history"} colors={colors} tone="secondary" onPress={() => showHistory(v => !v)} />
    {history ? <History scope={scope} colors={colors} id={d.id} revision={revision} open={open} /> : null}</>;
}
function DetailPane({ scope, colors, members, selected, revision, refresh }: Common & { members: Bot[]; selected: string; revision: number; refresh(): void }) {
  const get = useRpc(deliveryGetRpc), [d, set] = useState<DeliveryDetail | null>(null), [failed, fail] = useState(false);
  const seq = useRef(0);
  useEffect(() => { const v = ++seq.current;
    void get({ scope, id: selected }).then(fresh => { if (v === seq.current) { set(prior => prior && prior.version > fresh.version ? prior : fresh); fail(false); } }, () => { if (v === seq.current) { set(null); fail(true); } });
    return () => { seq.current++; };
  }, [get, scope, selected, revision]);
  if (failed) return <DataError colors={colors} refresh={refresh} />;
  if (!d) return <Muted colors={colors}>Loading delivery…</Muted>;
  return <DeliveryContents colors={colors} scope={scope} members={members} d={d} revision={revision} refresh={refresh} changed={fresh => { seq.current++; set(fresh); refresh(); }} />;
}
function ScopedPanel({ scope, colors, compact, members, taskRef, deliveryId }: PanelProps) {
  const updates = useUpdates(scope, colors);
  const [filter, setFilter] = useState<Filter>("all"), [linked, setLinked] = useState(taskRef), [selected, select] = useState(deliveryId), [creating, setCreating] = useState(false);
  const details = !!selected || creating;
  const close = () => { select(undefined); setCreating(false); };
  return <View style={{ flex: 1, minHeight: 0 }}>{updates.watcher}<View style={{ flex: 1, flexDirection: compact ? "column" : "row", minHeight: 0 }}>
    {!compact || !details ? <ScrollView style={{ flex: compact ? 1 : 0.44, minWidth: 0 }} contentContainerStyle={{ padding: 12, gap: 10 }}>
      <Section title={linked ? "Deliveries for linked task" : "Delivery"} colors={colors}><Row>{(Object.keys(filters) as Filter[]).map(f => <Chip colors={colors} key={f} label={filters[f]} selected={f === filter} onPress={() => setFilter(f)} />)}</Row>
        {linked ? <Button colors={colors} label="Show project deliveries" tone="secondary" onPress={() => setLinked(undefined)} /> : null}
        <Row><Button colors={colors} label="New delivery draft" onPress={() => { select(undefined); setCreating(true); }} /><Button colors={colors} label="Refresh" tone="secondary" onPress={updates.refresh} /></Row>
        <DeliveryRows key={JSON.stringify([filter, linked])} colors={colors} scope={scope} revision={updates.revision} selected={selected} taskRef={linked} filter={filter} onOpen={r => { setCreating(false); select(r.id); }} /></Section>
    </ScrollView> : null}
    {!compact || details ? <ScrollView key={selected ?? (creating ? "create" : "empty")} style={{ flex: 1, minWidth: 0 }} contentContainerStyle={{ padding: 12, gap: 12 }}>
      {details ? <Button compact label="Back to deliveries" colors={colors} tone="secondary" onPress={close} /> : null}
      {creating ? <CreateForm scope={scope} colors={colors} members={members} taskRef={linked} cancel={close} saved={d => { if (linked) setLinked(d.taskRef); setCreating(false); select(d.id); updates.refresh(); }} />
        : selected ? <DetailPane key={selected} colors={colors} scope={scope} members={members} selected={selected} revision={updates.revision} refresh={updates.refresh} />
        : <Muted colors={colors}>Select a delivery to inspect its evidence, or create a draft.</Muted>}
    </ScrollView> : null}</View></View>;
}
export function DeliveryPanel(props: PanelProps) {
  const scope = useStableScope(props.scope);
  return <ScopedPanel key={JSON.stringify([workKey(scope), props.taskRef, props.deliveryId])} {...props} scope={scope} />;
}
