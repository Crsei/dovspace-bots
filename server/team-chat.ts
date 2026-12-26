import { createHash, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { CollaborationSchema, TeamMessageSchema, teamClaimRpc, teamListRpc, teamReadRpc, teamRoomSubscription, teamSendRpc, teamTopicRpc, type Collaboration, type TeamMessage, type TeamPage } from "../shared/team-chat";
import { activeParticipantIds } from "../shared/team";
import { replyAddress, roomRecipients } from "../shared/room-routing";
import { roomMember, type RoomMember } from "../shared/room-participant";
import { teamFollowupSchema } from "../shared/team-followup";
import { registerTeamFollowup } from "./team-followup";
import { registerRiskWatches } from "./risk-watch";
import { requestJson, type PmConnection } from "./pm/connection";
import { WorkScopeSchema, type WorkScope } from "../shared/work-scope";
import { atomicWrite, missingFile, readRegularText } from "./files";
import { pluginDataPath } from "./bot-home";
import type { BotsHost } from "./host";
import type { WorkAccess } from "./work-scope";
import { TeamDispatch, TEAM_TURN_OUTCOME, TEAM_CONTEXT_METADATA } from "./team-dispatch";
import { AutonomousWorkSchema, autonomousStartRpc, autonomousChangeRpc, autonomousListRpc } from "../shared/autonomy";
import { Autonomy } from "./autonomy";
import { VerificationSchema } from "../shared/delivery";
import type { DeliveryService } from "./delivery";

const SEGMENT = 64;
const MAX_DISPATCH = 96;
const MAX_ROOM_BYTES = 8 * 1024 * 1024;
const hostAuthor: TeamMessage["author"] = { kind: "host", name: null, botRef: null };
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const roomKey = (scope: WorkScope) => digest(JSON.stringify([scope.teamId, scope.workspaceId, scope.projectId]));
const JobSchema = z.object({
  id: z.string(), botRef: z.string(), sources: z.array(z.string()).min(1).max(32), collaborationId: z.string().nullable(),
  roots: z.array(z.string()).min(1).max(32),
  taskRef: z.string().optional(), review: z.literal(true).optional(),
  workId: z.string().optional(), workspace: z.string().optional(),
  defaultLead: z.boolean(), listener: z.boolean().optional(), requesterId: z.uuid().optional(), requesterVersion: z.number().int().positive().optional(),
  changes: z.array(z.string()).max(32), overflow: z.boolean(),
  unavailable: z.boolean(),
  phase: z.enum(["queued", "offered", "unknown", "running", "confirmation"]), baseSequence: z.number(), stale: z.boolean(), reassessed: z.boolean(),
});
export type RoomJob = z.infer<typeof JobSchema>;
const RoomSchema = z.object({
  format: z.literal(1), scope: WorkScopeSchema, version: z.number().int().nonnegative(), readThrough: z.number().int().nonnegative(),
  segments: z.number().int().min(0).max(1024), tail: z.array(TeamMessageSchema).max(SEGMENT),
  requests: z.record(z.string(), z.object({ hash: z.string(), id: z.string() })),
  collaborations: z.array(CollaborationSchema).max(512), jobs: z.array(JobSchema).max(4096),
  works: z.array(AutonomousWorkSchema).default([]),
  topics: z.array(teamTopicRpc.output).max(512).default([]),
  memberReads: z.record(z.uuid(), z.number().int().nonnegative()).optional(),
  followup: teamFollowupSchema.optional(),
});
export type Room = z.infer<typeof RoomSchema>;
export const roomLatest = (room: Room) => room.segments * SEGMENT + room.tail.length;
function enqueue(room: Room, botRef: string, source: TeamMessage, collaborationId: string | null,
  route: "default" | "direct" | "listener" = "direct", requester = source.author) {
  const { memberId: requesterId, memberVersion: requesterVersion } = requester;
  const root = source.threadRef ?? source.id;
  // Each verification has its own versioned receipt. An unrelated instruction must
  // not become a read-only reassessment of an already running task.
  const review = source.clientRequestId?.startsWith("verify:");
  const current = !collaborationId && !review && room.jobs.find(j =>
    j.botRef === botRef && !j.workId && !j.collaborationId && !j.review && j.phase !== "confirmation" &&
    j.requesterId === requesterId && j.requesterVersion === requesterVersion && !!j.listener === (route === "listener") && j.defaultLead === (route === "default") &&
    ((j.phase === "queued" && !source.threadRef && j.taskRef === source.task?.id && !j.changes.length &&
      j.roots.length === j.sources.length && j.roots.every((id, index) => j.sources[index] === id) &&
      !room.topics.some(topic => j.roots.includes(topic.root))) ||
      (j.roots.includes(root) && (!source.task || j.taskRef === source.task.id))));
  if (current) {
    if (current.sources.length >= 32) throw new Error("This teammate's queue is full. Try after the current work finishes.");
    current.sources.push(source.id);
    if (!current.roots.includes(root)) current.roots.push(root);
    if (current.phase !== "queued") current.stale = true;
    return;
  }
  if (room.jobs.length >= 4096) throw new Error("The saved dispatch history is full.");
  if (room.jobs.length >= MAX_DISPATCH && room.jobs.reduce((n,j) => n + Number(j.phase !== "confirmation"), 0) >= MAX_DISPATCH) {
    throw new Error("The team queue is full. Try after current work finishes.");
  }
  room.jobs.push({ id: randomUUID(), botRef, sources: [source.id], roots: [root], changes: [], overflow: false, collaborationId,
    taskRef: source.task?.id, ...(review ? { review: true } : {}),
    defaultLead: route === "default", ...(route === "listener" && { listener: true }), ...(requesterId && { requesterId, requesterVersion }),
    phase: "queued", baseSequence: 0, stale: false, reassessed: false, unavailable: false });
}
const unique = (ids?: string[]) => Array.from(new Set(ids)).sort();
function newRoom(scope: WorkScope): Room {
  return { format: 1, scope, version: 0, readThrough: 0, segments: 0, tail: [], requests: {}, collaborations: [], jobs: [], works: [], topics: [] };
}

type Access = Pick<WorkAccess, "require" | "requireLive" | "task" | "knowledge" | "inspectKnowledge"> & Partial<Pick<WorkAccess, "objective" | "document">>;
type Commit<T> = { value: T; changed?: boolean; watchChanged?: boolean };
type Listener = (version: number) => void;

async function readManifest(directory: string, key: string) {
  const text = await readRegularText(join(directory, `${key}.json`), MAX_ROOM_BYTES);
  if (text === null) return null;
  const parsed = RoomSchema.safeParse(JSON.parse(text));
  if (!parsed.success || roomKey(parsed.data.scope) !== key) throw new Error("This saved conversation format cannot be opened safely.");
  return parsed.data;
}

async function recheckRequester(room: Room, job: RoomJob, connection?: () => Promise<PmConnection>) {
  const source = job.workId ? room.works.find(work => work.id === job.workId) : job;
  if (!source) throw new Error("This assignment is no longer available.");
  if (!source.requesterId) return;
  const pm = await connection?.();
  if (!pm?.socketPath || !source.requesterVersion) throw new Error("Cannot verify the original PM member.");
  const body = JSON.stringify({ memberId: source.requesterId, memberVersion: source.requesterVersion,
    workspaceId: room.scope.workspaceId, projectId: room.scope.projectId });
  z.object({ permitted: z.literal(true) }).parse(await requestJson(pm, "/internal/bots/room-participant", { method: "POST", body }));
}

/** Scope access is checked by the caller. Reassessment may publish a revised answer, not repeat side effects. */
export async function assertTeamContext(scope: WorkScope, dispatchId: string, directory = join(pluginDataPath(), "rooms"), tool?: string, args?: unknown, connection?: PmConnection) {
  const room = await readManifest(directory, roomKey(scope));
  const job = room?.jobs.find(j => j.id === dispatchId);
  if (!job || (job.phase !== "offered" && job.phase !== "running") || job.stale || job.reassessed || job.unavailable) {
    throw new Error("This team's context has changed. Review it before taking another action.");
  }
  await recheckRequester(room!, job, connection && (async () => connection));
  if (job.workId) {
    const work = room!.works.find(w => w.id === job.workId);
    const step = work?.steps.find(s => s.runId === dispatchId);
    if (!step || work?.status === "cancelled" || tool === "ask_bot" || tool === "review_delivery") {
      throw new Error("Return a blocked result to the coordinator instead of delegating this assignment.");
    }
    if (tool === "verify_delivery") {
      const target = VerificationSchema.safeParse(args).data;
      if (!target || step.kind !== "verify" || target.id !== step.deliveryId ||
          target.candidate !== step.candidate || roomKey(target.scope) !== roomKey(scope)) {
        throw new Error("This assignment can only verify its own candidate and delivery.");
      }
    }
    return step.kind;
  }
}

export class TeamRooms {
  private readonly locks = new Map<string, Promise<void>>();
  private readonly depths = new Map<string, number>();
  private readonly segmentCache = new WeakMap<Room, { index: number; chunk: Promise<TeamMessage[]> }>();
  private readonly listeners = new Map<string, Set<Listener>>();
  onWork?: (scope: WorkScope) => void;
  onWatch?: (room: Room) => void;
  readonly autonomy: Autonomy;
  constructor(readonly access: Access, readonly directory = join(pluginDataPath(), "rooms"), delivery?: DeliveryService,
    private readonly identify?: (scope: WorkScope, ticket: string) => Promise<RoomMember>,
    private readonly connection?: () => Promise<PmConnection>) {
    this.autonomy = new Autonomy(this, delivery);
  }

  /** The host remains an explicit trusted operator, never a substitute for a rejected member ticket. */
  async actor(scope: WorkScope, participant: string | undefined, action: "read" | "discuss" | "assign"): Promise<TeamMessage["author"]> {
    if (participant === undefined) return hostAuthor;
    if (!this.identify) throw new Error("PM room identity is unavailable.");
    const member = await this.identify(scope, participant);
    if (action !== "read" && !member[action]) throw new Error("Your PM membership does not allow this action.");
    return { kind: "host", name: member.name, memberId: member.id, memberVersion: member.version, botRef: null };
  }
  checkRequester(room: Room, job: RoomJob) {
    return recheckRequester(room, job, this.connection);
  }

  async *savedRooms(purpose: "dispatch" | "watch" = "dispatch") {
    const names = await readdir(this.directory).catch((error: unknown) => { if (missingFile(error)) return []; throw error; });
    for (const name of names) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
      const room = await readManifest(this.directory, name.slice(0, -5)).catch((error: unknown) => {
        if (purpose === "dispatch") throw error;
        console.warn("dovspace-bots: a saved room could not be checked for risk watches");
        return null;
      });
      if (room && (purpose === "watch" ? room.followup?.watch : room.jobs.some(j => j.phase !== "confirmation"))) yield room;
    }
  }
  async transaction<T>(scope: WorkScope, act: (room: Room) => Promise<Commit<T>>): Promise<T> {
    const key = roomKey(scope);
    const depth = this.depths.get(key) ?? 0;
    if (depth >= 64) throw new Error("This conversation is busy. Try again shortly.");
    this.depths.set(key, depth + 1);
    const previous = this.locks.get(key) ?? Promise.resolve();
    const result = previous.then(async () => {
      const room = await readManifest(this.directory, key) ?? newRoom(scope);
      const action = await act(room);
      if (action.changed) {
        room.version++;
        const text = JSON.stringify(room);
        if (Buffer.byteLength(text) > MAX_ROOM_BYTES) throw new Error("This conversation has reached its storage limit.");
        await atomicWrite(join(this.directory, `${key}.json`), text);
        for (const listener of this.listeners.get(key) ?? []) { try { listener(room.version); } catch { /* A disconnected reader does not roll back a commit. */ } }
        if (action.watchChanged) this.onWatch?.(room);
        else if (room.jobs.some(j => j.phase !== "confirmation")) this.onWork?.(scope);
      }
      return action.value;
    });
    const barrier = result.then(() => {}, () => {});
    this.locks.set(key, barrier);
    try { return await result; } finally {
      if (this.locks.get(key) === barrier) { this.locks.delete(key); this.depths.delete(key); }
      else this.depths.set(key, this.depths.get(key)! - 1);
    }
  }
  private async segment(room: Room, index: number): Promise<TeamMessage[]> {
    if (index === room.segments) return room.tail;
    const cached = this.segmentCache.get(room);
    if (cached?.index === index) return cached.chunk;
    const chunk = readRegularText(join(this.directory, roomKey(room.scope), `${index}.json`), MAX_ROOM_BYTES).then(text => {
      if (!text) throw new Error("Saved conversation history is unavailable.");
      return z.array(TeamMessageSchema).length(SEGMENT).parse(JSON.parse(text));
    });
    this.segmentCache.set(room, { index, chunk });
    return chunk;
  }
  async message(room: Room, id: string): Promise<TeamMessage> {
    const seq = Number(id.slice(id.lastIndexOf(".") + 1));
    if (Number.isSafeInteger(seq) && seq > 0 && seq <= roomLatest(room)) {
      const result = (await this.segment(room, Math.floor((seq - 1) / SEGMENT)))[(seq - 1) % SEGMENT];
      if (result?.id === id) return result;
    }
    throw new Error("The message is not in this conversation.");
  }
  async append(room: Room, fields: Omit<TeamMessage, "id" | "sequence" | "at">): Promise<TeamMessage> {
    const sequence = roomLatest(room) + 1;
    if (room.tail.length === SEGMENT) {
      if (room.segments >= 1024) throw new Error("This conversation has reached its storage limit.");
      // Seal the previously committed tail. Until manifest replacement this segment is unreachable.
      await atomicWrite(join(this.directory, roomKey(room.scope), `${room.segments}.json`), JSON.stringify(room.tail));
      room.segments++; room.tail = [];
    }
    const message = { ...fields, sequence, at: new Date().toISOString(), id: `${roomKey(room.scope)}.${sequence}` };
    room.tail.push(message);
    // Peer replies are evidence for the owner, not revisions to the assignment.
    // Invalidating another contributor here would also revoke its in-flight tools.
    if (message.author.kind === "bot" || message.discussionOnly) return message;
    for (const j of room.jobs) {
      if (j.workId || j.phase === "confirmation") continue;
      if (message.threadRef && j.roots.includes(message.threadRef)) {
        if (j.phase !== "queued") j.stale = true;
        if (j.changes.length === 32) j.overflow = true; else j.changes.push(message.id);
      }
    }
    return message;
  }
  replay(room: Room, kind: string, requestId: string, payload: unknown, memberId?: string) {
    const key = digest(JSON.stringify([memberId ?? "host", requestId]));
    const hash = digest(JSON.stringify([kind, payload]));
    const entry = room.requests[key];
    if (entry && entry.hash !== hash) throw new Error("This request was already saved with different content.");
    return { key, hash, id: entry?.id };
  }
  /** Still-unoffered defaults follow a changed lead; explicit addresses never do. */
  async redirectLead(room: Room, job: RoomJob, leadId: string) {
    room.jobs.splice(room.jobs.indexOf(job), 1);
    for (const id of job.sources) {
      const source = await this.message(room, id);
      const explicit = source.mentionRefs.length > 0;
      if (!explicit && room.jobs.some(other => other.botRef === leadId && other.sources.includes(id))) continue;
      enqueue(room, explicit ? job.botRef : leadId, source, null, explicit ? "direct" : "default");
    }
  }
  async send(input: z.infer<typeof teamSendRpc.input>) {
    const mentions = unique(input.mentionRefs);
    return this.transaction(input.scope, async room => {
      const { lead, members, team } = await this.access.require(input.scope);
      const author = await this.actor(input.scope, input.participant, input.discussionOnly ? "discuss" : "assign");
      const expected = input.expectedRecipients && unique(input.expectedRecipients);
      const payload = [input.text, input.replyTo, mentions, input.taskRef];
      // Keep the original fingerprint for requests already on disk before addressing was explicit.
      if (input.discussionOnly || expected) payload.push(input.discussionOnly ? "discussion" : "request", expected);
      const replay = this.replay(room, "send", input.clientRequestId, payload, author.memberId);
      if (replay.id) return { value: { message: await this.message(room, replay.id) } };
      const parent = input.replyTo ? await this.message(room, input.replyTo) : null;
      const address = roomRecipients({ lead: lead.id, mentions, active: activeParticipantIds(team, members),
        discussionOnly: input.discussionOnly, reply: parent && replyAddress(parent), works: room.works, collaborations: room.collaborations });
      const targets = [...address.ids];
      if (expected && JSON.stringify(expected) !== JSON.stringify(unique(targets))) throw new Error("The recipients changed. Review this message before sending.");
      if (targets.some(id => !members.some(b => b.id === id))) throw new Error("A selected teammate cannot access this project.");
      const taskRef = input.taskRef ?? parent?.task?.id;
      if (input.taskRef && parent?.task && input.taskRef !== parent.task.id) throw new Error("The reply must use the original task.");
      const task = taskRef ? await this.access.task(input.scope, taskRef) : null;
      const message = await this.append(room, { author, clientRequestId: input.clientRequestId, text: input.text,
        replyTo: parent?.id ?? null, threadRef: parent?.threadRef ?? parent?.id ?? null, task, mentionRefs: input.discussionOnly ? [] : mentions,
        ...(input.discussionOnly && { discussionOnly: true as const }) });
      for (const id of targets) {
        const route = address.kind === "default" ? (id === lead.id ? "default" : "listener") : "direct";
        enqueue(room, id, message, null, route);
      }
      room.requests[replay.key] = { hash: replay.hash, id: message.id };
      return { value: { message }, changed: true };
    });
  }
  async topic(input: z.infer<typeof teamTopicRpc.input>) {
    return this.transaction(input.scope, async room => {
      await this.access.require(input.scope);
      const author = await this.actor(input.scope, input.participant, "discuss");
      const source = await this.message(room, input.sourceRef);
      const root = source.threadRef ?? source.id;
      const receipt = this.replay(room, "topic", input.clientRequestId, [input.sourceRef, input.title], author.memberId);
      const prior = room.topics.find(t => t.root === root);
      if (prior) return { value: prior };
      if (room.topics.length >= 512) throw new Error("The topic list is full.");
      const topic = { root, title: input.title };
      room.topics.push(topic);
      room.requests[receipt.key] = { hash: receipt.hash, id: root };
      return { value: topic, changed: true };
    });
  }
  async claim(input: z.infer<typeof teamClaimRpc.input>) {
    const selected = unique(input.memberRefs).filter(id => id !== input.ownerRef);
    return this.transaction(input.scope, async room => {
      const { members } = await this.access.require(input.scope);
      const author = await this.actor(input.scope, input.participant, "assign");
      const replay = this.replay(room, "claim", input.clientRequestId, [input.topic, input.question, input.sourceRef, input.taskRef, input.ownerRef, selected], author.memberId);
      if (replay.id) return { value: { collaboration: room.collaborations.find(c => c.id === replay.id)! } };
      const participants = [...selected, input.ownerRef];
      if (participants.some(id => !members.some(b => b.id === id))) throw new Error("A selected teammate cannot access this project.");
      const source = await this.message(room, input.sourceRef);
      if (source.task && source.task.id !== input.taskRef) throw new Error("The collaboration must use the original task.");
      const task = await this.access.task(input.scope, input.taskRef);
      if (this.taskBusy(room, task.id)) {
        throw new Error("This task already has a teammate handling it.");
      }
      if (room.works.some(w => w.sourceRef === source.id)) throw new Error("This message already has autonomous work.");
      if (room.collaborations.length >= 512) throw new Error("This conversation's collaboration history is full.");
      const at = new Date().toISOString();
      const collaboration: Collaboration = { id: randomUUID(), sourceRef: input.sourceRef, ...(source.threadRef && { threadRef: source.threadRef }),
        task, topic: input.topic, question: input.question,
        ownerRef: input.ownerRef, memberRefs: selected, status: "assigned", author, at, updatedAt: at, conclusion: null,
        events: [{ kind: "assigned", at, botRef: null, messageRef: source.id }] };
      room.collaborations.push(collaboration);
      // A claim supersedes an unsent notification for that same person and
      // message. Never remove a possibly delivered offer or a batch of other work.
      room.jobs = room.jobs.filter(j => !(j.phase === "queued" && !j.workId && !j.reassessed && !j.collaborationId && !j.review &&
        j.sources.length === 1 && j.sources[0] === source.id && participants.includes(j.botRef)));
      for (const id of participants) enqueue(room, id, source, collaboration.id, "direct", author);
      room.requests[replay.key] = { hash: replay.hash, id: collaboration.id };
      return { value: { collaboration }, changed: true };
    });
  }
  taskBusy(room: Room, ref: string) {
    return room.jobs.some(j => j.workId && j.taskRef === ref) ||
      room.works.some(w => w.task?.id === ref && w.status !== "completed" && w.status !== "cancelled") ||
      room.collaborations.some(c => c.task.id === ref && room.jobs.some(j => j.collaborationId === c.id && j.phase !== "confirmation"));
  }
  async snapshot(scope: WorkScope) {
    await this.access.require(scope);
    return await readManifest(this.directory, roomKey(scope)) ?? newRoom(scope);
  }
  async list(input: z.infer<typeof teamListRpc.input>): Promise<TeamPage> {
    const { memberId } = await this.actor(input.scope, input.participant, "read");
    const room = await this.snapshot(input.scope);
    const latest = roomLatest(room), forward = input.after !== undefined, limit = input.limit ?? 50;
    if ((forward && input.before !== undefined) || (input.after ?? 0) > latest) throw new Error("Refresh this conversation to resume reading.");
    if (input.messageRef && (input.threadRef || forward || input.before !== undefined)) throw new Error("Select a single message or a history page.");
    const thread = input.threadRef ? await this.message(room, input.threadRef) : null;
    const root = thread?.threadRef ?? thread?.id;
    const messages: TeamMessage[] = input.messageRef ? [await this.message(room, input.messageRef)] : [];
    let index = -1, chunk: TeamMessage[] = [];
    for (let n = input.messageRef ? 0 : forward ? input.after! + 1 : Math.min(latest, (input.before ?? (latest + 1)) - 1); n > 0 && n <= latest; n += forward ? 1 : -1) {
      const next = Math.floor((n - 1) / SEGMENT);
      if (next !== index) { chunk = await this.segment(room, next); index = next; }
      const m = chunk[(n - 1) % SEGMENT]!;
      if (!root || m.id === root || m.threadRef === root || m.sourceRefs?.includes(root)) messages.push(m);
      if (messages.length > limit) break;
    }
    const hasMore = messages.length > limit;
    if (hasMore) messages.pop();
    if (!forward) messages.reverse();
    const unavailable = new Set(room.jobs.filter(j => j.unavailable && j.collaborationId).map(j => j.collaborationId));
    return { messages, hasMore, collaborations: unavailable.size ? room.collaborations.map(c => unavailable.has(c.id) ? { ...c, status: "confirmation" as const } : c) : room.collaborations,
      topics: room.topics,
      notices: room.jobs.flatMap(job => {
        if (job.workId) return [];
        const state: TeamPage["notices"][number]["state"] = job.phase === "unknown" ? "unknown" : job.unavailable ? "confirmation" :
          job.phase === "queued" ? "assigned" : job.phase === "running" ? "working" : job.phase;
        return job.sources.map(sourceRef => ({ sourceRef, botRef: job.botRef, state }));
      }),
      version: room.version, latestSequence: latest, readThrough: memberId ? room.memberReads?.[memberId] ?? 0 : room.readThrough,
      throughSequence: root || input.messageRef ? 0 : messages.at(-1)?.sequence ?? input.after ?? 0 };
  }
  async markRead(scope: WorkScope, through: number, participant?: string) {
    return this.transaction(scope, async room => {
      await this.access.require(scope);
      const { memberId } = await this.actor(scope, participant, "read");
      if (through > roomLatest(room)) throw new Error("Refresh the conversation before marking it read.");
      const prior = memberId ? room.memberReads?.[memberId] ?? 0 : room.readThrough;
      if (through <= prior) return { value: { readThrough: prior } };
      if (memberId) (room.memberReads ??= {})[memberId] = through;
      else room.readThrough = through;
      return { value: { readThrough: through }, changed: true };
    });
  }
  async subscribe(scope: WorkScope, signal: AbortSignal, push: (version: number) => Promise<void>, participant?: string) {
    await this.access.require(scope);
    await this.actor(scope, participant, "read");
    if (signal.aborted) return;
    const key = roomKey(scope), listeners = this.listeners.get(key) ?? new Set<Listener>();
    this.listeners.set(key, listeners);
    await new Promise<void>((resolve, reject) => {
      let pending = -1, sent = -1, busy = false, closed = false;
      const close = () => {
        closed = true; listeners.delete(notify); if (!listeners.size) this.listeners.delete(key);
        signal.removeEventListener("abort", close); resolve();
      };
      const notify = (version: number) => {
        pending = Math.max(version, pending);
        if (busy || closed) return;
        busy = true;
        void (async () => {
          try {
            while (!closed && sent < pending) {
              await this.access.require(scope);
              await this.actor(scope, participant, "read");
              if (closed) break;
              sent = pending; await push(sent);
            }
          } catch { reject(new Error("Reconnect to this conversation to check access.")); close(); }
          finally { busy = false; }
        })();
      };
      listeners.add(notify); signal.addEventListener("abort", close, { once: true });
      void readManifest(this.directory, key).then(room => notify(room?.version ?? 0), () => { reject(new Error("Saved history is unavailable.")); close(); });
    });
  }
}

export function registerTeamChat(server: PluginServerContext, host: BotsHost, access: WorkAccess, delivery: DeliveryService,
  connectionFor: () => Promise<PmConnection>) {
  const rooms = new TeamRooms(access, undefined, delivery, async (scope, ticket) => {
    const connection = await connectionFor();
    if (!connection.socketPath) throw new Error("Member attribution requires a local PM connection.");
    const hostId = (await host.requirePaseo().hosts.list()).self.serverId;
    return roomMember.parse(await requestJson(connection, "/internal/bots/room-participant", {
      method: "POST", body: JSON.stringify({ ...scope, hostId, ticket }),
    }));
  }, connectionFor);
  const watches = registerRiskWatches(server, rooms, host, delivery);
  registerTeamFollowup(server, rooms, host, watches);
  const dispatcher = new TeamDispatch(rooms, host);
  const shutdown = new AbortController();
  const detach = host.onAttach(() => dispatcher.start());
  const endTurn = server.addHook("agent.turn.after", async ({ agent, outcome }, context) => {
    if (!(TEAM_CONTEXT_METADATA in agent.metadata)) return;
    host.attach(context.paseo);
    // The daemon's receipt also survives a reload between completion and publication.
    await context.paseo.agents.ref(agent.id).setMetadata({ [TEAM_TURN_OUTCOME]: outcome.kind });
  });
  server.handle(autonomousListRpc, (i,c) => { host.attach(c.paseo); return rooms.autonomy.list(i.scope, i.participant); });
  server.handle(autonomousStartRpc, (i,c) => { host.attach(c.paseo); return rooms.autonomy.start(i); });
  server.handle(autonomousChangeRpc, (i,c) => { host.attach(c.paseo); return rooms.autonomy.change(i); });
  server.handle(teamListRpc, (i, c) => { host.attach(c.paseo); return rooms.list(i); });
  server.handle(teamSendRpc, (i, c) => { host.attach(c.paseo); return rooms.send(i); });
  server.handle(teamClaimRpc, (i, c) => { host.attach(c.paseo); return rooms.claim(i); });
  server.handle(teamReadRpc, (i, c) => { host.attach(c.paseo); return rooms.markRead(i.scope, i.throughSequence, i.participant); });
  server.handle(teamTopicRpc, (i, c) => { host.attach(c.paseo); return rooms.topic(i); });
  server.handle(teamRoomSubscription, async (i, c) => {
    host.attach(c.paseo);
    if (shutdown.signal.aborted || c.signal.aborted) return;
    const controller = new AbortController();
    const abort = () => controller.abort();
    c.signal.addEventListener("abort", abort);
    shutdown.signal.addEventListener("abort", abort);
    try {
      await rooms.subscribe(i.scope, controller.signal, version => c.push({ scope: i.scope, version }), i.participant);
    } finally {
      c.signal.removeEventListener("abort", abort);
      shutdown.signal.removeEventListener("abort", abort);
    }
  });
  return {
    maintain: () => watches.maintain(),
    async stop() {
      detach(); endTurn(); shutdown.abort();
      watches.stop();
      await dispatcher.stop();
    },
  };
}
