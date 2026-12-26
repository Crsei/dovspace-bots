import { useRpc, useSettings, type PluginScreenProps } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { useCallback, useEffect, useRef, useState } from "react";
import { botSettings, type Bot } from "../shared/bot";
import { recordBotSettingsHistory } from "../shared/settings-history";
import {
  isSharedSkillId, SkillDraftSchema, skillLearningRpc, skillLibraryListRpc, skillLibraryManageRpc, skillLibraryReadRpc,
  type SkillDraft, type SkillEntry, type SkillLearningCardData, type SkillSummary,
} from "../shared/skill-library";
import { Button, Card, Field, Muted, NavRow, Pre, Row, Section, Text, type Colors } from "./ui";

const EMPTY_DRAFT: SkillDraft = { name: "", description: "", content: "" };
const messageOf = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
const statusOf = (skill: SkillSummary) => skill.reviewedSha !== skill.sha ? "Pending review" : skill.enabled ? "Enabled" : "Disabled";
type Manage = RpcInput<typeof skillLibraryManageRpc>;
type LearningState = RpcOutput<typeof skillLearningRpc>;

function useLibraryList() {
  const list = useRpc(skillLibraryListRpc);
  const [skills, setSkills] = useState<SkillSummary[] | null>(null);
  const [error, setError] = useState("");
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const generation = ++request.current;
    setError("");
    try {
      const entries = await list({});
      if (generation === request.current) setSkills(entries);
    } catch (cause) {
      if (generation === request.current) setError(messageOf(cause));
    }
  }, [list]);
  useEffect(() => {
    setSkills(null);
    void refresh();
    return () => { request.current++; };
  }, [refresh]);
  return { skills, error, refresh };
}

function SkillError({ text, colors }: { text: string; colors: Colors }) {
  return <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{text}</Text>;
}

function SkillDraftPreview({ draft, sha, colors }: { draft: SkillDraft; sha: string; colors: Colors }) {
  return <>
    <Text translate={false} style={{ color: colors.foreground, fontWeight: "700" }}>{draft.name}</Text>
    <Text translate={false} style={{ color: colors.foreground }}>{draft.description}</Text>
    <Muted colors={colors}>Revision SHA-256</Muted>
    <Pre text={sha} colors={colors} />
    <Pre text={draft.content} colors={colors} />
  </>;
}

export function SkillLibraryScreen({ theme, layout, host }: PluginScreenProps) {
  return <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} keyboardShouldPersistTaps="handled"
    contentContainerStyle={{ padding: layout.compact ? 12 : 22, width: "100%", maxWidth: 880, alignSelf: "center" }}>
    <SkillLibrary key={host.id} colors={theme.colors} />
  </ScrollView>;
}

export function SkillLibrary({ colors }: { colors: Colors }) {
  const { skills, error: listError, refresh } = useLibraryList();
  const read = useRpc(skillLibraryReadRpc);
  const manage = useRpc(skillLibraryManageRpc);
  const [selected, setSelected] = useState<SkillEntry | null>(null);
  const [editing, setEditing] = useState<"new" | "edit" | "github" | null>(null);
  const [confirmation, setConfirmation] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);

  const act = async (work: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try { await work(); }
    catch (cause) { setError(messageOf(cause)); }
    finally { lock.current = false; setBusy(false); }
  };
  const inspect = (id: string) => act(async () => {
    setConfirmation(false);
    setEditing(null);
    const entry = await read({ id });
    setSelected(entry);
    if (!entry) await refresh();
  });
  const change = (args: Manage) => act(async () => {
    const entry = await manage(args);
    setSelected(entry);
    setEditing(null);
    setConfirmation(false);
    await refresh();
  });

  return <Section title="Skill library" colors={colors}>
    <Row>
      <Button label="New skill" colors={colors} compact disabled={busy} onPress={() => { setEditing("new"); setConfirmation(false); setError(""); }} />
      <Button label="Import from GitHub" colors={colors} compact tone="secondary" disabled={busy}
        onPress={() => { setEditing("github"); setConfirmation(false); setError(""); }} />
      <Button label="Refresh" colors={colors} compact tone="secondary" disabled={busy} onPress={() => {
        void (selected && !editing ? inspect(selected.id).then(refresh) : refresh());
      }} />
    </Row>
    {listError ? <SkillError text={listError} colors={colors} /> : null}
    {error ? <SkillError text={error} colors={colors} /> : null}
    {editing ? <SkillEditor key={editing} mode={editing} skill={selected} colors={colors} busy={busy} onSubmit={(args) => void change(args)}
      onCancel={() => { setEditing(null); setError(""); }} /> : null}
    {selected && !editing ? <Card colors={colors}>
      <Muted colors={colors}>{statusOf(selected)}</Muted>
      {selected.source.kind === "github" ? <>
        <Muted colors={colors}>GitHub source</Muted>
        <Pre colors={colors} text={`${selected.source.repo}/${selected.source.path}\n${selected.source.ref ?? "HEAD"} @ ${selected.source.commit}\nGit blob ${selected.source.blob}`} />
      </> : selected.source.kind === "learned" ? <Muted colors={colors}>Learned in a bot chat</Muted> : null}
      <SkillDraftPreview draft={selected} sha={selected.sha} colors={colors} />
      <Row>
        {statusOf(selected) === "Enabled" ? <Button label="Disable" colors={colors} compact tone="secondary" disabled={busy}
          onPress={() => void change({ action: "disable", id: selected.id, revision: selected.revision })} /> :
          <Button label="Review and enable" colors={colors} compact disabled={busy}
            onPress={() => void change({ action: "enable", id: selected.id, sha: selected.sha, revision: selected.revision })} />}
        {selected.source.kind === "github" ? <Button label="Refresh from GitHub" colors={colors} compact tone="secondary" disabled={busy}
          onPress={() => void change({ action: "refresh", id: selected.id, revision: selected.revision })} /> :
          <Button label="Edit" colors={colors} compact tone="secondary" disabled={busy} onPress={() => { setEditing("edit"); setConfirmation(false); setError(""); }} />}
        {!confirmation ? <Button label="Delete skill" colors={colors} compact tone="danger" disabled={busy} onPress={() => setConfirmation(true)} /> : null}
      </Row>
      {confirmation ? <>
        <Muted colors={colors}>Delete this skill?</Muted>
        <Row>
          <Button label="Delete skill" colors={colors} compact tone="danger" disabled={busy}
            onPress={() => void change({ action: "delete", id: selected.id, revision: selected.revision })} />
          <Button label="Cancel" colors={colors} compact tone="secondary" disabled={busy} onPress={() => setConfirmation(false)} />
        </Row>
      </> : null}
    </Card> : null}
    {!skills && !listError ? <Muted colors={colors}>Loading skill library…</Muted> : null}
    {skills?.length === 0 ? <Muted colors={colors}>No shared skills yet.</Muted> : null}
    {skills?.map((skill) => <NavRow key={skill.id} label={skill.name} hint={skill.description} dynamic icon="BookOpen"
      active={selected?.id === skill.id} colors={colors} onPress={() => { void inspect(skill.id); }} />)}
  </Section>;
}

function SkillEditor({ mode, skill, colors, busy, onSubmit, onCancel }: {
  mode: "new" | "edit" | "github"; skill: SkillEntry | null; colors: Colors; busy: boolean;
  onSubmit(args: Manage): void; onCancel(): void;
}) {
  const [draft, setDraft] = useState<SkillDraft>(mode === "edit" && skill ? { name: skill.name, description: skill.description, content: skill.content } : EMPTY_DRAFT);
  const [repo, setRepo] = useState("");
  const [path, setPath] = useState("");
  const [ref, setRef] = useState("");
  const valid = mode === "github" ? !!repo.trim() : SkillDraftSchema.safeParse(draft).success && !!draft.content.trim();
  return <Card colors={colors}>
    {mode === "github" ? <>
      <Field label="GitHub repository or SKILL.md link" placeholder="owner/repository" autoCapitalize="none" value={repo} onChangeText={setRepo} colors={colors} />
      <Field label="SKILL.md path (optional)" autoCapitalize="none" value={path} onChangeText={setPath} colors={colors} />
      <Field label="Git ref (optional)" autoCapitalize="none" value={ref} onChangeText={setRef} colors={colors} />
      <Muted colors={colors}>Only the linked SKILL.md is imported. No scripts or companion files are downloaded.</Muted>
    </> : <>
      <Field label="Skill name" value={draft.name} onChangeText={(name) => setDraft({ ...draft, name })} colors={colors} />
      <Field label="Skill description" value={draft.description} onChangeText={(description) => setDraft({ ...draft, description })} colors={colors} />
      <Field label="Skill instructions" value={draft.content} onChangeText={(content) => setDraft({ ...draft, content })} colors={colors} multiline minHeight={160} />
    </>}
    <Row>
      <Button label={mode === "github" ? "Import skill" : "Save changes"} colors={colors} disabled={busy || !valid} onPress={() => {
        if (mode === "github") onSubmit({ action: "import", source: { repo, path, ref } });
        else if (mode === "edit" && skill) onSubmit({ action: "edit", id: skill.id, revision: skill.revision, draft });
        else onSubmit({ action: "create", draft });
      }} />
      <Button label="Cancel" colors={colors} tone="secondary" disabled={busy} onPress={onCancel} />
    </Row>
  </Card>;
}

export function BotSkills({ bot, colors, onOpenLibrary }: { bot: Bot; colors: Colors; onOpenLibrary?(): void }) {
  const settings = useSettings(botSettings);
  const { skills, error: listError, refresh } = useLibraryList();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const current = settings.status === "ready" ? settings.values.bots.find((entry) => entry.id === bot.id) : undefined;
  const selected = current?.skillIds ?? bot.skillIds;
  const missing = skills ? selected.filter((id) => isSharedSkillId(id) && !skills.some((skill) => skill.id === id)) : [];
  const toggle = async (id: string, assign: boolean) => {
    if (lock.current || settings.status !== "ready" || !current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const skillIds = assign ? [...new Set([...current.skillIds, id])] : current.skillIds.filter((entry) => entry !== id);
      const next = { ...settings.values, bots: settings.values.bots.map((entry) => entry.id === bot.id
        ? { ...entry, skillIds, updatedAt: new Date().toISOString() } : entry) };
      if (!(await settings.save(recordBotSettingsHistory(settings.values, next), settings.revision))) setError("Skills changed. Refresh and try again.");
    } catch (cause) { setError(messageOf(cause)); }
    finally { lock.current = false; setBusy(false); }
  };
  return <Section title="Shared skills" colors={colors}>
    <Row>
      {onOpenLibrary ? <Button label="Skill library" colors={colors} compact tone="secondary" onPress={onOpenLibrary} /> : null}
      <Button label="Refresh" colors={colors} compact tone="secondary" onPress={() => void refresh()} />
    </Row>
    {listError || error ? <SkillError text={listError || error} colors={colors} /> : null}
    {!skills && !listError ? <Muted colors={colors}>Loading skill library…</Muted> : null}
    {skills?.length === 0 ? <Muted colors={colors}>No shared skills yet.</Muted> : null}
    {skills?.map((skill) => {
      const assigned = selected.includes(skill.id);
      return <Card key={skill.id} colors={colors}>
        <Text translate={false} style={{ color: colors.foreground, fontWeight: "700" }}>{skill.name}</Text>
        <Text translate={false} style={{ color: colors.foreground }}>{skill.description}</Text>
        <Muted colors={colors}>{statusOf(skill)}</Muted>
        <Row><Button label={assigned ? "Unassign" : "Assign"} colors={colors} compact tone="secondary"
          disabled={busy || !current || (!assigned && (statusOf(skill) !== "Enabled" || !!listError))}
          onPress={() => void toggle(skill.id, !assigned)} /></Row>
      </Card>;
    })}
    {missing.map((id) => <Card key={id} colors={colors}>
      <Muted colors={colors}>Missing skill</Muted>
      <Pre text={id} colors={colors} />
      <Row><Button label="Unassign" colors={colors} compact tone="secondary" disabled={busy || !current} onPress={() => void toggle(id, false)} /></Row>
    </Card>)}
  </Section>;
}

export function SkillLearningCard({ proposal, colors }: { proposal: SkillLearningCardData; colors: Colors }) {
  const rpc = useRpc(skillLearningRpc);
  const { proposalId, agentId, botId } = proposal;
  const [state, setState] = useState<LearningState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const request = useRef(0);
  const read = useCallback(async () => {
    const generation = ++request.current;
    setState(null);
    setError("");
    try {
      const next = await rpc({ action: "read", proposal: { proposalId, agentId, botId } });
      if (generation === request.current) setState(next);
    } catch (cause) { if (generation === request.current) setError(messageOf(cause)); }
  }, [rpc, proposalId, agentId, botId]);
  useEffect(() => { void read(); return () => { request.current++; }; }, [read]);
  const act = async (action: "save" | "discard") => {
    if (lock.current || state?.status !== "pending") return;
    lock.current = true;
    setBusy(true);
    setError("");
    try { setState(await rpc(action === "save" ? { action, proposal, sha: state.sha } : { action, proposal })); }
    catch (cause) { setError(messageOf(cause)); }
    finally { lock.current = false; setBusy(false); }
  };
  return <Card colors={colors}>
    <Text style={{ color: colors.foreground, fontWeight: "700" }}>Skill proposal</Text>
    {error ? <SkillError text={error} colors={colors} /> : null}
    {state?.status === "pending" ? <>
      <SkillDraftPreview draft={state.draft} sha={state.sha} colors={colors} />
      <Row>
        <Button label="Save to skill library" colors={colors} compact disabled={busy} onPress={() => void act("save")} />
        <Button label="Discard proposal" colors={colors} compact tone="secondary" disabled={busy} onPress={() => void act("discard")} />
      </Row>
    </> : state?.status === "saved" ? <Muted colors={colors}>Saved to the skill library. Review and enable it before assigning.</Muted>
      : state?.status === "missing" ? <Muted colors={colors}>This skill proposal is no longer available.</Muted>
        : error ? <Row><Button label="Refresh" colors={colors} compact tone="secondary" onPress={() => void read()} /></Row>
          : <Muted colors={colors}>Loading skill proposal…</Muted>}
  </Card>;
}
