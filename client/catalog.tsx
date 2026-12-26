import { usePaseo, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { botStartSettings, type Bot } from "../shared/bot";
import { botsPmWorkspacesRpc } from "../shared/rpc";
import type { TeamTemplate } from "../shared/team-templates";
import { TEMPLATE_CATEGORIES, templateById, type BotTemplate, type TemplateCategory } from "../shared/templates";
import { discoverAutomaticProvider } from "./agent-settings";
import { localizePhrase, messages } from "./i18n";
import { Button, Chip, Muted, Row, SearchInput, Text, type Colors } from "./ui";

type Template = BotTemplate | TeamTemplate;
type Filter = { query: string; category: TemplateCategory | null };
export const EMPTY_FILTER: Filter = { query: "", category: null };

function searchText(item: Template) {
  const phrases = [item.name, item.description, item.category];
  if ("roster" in item) {
    for (const seat of item.roster) {
      const role = templateById(seat.role)!;
      phrases.push(role.name, role.title, seat.duty);
    }
  } else {
    phrases.push(item.title, ...item.prompts.map(([label]) => label));
  }
  return [item.id, ...phrases, ...phrases.map(phrase => localizePhrase(phrase, "zh"))].join(" ").toLowerCase();
}

function CatalogRow({ item, colors, onPress }: { item: Template; colors: Colors; onPress(): void }) {
  const { locale } = useTranslation(messages);
  const [hover, setHover] = useState(false);
  const roster = "roster" in item ? item.roster.map(seat => localizePhrase(templateById(seat.role)!.name, locale)).join(" · ") : null;
  return <Pressable accessibilityRole="button" accessibilityLabel={localizePhrase(item.name, locale)}
    accessibilityHint={localizePhrase(item.description, locale)} onPress={onPress}
    onHoverIn={() => setHover(true)} onHoverOut={() => setHover(false)}
    style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 10, padding: 10, borderRadius: 9,
      backgroundColor: hover || pressed ? colors.surface2 : colors.surface0 })}>
    <View style={{ height: 34, width: 34, borderRadius: 9, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface1 }}>
      <Icon name={item.icon} color={colors.accent} size={18} />
    </View>
    <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
      <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "500" }}>{item.name}</Text>
      <Muted colors={colors} style={{ lineHeight: 17 }}>{item.description}</Muted>
      {roster && <Text translate={false} style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{roster}</Text>}
    </View>
    <Icon name="ChevronRight" color={colors.foregroundMuted} size={15} />
  </Pressable>;
}

export function TemplateBrowser<T extends Template>({ items, filter, onFilter, onSelect, colors }: {
  items: readonly T[]; filter: Filter; onFilter(filter: Filter): void; onSelect(item: T): void; colors: Colors;
}) {
  const { locale } = useTranslation(messages);
  const teams = "roster" in items[0];
  const index = useMemo(() => items.map(item => ({ item, text: searchText(item) })), [items]);
  const words = filter.query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const groups = new Map<TemplateCategory, T[]>();
  let count = 0;
  for (const { item, text } of index) {
    if (!words.every(word => text.includes(word))) continue;
    const group = groups.get(item.category);
    if (group) group.push(item);
    else groups.set(item.category, [item]);
    count++;
  }
  const visible = filter.category ? groups.get(filter.category)?.length ?? 0 : count;
  return <View style={{ gap: 10 }}>
    <SearchInput colors={colors} label={teams ? "Search teams, members or duties" : "Search roles or tasks"}
      value={filter.query} onChangeText={query => onFilter({ ...filter, query })} />
    <Row style={{ gap: 6 }}>
      <Chip colors={colors} label={`${localizePhrase(teams ? "All teams" : "All roles", locale)} · ${count}`}
        selected={!filter.category} onPress={() => onFilter({ ...filter, category: null })} />
      {TEMPLATE_CATEGORIES.map(category => groups.has(category) || filter.category === category ? <Chip key={category}
        colors={colors} label={category} selected={filter.category === category}
        onPress={() => onFilter({ ...filter, category: filter.category === category ? null : category })} /> : null)}
    </Row>
    {visible === 0 && <Row><Muted colors={colors}>No matching presets.</Muted>
      <Button colors={colors} compact tone="secondary" label="Clear filters" onPress={() => onFilter(EMPTY_FILTER)} /></Row>}
    {TEMPLATE_CATEGORIES.map(category => {
      const group = groups.get(category);
      if (!group || filter.category && category !== filter.category) return null;
      return <View key={category} style={{ gap: 5 }}>
        <Muted colors={colors} style={{ paddingHorizontal: 3 }}>{category} · {group.length}</Muted>
        <View style={{ borderWidth: 1, borderRadius: 12, padding: 2, borderColor: colors.border, backgroundColor: colors.surface0 }}>
          {group.map(item => <CatalogRow key={item.id} item={item} colors={colors} onPress={() => onSelect(item)} />)}
        </View>
      </View>;
    })}
  </View>;
}

/** Resolve automatic providers and recheck explicitly selected projects immediately before either creation path saves. */
export function useCreationSettings() {
  const paseo = usePaseo();
  const discover = useRpc(botsPmWorkspacesRpc);
  return async (input: Parameters<typeof botStartSettings>[0], pm: Bot["pm"]) => {
    let readyProvider: string | undefined;
    if (!(input.agent ?? input.defaults)?.provider) {
      try {
        readyProvider = await discoverAutomaticProvider(paseo);
      } catch {
        return { field: "agent", error: "Could not load providers from this host." } as const;
      }
    }
    const settings = botStartSettings({ ...input, readyProvider });
    if (!settings) return { field: "agent", error: "No provider is ready. Choose a provider or check this host's providers." } as const;
    if (pm.workspaceId) {
      const workspaceId = pm.workspaceId;
      const directory = await discover({ workspaceId }).catch(() => null);
      if (!directory || directory.error || !directory.workspaces.some(item => item.id === workspaceId)
        || pm.projectIds.some(id => !directory.projects.some(project => project.id === id))) {
        return { field: "projects", error: "A saved workspace or project is unavailable. Check the PM connection or choose a different project." } as const;
      }
    }
    return { settings };
  };
}
