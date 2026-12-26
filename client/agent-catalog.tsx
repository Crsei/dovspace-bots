import { useTranslation } from "@getpaseo/plugin/client";
import { copyText, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { View } from "react-native";
import { facetIds, hasFacet, sourceCatalog, sourceFacets, sourceIds, type SourceFacet, type SourceSpec } from "../shared/agent-catalog";
import type { ImportSource } from "../shared/agent-import";
import { localizePhrase, messages } from "./i18n";
import { Button, Chip, Muted, NavRow, Row, SearchInput, Text, type Colors } from "./ui";

const commonCount = 9;
const icons: Partial<Record<ImportSource, string>> = {
  codex: "Terminal", claude: "CodeXml", workbuddy: "BriefcaseBusiness", "grok-bot": "Bot", cursor: "MousePointer2",
  antigravity: "Orbit", qwen: "Hexagon", kimi: "Moon", chatgpt: "MessagesSquare", opencode: "SquareTerminal",
};
export function sourceIcon(source: ImportSource) {
  return icons[source] ?? (sourceCatalog[source].settings ? "SlidersHorizontal" : "FileText");
}
function capabilityLabels(spec: SourceSpec, locale: string) {
  return facetIds.filter(key => hasFacet(spec, key)).map(key => localizePhrase(key === "history" && spec.history === "file"
    ? "Exported chats" : sourceFacets[key], locale));
}

export function SourcePicker({ colors, onPick }: { colors: Colors; onPick(id: ImportSource): void }) {
  const { locale } = useTranslation(messages);
  const t = (phrase: string) => localizePhrase(phrase, locale);
  const [query, setQuery] = useState("");
  const [facet, setFacet] = useState<SourceFacet>();
  const [expanded, setExpanded] = useState(false);
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = sourceIds.filter(id => {
    const spec = sourceCatalog[id];
    if (facet && !hasFacet(spec, facet)) return false;
    if (!words.length) return true;
    const text = [id, spec.name, ...capabilityLabels(spec, locale), ...Object.values(spec)].join(" ").toLowerCase();
    return words.every(word => text.includes(word));
  });
  const canExpand = !words.length && !facet;
  const visible = canExpand && !expanded ? filtered.slice(0, commonCount) : filtered;
  return <View style={{ gap: 10 }}>
    <SearchInput colors={colors} label="Find an app, file or capability" value={query} onChangeText={setQuery} />
    <Row style={{ gap: 6 }}>
      <Chip label={`${t("All sources")} · ${sourceIds.length}`} selected={!facet} colors={colors} onPress={() => setFacet(undefined)} />
      {facetIds.map(key => <Chip key={key} colors={colors} label={sourceFacets[key]} selected={facet === key}
        onPress={() => setFacet(facet === key ? undefined : key)} />)}
    </Row>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {visible.map(id => {
        const spec = sourceCatalog[id];
        return <View key={id} style={{ flexBasis: 240, flexGrow: 1, minWidth: 0, padding: 4, borderRadius: 10,
          backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border }}>
          <NavRow colors={colors} dynamic label={spec.name} hint={capabilityLabels(spec, locale).join(" · ")} hintLines={3}
            leading={<Icon name={sourceIcon(id)} size={18} color={colors.accent} />}
            trailing={<Icon name="ChevronRight" size={15} color={colors.foregroundMuted} />} onPress={() => onPick(id)} />
        </View>;
      })}
    </View>
    {!visible.length && <Row><Muted colors={colors}>No matching sources.</Muted>
      <Button compact tone="secondary" label="Clear filters" colors={colors} onPress={() => { setFacet(undefined); setQuery(""); }} /></Row>}
    {canExpand && <Row><Button colors={colors} compact tone="secondary" label={expanded ? "Show fewer sources" : `${t("More sources")} (${sourceIds.length - commonCount})`}
      onPress={() => setExpanded(!expanded)} /></Row>}
  </View>;
}

const exportPrompt = 'Export only my own skills and the names of connected apps as valid JSON. Use {"format":"grok-bot-export","version":1,"bots":[{"name":"…","skills":[{"name":"…","description":"…","instructions":"…"}],"apps":[{"name":"…"}]}]}. Omit credentials, URLs, headers, private memories, commands and routines. Do not modify anything. Return the JSON or save it as grok-bot-export.json in Downloads.';
const fileNotes: Partial<Record<ImportSource, string>> = {
  cursor: "Use Cursor JSON with messages and optional activeBranchMessageIds, or an exported JSONL transcript. No database is opened.",
  opencode: "Choose opencode.json, JSONC, or a session JSON with info and messages from OpenCode export.",
  chatgpt: "Use conversations.json, not the ZIP. Only the current branch is kept. Split large exports into smaller JSON arrays.",
  workbuddy: "The host scan reads skills and connector notes. For chats, choose an exported JSON or JSONL file.",
  "grok-bot": "Ask Grok Bot for a grok-bot-export JSON file. Each skill and each bot’s app list can be reviewed separately.",
};
const historyPaths = { sessions: ".codex/sessions/ · ~/.codex/archived_sessions/", projects: ".claude/projects/", exports: ".workbuddy/exports/" };
export function SourceGuide({ source, host, colors }: { source: ImportSource; host: boolean; colors: Colors }) {
  const toast = useToast();
  const { locale } = useTranslation(messages);
  const [open, toggle] = useState(false);
  const spec = sourceCatalog[source];
  const paths = new Set([...(spec.settings ?? []), ...(spec.rules ?? []), ...(spec.skills ?? []), ...(spec.connectors ?? [])]);
  if (spec.bundle) paths.add(spec.bundle);
  if (spec.history && spec.history !== "file") paths.add(historyPaths[spec.history]);
  const note = fileNotes[source];
  async function copyPrompt() {
    try { await copyText(exportPrompt); toast.show(localizePhrase("Copied", locale), { variant: "success" }); }
    catch { toast.error(localizePhrase("Could not copy. Select the text and use Copy.", locale)); toggle(true); }
  }
  return <View style={{ gap: 6 }}>
    <Text translate={false} style={{ fontSize: 13, color: colors.foreground }}>{capabilityLabels(spec, locale).join(" · ")}</Text>
    {note && <Muted colors={colors}>{note}</Muted>}
    {host && <>
      <NavRow colors={colors} compact label="Files checked on this host" icon={open ? "ChevronDown" : "ChevronRight"} onPress={() => toggle(!open)} />
      {open && <Text translate={false} selectable style={{ fontSize: 12, color: colors.foregroundMuted, lineHeight: 18 }}>{[...paths].map(path => `~/${path}`).join("\n")}</Text>}
      {source === "workbuddy" && <Muted colors={colors}>Also checks the most recent WorkBuddy account and its expert skills.</Muted>}
    </>}
    {source === "grok-bot" && <><Row><Button colors={colors} tone="secondary" compact label="Copy export request" onPress={() => void copyPrompt()} /></Row>
      {open && <Text selectable translate={false} style={{ color: colors.foregroundMuted, fontSize: 12 }}>{exportPrompt}</Text>}</>}
  </View>;
}
