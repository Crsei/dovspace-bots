import { defineSettings } from "@getpaseo/plugin";
import { openExternalUrl, useRpc, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, SettingsCard } from "@getpaseo/plugin/client/ui";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { AppState, useWindowDimensions, View } from "react-native";
import { z } from "zod";
import {
  codingActionRpc, codingConfirmRpc, codingDeviceRpc, codingListRpc, codingPreviewRpc,
  type CodingInput, type CodingOrigin, type CodingPreview, type CodingSource, type CodingSuggestion, type CodingWork,
} from "../shared/coding";
import { localizePhrase, messages } from "./i18n";
import { AgentChoice } from "./agent-settings";
import { requestKey } from "./team-draft";
import { Button, Card, Chip, CompactLayout, Field, IconButton, Muted, NavRow, Row, Text, type Colors } from "./ui";

const deviceKeys = defineSettings({ id: "coding-devices", scope: "device", version: 1,
  schema: z.object({ byHost: z.record(z.string(), z.string()).default({}) }) });
type Snapshot = z.infer<typeof codingListRpc.output>;
type Selection = { source: CodingSource; previous?: CodingWork; suggestion?: CodingSuggestion };
type Mode = CodingInput["mode"];
type Provider = NonNullable<CodingInput["provider"]>;
const states: Record<CodingWork["state"], string> = {
  not_sent: "Not delivered", taken_over: "Continued outside Bots", unknown: "Delivery unknown", sent: "Delivered", running: "In progress", waiting: "Permission needed",
  review: "Ready for review", failed: "Failed", stopping: "Stop requested", stopped: "Stopped", reviewed: "Reviewed locally",
};
const blocked: Record<NonNullable<CodingPreview["blocked"]>, string> = {
  provider: "No compatible model is ready here.", unavailable: "Workspace unavailable",
  busy: "An agent is already working in this folder.", conflict: "Review or stop the existing work in this folder first.",
  stale: "Review the current request again.",
};

export function useCoding(hostId: string, enabled: boolean, origin?: CodingOrigin, signal?: number) {
  const keys = useSettings(deviceKeys);
  const device = keys.status === "ready" ? keys.values.byHost[hostId] : undefined;
  const issue = useRpc(codingDeviceRpc), list = useRpc(codingListRpc);
  const [page, setPage] = useState<{ key: string; data: Snapshot }>();
  const [error, fail] = useState(false);
  const [revision, bump] = useState(0);
  const refresh = useCallback(() => bump(n => n + 1), []);
  const key = JSON.stringify([hostId, origin?.botId, origin?.agentId, device]);
  const [selected, select] = useState<Selection>();
  const source = selected?.source;
  const current = enabled && source && origin && source.botId === origin.botId && source.agentId === origin.agentId ? selected : undefined;
  useEffect(() => { select(undefined); fail(false); }, [hostId, origin?.botId, origin?.agentId, enabled]);
  useEffect(() => {
    if (!enabled || keys.status !== "ready" || (!device && !origin?.agentId)) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const data = await list({ device, origin });
        if (!active) return;
        setPage({ key, data }); fail(false);
        if (data.items.some(w => ["unknown", "sent", "running", "waiting", "stopping"].includes(w.state))) timer = setTimeout(read, 8000);
      } catch {
        if (active) { setPage(undefined); fail(true); }
      }
    }
    void read();
    const sub = AppState.addEventListener("change", state => { if (state === "active") refresh(); });
    return () => { active = false; clearTimeout(timer); sub.remove(); };
  }, [key, keys.status, enabled, list, revision, signal, refresh]);

  const [issuing, setIssuing] = useState(false);
  useEffect(() => {
    if (!current || device || keys.status !== "ready" || issuing || error) return;
    setIssuing(true);
    void issue({}).then(async value => {
      if (!await keys.save({ byHost: { ...keys.values.byHost, [hostId]: value.device } }, keys.revision)) {
        await keys.reload();
      }
    }).catch(() => fail(true)).finally(() => setIssuing(false));
  }, [current, device, keys, issuing, error, issue, hostId]);
  const data = enabled && page?.key === key ? page.data : undefined;
  return { device, data, error, refresh, current, select, ready: keys.status === "ready", enabled };
}

type Controller = ReturnType<typeof useCoding>;
type Props = { controller: Controller; colors: Colors; open?(id: string): void };

export function CodingCards({ controller, colors, seq, open }: Props & { seq?: number }) {
  const { data, select, refresh, device } = controller;
  const { locale } = useTranslation(messages);
  const act = useRpc(codingActionRpc);
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const items = data?.items.filter(item => item.seq === seq) ?? [];
  const actOn = async (work: CodingWork, action: "stop" | "review") => {
    if (!device || busy) return;
    setBusy(true); setFailed(false);
    try { await act({ id: work.id, version: work.version, action, device }); }
    catch { setFailed(true); } finally { refresh(); setBusy(false); }
  };
  return <>{items.map(w => {
    const terminal = ["stopped", "reviewed", "not_sent", "taken_over"].includes(w.state);
    const idle = w.state === "review" || w.state === "failed";
    const agentId = w.agentId;
    return <Card colors={colors} key={w.id}>
      <Row><Icon name="CodeXml" size={16} color={colors.accent} />
        <Text style={{ color: colors.foreground, fontWeight: "600", flex: 1 }}>Coding session</Text>
        <Text style={{ color: w.state === "unknown" || w.state === "waiting" ? colors.statusWarning : colors.foreground }}>{states[w.state]}</Text>
        <IconButton colors={colors} label="Refresh" icon="RefreshCw" onPress={refresh} />
      </Row>
      {seq === undefined && <Text selectable translate={false} style={{ color: colors.foreground }}>{w.source}</Text>}
      {w.supplement && <Text selectable translate={false} style={{ color: colors.foreground }}>{localizePhrase("Follow up", locale)} · {w.supplement}</Text>}
      <Muted colors={colors}>{w.target.provider} · {w.target.model} · {w.target.directory}</Muted>
      {w.summary && <Text selectable translate={false} style={{ color: colors.foreground }}>{w.summary}</Text>}
      {!!w.files?.length && <View style={{ gap: 3 }}>
        <Text style={{ color: colors.foreground, fontWeight: "600" }}>Files checked</Text>
        {w.files.map(f => <Text key={f.path} selectable translate={false} style={{ fontSize: 12, color: colors.foregroundMuted }}>
          {f.path} · {f.revision.slice(0, 12)}
        </Text>)}
      </View>}
      {w.evidence.map((line, i) => <Text key={i} selectable translate={false} style={{ fontSize: 12, color: colors.foregroundMuted }}>{line}</Text>)}
      {w.changed ? <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>Files changed or unavailable. Check the execution session.</Text>
        : idle && !w.reviewable && <Muted colors={colors}>{w.target.mode === "inspect"
          ? "No tool evidence yet. Check the original session." : "A successful check after the last edit is required for review."}</Muted>}
      {w.state === "taken_over" && <Muted colors={colors}>Continue in the execution session.</Muted>}
      {w.state === "unknown" && <Muted colors={colors}>Refresh to check the original receipt. Do not resend.</Muted>}
      {failed && <Muted colors={colors}>Review the current request again.</Muted>}
      <Row>
        {agentId && open && <Button colors={colors} compact label="Open session" onPress={() => open(agentId)} />}
        {idle && !w.changed && <Button compact colors={colors} disabled={busy} tone="secondary" label="Add instructions"
          onPress={() => select({ previous: w, source: { kind: "draft", ...w.origin, request: requestKey(), text: "" } })} />}
        {w.state === "review" && w.reviewable && <Button compact colors={colors} disabled={busy} tone="secondary" label="Mark reviewed" onPress={() => void actOn(w,"review")} />}
        {!terminal && w.state !== "unknown" && w.state !== "stopping" && !!agentId && <Button compact colors={colors} disabled={busy} tone="secondary" label={idle ? "End tracking" : "Stop work"} onPress={() => void actOn(w,"stop")} />}
      </Row>
    </Card>;
  })}</>;
}

export function CodingOffer({ suggestion, onPreview, onDismiss, colors }: { suggestion: CodingSuggestion; onPreview(): void; onDismiss(): void; colors: Colors }) {
  return <Card colors={colors}>
    <Text style={{ color: colors.foreground, fontWeight: "600" }}>{suggestion.continueId ? "Follow up in the original session · Not sent" : "Coding suggestion · Not sent"}</Text>
    <Text translate={false} style={{ color: colors.foreground }}>{suggestion.task}</Text>
    <Muted colors={colors}>{[suggestion.reason, ...suggestion.constraints, ...suggestion.acceptance].join(" · ")}</Muted>
    <Row>
      <Button compact colors={colors} label="Review coding handoff" onPress={onPreview} />
      <Button compact colors={colors} label="Keep as discussion" tone="secondary" onPress={onDismiss} />
    </Row>
  </Card>;
}

export function CodingDialog({ controller, colors, host, onConfirmed }: Props & {
  host: { id: string; label: string }; onConfirmed(source: CodingSource): void;
}) {
  const { current, device, error, ready, select, refresh } = controller;
  const { locale } = useTranslation(messages);
  const [mode, setMode] = useState<Mode>("inspect");
  const { height } = useWindowDimensions();
  const compact = useContext(CompactLayout);
  // Leave the confirmation row visible while the model picker expands.
  const bodyHeight = Math.max(120, Math.min(420, compact ? height * 0.65 - 210 : height - 230));
  const [workspaceId, choose] = useState<string>();
  const [provider, executor] = useState<Provider>();
  const [model, chooseModel] = useState<string>();
  const [attachPrevious, attach] = useState(false);
  const [revision, bump] = useState(0);
  const [result, show] = useState<{ key: string; data: CodingPreview | null }>();
  const [submitting, setSubmitting] = useState(false);
  const [expired, expire] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [extra, write] = useState("");
  const [note, review] = useState("");
  const lock = useRef(false);
  const preview = useRpc(codingPreviewRpc), confirm = useRpc(codingConfirmRpc);
  const previous = current?.previous;
  const source = current?.source;
  const key = JSON.stringify([workspaceId, provider, model, mode, revision, note, attachPrevious]);
  const data = result?.key === key ? result.data : undefined;
  useEffect(() => {
    if (!device || !source || (previous && source?.kind === "draft" && !note) || unknown) return;
    let active = true;
    const content = previous && source.kind === "draft" ? { ...source, text: note } : source;
    void preview({ source: content, attachPrevious, mode: previous?.target.mode ?? mode, device, workspaceId: previous?.target.id ?? workspaceId,
      provider: previous?.target.provider ?? provider, model: previous?.target.model ?? model, continueId: previous?.id })
      .then(data => { if (active) show({key, data: data.hostId === host.id ? data : null}); },
        () => { if (active) show({ key, data: null }); });
    return () => { active = false; };
  }, [device, host.id, source, mode, provider, model, attachPrevious, workspaceId, previous, note, key, preview, unknown]);
  useEffect(() => {
    expire(false);
    if (!data?.expires) return;
    const timeout = setTimeout(() => expire(true), Math.max(0, data.expires - Date.now()));
    return () => clearTimeout(timeout);
  }, [data?.expires]);
  if (!current) return null;
  const close = () => { if (!lock.current) select(undefined); };
  async function send() {
    if (expired || !device || !data?.token || lock.current || !source) return;
    lock.current = true; setSubmitting(true);
    try {
      await confirm({ device, token: data.token });
      if (!previous) onConfirmed(source);
      select(undefined);
    } catch { setUnknown(true); }
    finally { lock.current = false; setSubmitting(false); refresh(); }
  }
  const target = data?.target;
  const pm = data?.pm;
  const title = previous ? "Add instructions" : "Hand off to coding session";
  const t = (value: string) => localizePhrase(value, locale);
  return <Modal open title={t(title)} onOpenChange={value => { if (!value) close(); }}>
    <Modal.Content>
      <ScrollView style={{ maxHeight: bodyHeight }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 12 }}>
        {previous && source?.kind === "draft" && !note ? <>
          <Muted colors={colors}>{previous.target.directory}</Muted>
          <Field colors={colors} label="Additional instructions" multiline value={extra} onChangeText={write} />
          <Button colors={colors} label="Review coding handoff" disabled={!extra.trim() || extra.length > 20000} onPress={() => review(extra.trim())} />
        </> : unknown ? <Muted colors={colors}>Could not confirm delivery. Check the original card before trying again.</Muted>
          : error && !device || !ready || data === null ? <>
          <Muted colors={colors}>Check the host, assistant and project permissions. The request was not sent.</Muted>
          <Button label="Refresh" colors={colors} tone="secondary" onPress={() => { refresh(); bump(n => n + 1); }} />
        </> : !data ? <Muted colors={colors}>Loading…</Muted> : <>
          <Text selectable translate={false} style={{ color: colors.foreground, fontSize: 15, lineHeight: 22 }}>{data.text}</Text>
          {data.canAttachPrevious && !data.existing && <Row>
            <Chip colors={colors} selected={attachPrevious} label="Include my previous message" onPress={() => attach(!attachPrevious)} />
          </Row>}
          <Row><Icon name="Server" size={14} color={colors.foregroundMuted} />
            <Text translate={false} style={{color:colors.foregroundMuted, flex:1}}>{host.label}{data.project ? " · " + data.project.projectId : ""}</Text>
          </Row>
          {current.suggestion && <Muted colors={colors}>{[...current.suggestion.constraints, ...current.suggestion.acceptance].join(" · ")}</Muted>}
          {pm ? <>
            <Muted colors={colors}>Start this linked task in PM. Review the brief, revision and mapped workspace there.</Muted>
            <Text translate={false} style={{ color: colors.foreground }}>{pm.taskId} · {pm.revision.slice(0, 12)}</Text>
            <Button colors={colors} label="Open PM task" onPress={() => { close(); void openExternalUrl(pm.url); }} />
          </> : data.existing ? <Muted colors={colors}>Already recorded. Check the original work card.</Muted> : <>
            {!previous && <Row>
              <Chip colors={colors} label="Read-only review" selected={mode === "inspect"} onPress={() => setMode("inspect")} />
              <Chip colors={colors} label="Patch and test" selected={mode === "patch"} onPress={() => setMode("patch")} />
            </Row>}
            <Text style={{ color: colors.foreground, fontWeight: "600" }}>Execution workspace</Text>
            {target ? <View style={{ gap: 6 }}>
              <Row style={{flexWrap:"nowrap"}}>
                <Icon name="Folder" size={16} color={colors.foregroundMuted} />
                <Text translate={false} selectable style={{flex:1, color:colors.foreground}}>{target.directory}</Text>
                {!previous && <Button compact tone="secondary" colors={colors} label="Change workspace" onPress={() => { choose(undefined); executor(undefined); chooseModel(undefined); }} />}
              </Row>
              {previous && <Text translate={false} style={{ color: colors.foreground }}>{target.provider} · {target.model} · {t(target.mode === "inspect" ? "Read-only review" : "Patch and test")}</Text>}
            </View> : data.choices.length ? data.choices.map(w =>
              <NavRow key={w.id} dynamic colors={colors} icon="Folder" label={w.directory} active={w.id === workspaceId}
                onPress={() => { choose(w.id); executor(undefined); chooseModel(undefined); }} />)
              : <Muted colors={colors}>Open a local workspace in Paseo first.</Muted>}
            {!previous && data.providers.length > 1 && <Row>{data.providers.map(name =>
              <Chip key={name} colors={colors} label={name} selected={target?.provider === name} onPress={() => { executor(name); chooseModel(undefined); }} />)}</Row>}
            {!previous && !!data.models?.length && <SettingsCard>
              <AgentChoice colors={colors} label={t("Coding model")} value={target?.model ?? ""}
                options={data.models.map(m => ({ value: m.id, label: m.label }))}
                onValueChange={id => { executor(target?.provider ?? provider); chooseModel(id); }} />
            </SettingsCard>}
            {data.blocked && <Text accessibilityRole="alert" style={{ color: colors.statusWarning }}>{blocked[data.blocked]}</Text>}
            {target && <Muted colors={colors}>{target.mode === "patch" ? "Deliver a patch, the checks run and remaining issues." : "Report findings only. Do not edit files or run builds."}</Muted>}
            <Muted colors={colors}>Only the request above is sent. No commit, push, merge or release is authorized. Review tool permissions in the execution session.</Muted>
          </>}
        </>}
      </ScrollView>
      <Row>
        <Button colors={colors} tone="secondary" label={unknown || pm ? "Close" : "Cancel"} disabled={submitting} onPress={close} />
        {expired && !unknown && <Button colors={colors} label="Review again" onPress={() => bump(n => n + 1)} />}
        {data?.token && !expired && !unknown && <Button colors={colors} label={previous ? "Confirm follow-up" : "Confirm handoff"} disabled={submitting} onPress={() => void send()} />}
      </Row>
    </Modal.Content>
  </Modal>;
}
