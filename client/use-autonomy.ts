import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { autonomousChangeRpc, autonomousListRpc, autonomousStartRpc, AutonomousWorkSchema, type AutonomousWork } from "../shared/autonomy";
import type { TeamMessage } from "../shared/team-chat";
import type { WorkScope } from "../shared/work-scope";
import type { DeviceDrafts } from "./conversations";
import { requestKey } from "./team-draft";

type Page = z.infer<typeof autonomousListRpc.output>;
const isRequester = (work: AutonomousWork, page: Page) =>
  work.requesterId === page.viewerId && work.requesterVersion === page.viewerVersion;
const changeSchema = z.object({ version: z.number(), updates: z.number(), action: autonomousChangeRpc.input.shape.action });
const draftSchema = z.object({
  text: z.string(), task: AutonomousWorkSchema.shape.task, limits: AutonomousWorkSchema.shape.limits,
  source: z.object({ id: z.string(), taskRef: z.string().optional() }).optional(),
  baseVersion: z.number().int().positive().optional(),
  request: z.string().optional(), change: changeSchema.optional(),
});
type Draft = z.infer<typeof draftSchema>;
export type WorkAction = NonNullable<Draft["change"]>["action"];
const empty: Draft = { text: "", task: null };
const rejected = [
  "This work changed. Refresh before trying again.",
  "This task already has a teammate handling it.",
  "This request was already saved with different content.",
  "Wait for the original execution receipt before changing this work.",
  "This message already has work or a collaboration.",
  "Only a discussion-only message can start work.",
  "Keep the task linked to the original message.",
  "The message is not in this conversation.",
  "Remove credentials before sharing work with the team.",
  "Only the original requester can change this work.",
  "This work ID is already in use.",
];

function readDraft(value: string): Draft {
  if (!value) return empty;
  try {
    const parsed = draftSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : empty;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return empty;
  }
}

export type WorkSource = {
  scope: WorkScope; foreground: boolean; live: boolean; roomVersion: number; drafts: DeviceDrafts;
  participant?: string; canAssign?: boolean;
  // Undefined only on first entry. Null is an explicit new goal, even if the list changes.
  selected: string | null | undefined; select(id: string | null): void;
};

export interface WorkState {
  page?: Page;
  work?: AutonomousWork;
  error?: string;
  draft: Draft;
  failed: boolean;
  reading: boolean;
  busy: boolean;
  stale: boolean;
  disabled: boolean;
  canAssign: boolean;
  canChange: boolean;
  choose(id: string | null): void;
  fromMessage(message: TeamMessage): void;
  discard(): void;
  review(): void;
  edit(patch: Partial<Pick<Draft, "text" | "task" | "limits">>): void;
  submit(action?: WorkAction): Promise<void>;
  refresh(): void;
}

/** TeamChat is keyed by host and room. The subscription and history poll share one version clock. */
function useWorkList({ scope, participant, foreground, live, roomVersion }: WorkSource) {
  const list = useRpc(autonomousListRpc);
  const [page, setPage] = useState<Page>();
  const [failed, fail] = useState(false), [reading, setReading] = useState(false);
  // Coalesce room events while the list is in flight. A mutation invalidates a
  // read started before its receipt, even if that read arrives after the write.
  const feed = useMemo(() => {
    let active = false, loading = false, requested = false, version = -1, generation = 0, latest = -1;
    async function read() {
      if (loading || !active) return;
      loading = true;
      setReading(true);
      try {
        while (active && requested) {
          requested = false;
          const before = generation;
          latest = -1;
          try {
            const fresh = await list({ scope, participant });
            if (!active || generation !== before) continue;
            if (fresh.version >= version) {
              version = fresh.version;
              setPage(fresh);
            }
            if (latest > version) requested = true;
            fail(false);
          } catch {
            if (active && generation === before) {
              if (participant) setPage(undefined);
              fail(true);
            }
          }
        }
      } finally {
        loading = false;
        if (active) setReading(false);
      }
    }
    function refresh() {
      requested = true;
      void read();
    }
    return {
      refresh,
      connect() { active = true; refresh(); },
      disconnect() { active = false; generation++; },
      signal(next: number) {
        if (loading) latest = Math.max(next, latest);
        else if (next > version) refresh();
      },
      invalidate() { generation++; refresh(); },
    };
  }, [list, scope, participant]);
  useEffect(() => {
    if (foreground) feed.connect();
    return feed.disconnect;
  }, [feed, foreground, live]);
  useEffect(() => {
    if (foreground) feed.signal(roomVersion);
  }, [feed, foreground, roomVersion]);
  function accept(saved: AutonomousWork) {
    setPage(prior => {
      if (!prior || prior.works.some(w => w.id === saved.id && w.version >= saved.version)) return prior;
      return { ...prior, works: [saved, ...prior.works.filter(w => w.id !== saved.id)] };
    });
    feed.invalidate();
  }
  return { page, refresh: feed.refresh, failed, reading, accept };
}

export function useAutonomy(source: WorkSource): WorkState {
  const { drafts, selected, select, scope, participant } = source;
  const { page, refresh, failed, reading, accept } = useWorkList(source);
  const start = useRpc(autonomousStartRpc), change = useRpc(autonomousChangeRpc);
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>();
  const locked = useRef(false), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const key = selected ?? "";
  const stored = drafts.get(key);
  const draft = useMemo(() => readDraft(stored), [stored]);
  const work = page?.works.find(w => w.id === selected);
  const canAssign = source.canAssign !== false;
  const canChange = canAssign && !!work && !!page && isRequester(work, page);
  // A topic may open another work while the previous request is in flight.
  // Record its receipt under the original draft, without taking over the new view.
  const focused = useRef(selected);
  focused.current = selected;
  const choose = (id: string | null) => {
    focused.current = id;
    setError(undefined);
    select(id);
  };
  function fromMessage(message: TeamMessage) {
    if (locked.current) {
      setError("Wait for the current request before starting another goal.");
      return;
    }
    const existing = page?.works.find(w => w.sourceRef === message.id);
    const saved = drafts.get("");
    const prior = readDraft(saved);
    if (existing && existing.id !== prior.request) {
      choose(existing.id);
      return;
    }
    choose(null);
    if (!canAssign) return;
    if (saved) {
      if (prior.source?.id !== message.id) setError("Another goal is saved here. Finish or discard it before using this message.");
      return;
    }
    if (message.author.kind !== "host" || !message.discussionOnly || message.mentionRefs.length) {
      setError("Only a discussion-only message can start work.");
      return;
    }
    const next: Draft = { text: message.text, task: message.task, source: { id: message.id, taskRef: message.task?.id } };
    drafts.set("", JSON.stringify(next));
  }
  function save(next: Draft) {
    drafts.set(key, next.text || next.task || next.source || next.request || next.limits ? JSON.stringify(next) : "");
  }
  function discard() {
    if (locked.current || draft.request) return;
    setError(undefined);
    save(empty);
  }
  function edit(patch: Partial<Pick<Draft, "text" | "task" | "limits">>) {
    if (locked.current) return;
    setError(undefined);
    const baseVersion = draft.text ? draft.baseVersion : work?.version;
    save({ text: draft.text, task: draft.task, limits: draft.limits, source: draft.source, baseVersion, ...patch });
  }
  function review() {
    if (locked.current || !work || draft.request) return;
    setError(undefined);
    save({ ...draft, baseVersion: work.version });
  }

  // Reconnects only read. Identical text from another device is not a receipt.
  useEffect(() => {
    if (!page || busy) return;
    if (draft.request && !draft.change && page.works.some(w => w.id === draft.request && isRequester(w, page) && w.goal === draft.text.trim() &&
        JSON.stringify(w.limits) === JSON.stringify(draft.limits) && w.task?.id === draft.task?.id && (!draft.source || w.sourceRef === draft.source.id))) {
      drafts.set(key, "");
      select(draft.request);
    } else if (work && isRequester(work, page) && draft.request && draft.change && work.lastChangeRequestId === draft.request &&
        (draft.change.action.kind !== "adjust" || work.updates[draft.change.updates] === draft.change.action.text)) {
      if (draft.change.action.kind === "adjust") drafts.set(key, "");
      else drafts.set(key, draft.text ? JSON.stringify({ text: draft.text, task: null, baseVersion: draft.baseVersion }) : "");
    } else if (selected === undefined) {
      select(stored && canAssign ? null : page.works.find(w => canAssign && isRequester(w, page) && w.status === "attention")?.id ??
        page.works.find(w => w.status !== "completed" && w.status !== "cancelled")?.id ?? page.works[0]?.id ?? null);
    }
  }, [page, busy, canAssign, draft, drafts, key, work, selected, stored, select]);

  const stale = draft.change ? work?.version !== draft.change.version : !!work && !!draft.text && work.version !== draft.baseVersion;
  const disabled = busy || failed || !page || !source.foreground || page.version < source.roomVersion || (selected ? !canChange : !canAssign);
  async function submit(action?: WorkAction) {
    if (locked.current || disabled || selected === undefined || (stale && (draft.request || action?.kind === "adjust"))) return;
    const clientRequestId = draft.request ?? requestKey();
    const update = draft.change ?? (work && action ? { version: work.version, updates: work.updates.length, action } : undefined);
    if (selected ? !update || !work : update || !draft.text.trim() || draft.text.trim().length > 4000) return;
    if (update?.action.kind !== "cancel" && work?.steps.some(s => s.status === "unknown")) return;
    locked.current = true;
    setBusy(true);
    setError(undefined);
    if (!draft.request) save({ ...draft, change: update, request: clientRequestId });
    try {
      const saved = update && work
        ? await change({ scope, participant, clientRequestId, id: work.id, version: update.version, action: update.action })
        : await start({ scope, participant, clientRequestId, goal: draft.text.trim(), limits: draft.limits, taskRef: draft.task?.id, sourceRef: draft.source?.id });
      if (!mounted.current) return;
      save(update && update.action.kind !== "adjust" ? { text: draft.text, task: null, baseVersion: draft.baseVersion } : empty);
      accept(saved);
      if (focused.current === selected) select(saved.id);
    } catch (failure) {
      if (!mounted.current) return;
      const reason = failure instanceof Error && rejected.find(text => failure.message.includes(text));
      if (reason) {
        save({ text: draft.text, task: draft.task, limits: draft.limits, source: draft.source, baseVersion: draft.baseVersion });
        if (focused.current === selected) setError(reason);
      }
      // On transport failure retain the exact intent, including the original
      // optimistic version. Never replay it automatically or rebase a retry.
      refresh();
    } finally {
      locked.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return { page, work, choose, fromMessage, discard, review, draft, edit, submit, refresh, failed, reading, error, busy, stale, disabled, canAssign, canChange };
}
