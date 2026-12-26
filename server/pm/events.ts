import { join } from "node:path";
import type { Bot, BotSettingsValues, Routine, RoutineSchedule } from "../../shared/bot";
import { PmChangeEventSchema, matchesPmEvent, type PmChangeEvent } from "../../shared/events";
import { normalizeScope, type PmScope } from "../../shared/pm";
import { pluginDataPath } from "../bot-home";
import { readJsonFile, writeJsonFile } from "../files";
import type { BotsHost } from "../host";
import type { PmBridge } from "./bridge";
import { PmHttpError, isScopeStale, pmFetch, toPmError, type PmConnection } from "./connection";
import { listWorkspaces } from "./connection";

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
const SEEN_MAX = 2_000;

export type EventConnectionStatus = "idle" | "connecting" | "connected" | "error" | "stale";

export interface EventConnectionState {
  status: EventConnectionStatus;
  cursor: string | null;
  error: string | null;
  lastEventAt: string | null;
}

interface CursorFile {
  workspaces: Record<string, { cursor: string; at: string }>;
}

/** Split one SSE block into its fields; comments return null. */
export function parseSseFrame(frame: string): { id: string | null; event: string; data: string } | null {
  const lines = frame.split(/\r?\n/);
  let id: string | null = null;
  let event = "message";
  const data: string[] = [];
  for (const line of lines) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "id") id = value;
    else if (field === "event") event = value || "message";
    else if (field === "data") data.push(value);
  }
  if (data.length === 0) return null;
  return { id, event, data: data.join("\n") };
}

/** Incremental SSE parser; returns complete frames and keeps the remainder. */
export class SseDecoder {
  private buffer = "";

  push(chunk: string): { id: string | null; event: string; data: string }[] {
    this.buffer += chunk.replace(/\r\n/g, "\n");
    const frames: { id: string | null; event: string; data: string }[] = [];
    for (;;) {
      const at = this.buffer.indexOf("\n\n");
      if (at < 0) break;
      const raw = this.buffer.slice(0, at);
      this.buffer = this.buffer.slice(at + 2);
      const parsed = parseSseFrame(raw);
      if (parsed) frames.push(parsed);
    }
    return frames;
  }
}

export class EventCursorStore {
  private loaded: Promise<CursorFile> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private dirty = false;
  private readonly values: CursorFile = { workspaces: {} };

  constructor(private readonly path = join(pluginDataPath(), "pm-events.json")) {}

  async read(workspaceId: string): Promise<string | null> {
    await this.load();
    return this.values.workspaces[workspaceId]?.cursor ?? null;
  }

  set(workspaceId: string, cursor: string): void {
    this.values.workspaces[workspaceId] = { cursor, at: new Date().toISOString() };
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, 750);
    this.timer.unref?.();
  }

  async flush(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    await writeJsonFile(this.path, this.values);
  }

  private async load(): Promise<CursorFile> {
    this.loaded ??= readJsonFile<CursorFile>(this.path, { workspaces: {} }).then((file) => {
      this.values.workspaces = file.workspaces ?? {};
      return this.values;
    });
    return this.loaded;
  }
}

interface WatchEntry {
  bot: Bot;
  routine: Routine;
  schedule: Extract<RoutineSchedule, { kind: "pm-event" }>;
  scope: PmScope;
}

export interface PmEventWatcherDeps {
  host: BotsHost;
  bridge: PmBridge;
  readValues(): Promise<BotSettingsValues>;
  runEvent(bot: Bot, routine: Routine, event: PmChangeEvent): Promise<unknown>;
}

/** Keeps one SSE subscription per workspace that has an enabled PM-event routine. */
export class PmEventWatcher {
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private reconfigureTimer: ReturnType<typeof setTimeout> | undefined;
  private unsubscribeSettings: (() => void) | null = null;
  private readonly loops = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  private readonly statuses = new Map<string, EventConnectionState>();
  private readonly blocked = new Set<string>();
  private readonly seen = new Set<string>();
  private readonly debounces = new Map<string, { timer: ReturnType<typeof setTimeout>; event: PmChangeEvent; entry: WatchEntry }>();
  private readonly store = new EventCursorStore();

  constructor(private readonly deps: PmEventWatcherDeps) {}

  get running(): boolean {
    return !this.stopped;
  }

  start(): void {
    if (this.stopped) return;
    this.unsubscribeSettings = this.deps.host.settings.subscribe(() => this.scheduleReconfigure());
    this.scheduleReconfigure(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribeSettings?.();
    this.unsubscribeSettings = null;
    clearTimeout(this.reconfigureTimer);
    clearTimeout(this.timer);
    for (const entry of this.debounces.values()) clearTimeout(entry.timer);
    this.debounces.clear();
    for (const loop of this.loops.values()) loop.controller.abort();
    await Promise.allSettled([...this.loops.values()].map((loop) => loop.promise));
    this.loops.clear();
    await this.store.flush();
  }

  status(): { watcher: boolean; connections: Record<string, EventConnectionState> } {
    return {
      watcher: !this.stopped,
      connections: Object.fromEntries(this.statuses),
    };
  }

  private scheduleReconfigure(delay = 500): void {
    if (this.stopped) return;
    clearTimeout(this.reconfigureTimer);
    this.reconfigureTimer = setTimeout(() => {
      this.reconfigureTimer = undefined;
      void this.reconfigure().catch((error: unknown) => {
        console.error("dovspace-bots: couldn't configure PM event watchers", error);
      });
    }, delay);
    this.reconfigureTimer.unref?.();
  }

  private async reconfigure(): Promise<void> {
    if (this.stopped) return;
    this.blocked.clear();
    const values = await this.deps.readValues();
    const wanted = new Map<string, WatchEntry[]>();
    for (const bot of values.bots) {
      if (bot.archived) continue;
      const scope = normalizeScope(bot.pm);
      if (!scope.workspaceId) continue;
      for (const routine of bot.routines) {
        if (!routine.enabled || routine.schedule.kind !== "pm-event") continue;
        const schedule = routine.schedule;
        const outside = schedule.projectIds.filter(
          (id) => scope.projectIds.length > 0 && !scope.projectIds.includes(id),
        );
        // An invalid trigger must not widen into every project in scope.
        if (outside.length > 0) continue;
        const entry: WatchEntry = {
          bot,
          routine,
          schedule: { ...schedule, projectIds: schedule.projectIds.length > 0 ? schedule.projectIds : scope.projectIds },
          scope,
        };
        const list = wanted.get(scope.workspaceId) ?? [];
        list.push(entry);
        wanted.set(scope.workspaceId, list);
      }
    }
    for (const [workspaceId, loop] of this.loops) {
      if (wanted.has(workspaceId)) continue;
      loop.controller.abort();
      this.loops.delete(workspaceId);
      this.statuses.set(workspaceId, { status: "idle", cursor: this.statuses.get(workspaceId)?.cursor ?? null, error: null, lastEventAt: null });
    }
    for (const workspaceId of wanted.keys()) this.statuses.set(workspaceId, this.statuses.get(workspaceId) ?? { status: "idle", cursor: null, error: null, lastEventAt: null });
    for (const workspaceId of wanted.keys()) {
      if (this.loops.has(workspaceId)) continue;
      const controller = new AbortController();
      const promise = this.loop(workspaceId, controller.signal).finally(() => {
        const current = this.loops.get(workspaceId);
        if (current?.controller === controller) this.loops.delete(workspaceId);
      });
      this.loops.set(workspaceId, { controller, promise });
    }
  }

  private async loop(workspaceId: string, signal: AbortSignal): Promise<void> {
    let backoff = RECONNECT_MIN_MS;
    while (!this.stopped && !signal.aborted) {
      if (this.blocked.has(workspaceId)) return;
      try {
        await this.connect(workspaceId, signal);
        backoff = RECONNECT_MIN_MS;
      } catch (error) {
        if (signal.aborted || this.stopped) return;
        if (isScopeStale(error)) {
          this.blocked.add(workspaceId);
          this.statuses.set(workspaceId, {
            status: "stale",
            cursor: await this.store.read(workspaceId),
            error: toPmError(error).message,
            lastEventAt: this.statuses.get(workspaceId)?.lastEventAt ?? null,
          });
          return;
        }
        this.statuses.set(workspaceId, {
          status: "error",
          cursor: await this.store.read(workspaceId),
          error: error instanceof Error ? error.message : String(error),
          lastEventAt: this.statuses.get(workspaceId)?.lastEventAt ?? null,
        });
        await new Promise<void>((resolve) => {
          this.timer = setTimeout(resolve, backoff);
          this.timer.unref?.();
        });
        backoff = Math.min(RECONNECT_MAX_MS, backoff * 2);
      }
    }
  }

  private async connect(workspaceId: string, signal: AbortSignal): Promise<void> {
    const connection = await this.deps.bridge.connection();
    if (!connection.configured) throw new Error("PM is not configured.");
    const cursor = (await this.store.read(workspaceId)) ?? "0";
    this.statuses.set(workspaceId, {
      status: "connecting",
      cursor,
      error: null,
      lastEventAt: this.statuses.get(workspaceId)?.lastEventAt ?? null,
    });
    const response = await pmFetch(
      connection,
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/events?after=${encodeURIComponent(cursor)}`,
      {
        headers: { Accept: "text/event-stream" },
        signal,
      },
    ).catch((error: unknown) => {
      throw error instanceof Error ? error : new Error(String(error));
    });
    if (response.status === 410) {
      await this.resetCursor(workspaceId, connection);
      throw new Error("cursor_expired");
    }
    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => "");
      throw new PmHttpError(
        text || `PM event stream failed with HTTP ${response.status}.`,
        response.status,
        response.status === 401 || response.status === 403 || response.status === 404
          ? "pm_event_stream_unauthorized"
          : "pm_event_stream_failed",
      );
    }
    this.statuses.set(workspaceId, {
      status: "connected",
      cursor,
      error: null,
      lastEventAt: this.statuses.get(workspaceId)?.lastEventAt ?? null,
    });
    const reader = response.body.getReader();
    const decoder = new SseDecoder();
    const text = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        const chunk = text.decode(value, { stream: true });
        for (const frame of decoder.push(chunk)) {
          if (frame.event === "change") {
            try {
              const parsed = PmChangeEventSchema.safeParse(JSON.parse(frame.data));
              if (parsed.success) await this.onEvent(workspaceId, parsed.data, frame.id);
            } catch {
              // A malformed invalidation is skipped; the next checkpoint still advances.
            }
          } else if (frame.event === "checkpoint") {
            try {
              const checkpoint = JSON.parse(frame.data) as { cursor?: unknown };
              if (typeof checkpoint.cursor === "string") await this.advance(workspaceId, checkpoint.cursor);
            } catch {
              // ignore a malformed checkpoint
            }
          } else if (frame.event === "stream_error") {
            const data = JSON.parse(frame.data) as { code?: unknown };
            if (data.code === "cursor_expired") {
              await this.resetCursor(workspaceId, connection);
              throw new Error("cursor_expired");
            }
            if (
              data.code === "unauthenticated" ||
              data.code === "permission_denied" ||
              data.code === "not_found_or_forbidden"
            ) {
              throw new PmHttpError(`PM event stream authorization failed: ${String(data.code)}`, 403, String(data.code));
            }
            throw new Error(`PM event stream error: ${String(data.code ?? "unknown")}`);
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  private async resetCursor(workspaceId: string, connection: PmConnection): Promise<void> {
    const workspaces = await listWorkspaces(connection);
    const workspace = workspaces.find((candidate) => candidate.id === workspaceId);
    if (workspace?.cursor) await this.advance(workspaceId, workspace.cursor);
    this.statuses.set(workspaceId, {
      status: "connecting",
      cursor: workspace?.cursor ?? null,
      error: null,
      lastEventAt: this.statuses.get(workspaceId)?.lastEventAt ?? null,
    });
  }

  private async advance(workspaceId: string, cursor: string): Promise<void> {
    this.store.set(workspaceId, cursor);
    const state = this.statuses.get(workspaceId);
    if (state) this.statuses.set(workspaceId, { ...state, cursor });
  }

  private async onEvent(workspaceId: string, event: PmChangeEvent, frameId: string | null): Promise<void> {
    const key = `${event.workspaceId}\0${event.eventId}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (this.seen.size > SEEN_MAX) {
      const first = this.seen.values().next().value;
      if (first) this.seen.delete(first);
    }
    const values = await this.deps.readValues();
    for (const bot of values.bots) {
      if (bot.archived) continue;
      const scope = normalizeScope(bot.pm);
      if (scope.workspaceId !== workspaceId) continue;
      for (const routine of bot.routines) {
        if (!routine.enabled || routine.schedule.kind !== "pm-event") continue;
        const schedule = routine.schedule;
        if (schedule.projectIds.some((id) => scope.projectIds.length > 0 && !scope.projectIds.includes(id))) continue;
        const normalized = {
          ...schedule,
          projectIds: schedule.projectIds.length > 0 ? schedule.projectIds : scope.projectIds,
        };
        if (!matchesPmEvent(normalized, event, scope)) continue;
        this.queue(workspaceId, { bot, routine, schedule: normalized, scope }, event);
      }
    }
    if (frameId) await this.advance(workspaceId, frameId);
    const state = this.statuses.get(workspaceId);
    if (state) this.statuses.set(workspaceId, { ...state, lastEventAt: new Date().toISOString() });
  }

  private queue(workspaceId: string, entry: WatchEntry, event: PmChangeEvent): void {
    const key = `${entry.routine.id}`;
    const existing = this.debounces.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      existing.timer = setTimeout(() => void this.fire(key), entry.schedule.debounceMs);
      existing.event = event;
      existing.entry = entry;
      existing.timer.unref?.();
      return;
    }
    const timer = setTimeout(() => void this.fire(key), entry.schedule.debounceMs);
    timer.unref?.();
    this.debounces.set(key, { timer, event, entry });
    void workspaceId;
  }

  private async fire(key: string): Promise<void> {
    const pending = this.debounces.get(key);
    if (!pending) return;
    this.debounces.delete(key);
    try {
      await this.deps.runEvent(pending.entry.bot, pending.entry.routine, pending.event);
    } catch (error) {
      console.error(`dovspace-bots: PM event routine ${pending.entry.routine.id} failed`, error);
    }
  }
}
