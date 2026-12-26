import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { draftSettings, withDraftEdits } from "../shared/drafts";
import { botsChatListRpc, type BotsChatList } from "../shared/rpc";
import type { BotListUi } from "../shared/bot";
import { REMOTE_EXECUTION_OFFLINE, remotePrivateLabels } from "../shared/execution-target";
import { isExecutionChat, type BotExecution, type ExecutionApi } from "./bot-execution";
import type { Direction } from "./organization";

export interface BotChatHistory {
  chats: BotsChatList["chats"];
  error: string | null;
  loading: boolean;
  refresh(): void;
}

export interface ChatOrganization {
  chats: BotChatHistory["chats"];
  pinned: ReadonlySet<string>;
  order: BotListUi["chatOrder"];
  busy: boolean;
  error: string | null;
  toggleOrder(): void;
  togglePin(id: string): void;
  move(id: string, direction: Direction): void;
}

const NO_CHATS: BotChatHistory["chats"] = [];

type AgentPage = Awaited<ReturnType<ExecutionApi["agents"]["list"]>>;

async function listRemoteChats(api: ExecutionApi, ownerId: string, botId: string): Promise<BotsChatList["chats"]> {
  const chats: BotsChatList["chats"] = [];
  const visited = new Set<string>();
  const labels = remotePrivateLabels(ownerId, botId);
  let cursor: string | null = null;
  do {
    const result: AgentPage = await api.agents.list({
      filter: { labels, includeArchived: true, includeBackground: true },
      page: { limit: 100, ...(cursor ? { cursor } : {}) },
    });
    for (const { agent } of result.entries) {
      if (isExecutionChat(agent.labels, botId, ownerId)) chats.push({
        id: agent.id, title: agent.title ?? "", status: agent.status, archived: !!agent.archivedAt,
        updatedAt: agent.updatedAt ?? agent.createdAt ?? new Date(0).toISOString(), routineId: null,
      });
    }
    cursor = result.pageInfo.nextCursor;
    if (cursor) {
      if (visited.has(cursor)) throw new Error("The host repeated a conversation page.");
      visited.add(cursor);
    }
  } while (cursor);
  return chats;
}

export function useBotChatHistory(botId: string | null, execution?: BotExecution): BotChatHistory {
  const list = useRpc(botsChatListRpc);
  const remoteOwnerId = execution?.remote ? execution.owner.id : null;
  const api = execution?.api;
  const channel = execution?.channel;
  const source = remoteOwnerId ? api : list;
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{
    botId: string;
    channel: string | undefined;
    source: typeof source;
    revision: number;
    chats: BotsChatList["chats"];
    error: string | null;
  } | null>(null);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    if (!botId || !source) return;
    let current = true;
    const read = remoteOwnerId && api ? listRemoteChats(api, remoteOwnerId, botId) : list({ botId }).then(({ chats }) => chats);
    void read.then(
      (chats) => { if (current) setResult({ botId, channel, source, revision, chats, error: null }); },
      (cause: unknown) => {
        if (!current) return;
        setResult((previous) => ({
          botId, channel, source, revision,
          chats: previous?.botId === botId && previous.channel === channel && previous.source === source ? previous.chats : NO_CHATS,
          error: cause instanceof Error ? cause.message : String(cause),
        }));
      },
    );
    return () => { current = false; };
  }, [api, botId, channel, list, remoteOwnerId, revision, source]);

  const visible = result?.botId === botId && result.channel === channel && result.source === source ? result : null;
  return {
    chats: visible?.chats ?? NO_CHATS,
    error: botId && remoteOwnerId && !api ? REMOTE_EXECUTION_OFFLINE : visible?.error ?? null,
    loading: !!botId && !!source && visible?.revision !== revision,
    refresh,
  };
}

export interface DeviceDrafts {
  get(key: string): string;
  set(key: string, text: string): void;
}

/** Keep edits above the bot/chat routes so switching conversations doesn't cancel a pending draft save. */
export function useBotDrafts(): DeviceDrafts & { ready: boolean } {
  const settings = useSettings(draftSettings);
  const latest = useRef(settings);
  latest.current = settings;
  const [pending, setPending] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (settings.status !== "ready" || saving || failed || !Object.keys(pending).length) return;
    const timer = setTimeout(() => {
      const current = latest.current;
      if (current.status !== "ready") return;
      setSaving(true);
      void current.save(withDraftEdits(current.values, pending), current.revision).then((ok) => {
        if (!ok) {
          setFailed(true);
          void current.reload();
          return;
        }
        setPending((edits) => {
          const remaining = { ...edits };
          for (const key of Object.keys(pending)) {
            if (remaining[key] === pending[key]) delete remaining[key];
          }
          return remaining;
        });
      }).finally(() => setSaving(false));
    }, 500);
    return () => clearTimeout(timer);
  }, [failed, pending, saving, settings.status]);

  return {
    ready: settings.status === "ready",
    get: (key: string) => pending[key] ?? (settings.status === "ready" ? settings.values.drafts[key] ?? "" : ""),
    set: useCallback((key: string, text: string) => {
      setFailed(false);
      setPending((current) => current[key] === text ? current : { ...current, [key]: text });
    }, []),
  };
}
