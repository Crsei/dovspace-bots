import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { RpcInput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { foldText, redactSecrets } from "../shared/activity";
import type { Bot } from "../shared/bot";
import type { DeliveryPlan } from "../shared/delivery";
import {
  acknowledgeRiskRpc, riskChanges, riskInboxRpc, riskWatchRpc,
  type RiskAlert, type RiskReceipt, type RiskType, type RiskWatchState, type WatchOptions,
} from "../shared/risk-watch";
import { workKey, type WorkScope } from "../shared/work-scope";
import type { DeliveryService } from "./delivery";
import type { BotsHost } from "./host";
import type { Room, TeamRooms } from "./team-chat";
import { involved, trackedWorkRisks } from "./team-followup";

type Active = RiskWatchState["active"][number];
type Finding = Pick<Active, "target" | "reasons">;
type Schedule = { scope: WorkScope; due: number; unread: boolean; interval: number; unavailable: boolean };
type Submit = (input: { screenId: string; title: string; body: string }) => Promise<void>;
const changed = () => new Error("Team follow-up changed. Refresh before trying again.");
const unavailable = () => new Error("Check access to the team, assistant and project tasks.");
const next = (options: WatchOptions, now: number) => new Date(now + options.interval * 60_000).toISOString();
const keyOf = ({ target }: Finding) => target.kind === "work" ? `work:${target.workId}` : `delivery:${target.deliveryId}`;
const assigned = (plan: DeliveryPlan, bot: string | null) => !bot || plan.implementerRef === bot || plan.conditions.some(c => c.reviewerRef === bot);

function requireMember(members: Bot[], bot: string | null) {
  if (bot && !members.some(member => member.id === bot && !member.archived)) throw unavailable();
}

function reconcile(watch: RiskWatchState, findings: Finding[], receipt: RiskReceipt) {
  const previous = new Map(watch.active.map(item => [keyOf(item), item]));
  watch.active = findings.map(item => {
    const key = keyOf(item);
    const prior = previous.get(key);
    previous.delete(key);
    if (prior && !item.reasons.some(reason => !prior.reasons.includes(reason))) {
      prior.reasons = item.reasons;
      return prior;
    }
    receipt.added++;
    return { ...item, alertId: randomUUID(), at: receipt.at, unread: true };
  });
  receipt.active = watch.active.length;
  receipt.resolved = previous.size;
}

/** Only the manifest owns alerts. The scheduler holds deadlines and unread flags, never titles or PM results. */
export class RiskWatches {
  private readonly schedules = new Map<string, Schedule>();
  private readonly running = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly shutdown = new AbortController();
  private recovery?: Promise<void>;

  constructor(private readonly rooms: TeamRooms, private readonly delivery: DeliveryService,
    private readonly submit?: Submit, private readonly now = Date.now) {
    rooms.onWatch = room => {
      this.index(room);
      for (const notify of this.listeners) notify();
    };
  }

  get devicesAvailable() { return !!this.submit; }

  private index(room: Room) {
    const key = workKey(room.scope), watch = room.followup?.watch;
    if (!watch || !room.followup?.tracking.length) this.schedules.delete(key);
    else this.schedules.set(key, {
      scope: room.scope, due: watch.paused || !watch.nextAt ? Infinity : Date.parse(watch.nextAt),
      unread: watch.active.some(item => item.unread), interval: watch.options.interval,
      unavailable: watch.receipts[0]?.outcome === "unavailable",
    });
  }

  private async recover() {
    for await (const room of this.rooms.savedRooms("watch")) {
      if (this.shutdown.signal.aborted) return;
      this.index(room);
    }
  }

  private ensureRunning() {
    if (this.shutdown.signal.aborted) throw new Error("Risk checks stopped.");
  }

  private ready() {
    this.ensureRunning();
    return this.recovery ??= this.recover().catch(error => { this.recovery = undefined; throw error; });
  }

  async maintain() {
    if (this.shutdown.signal.aborted) return;
    await this.ready();
    const now = this.now();
    for (const [key, schedule] of this.schedules) {
      if (this.shutdown.signal.aborted) return;
      if (schedule.due > now || this.running.has(key)) continue;
      try { await this.check(schedule.scope); }
      catch {
        // A revoked room or failed manifest write must not hammer storage every scheduler tick.
        schedule.due = this.now() + schedule.interval * 60_000;
        schedule.unavailable = true;
        if (!this.shutdown.signal.aborted) for (const notify of this.listeners) notify();
      }
    }
  }

  async change({ scope, action, revision }: RpcInput<typeof riskWatchRpc>) {
    await this.ready();
    if (action.kind === "check") return this.check(scope, revision);
    const { members } = await this.rooms.access.requireLive(scope);
    const before = await this.rooms.snapshot(scope);
    if (before.followup?.revision !== revision) throw changed();
    if (!before.followup.tracking.length) throw new Error("Select at least one risk to track first.");
    const previous = before.followup.watch;
    if (action.kind !== "configure" && !previous) throw new Error("Configure risk checks first.");
    const bot = action.kind === "configure" ? action.options.botRef : previous!.options.botRef;
    const restrict = bot && previous && previous.options.botRef !== bot;
    const retained = new Map<string, boolean>();
    if (action.kind === "configure") {
      if (action.options.destination === "devices" && !this.submit) throw new Error("Update the Paseo host to enable device notifications. The inbox is available now.");
      requireMember(members, bot);
      if (restrict && previous) {
        for (const { target, alertId } of previous.active) {
          if (target.kind !== "delivery") continue;
          const { plan } = await this.delivery.get({ scope, id: target.deliveryId });
          retained.set(alertId, assigned(plan, bot));
        }
      }
    }
    return this.rooms.transaction(scope, async room => {
      const state = room.followup;
      if (!state || state.revision !== revision) throw changed();
      const roster = await this.rooms.access.require(scope);
      if (action.kind !== "pause" && action.kind !== "mute") requireMember(roster.members, bot);
      this.ensureRunning();
      const now = this.now();
      if (action.kind === "configure") {
        const watch: RiskWatchState = state.watch ??= {
          options: action.options, paused: false, nextAt: null, mutedUntil: null, active: [], receipts: [],
        };
        watch.options = action.options;
        watch.nextAt = watch.paused ? null : next(watch.options, now);
        watch.active = watch.active.filter(item => {
          if (!watch.options.staleEvidence) item.reasons = item.reasons.filter(r => r !== "stale");
          if (!item.reasons.length || !restrict) return item.reasons.length > 0;
          const { target } = item;
          if (target.kind === "work") return room.works.some(w => w.id === target.workId && involved(w, bot));
          const keep = retained.get(item.alertId);
          if (keep === undefined) throw changed();
          return keep;
        });
      } else {
        const watch = state.watch!;
        if (action.kind === "mute") watch.mutedUntil = action.hours ? new Date(now + action.hours * 3_600_000).toISOString() : null;
        else {
          watch.paused = action.kind === "pause";
          watch.nextAt = watch.paused ? null : next(watch.options, now);
        }
      }
      return { changed: true, watchChanged: true, value: { revision: ++state.revision } };
    });
  }

  private async findings(room: Room, watch: RiskWatchState) {
    const { scope } = room, { tracking } = room.followup!, { botRef, staleEvidence } = watch.options;
    const works = new Set<string>(), deliveries = new Set<string>();
    for (const { target } of watch.active) {
      if (target.kind === "work") works.add(target.workId); else deliveries.add(target.deliveryId);
    }
    const result: Finding[] = [], revisions = new Map<string, string>();
    const now = this.now();
    for (const work of room.works) {
      this.ensureRunning();
      const known = works.delete(work.id);
      if (!involved(work, botRef)) continue;
      const reasons: RiskType[] = trackedWorkRisks(work, tracking, now);
      if (work.task && staleEvidence && work.taskRevision && work.status !== "cancelled") {
        const id = work.task.id;
        let revision = revisions.get(id);
        if (!revision) {
          const task = await this.rooms.access.objective?.(scope, id, 1);
          if (!task?.revision) throw unavailable();
          revision = task.revision;
          revisions.set(id, revision);
        }
        if (revision !== work.taskRevision) reasons.push("stale");
      } else if (work.task && (known || reasons.length)) await this.rooms.access.task(scope, work.task.id);
      if (reasons.length) result.push({ target: { kind: "work", workId: work.id }, reasons });
    }
    if (works.size) throw unavailable();
    if (tracking.includes("delivery")) {
      this.ensureRunning();
      for await (const item of this.delivery.riskItems(scope, botRef, deliveries, this.shutdown.signal)) {
        const reasons: RiskType[] = [];
        if (item.due) reasons.push("overdue");
        if (item.regression) reasons.push("regression");
        if (reasons.length) result.push({ target: { kind: "delivery", deliveryId: item.id, taskRef: item.taskRef }, reasons });
      }
    }
    return result;
  }

  private async check(scope: WorkScope, revision?: number) {
    const key = workKey(scope);
    if (this.running.has(key)) throw new Error("A risk check is already running.");
    this.running.add(key);
    const { signal } = this.shutdown;
    // PM and daemon callbacks can outlive plugin shutdown. Never wait for them to let the scheduler stop.
    const finished = new AbortController();
    const stopped = once(signal, "abort", { signal: finished.signal }).then(() => { throw new Error("Risk checks stopped."); });
    try { return await Promise.race([this.scan(scope, revision), stopped]); }
    finally { finished.abort(); this.running.delete(key); }
  }

  private async scan(scope: WorkScope, revision?: number) {
    const before = await this.rooms.snapshot(scope);
    const state = before.followup, watch = state?.watch;
    if (revision !== undefined && state?.revision !== revision) throw changed();
    if (!state?.tracking.length || !watch || watch.paused) throw new Error("Risk checks are not running.");
    if (revision === undefined && (!watch.nextAt || Date.parse(watch.nextAt) > this.now())) return { revision: state.revision };
    this.ensureRunning();
    let authorized = false;
    let findings: Finding[] | undefined;
    try {
      const { members } = await this.rooms.access.requireLive(scope);
      requireMember(members, watch.options.botRef);
      authorized = true;
      findings = await this.findings(before, watch);
    } catch {
      // Refuse unauthorized commands. Scheduled outages get a receipt but never clear a prior alert.
      if (!authorized && revision !== undefined) throw unavailable();
    }
    this.ensureRunning();
    const receipt = await this.rooms.transaction(scope, async room => {
      const current = room.followup?.watch;
      if (!current || current.paused || room.followup?.revision !== state.revision ||
        (room.version !== before.version && !isDeepStrictEqual(room.works, before.works))) throw changed();
      const { members } = await this.rooms.access.require(scope);
      if (findings) requireMember(members, current.options.botRef);
      this.ensureRunning();
      const now = this.now();
      const value: RiskReceipt = {
        at: new Date(now).toISOString(), trigger: revision === undefined ? "scheduled" : "manual",
        outcome: findings ? "checked" : "unavailable", notification: "none", active: current.active.length, added: 0, resolved: 0,
      };
      if (findings) reconcile(current, findings, value);
      if (current.mutedUntil && Date.parse(current.mutedUntil) <= now) current.mutedUntil = null;
      if (value.added) {
        value.notification = "inbox";
        if (current.options.destination === "devices") {
          if (current.mutedUntil) value.notification = "muted";
          else if (!this.submit) value.notification = "unavailable";
        }
      }
      current.receipts.unshift(value);
      current.receipts.length = Math.min(10, current.receipts.length);
      current.nextAt = next(current.options, now);
      return { value, changed: true, watchChanged: true };
    });
    // Commit the new alert IDs before crossing IPC. A lost callback or restart never replays the submission.
    if (watch.options.destination === "devices" && receipt.notification === "inbox" && this.submit && !this.shutdown.signal.aborted) {
      const settled = new AbortController();
      const abort = () => settled.abort();
      this.shutdown.signal.addEventListener("abort", abort, { once: true });
      let submitted = false;
      try {
        submitted = await Promise.race([
          this.submit({ screenId: "risk-inbox", title: "Dovspace Bots", body: "团队风险有更新，请打开「待我处理」查看。" }).then(() => true),
          delay(10_000, false, { signal: settled.signal, ref: false }),
        ]);
      } catch {
        // The durable inbox entry stands even when the daemon cannot accept a notification.
      } finally {
        this.shutdown.signal.removeEventListener("abort", abort);
        settled.abort();
      }
      this.ensureRunning();
      await this.rooms.transaction(scope, async room => {
        const head = room.followup?.watch?.receipts[0];
        if (this.shutdown.signal.aborted || !head || head.at !== receipt.at) return { value: undefined };
        head.notification = submitted ? "submitted" : "unavailable";
        return { value: undefined, changed: true, watchChanged: true };
      });
    }
    return { revision: state.revision };
  }

  private async title(room: Room, { target }: Active) {
    const { scope } = room, bot = room.followup!.watch!.options.botRef;
    if (target.kind === "delivery") {
      const { plan } = await this.delivery.get({ scope, id: target.deliveryId });
      if (plan.taskRef !== target.taskRef || !assigned(plan, bot)) throw unavailable();
      return foldText(redactSecrets(plan.goal), 120);
    }
    const work = room.works.find(w => w.id === target.workId);
    if (!work || !involved(work, bot)) throw unavailable();
    if (work.task) await this.rooms.access.task(scope, work.task.id);
    return foldText(redactSecrets(work.goal), 120);
  }

  async inbox() {
    await this.ready();
    const alerts: RiskAlert[] = [];
    let unavailable = false;
    for (const entry of this.schedules.values()) {
      unavailable ||= entry.unavailable;
      if (!entry.unread) continue;
      const { scope } = entry;
      try {
        const room = await this.rooms.snapshot(scope);
        const watch = room.followup?.watch;
        if (!watch) continue;
        requireMember((await this.rooms.access.requireLive(scope)).members, watch.options.botRef);
        const visible: RiskAlert[] = [];
        for (const item of watch.active) {
          if (!item.unread) continue;
          const { target, alertId, at, reasons } = item;
          try { visible.push({ scope, target, alertId, at, reasons, title: await this.title(room, item) }); }
          catch { unavailable = true; }
        }
        requireMember((await this.rooms.access.require(scope)).members, watch.options.botRef);
        if (this.schedules.get(workKey(scope)) === entry) alerts.push(...visible);
      } catch { unavailable = true; }
    }
    alerts.sort((a, b) => b.at.localeCompare(a.at));
    return { alerts, unavailable };
  }

  async acknowledge({ scope, alertId }: RpcInput<typeof acknowledgeRiskRpc>) {
    await this.ready();
    const before = await this.rooms.snapshot(scope);
    const watch = before.followup?.watch;
    const access = await this.rooms.access.requireLive(scope);
    const item = watch?.active.find(a => a.alertId === alertId && a.unread);
    if (!item || !watch) return { acknowledged: false };
    requireMember(access.members, watch.options.botRef);
    await this.title(before, item);
    return this.rooms.transaction<{ acknowledged: boolean }>(scope, async room => {
      const current = room.followup?.watch?.active.find(a => a.alertId === alertId && a.unread);
      if (!current || room.followup?.revision !== before.followup?.revision) return { value: { acknowledged: false } };
      requireMember((await this.rooms.access.require(scope)).members, watch.options.botRef);
      this.ensureRunning();
      current.unread = false;
      return { changed: true, watchChanged: true, value: { acknowledged: true } };
    });
  }

  async subscribe(signal: AbortSignal, push: () => Promise<void>) {
    if (signal.aborted || this.shutdown.signal.aborted) return;
    const disconnected = new AbortController();
    const close = () => disconnected.abort();
    signal.addEventListener("abort", close, { once: true });
    this.shutdown.signal.addEventListener("abort", close, { once: true });
    let busy = false, pending = false;
    const notify = async () => {
      pending = true;
      if (busy) return;
      busy = true;
      try {
        while (pending && !disconnected.signal.aborted) { pending = false; await push(); }
      } catch { disconnected.abort(); }
      finally { busy = false; }
    };
    this.listeners.add(notify);
    try { await once(disconnected.signal, "abort"); }
    finally {
      signal.removeEventListener("abort", close);
      this.shutdown.signal.removeEventListener("abort", close);
      this.listeners.delete(notify);
    }
  }

  stop() {
    this.shutdown.abort();
    this.rooms.onWatch = undefined;
    this.schedules.clear();
  }
}

export function registerRiskWatches(server: PluginServerContext, rooms: TeamRooms, host: BotsHost, delivery: DeliveryService) {
  let submit: Submit | undefined;
  if ("sendNotification" in server && typeof server.sendNotification === "function") {
    const send = server.sendNotification;
    submit = async input => { await send.call(server, input); };
  }
  const watches = new RiskWatches(rooms, delivery, submit);
  server.handle(riskWatchRpc, (input, { paseo }) => { host.attach(paseo); return watches.change(input); });
  server.handle(riskInboxRpc, (_, { paseo }) => { host.attach(paseo); return watches.inbox(); });
  server.handle(acknowledgeRiskRpc, (input, { paseo }) => { host.attach(paseo); return watches.acknowledge(input); });
  server.handle(riskChanges, (_, { paseo, push, signal }) => {
    host.attach(paseo);
    return watches.subscribe(signal, () => push({}));
  });
  return watches;
}
