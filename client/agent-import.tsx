import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import {
  importKinds, listImportsRpc, MAX_IMPORT_BATCH, previewAgentRpc, saveImportRpc, scanAgentsRpc,
  type ImportItem, type ImportPreview, type ImportSelection, type ImportSource, type SavedImport,
} from "../shared/agent-import";
import { hasHostFiles, sourceCatalog } from "../shared/agent-catalog";
import { SourceGuide, sourceIcon, SourcePicker } from "./agent-catalog";
import { AgentRecord, type ImportActions } from "./agent-record";
import { localizePhrase, messages } from "./i18n";
import { Button, Card, Chip, Field, IconButton, Muted, NavRow, Row, SearchInput, Section, Text, type Colors } from "./ui";
import { canPickAgentFile, pickAgentFile } from "./web";

const icons = { history: "MessagesSquare", settings: "SlidersHorizontal", skill: "Puzzle", connector: "Plug" };
const warnings = {
  partial: "Incomplete records were skipped. Check the preview.", limited: "Some results exceeded the import limits.",
  redacted: "Potential credentials were masked.", unsupported: "Non-portable settings were ignored.",
  unreadable: "Some source files could not be read safely.",
};
const sourceErrors = ["Source changed", "Source unavailable", "Source too large", "Too many items", "No importable content", "Invalid export"];
function issue(error: unknown) {
  return error instanceof Error && sourceErrors.find(s => error.message.includes(s)) || "Import unavailable";
}
function Notice({ colors, text }: { colors: Colors; text: string }) {
  return <Text accessibilityRole="alert" style={{ color: colors.statusWarning, fontSize: 13, lineHeight: 19 }}>{text}</Text>;
}
function itemHint(item: ImportItem, locale: string) {
  return [sourceCatalog[item.source].name, localizePhrase(importKinds[item.kind], locale), item.subtitle,
    item.updatedAt && new Date(item.updatedAt).toLocaleDateString(locale)].filter(Boolean).join(" · ");
}
const matches = (item: ImportItem, locale: string, query: string) =>
  !query || `${item.title} ${itemHint(item, locale)}`.toLocaleLowerCase().includes(query);

type Review = { selection: ImportSelection; title: string; preview?: ImportPreview; issue?: string; excluded?: boolean };
type Format = NonNullable<Extract<ImportSelection, { text: string }>["format"]>;

function ReviewCard({ row, colors, toggle, disabled }: { row: Review; colors: Colors; toggle?: () => void; disabled: boolean }) {
  const { locale } = useTranslation(messages);
  const [open, expand] = useState(false);
  const item = row.preview;
  return <Card colors={colors}>
    {toggle && item ? <Pressable accessibilityRole="checkbox" aria-checked={!row.excluded} disabled={disabled}
      accessibilityLabel={`${localizePhrase(importKinds[item.kind], locale)} · ${item.title}`} onPress={toggle}
      style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 36, opacity: disabled ? 0.6 : 1 }}>
      <Icon name={row.excluded ? "Square" : "SquareCheck"} size={18} color={row.excluded ? colors.foregroundMuted : colors.accent} />
      <Text translate={false} style={{ flex: 1, color: colors.foreground, fontWeight: "600" }}>{item.title}</Text>
    </Pressable> : <Text translate={false} style={{ color: colors.foreground, fontWeight: "600" }}>{item?.title ?? row.title}</Text>}
    {item && <>
      <Muted colors={colors}><Text translate={false}>{itemHint(item, locale)}</Text></Muted>
      {item.kind === "history" && !!item.thinkingOptionId && <Muted colors={colors}>{item.thinkingOptionId}</Muted>}
      {item.kind === "history" && <Muted colors={colors}>Messages: {item.count}</Muted>}
      {item.messages.map((message, index) => <View key={index} style={{ borderLeftWidth: 2, borderColor: message.role === "assistant" ? colors.accent : colors.border, paddingLeft: 10, gap: 3 }}>
        <Muted colors={colors}>{message.role === "user" ? "You" : "Assistant"}</Muted>
        <Text translate={false} selectable style={{ fontSize: 14, lineHeight: 20, color: colors.foreground }}>{message.text}</Text>
      </View>)}
      {!!item.instructions && <Text translate={false} selectable numberOfLines={open ? undefined : 6} style={{ color: colors.foreground, lineHeight: 20 }}>{item.instructions}</Text>}
      {item.instructions && (item.instructions.length > 200 || item.instructions.split("\n", 7).length > 6) ? <Row><Button colors={colors} compact tone="secondary" label={open ? "Show less" : "Full instructions"} onPress={() => expand(!open)} /></Row> : null}
      {item.warnings.map(code => <Notice key={code} colors={colors} text={warnings[code]} />)}
    </>}
    {row.issue && <Notice colors={colors} text={row.issue} />}
  </Card>;
}

function SourceForm({ source, colors, hostName, onClose, onSaved }: {
  source: ImportSource; colors: Colors; hostName: string; onClose(): void; onSaved(items: SavedImport[], duplicates: number): void;
}) {
  const { locale } = useTranslation(messages);
  const scan = useRpc(scanAgentsRpc), preview = useRpc(previewAgentRpc), save = useRpc(saveImportRpc);
  const spec = sourceCatalog[source];
  const hostFiles = hasHostFiles(spec);
  const structured = !!(spec.settings || spec.connectors || spec.history || spec.bundle);
  const [mode, switchMode] = useState<"host" | "file">(hostFiles ? "host" : "file");
  const [format, setFormat] = useState<Format>(structured ? "auto" : "rules");
  const [query, search] = useState("");
  const [kind, filter] = useState<ImportItem["kind"] | "all">("all");
  const [shown, show] = useState(20);
  const [selected, select] = useState<string[]>([]);
  const [text, edit] = useState("");
  const [file, setFile] = useState<string>();
  const [rows, review] = useState<Review[]>();
  const [done, setDone] = useState<{ items: SavedImport[]; duplicates: number }>();
  const [progress, setProgress] = useState(0);
  const active = useRef<AbortController | null>(null);
  useEffect(() => { active.current = new AbortController(); return () => active.current?.abort(); }, []);
  const choose = useMutation({ retry: false, gcTime: 0, mutationFn: async () => {
    const result = await pickAgentFile(active.current!.signal);
    if (result !== null) { if (!result.trim()) throw new Error("No importable content"); setFile(result); edit(""); }
  } });
  const discover = useMutation({ retry: false, gcTime: 0, mutationFn: () => scan({ source }),
    onSuccess: () => { select([]); search(""); filter("all"); show(20); } });
  const prepare = useMutation({ retry: false, gcTime: 0, mutationFn: async (entries: Array<Pick<Review, "selection" | "title">>) => {
    const result: Review[] = [];
    for (const entry of entries) {
      if (active.current?.signal.aborted) return;
      try {
        const { items } = await preview(entry.selection);
        for (const item of items) result.push({ ...entry, preview: item, excluded: items.length > 1 });
      }
      catch (error) { result.push({ ...entry, issue: issue(error) }); }
      setProgress(result.length);
    }
    review(result);
    setProgress(0);
  } });
  const commit = useMutation({ retry: false, gcTime: 0, mutationFn: async (batch: Review[]) => {
    const items: SavedImport[] = [], failed: Review[] = [];
    let duplicates = 0;
    // Every row from the same exported file shares one selection. Do not resubmit the file per item.
    const groups = new Map<ImportSelection, Review[]>();
    for (const row of batch) {
      if (row.excluded) continue;
      if (!row.preview) { failed.push(row); continue; }
      const group = groups.get(row.selection);
      if (group) group.push(row);
      else groups.set(row.selection, [row]);
    }
    for (const [selection, group] of groups) {
      if (active.current?.signal.aborted) return;
      try {
        const { results } = await save({ selection, keys: group.map(row => row.preview!.key) });
        for (const result of results) {
          items.push(result.saved);
          if (result.duplicate) duplicates++;
        }
      } catch (error) {
        for (const row of group) failed.push({ selection, title: row.preview!.title, issue: issue(error) });
      }
      setProgress(items.length + failed.length);
    }
    if (active.current?.signal.aborted) return;
    if (!failed.length) onSaved(items, duplicates);
    else { setDone({ items, duplicates }); review(failed); setProgress(0); }
  } });
  const busy = choose.isPending || discover.isPending || prepare.isPending || commit.isPending;
  const back = () => {
    if (done?.items.length) onSaved(done.items, done.duplicates);
    else if (rows) { review(undefined); prepare.reset(); commit.reset(); setDone(undefined); }
    else onClose();
  };
  const reviewable = rows?.filter(r => r.preview && !r.excluded).length ?? 0;
  const multiple = rows && rows.length > 1;
  const available = discover.data?.items ?? [];
  const q = query.trim().toLocaleLowerCase();
  const matched = available.filter(r => (kind === "all" || kind === r.kind) && matches(r, locale, q));
  const entry = ({ id, title }: ImportItem) => ({ selection: { id, source }, title });
  return <View style={{ gap: 14 }}>
    <Row><IconButton icon="ArrowLeft" colors={colors} label="Back" disabled={busy} onPress={back} />
      <Icon name={sourceIcon(source)} size={20} color={colors.foreground} />
      <Text translate={false} style={{ color: colors.foreground, fontSize: 17, fontWeight: "600" }}>{spec.name}</Text>
      {rows && <Muted colors={colors}>Import preview</Muted>}
    </Row>
    {rows ? <>
      {rows.some(row => row.preview?.kind === "history") && <Muted colors={colors}>Conversations show up to four excerpts. The full readable history is saved on this host, not sent to an assistant. Review sensitive details first.</Muted>}
      {multiple && !done && <Muted colors={colors}>Choose the items to save on this host. Selected: {reviewable} / {MAX_IMPORT_BATCH}</Muted>}
      {done && <Muted colors={colors}>Saved: {done.items.length - done.duplicates} · Already imported: {done.duplicates}</Muted>}
      {rows.map((row, i) => <ReviewCard key={i} row={row} colors={colors} disabled={busy || (!!row.excluded && reviewable >= MAX_IMPORT_BATCH)}
        toggle={multiple ? () => review(rows.map((item, index) => index === i ? { ...item, excluded: !item.excluded } : item)) : undefined} />)}
      <Row>{reviewable > 0 && <Button colors={colors} disabled={busy} label={commit.isPending ? "Importing…" : `${localizePhrase("Confirm import", locale)} (${reviewable})`} onPress={() => commit.mutate(rows)} />}
        <Button colors={colors} disabled={busy} tone="secondary" label={done?.items.length ? "View imported items" : "Back"} onPress={back} />
      </Row>
    </> : <>
      {hostFiles && <Row><Chip colors={colors} label="On this host" selected={mode === "host"} onPress={() => !busy && switchMode("host")} />
        <Chip colors={colors} label="Exported file or text" selected={mode === "file"} onPress={() => !busy && switchMode("file")} /></Row>}
      <Card colors={colors}>
        <Row><Icon name="Server" size={16} color={colors.foregroundMuted} /><Text translate={false} style={{ color: colors.foreground, fontWeight: "500", flexShrink: 1 }}>{hostName}</Text></Row>
        <Muted colors={colors}>{mode === "file" ? "Preview sends this file or text to the selected host. Do not paste credentials or upload authentication files." : "Scan only this source on the selected host. Nothing is saved until you confirm."}</Muted>
        <SourceGuide colors={colors} source={source} host={mode === "host"} />
        {mode === "host" ? <Row><Button colors={colors} disabled={busy} label={discover.isPending ? "Scanning…" : discover.data ? "Scan again" : "Scan host"} onPress={() => discover.mutate()} /></Row> : <>
          {(spec.skills || (structured && spec.rules)) && <Row>
            {structured && <Chip colors={colors} label="Auto-detect" selected={format === "auto"} onPress={() => !busy && setFormat("auto")} />}
            {spec.rules && <Chip colors={colors} label="Rules & instructions" selected={format === "rules"} onPress={() => !busy && setFormat("rules")} />}
            {spec.skills && <Chip colors={colors} label="SKILL.md" selected={format === "skill"} onPress={() => !busy && setFormat("skill")} />}
          </Row>}
          {canPickAgentFile && <Row><Button colors={colors} disabled={busy} tone="secondary" label="Choose file" onPress={() => choose.mutate()} />
            {file !== undefined && <Button colors={colors} disabled={busy} tone="secondary" label="Remove file" onPress={() => setFile(undefined)} />}</Row>}
          {choose.isError && <Notice colors={colors} text={issue(choose.error)} />}
          {file !== undefined ? <Muted colors={colors}>File selected · characters: {file.length}</Muted> :
            <Field colors={colors} label="Paste exported data" multiline minHeight={112} autoCapitalize="none"
              placeholder={format === "skill" ? "SKILL.md" : format === "rules" ? "Rules & instructions" : spec.settings?.[0].split("/").at(-1) ?? "JSON"}
              value={text} onChangeText={value => { if (!busy) edit(value); }} />}
          <Row><Button colors={colors} disabled={busy || !(file ?? text).trim()} label="Preview import" onPress={() => prepare.mutate([{ selection: { source, text: file ?? text, format }, title: spec.name }])} /></Row>
        </>}
      </Card>
      {mode === "host" && <>
        {discover.isError && <Notice colors={colors} text={issue(discover.error)} />}
        {discover.data?.warnings.map(code => <Notice key={code} colors={colors} text={warnings[code]} />)}
        {discover.data && !available.length && <Muted colors={colors}>No supported files found. Choose an exported file instead.</Muted>}
        {available.length > 0 && <>
          <SearchInput colors={colors} label="Search source items" value={query} onChangeText={s => { search(s); show(20); }} />
          <Row>{(["all", "history", "settings", "skill", "connector"] as const).map(id => id === "all" || available.some(item => item.kind === id)
            ? <Chip key={id} colors={colors} label={id === "all" ? "All" : importKinds[id]} selected={id === kind} onPress={() => { filter(id); show(20); }} /> : null)}</Row>
          <Row><Button colors={colors} compact disabled={busy || !selected.length} label={`${localizePhrase("Review selected", locale)} (${selected.length}/${MAX_IMPORT_BATCH})`}
            onPress={() => prepare.mutate(available.filter(i => selected.includes(i.id)).map(entry))} />
            {!!selected.length && <Button colors={colors} compact disabled={busy} label="Clear selection" tone="secondary" onPress={() => select([])} />}</Row>
          {!matched.length && <Muted colors={colors}>No matching imports.</Muted>}
          <View>{matched.slice(0, shown).map(item => {
            const checked = selected.includes(item.id);
            return <Row key={item.id} style={{ gap: 4, flexWrap: "nowrap" }}>
              <IconButton colors={colors} icon={checked ? "SquareCheck" : "Square"} active={checked} disabled={busy || (!checked && selected.length >= MAX_IMPORT_BATCH)}
                label={`${localizePhrase(checked ? "Deselect" : "Select", locale)} · ${item.title}`}
                onPress={() => select(checked ? selected.filter(id => id !== item.id) : [...selected, item.id])} />
              <View style={{ flex: 1, minWidth: 0 }}><NavRow colors={colors} dynamic label={item.title} hint={itemHint(item, locale)} hintLines={2} icon={icons[item.kind]}
                trailing={<Icon name="ChevronRight" size={16} color={colors.foregroundMuted} />} onPress={() => { if (!busy) prepare.mutate([entry(item)]); }} /></View>
            </Row>;
          })}</View>
          {matched.length > shown && <Button colors={colors} tone="secondary" label="Show more" onPress={() => show(n => n + 20)} />}
        </>}
      </>}
    </>}
    {(commit.isPending || prepare.isPending) && <Muted colors={colors}>Processing: {progress} / {rows?.length ?? prepare.variables?.length}</Muted>}
  </View>;
}

export function AgentImportPanel(props: ImportActions & { hostName: string }) {
  const { colors } = props;
  const { locale } = useTranslation(messages);
  const read = useRpc(listImportsRpc);
  const library = useQuery({ queryKey: ["bots-import-library"], queryFn: () => read({}), retry: false, gcTime: 0 });
  const [source, pick] = useState<ImportSource>();
  const [current, open] = useState<SavedImport>();
  const [query, search] = useState("");
  const [limit, show] = useState(20);
  const [result, report] = useState<{ saved: number; duplicates: number }>();
  const summary = result ? <Muted colors={colors}>Saved: {result.saved} · Already imported: {result.duplicates}</Muted> : null;
  if (current) return <AgentRecord {...props} item={current} notice={summary} onClose={() => { open(undefined); report(undefined); void library.refetch(); }} />;
  if (source) return <SourceForm key={source} colors={colors} source={source} hostName={props.hostName} onClose={() => pick(undefined)} onSaved={(items, duplicates) => {
    pick(undefined); report({ saved: items.length - duplicates, duplicates }); search("");
    if (items.length === 1) open(items[0]);
    void library.refetch();
  }} />;
  const q = query.trim().toLocaleLowerCase();
  const archive = library.data?.items.filter(i => matches(i, locale, q)) ?? [];
  return <View style={{ gap: 22 }}>
    <Section colors={colors} title="Bring your work into Bots">
      <Muted colors={colors}>Sources describe readable files, not installed agents. Imported copies are shared with users of this host.</Muted>
      <SourcePicker colors={colors} onPick={id => { pick(id); report(undefined); }} />
    </Section>
    <Section colors={colors} title="Imported items">
      {summary}
      <Row style={{ flexWrap: "nowrap" }}><View style={{ flex: 1, minWidth: 0 }}><SearchInput colors={colors} label="Search imported items" value={query} onChangeText={v => { search(v); show(20); }} /></View>
        <IconButton colors={colors} icon="RefreshCw" label="Refresh" disabled={library.isFetching} onPress={() => void library.refetch()} /></Row>
      {library.isError || !!library.data?.unavailable ? <Notice colors={colors} text="Some imports are unavailable. Refresh to retry." /> : library.isLoading ? <Muted colors={colors}>Loading…</Muted> :
        !archive.length && <Muted colors={colors}>{q ? "No matching imports." : "No imports yet. The original files always stay where they are."}</Muted>}
      {archive.slice(0, limit).map(item => <NavRow key={item.key} colors={colors} icon={icons[item.kind]} dynamic label={item.title} hint={itemHint(item, locale)} hintLines={2}
        trailing={<Icon name="ChevronRight" size={16} color={colors.foregroundMuted} />} onPress={() => { report(undefined); open(item); }} />)}
      {archive.length > limit && <Button colors={colors} tone="secondary" label="Show more" onPress={() => show(n => n + 20)} />}
    </Section>
  </View>;
}
