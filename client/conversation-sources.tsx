import type { PaseoAgentListResult } from "@getpaseo/client";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useState } from "react";
import { BOT_LABEL, type Bot } from "../shared/bot";
import { remotePrivateLabels } from "../shared/execution-target";
import { ASKED_BY_LABEL } from "../shared/handoff";
import { privateUserText } from "../shared/private-chat";
import { displayPrivatePrompt } from "../shared/prompt";
import { teamListRpc, teamRoomSubscription } from "../shared/team-chat";
import { workKey, workProjectsRpc, type WorkScope } from "../shared/work-scope";
import { isExecutionChat, useBotExecution } from "./bot-execution";
import { botPreviewKey, type Preview } from "./conversation-list";
import { useRoomIdentity } from "./room-participant";

export type PublishPreview = (key: string, preview: Preview) => void;

/** Read a single bot's newest private chat, not a host-wide agent feed or other teams' transcripts. */
export function BotPreviewSource({ bot, host, publish }: { bot: Bot; host: {id: string; label: string}; publish: PublishPreview }) {
  const { api, remote } = useBotExecution(bot.execution, host);
  const key = botPreviewKey(host.id, bot), botId = bot.id, owner = remote ? host.id : null;
  useEffect(() => {
    if (!api) { publish(key, { unavailable: true }); return; }
    let alive = true, sequence = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stream: PaseoAgentListResult["subscription"], unwatch: (() => void) | undefined;
    let last: Preview | undefined;
    const options = { filter: { labels: owner ? remotePrivateLabels(owner, botId) : { [BOT_LABEL]: botId }, includeBackground: true }, includeBackground: true, sort: [{ key: "updated_at" as const, direction: "desc" as const }] };
    const emit = (p: Preview) => { last = p; publish(key, p); };
    const sync = async (initial?: PaseoAgentListResult) => {
      const run = ++sequence;
      try {
        let page = initial ?? await api.agents.list({ ...options, page: { limit: 12 } });
        const visited = new Set<string>();
        for (;;) {
          if (!alive || run !== sequence) return;
          const agent = page.entries.find(({ agent }) => !agent.archivedAt && isExecutionChat(agent.labels, botId, owner))?.agent;
          if (agent) {
            const at = agent.updatedAt ?? agent.createdAt;
            const status = agent.pendingPermissions?.length ? "waiting" : agent.lastError || agent.status === "error" ? "failed" : agent.status;
            if (last?.chatId === agent.id && last.at === at && !last.unavailable) {
              if (last.status !== status) emit({ ...last, status });
              return;
            }
            let text = agent.title ? (owner ? agent.title : displayPrivatePrompt(agent.title, true)) : "";
            let sentByMe = false;
            // Only read the latest small projected tail; skip tools, reasoning and plugin payloads.
            const handle = api.agents.ref(agent.id);
            try {
              const tail = await handle.timeline.refetch({ direction: "tail", projection: "projected", limit: 8 });
              if (!alive || run !== sequence) return;
              if (tail.agent && !isExecutionChat(tail.agent.labels, botId, owner)) { emit({ unavailable: true }); return; }
              if (!tail.error) for (let i = tail.entries.length - 1; i >= 0; i--) {
                const item = tail.entries[i]!.item;
                if (item.type === "assistant_message" && item.text.startsWith("[System Error]")) continue;
                if ((item.type === "user_message" || item.type === "assistant_message") && item.text.trim()) {
                  sentByMe = item.type === "user_message" && !agent.labels[ASKED_BY_LABEL];
                  text = item.type === "user_message" && !owner ? privateUserText(item.text, Boolean(agent.labels[ASKED_BY_LABEL])) : item.text; break;
                }
              }
            } catch { /* A visible directory title is still a valid preview if the timeline is offline. */ }
            if (alive && run === sequence) emit({ chatId: agent.id, at, status, sentByMe, text: text.slice(0, 200).replace(/\s+/g, " ") });
            return;
          }
          const cursor = page.pageInfo.nextCursor;
          if (!cursor) { emit({}); return; }
          if (visited.has(cursor)) throw new Error("Repeated cursor");
          visited.add(cursor);
          page = await api.agents.list({ ...options, page: { limit: 50, cursor } });
        }
      } catch { if (alive && run === sequence) emit({ unavailable: true }); }
    };
    const update = () => { if (!timer && alive) timer = setTimeout(() => { timer = undefined; void sync(); }, 400); };
    void api.agents.list({ ...options, page: { limit: 12 }, subscribe: {} }).then(page => {
      stream = page.subscription;
      if (!alive) { void stream.release().catch(() => {}); return; }
      unwatch = stream.subscribe({ snapshot: p => void sync(p), update, error: () => { if (alive) emit({ unavailable: true }); } });
      void sync(page);
    }, () => { if (alive) void sync(); });
    return () => { alive = false; clearTimeout(timer); unwatch?.(); void stream?.release().catch(() => {}); };
  }, [api, botId, key, owner, publish]);
  return null;
}

export function TeamPreviewSource({ teamId, scopes, inbox, publish }: { teamId: string; scopes: WorkScope[]; inbox: boolean; publish: PublishPreview }) {
  const projects = useRpc(workProjectsRpc);
  const [names, setNames] = useState<Map<string, string | null>>();
  const membership = JSON.stringify(scopes.map(workKey));
  // The directory only needs project labels for multi-project teams. The inbox also groups single-project deliveries.
  const showProjects = scopes.length > 1 || (inbox && scopes.length > 0);
  useEffect(() => {
    if (!showProjects) return;
    let active = true;
    void projects({ teamId }).then(result => {
      if (active) setNames(new Map(result.projects.map(p => [workKey(p.scope), p.name])));
    }, () => { if (active) setNames(undefined); });
    return () => { active = false; };
  }, [teamId, projects, membership, showProjects]);
  return <>{scopes.map(scope => <RoomPreviewSource key={workKey(scope)} {...scope} projectName={names?.get(workKey(scope)) ?? undefined} publish={publish} />)}</>;
}

function RoomPreviewSource({ teamId, workspaceId, projectId, projectName, publish }: WorkScope & { projectName?: string; publish: PublishPreview }) {
  const scope = useMemo(() => ({ teamId, workspaceId, projectId }), [teamId, workspaceId, projectId]);
  const list = useRpc(teamListRpc);
  const [version, setVersion] = useState(0);
  const identity = useRoomIdentity(scope);
  const participant = identity?.ticket;
  const expired = identity?.expired;
  const stream = useSubscription(teamRoomSubscription, { scope, participant }, event => setVersion(event.version));
  const [activity, setActivity] = useState<Preview>();
  useEffect(() => {
    if (!expired && activity) publish(workKey(scope), { ...activity, projectName });
  }, [scope, activity, projectName, publish, expired]);
  useEffect(() => {
    setActivity(undefined);
    publish(workKey(scope), { unavailable: true });
  }, [scope, participant, expired, publish]);
  useEffect(() => {
    if (expired) return;
    let alive = true;
    void list({ scope, participant, limit: 1 }).then(page => {
      const message = page.messages.at(-1);
      if (!alive) return;
      const waiting = page.notices.some(n => n.state === "unknown" || n.state === "confirmation");
      const summary = message && [message.author.name, message.text].filter(Boolean).join(": ");
      setActivity({ text: summary?.slice(0, 200).replace(/\s+/g, " "), at: message?.at,
        status: waiting ? "waiting" : page.notices.length ? "running" : undefined,
        unread: Math.max(0, page.latestSequence - page.readThrough) });
    }, () => { if (alive) setActivity({ unavailable: true }); });
    return () => { alive = false; };
  }, [list, scope, version, stream.status, participant, expired]);
  return null;
}
