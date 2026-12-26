import { useRpc, useSubscription, useTranslation } from "@getpaseo/plugin/client";
import { FlatList, ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AppState, Pressable, View } from "react-native";
import type { Bot } from "../shared/bot";
import { teamListRpc, teamReadRpc, teamRoomSubscription, teamSendRpc, type TeamMessage } from "../shared/team-chat";
import { workKey, type WorkScope } from "../shared/work-scope";
import type { TeamView } from "./team-workspace";
import { AutonomyPanel } from "./autonomy";
import type { DeviceDrafts } from "./conversations";
import { TeamArtifacts, TeamWork } from "./team-work";
import { localizePhrase, messages } from "./i18n";
import { SavedTeamHandoffApprovals } from "./bot-permissions";
import { TeamComposer } from "./team-composer";
import { draftRequest, emptyTeamDraft, readTeamDraft, requestKey, writeTeamDraft, type TeamDraft } from "./team-draft";
import { TeamHistory } from "./team-history";
import { replyAddress } from "../shared/room-routing";
import type { Participation } from "../shared/room-participant";
import { RoomTopics, TopicForm } from "./room-topics";
import { TeamFollowup } from "./team-followup";
import { useAutonomy } from "./use-autonomy";
import { ClaimForm } from "./team-room-forms";
import { Actor, MessageCard, Timeline, type RoomActions } from "./team-timeline";
import { Button, IconButton, Muted, Row, SearchInput, Text, type Colors } from "./ui";
import { WorkTaskDetail } from "./work-scope";

type Side = { kind: "source" | "search" | "topics" | "followup" } | { kind: "thread"; root: string } | { kind: "message" | "task"; id: string }
  | { kind: "claim" | "topic"; source: TeamMessage };
const pageKey = (s: Side) => JSON.stringify([s.kind, "id" in s ? s.id : s.kind === "thread" ? s.root : "source" in s ? s.source.id : null]);
const titles = { source: "Choose a source message", search: "Find messages", thread: "Message thread", message: "Original message", task: "Linked PM task",
  claim: "Start collaboration", topic: "Save as topic", topics: "Work topics", followup: "Team lessons & risks" };

function RoomWatch({ scope, history, status, signal, participant }: { scope: WorkScope; history: TeamHistory; status(s: string): void; signal(version: number): void; participant?: string }) {
  const stream = useSubscription(teamRoomSubscription, { scope, participant }, e => {
    if (workKey(e.scope) !== workKey(scope)) return;
    signal(e.version);
    if (e.version > history.snapshot().version) void history.refresh();
  });
  useEffect(() => { status(stream.status); if (stream.status === "live") void history.refresh(); }, [history, stream.status, status]);
  return null;
}

function useHistory(scope: WorkScope, participant?: string, threadRef?: string) {
  const list = useRpc(teamListRpc);
  const transport = useRef(list);
  transport.current = list;
  return useMemo(() => new TeamHistory(window => transport.current({ scope, participant, ...(threadRef ? { threadRef } : {}), ...window }), !!threadRef), [scope, participant, threadRef]);
}

function Thread({ scope, root, revision, members, colors, actions, participant }: {
  scope: WorkScope; root: string; revision: number; members: Bot[]; colors: Colors; actions: RoomActions; participant?: string;
}) {
  const history = useHistory(scope, participant, root);
  useEffect(() => { if (revision >= 0) void history.refresh(); }, [history, revision]);
  return <Timeline history={history} colors={colors} members={members} actions={actions} inThread />;
}

function RoomSearch({ history, members, colors, actions, picking }: { history: TeamHistory; members: Bot[]; colors: Colors; actions: RoomActions; picking: boolean }) {
  const page = useSyncExternalStore(history.subscribe, history.snapshot);
  const { locale } = useTranslation(messages);
  const [query, setQuery] = useState(""), [selected, select] = useState<string | null>(null);
  const needle = query.trim().toLocaleLowerCase(locale);
  const matches = useMemo(() => {
    const matching = needle ? page.messages.filter(m => m.text.toLocaleLowerCase(locale).includes(needle)) : picking ? page.messages.slice() : [];
    return picking ? matching.reverse() : matching;
  }, [needle, locale, page.messages, picking]);
  const found = selected ? matches.findIndex(m => m.id === selected) : -1;
  const at = found < 0 ? matches.length - 1 : found;
  const current = matches[at];
  return <View style={{ flex: 1, minHeight: 0, paddingHorizontal: 10, gap: 8 }}>
    <SearchInput colors={colors} label="Search loaded message text" value={query} autoFocus={!picking} onChangeText={value => { setQuery(value); select(null); }} />
    {picking ? <FlatList data={matches} style={{ flex: 1 }} keyboardShouldPersistTaps="handled" keyExtractor={m => m.id}
      ListEmptyComponent={<Muted colors={colors}>{needle ? "No matches in loaded messages." : page.through === null ? "Loading…" : "No messages yet. Start the team conversation."}</Muted>}
      renderItem={({ item }) => <Pressable accessibilityRole="button" onPress={() => actions.claim(item)}
        style={({ pressed }) => ({ paddingVertical: 12, paddingHorizontal: 8, gap: 6, backgroundColor: pressed ? colors.surface2 : colors.surface0, borderBottomWidth: 1, borderColor: colors.border })}>
        <Row><Actor actor={item.author} members={members} colors={colors} /><Muted colors={colors}>{new Date(item.at).toLocaleString(locale)}</Muted></Row>
        <Text translate={false} numberOfLines={3} style={{ color: colors.foreground, lineHeight: 20 }}>{item.text}</Text>
        {!!item.task?.title && <Text translate={false} numberOfLines={1} style={{ color: colors.foregroundMuted }}>{item.task.title}</Text>}
      </Pressable>} /> : current ? <>
      <Row><Text translate={false} accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted }}>
        {`${localizePhrase("Match", locale)} ${matches.length - at} / ${matches.length}`}
      </Text>
        <IconButton colors={colors} icon="ChevronUp" label="Previous match" disabled={matches.length < 2}
          onPress={() => select(matches[(at + 1) % matches.length]!.id)} />
        <IconButton colors={colors} icon="ChevronDown" label="Next match" disabled={matches.length < 2}
          onPress={() => select(matches[(at + matches.length - 1) % matches.length]!.id)} />
      </Row>
      <ScrollView key={current.id} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 12 }}>
        <MessageCard m={current} colors={colors} members={members} actions={actions}
          records={page.collaborations.filter(c => c.sourceRef === current.id)} notices={page.notices.filter(n => n.sourceRef === current.id)} />
      </ScrollView>
    </> : <Muted colors={colors}>{needle ? "No matches in loaded messages." : "Search the messages loaded for this project."}</Muted>}
    {page.olderFailed && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Earlier messages could not be loaded.</Text>}
    {page.older && <Button colors={colors} compact tone="secondary" label={page.fetchingOlder ? "Loading…" : "Load earlier messages"}
      disabled={page.fetchingOlder} onPress={() => void history.previous()} />}
  </View>;
}

function Original({ scope, id, colors, members, actions, history, participant }: {
  participant?: string;
  scope: WorkScope; id: string; colors: Colors; members: Bot[]; actions: RoomActions; history: TeamHistory;
}) {
  const list = useRpc(teamListRpc), [message, setMessage] = useState<TeamMessage | null>(null), [error, setError] = useState(false), [rev, retry] = useState(0);
  const page = useSyncExternalStore(history.subscribe, history.snapshot);
  useEffect(() => { let live = true; setError(false);
    void list({ scope, participant, messageRef: id }).then(p => { if (live) { setMessage(p.messages[0] ?? null); setError(!p.messages.length); } }, () => { if (live) setError(true); });
    return () => { live = false; };
  }, [id, list, scope, participant, rev]);
  return message ? <MessageCard m={message} colors={colors} members={members} actions={actions}
    records={page.collaborations.filter(c => c.sourceRef === id)} notices={page.notices.filter(n => n.sourceRef === id)} /> : error ?
    <View><Muted colors={colors}>Message unavailable. Check project access and try again.</Muted><Button colors={colors} label="Refresh" onPress={() => retry(v => v + 1)} /></View> : <Muted colors={colors}>Loading…</Muted>;
}

export function TeamChat({ scope: selectedScope, members, directory, leadRef, recipient, heading, draft: stored, onDraftChange,
  colors, compact: stacked, view, onView, initialRecord, memberList, delivery, onOpenDelivery, getClaim, setClaim,
  initialWorkId, workDrafts, onOpenAgent, topicDrafts, viewer, listeners }: {
  topicDrafts: DeviceDrafts; viewer?: Participation; listeners: string[];
  scope: WorkScope; members: Bot[]; directory: Bot[]; leadRef: string; draft: string; onDraftChange(text: string): void;
  colors: Colors; compact: boolean; view: TeamView; onView(view: TeamView): void; onOpenDelivery(taskRef: string, deliveryId?: string): void;
  initialWorkId?: string; workDrafts: DeviceDrafts; onOpenAgent?(agentId: string): void;
  recipient: string; heading(actions?: ReactNode, status?: string, back?: () => void, changeView?: (view: TeamView) => void): ReactNode;
  memberList: ReactNode; delivery: ReactNode; initialRecord?: string; getClaim(id: string): string; setClaim(id: string, value: string): void;
}) {
  const active = view === "chat", watching = view !== "members";
  const [recordId, setRecordId] = useState(initialRecord?.startsWith("message:") ? undefined : initialRecord);
  const [artifacts, showArtifacts] = useState(false);
  const [workId, selectWork] = useState<string | null | undefined>(initialWorkId);
  const [workSignal, signalWork] = useState(-1);
  // Parent keys this component by host and scope, but may reconstruct the scope object on every keystroke.
  const { teamId, workspaceId, projectId } = selectedScope;
  const scope = useMemo(() => ({ teamId, workspaceId, projectId }), [teamId, workspaceId, projectId]);
  const participant = viewer?.ticket;
  const canAssign = viewer?.member.assign ?? true, canDiscuss = viewer?.member.discuss ?? true;
  const sendRpc = useRpc(teamSendRpc), markRead = useRpc(teamReadRpc), history = useHistory(scope, participant);
  const snapshot = useSyncExternalStore(history.subscribe, history.snapshot);
  const [sides, setSides] = useState<Side[]>(() => initialRecord?.startsWith("message:")
    ? [{ kind: "message", id: initialRecord.slice("message:".length) }] : []), side = sides.at(-1);
  const [following, setFollowing] = useState(true), [sending, setSending] = useState(false);
  const [subscription, status] = useState("connecting"), [generation, reconnect] = useState(0);
  const [foreground, setForeground] = useState(() => AppState.currentState !== "background" && AppState.currentState !== "inactive");
  const [receiptError, setReceiptError] = useState(false), [receiptRetry, retryReceipt] = useState(0);
  const disconnected = subscription === "error" || subscription === "closed";
  const workState = useAutonomy({ scope, foreground: foreground && watching, live: subscription === "live",
    roomVersion: Math.max(workSignal, snapshot.version), drafts: workDrafts, selected: workId, select: selectWork, participant, canAssign });
  const works = workState.page?.works ?? [];
  const thread = side?.kind === "thread" ? side.root : undefined;
  const value = thread ? topicDrafts.get(thread) : stored;
  const draft = useMemo(() => readTeamDraft(value), [value]);
  const [sendError, setSendError] = useState<string>();
  const currentDraft = useRef(draft), persist = useRef(onDraftChange), inflight = useRef(false), mounted = useRef(true);
  currentDraft.current = draft;
  persist.current = thread ? text => topicDrafts.set(thread, text) : onDraftChange;
  const change = useCallback((next: TeamDraft) => { currentDraft.current = next; persist.current(writeTeamDraft(next)); }, []);
  const pending = draft.request;
  const delivered = !!pending && snapshot.messages.some(m => m.author.kind === "host" && m.author.memberId === viewer?.member.id && m.clientRequestId === pending);
  useEffect(() => { if (delivered && currentDraft.current.request === pending) change(emptyTeamDraft); }, [delivered, pending, change]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => { const sub = AppState.addEventListener("change", state => setForeground(state === "active")); return () => sub.remove(); }, []);
  useEffect(() => {
    if (!watching || !foreground) return;
    void history.refresh();
    const timer = setInterval(() => { if (disconnected) reconnect(v => v + 1); void history.refresh(); }, 15000);
    return () => clearInterval(timer);
  }, [history, watching, foreground, disconnected]);
  const seen = useRef(0);
  useEffect(() => {
    const through = snapshot.through;
    if (!active || !foreground || side || !following || through === null || through <= Math.max(seen.current, snapshot.readThrough)) return;
    let live = true;
    void markRead({ scope, participant, throughSequence: through }).then(p => { seen.current = Math.max(seen.current, p.readThrough); if (live) setReceiptError(false); }, () => { if (live) setReceiptError(true); });
    return () => { live = false; };
  }, [active, foreground, !!side, following, snapshot.through, snapshot.readThrough, scope, participant, markRead, receiptRetry, subscription]);
  async function send(initial: TeamDraft) {
    if (inflight.current || !initial.text.trim() || (thread && initial.reply?.root !== thread)) return;
    const submitted = { ...initial, request: initial.request ?? requestKey() };
    inflight.current = true; change(submitted); setSending(true); setSendError(undefined);
    try {
      const { message } = await sendRpc({ scope, participant, ...draftRequest(submitted) });
      history.acknowledge(message);
      if (mounted.current && currentDraft.current.request === submitted.request) change(emptyTeamDraft);
    } catch (error) {
      // Only known refusals are safe to surface; an interrupted send keeps its original key.
      const message = error instanceof Error ? error.message : "";
      const refusal = ["The recipients changed. Review this message before sending.",
        "A selected teammate cannot access this project.", "The reply must use the original task.",
        "Your PM membership does not allow this action."].find(reason => message.includes(reason));
      if (mounted.current) setSendError(refusal);
    } finally { inflight.current = false; if (mounted.current) { setSending(false); void history.refresh(); } }
  }
  const show = (next: Side) => setSides(previous => {
    const key = pageKey(next), index = previous.findIndex(p => pageKey(p) === key);
    return index < 0 ? [...previous, next] : previous.slice(0, index + 1);
  });
  const close = () => setSides(all => all.slice(0, -1));
  const answers = useMemo(() => {
    const bySource = new Map<string, TeamMessage[]>();
    for (const message of snapshot.messages) {
      if (message.author.kind !== "bot") continue;
      for (const ref of message.sourceRefs ?? (message.replyTo ? [message.replyTo] : [])) {
        const rows = bySource.get(ref) ?? [];
        rows.push(message);
        bySource.set(ref, rows);
      }
    }
    return bySource;
  }, [snapshot.messages]);
  const workBySource = useMemo(() => new Map(works.map(work => [work.sourceRef, work])), [works]);
  const activeTasks = useMemo(() => {
    const tasks = new Map<string, string>();
    for (const work of works) {
      if (work.task && work.status !== "completed" && work.status !== "cancelled") tasks.set(work.task.id, work.id);
    }
    return tasks;
  }, [works]);
  const topicTitles = useMemo(() => new Map(snapshot.topics?.map(t => [t.root, t.title])), [snapshot.topics]);
  const openWork = (id: string) => { workState.choose(id); setSides([]); onView("autonomy"); };
  const deliveryFor = (ref: string, deliveryId?: string) => {
    if (viewer) { show({ kind: "task", id: ref }); return; }
    setSides([]); showArtifacts(false); onOpenDelivery(ref, deliveryId);
  };
  const actions: RoomActions = {
    scope,
    works: workBySource, activeTasks, topics: topicTitles, answers, viewerId: viewer?.member.id, canAssign, canDiscuss,
    openWork, startWork: m => { workState.fromMessage(m); setSides([]); onView("autonomy"); },
    saveTopic: source => show({ kind: "topic", source }),
    threadId: root => show({ kind: "thread", root }),
    thread: m => show({ kind: "thread", root: m.threadRef ?? m.id }),
    reply: pending || !(canDiscuss || canAssign) ? null : m => {
      const address = replyAddress(m);
      const previous = readTeamDraft(topicDrafts.get(address.root));
      if (!previous.request) topicDrafts.set(address.root, writeTeamDraft({ ...previous, task: m.task ?? previous.task,
        reply: { ...address, preview: m.text.slice(0, 160) } }));
      show({ kind: "thread", root: address.root });
    },
    task: id => show({ kind: "task", id }), message: id => show({ kind: "message", id }),
    delivery: deliveryFor, claim: source => show({ kind: "claim", source }),
    record: record => { setSides([]); setRecordId(record.id); onView("work"); },
  };
  const composer = <TeamComposer key={thread ?? "room"} scope={scope} colors={colors} compact={stacked || !!thread} recipient={recipient}
    members={members} leadRef={leadRef} draft={draft} change={change} send={next => void send(next)} sending={sending} delivered={delivered}
    closeReply={thread ? close : undefined} viewer={viewer} listeners={listeners} works={works} collaborations={snapshot.collaborations} error={sendError} />;
  const back = !stacked ? undefined : side ? close : view === "work" && recordId ? () => setRecordId(undefined) : undefined;
  return <View style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
    {watching && foreground && <RoomWatch key={generation} scope={scope} history={history} participant={participant} status={status} signal={signalWork} />}
    {heading(active && <IconButton colors={colors} compact={stacked} icon="Search" label="Find messages" active={side?.kind === "search"}
      onPress={() => side?.kind === "search" ? close() : show({ kind: "search" })} />,
      !watching ? undefined : snapshot.failed ? (snapshot.through === null ? "Room unavailable" : "Saved history") : disconnected ? "Live updates paused" : undefined,
      back, next => { setSides([]); onView(next); })}
    {watching && disconnected && <Row style={{ paddingHorizontal: 12 }}><Text accessibilityRole="alert" style={{ color: colors.statusWarning, flexShrink: 1 }}>Live updates paused. Reconnect to check for messages.</Text><Button compact colors={colors} label="Reconnect" onPress={() => { reconnect(n => n + 1); void history.refresh(); }} /></Row>}
    {!active && watching && snapshot.failed && <Row style={{ paddingHorizontal: 12 }}>
      <Text accessibilityRole="alert" style={{ color: colors.statusWarning, flexShrink: 1 }}>{snapshot.through === null ? "Room unavailable" : "Conversation unavailable. Saved messages remain visible."}</Text>
      <Button colors={colors} label="Refresh" tone="secondary" onPress={() => void history.refresh()} />
    </Row>}
    {viewer && (snapshot.failed || workState.failed || snapshot.through === null || disconnected) ?
      <View style={{ padding: 14, gap: 10 }}>
        <Muted colors={colors}>{snapshot.through === null && !snapshot.failed ? "Loading…" : "Recheck your PM account and project access using Room identity."}</Muted>
        <Button colors={colors} tone="secondary" label="Refresh" onPress={() => { void history.refresh(); workState.refresh(); }} />
      </View> :
    <View style={{ flex: 1, flexDirection: stacked ? "column" : "row", minHeight: 0 }}>
      <View style={{ display: !active || (stacked && side) ? "none" : "flex", flex: 1, minWidth: 0, minHeight: 0 }}>
        {receiptError && <Row><Muted colors={colors}>Read status not saved.</Muted><Button colors={colors} compact tone="secondary" label="Retry" onPress={() => retryReceipt(v => v + 1)} /></Row>}
        <Row style={{ paddingHorizontal: 12, paddingVertical: 6, gap: 8, borderBottomWidth: 1, borderColor: colors.border }}>
          <Button compact colors={colors} tone="secondary" label="Work topics" onPress={() => show({ kind: "topics" })} />
          {!viewer && <Button compact colors={colors} tone="secondary" label="Team lessons & risks" onPress={() => show({ kind: "followup" })} />}
        </Row>
        {active && foreground && !viewer && <SavedTeamHandoffApprovals scope={scope} colors={colors} signal={snapshot.version} />}
        <Timeline history={history} colors={colors} members={members} actions={actions} compact={stacked} inThread={false} onFollowing={setFollowing} />
        {!thread && composer}
      </View>
      {view === "members" && memberList}
      {view === "autonomy" && <View style={{ flex: 1, minWidth: 0, minHeight: 0, display: stacked && side ? "none" : "flex" }}>
        <AutonomyPanel scope={scope} colors={colors} compact={stacked || !!side} recipient={recipient} members={directory} leadRef={leadRef}
          state={workState} selected={workId} onOpenAgent={onOpenAgent} onTask={actions.task} onMessage={actions.message} onDelivery={deliveryFor} />
      </View>}
      {view === "work" && <View style={{ flex: 1, minWidth: 0, minHeight: 0, display: stacked && side ? "none" : "flex" }}>
        <TeamWork colors={colors} history={history} compact={stacked || !!side} members={directory} actions={actions}
          selected={recordId} select={setRecordId} start={() => show({ kind: "source" })} />
      </View>}
      {!viewer && delivery && <View style={{ flex: 1, minWidth: 0, minHeight: 0, display: view === "delivery" && !(stacked && side) ? "flex" : "none" }}>
        <Row style={{ paddingHorizontal: 12, paddingTop: 8, gap: 6 }}>
          <Button label="Plans and evidence" colors={colors} tone={artifacts ? "secondary" : "primary"} onPress={() => { setSides([]); showArtifacts(false); }} />
          <Button label="Conclusions and replies" colors={colors} tone={artifacts ? "primary" : "secondary"} onPress={() => { setSides([]); showArtifacts(true); }} />
        </Row>
        <View style={{ display: artifacts ? "none" : "flex", flex: 1, minHeight: 0 }}>{delivery}</View>
        {view === "delivery" && artifacts && <TeamArtifacts colors={colors} history={history} actions={actions} members={directory} />}
      </View>}
      {sides.map(s => <View key={pageKey(s)} style={{ display: side === s ? "flex" : "none", ...(stacked ? { flex: 1 } : { width: "41%" as const, borderLeftWidth: 1, borderColor: colors.border }), minHeight: 0, minWidth: 0 }}>
        <Row style={{ padding: 8 }}>{!stacked && <Button colors={colors} compact tone="secondary" label="Back" onPress={close} />}
          <Text accessibilityRole="header" translate={s.kind !== "thread" || !topicTitles.has(s.root)} numberOfLines={2} style={{ color: colors.foreground, fontWeight: "600", flexShrink: 1 }}>
            {s.kind === "thread" ? topicTitles.get(s.root) ?? titles.thread : titles[s.kind]}</Text></Row>
        {s.kind === "topics" ? <RoomTopics topics={snapshot.topics ?? []} works={works} records={snapshot.collaborations} members={members}
          actions={actions} colors={colors} failed={workState.failed || snapshot.failed} refresh={() => { void history.refresh(); workState.refresh(); }} /> :
        s.kind === "thread" ? <><Thread scope={scope} participant={participant} colors={colors} members={members} actions={actions} root={s.root} revision={side === s ? snapshot.version : -1} />
          {side === s && (draft.reply?.root === s.root ? composer : <Muted colors={colors}>Choose Reply on a message to join this thread.</Muted>)}</> :
          s.kind === "search" || s.kind === "source" ? <RoomSearch history={history} colors={colors} members={members} actions={actions} picking={s.kind === "source"} /> :
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 8, padding: 8 }}>
            {s.kind === "task" && <WorkTaskDetail scope={scope} taskRef={s.id} colors={colors} onBack={close} />}
            {s.kind === "followup" && !viewer && <TeamFollowup scope={scope} members={members} colors={colors} version={snapshot.version} onWork={openWork} onDelivery={deliveryFor} />}
            {s.kind === "topic" && <TopicForm scope={scope} participant={participant} source={s.source} colors={colors}
              saved={topic => { void history.refresh(); setSides([{ kind: "thread", root: topic.root }]); }} />}
            {s.kind === "message" && <Original scope={scope} participant={participant} id={s.id} colors={colors} members={members} actions={actions} history={history} />}
            {s.kind === "claim" && canAssign && <ClaimForm source={s.source} scope={scope} participant={participant} members={members} leadRef={leadRef} colors={colors} records={snapshot.collaborations}
              stored={getClaim(s.source.id)} persist={value => setClaim(s.source.id, value)}
              onSaved={record => { void history.refresh(); actions.record(record); }} onCheck={() => void history.refresh()} />}
          </ScrollView>}
      </View>)}
    </View>}
  </View>;
}
