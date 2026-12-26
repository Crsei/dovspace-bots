import { useCallback, useEffect, useRef, useState } from "react";
import { privateChatItem, permissionImpact, type ChatItem, type permissionImpacts } from "../shared/private-chat";
import { isExecutionChat, type BotExecution, type ExecutionApi } from "./bot-execution";
import { ASKED_BY_LABEL } from "../shared/handoff";
import { TEXT_CHAT_LABEL } from "../shared/bot";

type AgentHandle = ReturnType<ExecutionApi["agents"]["ref"]>;
type PaseoAgent = NonNullable<ReturnType<AgentHandle["current"]>>;
type TimelinePage = Awaited<ReturnType<AgentHandle["timeline"]["refetch"]>>;
interface ChatEntry { seqStart: number; timestamp: string; item: ChatItem }
interface ChatAgent {
  id: string;
  provider: PaseoAgent["provider"];
  model: PaseoAgent["model"];
  title: PaseoAgent["title"];
  status: PaseoAgent["status"];
  failed: boolean;
  delegated: boolean;
  textOnly: boolean;
  pendingPermissions: { id: string; impact: keyof typeof permissionImpacts }[];
}

function projectAgent(agent: PaseoAgent | null, botId: string, remoteOwnerId: string | null): ChatAgent | null {
  if (!agent || !isExecutionChat(agent.labels, botId, remoteOwnerId)) return null;
  return {
    id: agent.id, provider: agent.provider, model: agent.model,
    title: agent.title, status: agent.status, failed: Boolean(agent.lastError),
    delegated: !remoteOwnerId && Boolean(agent.labels[ASKED_BY_LABEL]),
    textOnly: !remoteOwnerId && Boolean(agent.labels[TEXT_CHAT_LABEL]),
    pendingPermissions: (agent.pendingPermissions ?? []).map(request => ({
      id: request.id, impact: permissionImpact(request.kind, request.detail?.type),
    })),
  };
}

export interface ChatState {
  entries: ChatEntry[];
  agent: ChatAgent | null;
  loading: boolean;
  error: string | null;
  hasOlder: boolean;
  loadingOlder: boolean;
  refresh(): void;
  loadOlder(): void;
}

function mergeEntries(current: readonly ChatEntry[], incoming: TimelinePage["entries"], chatId: string, remote: boolean, agent: ChatAgent): ChatEntry[] {
  const bySeq = new Map<number, ChatEntry>();
  for (const entry of current) bySeq.set(entry.seqStart, entry);
  for (const entry of incoming) {
    const row = entry.item;
    const item: ChatItem | null = remote
      ? (row.type === "user_message" || row.type === "assistant_message") ? { type: row.type, text: row.text } : null
      : privateChatItem(row, chatId, agent.delegated);
    if (item) bySeq.set(entry.seqStart, { seqStart: entry.seqStart, timestamp: entry.timestamp, item });
    else bySeq.delete(entry.seqStart);
  }
  return [...bySeq.values()].sort((a, b) => a.seqStart - b.seqStart);
}


/** Live timeline for one bot chat, tail plus on-demand older pages. */
export function useChat(execution: BotExecution, agentId: string | null, botId: string): ChatState {
  const { api, channel } = execution;
  const remoteOwnerId = execution.remote ? execution.owner.id : null;
  const selection = JSON.stringify([channel, botId, agentId]);
  const [loadedId, setLoadedId] = useState<string | null>(null);
  const [entries, setEntries] = useState<ChatEntry[]>([]);
  const [agent, setAgent] = useState<ChatAgent | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hasOlder, setHasOlder] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const actions = useRef<{ refresh(): void; loadOlder(): void }>({ refresh: () => {}, loadOlder: () => {} });

  useEffect(() => {
    setLoadedId(selection);
    setEntries([]);
    setAgent(null);
    setLoading(Boolean(api && agentId));
    setError(null);
    setHasOlder(false);
    setLoadingOlder(false);
    if (!api || !agentId) {
      actions.current = { refresh: () => {}, loadOlder: () => {} };
      return;
    }
    const handle = api.agents.ref(agentId);
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let startCursor: TimelinePage["startCursor"] = null;
    let syncing = false;
    let queued = false;
    let queuedReset = false;
    let olderLoading = false;
    let local: ChatEntry[] = [];
    let pagedBack = false;
    let epoch = 0;
    let timeline: ReturnType<AgentHandle["timeline"]["subscribe"]> | undefined;
    let unsubscribe: (() => void) | undefined;

    const sync = async (replace: boolean) => {
      if (syncing) {
        queued = true;
        queuedReset ||= replace;
        return;
      }
      syncing = true;
      try {
        const page = await handle.timeline.refetch({ direction: "tail", projection: "projected", limit: 200 });
        if (disposed) return;
        if (page.error) throw new Error(page.error);
        const snapshot = projectAgent(page.agent ?? handle.current(), botId, remoteOwnerId);
        setAgent(snapshot);
        if (!snapshot) {
          epoch++;
          startCursor = null; local = []; setEntries(local); setHasOlder(false);
          setError("This private conversation is not available for this bot.");
          return;
        }
        const reset = replace || page.reset || page.staleCursor;
        if (reset) { pagedBack = false; epoch++; }
        local = mergeEntries(reset ? [] : local, page.entries, agentId, remoteOwnerId !== null, snapshot);
        if (!pagedBack) {
          startCursor = page.startCursor;
          setHasOlder(page.hasOlder);
        }
        setEntries(local);
        setError(timeline ? null : "Could not watch the chat. Refresh to reconnect.");
      } catch {
        if (!disposed) setError("Could not load the chat. Check the connection and refresh.");
      } finally {
        syncing = false;
        if (!disposed) setLoading(false);
        if (queued && !disposed) {
          queued = false;
          const reset = queuedReset; queuedReset = false;
          void sync(reset);
        }
      }
    };

    const schedule = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void sync(false);
      }, 120);
    };
    const loadOlder = () => {
      if (olderLoading || !startCursor) return;
      olderLoading = true;
      setLoadingOlder(true);
      const version = epoch;
      void handle.timeline
        .refetch({ direction: "before", cursor: startCursor, projection: "projected", limit: 100 })
        .then((page) => {
          if (disposed || version !== epoch) return;
          const snapshot = projectAgent(page.agent ?? handle.current(), botId, remoteOwnerId);
          if (page.error || !snapshot) throw new Error();
          local = mergeEntries(local, page.entries, agentId, remoteOwnerId !== null, snapshot);
          pagedBack = true;
          startCursor = page.startCursor;
          setEntries(local);
          setHasOlder(page.hasOlder);
          setError(timeline ? null : "Could not watch the chat. Refresh to reconnect.");
        })
        .catch(() => {
          if (!disposed) setError("Could not load earlier messages. Try loading them again.");
        })
        .finally(() => {
          olderLoading = false;
          if (!disposed) setLoadingOlder(false);
        });
    };
    const connect = async () => {
      if (timeline) {
        await sync(true);
        return;
      }
      setLoading(true);
      try {
        const result = await handle.refresh();
        if (disposed) return;
        const snapshot = projectAgent(result?.agent ?? null, botId, remoteOwnerId);
        setAgent(snapshot);
        if (!snapshot) {
          setError("This private conversation is not available for this bot.");
          return;
        }
        if (!timeline) {
          const watch = handle.timeline.subscribe((event) => {
            const type = event.event.type;
            if (type === "replacement") void sync(true);
            else if (type === "error") {
              timeline?.();
              timeline = undefined;
              setError("Could not watch the chat. Refresh to reconnect.");
            } else schedule();
          });
          timeline = watch;
          void watch.ready.catch(() => {
            if (!disposed && timeline === watch) {
              watch();
              timeline = undefined;
              setError("Could not watch the chat. Refresh to reconnect.");
            }
          });
          unsubscribe ??= handle.subscribe(() => {
            if (!disposed) setAgent(projectAgent(handle.current(), botId, remoteOwnerId));
          });
        }
        await sync(true);
      } catch {
        if (!disposed) setError("Could not load the chat. Check the connection and refresh.");
      } finally {
        if (!disposed) setLoading(false);
      }
    };
    actions.current = { refresh: () => void connect(), loadOlder };
    void connect();

    return () => {
      disposed = true;
      clearTimeout(timer);
      timeline?.();
      unsubscribe?.();
    };
  }, [api, agentId, botId, remoteOwnerId, selection]);

  const current = loadedId === selection && !!api;
  return {
    entries: current && agent ? entries : [],
    agent: current ? agent : null,
    loading: current ? loading : !!api && Boolean(agentId),
    error: current ? error : null,
    hasOlder: current && !!agent && hasOlder,
    loadingOlder: current && loadingOlder,
    refresh: useCallback(() => actions.current.refresh(), []),
    loadOlder: useCallback(() => actions.current.loadOlder(), []),
  };
}
