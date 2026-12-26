import { useTranslation } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { Fragment, useMemo, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { AssistantRow, type SidebarChats } from "./assistant-row";
import { visibleRows, type ConversationKind, type ConversationRow } from "./conversation-list";
import { localizePhrase, messages } from "./i18n";
import { ProjectDirectory, type MemberDirectory } from "./project-directory";
import { RiskCount } from "./risk-inbox";
import { Button, IconButton, Muted, NavRow, Row, SearchInput, Text, type Colors } from "./ui";

const workPages = [
  { id: "inbox", label: "Needs you", icon: "Inbox" },
  { id: "teams", label: "Teams", icon: "Users" },
  { id: "routines", label: "Automations", icon: "CalendarClock" },
] as const;
const tools = [
  { id: "imports", label: "Import data", icon: "Import" },
  { id: "skills", label: "Skill library", icon: "Puzzle" },
  { id: "connection", label: "PM connection", icon: "Plug" },
] as const;
const shortcuts = [...workPages, { id: "new", label: "New assistant", icon: "Plus" }] as const;
export const BOT_PAGES = [...workPages, ...tools];
export type BotPage = (typeof BOT_PAGES)[number]["id"];

const filterLabels = { all: "All", bot: "Assistants", group: "Groups", person: "People" } as const;

function Directory({ directory, rows, colors, compact, contacts, picker, selection, onOpen, onPeople, onCreate, peopleError, chats }: {
  directory?: MemberDirectory; chats?: SidebarChats;
  rows: readonly ConversationRow[]; colors: Colors; compact: boolean; contacts: boolean; picker?: boolean; selection?: string; peopleError: boolean;
  onOpen(row: ConversationRow): void; onPeople(): void; onCreate(): void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ConversationKind | "all">("all");
  const [expanded, expand] = useState<string>();
  const [active, showActive] = useState(false);
  const result = useMemo(() => visibleRows(rows, filter, query, contacts, active), [rows, filter, query, contacts, active]);
  const showMembers = directory && !active && (filter === "all" || filter === "person");
  return <View style={{ flex: 1, minHeight: 0 }}>
    <View style={{ paddingHorizontal: picker ? 0 : 12, paddingVertical: 8, gap: 7 }}>
      <Row style={{ flexWrap: "nowrap", gap: 4 }}>
        <View style={{ flex: 1, minWidth: 0 }}><SearchInput colors={colors} autoFocus={picker && !compact} label={contacts ? "Search contacts" : directory ? "Search chats and members" : "Search assistants and chats"} value={query} onChangeText={setQuery} /></View>
        {!contacts && <IconButton label={active ? "Show all activity" : "Working, unread and needs attention"} icon="ListFilter" colors={colors} active={active} onPress={() => showActive(value => !value)} />}
      </Row>
      <View style={{ flexDirection: "row", padding: 3, gap: 2, borderRadius: 8, backgroundColor: colors.surface2 }}>
        {(["all", "bot", "group", "person"] as const).map(kind => <Pressable key={kind} accessibilityRole="button" accessibilityState={{ selected: filter === kind }} onPress={() => setFilter(kind)}
          style={{ flex: kind === "bot" ? 1.32 : 1, alignItems: "center", justifyContent: "center", minHeight: compact ? 44 : 30, borderRadius: 6, backgroundColor: filter === kind ? colors.surface0 : "transparent" }}>
          <Text numberOfLines={1} style={{ color: filter === kind ? colors.foreground : colors.foregroundMuted, fontWeight: filter === kind ? "600" : "500", fontSize: 12 }}>{filterLabels[kind]}</Text>
        </Pressable>)}
      </View>
    </View>
    <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: picker ? 0 : 8, paddingBottom: 12, gap: 2 }}>
      {result.map((row, i) => <Fragment key={row.key}>
        {(!contacts && (!i || result[i - 1]!.pinned !== row.pinned)) && <Muted colors={colors} style={{ paddingHorizontal: 9, paddingTop: 6, paddingBottom: 3, fontWeight: "600" }}>{row.pinned ? "Pinned" : "Recent"}</Muted>}
        <AssistantRow row={row} colors={colors} chats={contacts ? undefined : chats} selected={selection === row.key}
          expanded={expanded === row.key} toggle={() => expand(current => current === row.key ? undefined : row.key)} onPress={() => onOpen(row)} />
      </Fragment>)}
      {showMembers && <ProjectDirectory directory={directory} colors={colors} query={query} hasChats={!!result.length} />}
      {!result.length && !showMembers && <View style={{ padding: 14, gap: 10, alignItems: "flex-start" }}><Muted colors={colors}>{query.trim() ? "No matching conversations" : active ? "No activity matches this filter." : filter === "person" ? "Pair a contact to start a private conversation." : filter === "group" ? "No teams yet." : "Create an assistant to start a conversation. No project needed."}</Muted>
        {query.trim() ? <Button colors={colors} compact tone="secondary" label="Clear search" onPress={() => setQuery("")} /> : active ? <Button colors={colors} compact tone="secondary" label="Show all activity" onPress={() => showActive(false)} /> : null}
      </View>}
      {peopleError && (filter === "all" || filter === "person") && <Muted colors={colors} style={{ padding: 8 }}>Contacts could not be refreshed.</Muted>}
      {(filter === "person" || (contacts && !query.trim() && filter === "all")) && <NavRow colors={colors} icon="UserPlus" label="Pair a contact" onPress={onPeople} />}
      {picker && <NavRow colors={colors} icon="Plus" label="New assistant" onPress={onCreate} />}
    </ScrollView>
  </View>;
}

export function BotSidebar({ docked, directory, colors, compact, rows, selectedKey, page, headerActions, showArchived, hasArchived, manualOrder, organizationSaving, organizationError, onToggleArchived, onToggleBotOrder, onPage, onHome, onCreate, onOpen, onPeople, peopleError, unreadRisks, chats }: {
  docked: boolean; directory?: MemberDirectory; chats: SidebarChats;
  colors: Colors; compact: boolean; rows: readonly ConversationRow[]; selectedKey?: string; page: BotPage | null; unreadRisks: number;
  headerActions?: ReactNode;
  showArchived: boolean; hasArchived: boolean; manualOrder: boolean; organizationSaving: boolean; organizationError: string | null; peopleError: boolean;
  onToggleArchived(): void; onToggleBotOrder(): void; onPage(page: BotPage): void; onHome(): void; onCreate(): void; onOpen(row: ConversationRow, fresh?: boolean): void; onPeople(): void;
}) {
  const { locale } = useTranslation(messages);
  const [contacts, setContacts] = useState(false);
  const [dialog, setDialog] = useState<"new" | "tools" | null>(null);
  const people = () => { setDialog(null); onPeople(); };
  const create = () => { setDialog(null); onCreate(); };
  const list = { rows, colors, compact, peopleError, onPeople: people, onCreate: create };
  const showDirectory = (showContacts: boolean) => { setDialog(null); setContacts(showContacts); onHome(); };
  return <View style={{ flex: 1, minHeight: 0, borderRightWidth: compact || docked ? 0 : 1, borderColor: colors.border, backgroundColor: docked ? "transparent" : colors.surface0 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 12, paddingVertical: docked ? 4 : 8 }}>
      {(contacts || page) && <IconButton colors={colors} label="Back to conversations" icon="ArrowLeft" onPress={() => showDirectory(false)} />}
      <Text accessibilityRole="header" numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: docked ? 16 : 19, fontWeight: "600" }}>{contacts ? "Contacts" : "Conversations"}</Text>
      {contacts ? <IconButton colors={colors} label="Pair a contact" icon="UserPlus" onPress={people} /> : <IconButton colors={colors} label="New conversation" icon="SquarePen" onPress={() => setDialog("new")} />}
      <IconButton colors={colors} label="Workspace tools" icon="Ellipsis" onPress={() => setDialog("tools")} />
      {docked && headerActions}
    </View>
    {!contacts && <View style={{ flexDirection: "row", paddingHorizontal: 10, gap: 4, paddingBottom: 8, borderBottomWidth: 1, borderColor: colors.border }}>
      {shortcuts.map(({ id, label, icon }) => <Pressable key={id} accessibilityRole="button" accessibilityLabel={localizePhrase(label, locale)} accessibilityState={{ selected: page === id }} onPress={() => id === "new" ? create() : onPage(id)}
        style={({ pressed }) => ({ flexGrow: 1, flexShrink: 1, minWidth: 0, alignItems: "center", justifyContent: "center", gap: 4, minHeight: compact ? 52 : 46, borderRadius: 8, backgroundColor: pressed || page === id ? colors.surface2 : "transparent" })}>
        <Row style={{ gap: 4 }}>
          <Icon name={icon} size={17} color={id === "new" ? colors.accent : colors.foreground} />
          {id === "inbox" && <RiskCount colors={colors} count={unreadRisks} />}
        </Row>
        <Text numberOfLines={1} style={{ fontSize: 12, color: id === "new" ? colors.accent : colors.foreground, fontWeight: id === "new" || page === id ? "600" : "400" }}>{label}</Text>
      </Pressable>)}
    </View>}
    {organizationError && <Text accessibilityRole="alert" style={{ paddingHorizontal: 12, color: colors.statusDanger }}>{organizationError}</Text>}
    <Directory key={contacts ? "contacts" : "conversations"} {...list} directory={directory} contacts={contacts} chats={chats} selection={selectedKey} onOpen={row => onOpen(row)} />
    {dialog && <Modal open title={localizePhrase(dialog === "tools" ? "Workspace tools" : "New conversation", locale)} onOpenChange={open => { if (!open) setDialog(null); }}><Modal.Content>
      {dialog === "new" ? <View style={{ height: compact ? 350 : 410, maxWidth: "100%" }}><Directory {...list} contacts picker onOpen={row => { setDialog(null); onOpen(row, true); }} /></View> : <>
        <NavRow colors={colors} icon="Contact" label="Contacts" active={contacts && !page} onPress={() => showDirectory(true)} />
        {tools.map(({ id, label, icon }) => <NavRow key={id} colors={colors} icon={icon} label={label} active={page === id} onPress={() => { setDialog(null); setContacts(false); onPage(id); }} />)}
        <Row><Button colors={colors} compact tone="secondary" label={manualOrder ? "Bot order: Manual" : "Bot order: Name"} disabled={organizationSaving} onPress={onToggleBotOrder} />
          {hasArchived && <Button colors={colors} compact tone="secondary" label={showArchived ? "Hide archived" : "Show archived"} disabled={organizationSaving} onPress={onToggleArchived} />}</Row>
        {organizationError && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{organizationError}</Text>}
        {!docked && headerActions && <Row style={{ justifyContent: "space-between" }}><Muted colors={colors}>Paseo</Muted>{headerActions}</Row>}
      </>}
      <Button colors={colors} compact tone="secondary" label="Close" onPress={() => setDialog(null)} />
    </Modal.Content></Modal>}
  </View>;
}
