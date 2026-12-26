import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { View } from "react-native";
import type { Bot } from "../shared/bot";
import { botsPmItemsRpc, botsPmWorkspacesRpc } from "../shared/rpc";
import { Button, Muted, NavRow, Row, SearchInput, Text, type Colors } from "./ui";

type Item = { id: string; title: string };
type Page = { key: string; items: Item[]; failed: boolean; workspace?: string };

export interface RoutineProjects {
  items: Item[];
  workspace?: string;
  loading: boolean;
  failed?: boolean;
  refresh(): void;
}

export function useRoutineProjects(bot: Bot): RoutineProjects {
  const discover = useRpc(botsPmWorkspacesRpc);
  const [revision, refresh] = useState(0);
  const [page, setPage] = useState<Page | null>(null);
  const { workspaceId, projectIds } = bot.pm;
  const key = JSON.stringify([bot.id, workspaceId, projectIds, revision]);
  useEffect(() => {
    if (!workspaceId || !projectIds.length) return;
    let live = true;
    void discover({ workspaceId }).then((result) => {
      if (!live) return;
      const workspace = result.workspaces.find((entry) => entry.id === workspaceId);
      const items = result.projects.filter(({ id }) => projectIds.includes(id) &&
        (!workspace?.projectIds || workspace.projectIds.includes(id)))
        .map(({ id, name }) => ({ id, title: name.trim() || id }));
      setPage({ key, items, failed: Boolean(result.error), workspace: workspace?.name });
    }, () => { if (live) setPage({ key, items: [], failed: true }); });
    return () => { live = false; };
  }, [discover, key]);
  const current = page?.key === key ? page : null;
  return {
    items: current && !current.failed ? current.items : [], workspace: current?.workspace,
    failed: current?.failed, loading: Boolean(workspaceId && projectIds.length && !current),
    refresh: () => refresh((n) => n + 1),
  };
}

export function useRoutineItems(bot: Bot, projectId: string | undefined, entity: "work_item" | "document" | null) {
  const list = useRpc(botsPmItemsRpc);
  const [revision, refresh] = useState(0);
  const [page, setPage] = useState<Page | null>(null);
  const { workspaceId } = bot.pm;
  const key = JSON.stringify([bot.id, workspaceId, projectId, entity, revision]);
  useEffect(() => {
    if (!workspaceId || !projectId || !entity) return;
    let live = true;
    void list({ botId: bot.id, workspaceId, projectId, entity }).then(
      ({ items }) => { if (live) setPage({ key, items, failed: false }); },
      () => { if (live) setPage({ key, items: [], failed: true }); },
    );
    return () => { live = false; };
  }, [list, key]);
  const current = page?.key === key ? page : null;
  return {
    items: current?.items ?? [], failed: current?.failed,
    loading: Boolean(projectId && entity && !current), refresh: () => refresh((n) => n + 1),
  };
}

export function RoutinePicker({ items, loading, failed, refresh, label, empty, selected, choose, colors, icon }: {
  items: readonly Item[]; loading: boolean; failed?: boolean; refresh(): void;
  label: string; empty: string; selected?: string | null; choose(id: string): void; colors: Colors; icon: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(12);
  const selectedItem = selected ? items.find((item) => item.id === selected) : null;
  const search = query.trim().toLowerCase();
  const matches = open && search ? items.filter((item) => item.title.toLowerCase().includes(search)) : items;
  return (
    <View style={{ gap: 5 }}>
      {selectedItem ? <Text translate={false} style={{ color: colors.foreground }}>{selectedItem.title}</Text> : null}
      {loading ? <Muted colors={colors}>Loading…</Muted> : failed ? <Text style={{ color: colors.statusDanger }}>Could not load choices. Your draft is unchanged.</Text>
        : selected && !selectedItem ? <Text style={{ color: colors.statusDanger }}>Saved selection unavailable. Choose another or refresh.</Text>
        : !items.length ? <Muted colors={colors}>{empty}</Muted> : null}
      <Row>
        {items.length ? <Button label={open ? "Close choices" : label} colors={colors} tone="secondary" onPress={() => setOpen(!open)} /> : null}
        <Button label="Refresh" colors={colors} tone="secondary" disabled={loading} onPress={refresh} />
      </Row>
      {open && items.length ? <>
        <SearchInput colors={colors} label="Search by name" value={query} onChangeText={(value) => { setQuery(value); setLimit(12); }} />
        {matches.slice(0, limit).map((item) => <NavRow key={item.id} colors={colors} icon={icon} label={item.title || item.id} dynamic
          active={selected === item.id} onPress={() => { choose(item.id); setOpen(false); setQuery(""); }} />)}
        {!matches.length ? <Muted colors={colors}>No matching names.</Muted> : null}
        {matches.length > limit ? <Button colors={colors} tone="secondary" label="Show more" onPress={() => setLimit(limit + 12)} /> : null}
      </> : null}
    </View>
  );
}
