import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod } from "node:fs/promises";
import { join } from "node:path";
import type { RpcInput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  PEOPLE_CONTACT_LIMIT, PEOPLE_PAGE_SIZE, PeopleMessageSchema, PersonProfileSchema,
  peopleListRpc, peopleMessagesRpc, peopleSendRpc, personEnrollRpc, personInviteRpc, personPairRpc,
  type PeopleMessage, type PersonContact, type PersonProfile,
} from "../shared/people-chat";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, ensureRealDirectory, readRegularText } from "./files";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const instant = z.string().datetime();
const id = PersonProfileSchema.shape.id;
const PROFILE_LIMIT = 4096;
const MAX_BYTES = 8 * 1024 * 1024;
const INVITE_TTL = 15 * 60 * 1000;
const SEGMENT_SIZE = 64;
const Entry = PersonProfileSchema.extend({
  key: hash, contacts: z.array(id).max(PEOPLE_CONTACT_LIMIT), invite: z.object({ key: hash, expiresAt: instant }).nullable(),
});
type Entry = z.infer<typeof Entry>;
const Directory = z.object({ version: z.literal(1), people: z.array(Entry).max(PROFILE_LIMIT) }).strict();
type Directory = z.infer<typeof Directory>;
const Segment = z.array(PeopleMessageSchema).length(SEGMENT_SIZE);
const Thread = z.object({
  version: z.literal(1), pair: z.tuple([id, id]), sealed: z.number().int().nonnegative(),
  tail: z.array(PeopleMessageSchema).min(1).max(SEGMENT_SIZE), receipts: z.record(hash, z.number().int().positive()),
}).strict();
type Thread = z.infer<typeof Thread>;
type Summary = Pick<PersonContact, "preview" | "updatedAt" | "latestSequence">;
const profile = ({ id, name }: Entry): PersonProfile => ({ id, name });
const noAccess = () => new Error("Messaging access unavailable.");
const pairOf = (a: string, b: string): [string, string] => a < b ? [a, b] : [b, a];

async function load<S extends z.ZodType>(path: string, schema: S): Promise<z.output<S> | null> {
  try {
    const raw = await readRegularText(path, MAX_BYTES);
    return raw === null ? null : schema.parse(JSON.parse(raw));
  } catch {
    throw new Error("Saved messaging data could not be read. It has not been replaced.");
  }
}

async function save(path: string, value: unknown) {
  const raw = JSON.stringify(value);
  if (Buffer.byteLength(raw) > MAX_BYTES) throw new Error("Messaging storage is full. Existing history is preserved.");
  try { await atomicWrite(path, raw); }
  catch { throw new Error("Messaging data could not be saved."); }
}

/** One writer in the plugin host. Each mutation has one atomic commit point. */
export class PeopleChat {
  private readonly folder: string;
  private directory?: Directory;
  private readonly summaries = new Map<string, Summary>();
  private writer: Promise<void> = Promise.resolve();
  private depth = 0;
  private stopped = false;

  constructor(private readonly root = pluginDataPath(), private readonly now: () => number = Date.now) {
    this.folder = join(root, "people-chat");
  }

  private run<T>(action: (directory: Directory) => Promise<T>): Promise<T> {
    if (this.stopped || this.depth >= 64) return Promise.reject(new Error("Messaging is busy. Try again shortly."));
    this.depth++;
    const result = this.writer.then(async () => {
      if (!this.directory) {
        await ensureRealDirectory(this.root, this.folder);
        await chmod(this.folder, 0o700);
        this.directory = await load(join(this.folder, "people.json"), Directory) ?? { version: 1, people: [] };
      }
      return action(this.directory);
    });
    this.writer = result.then(() => { this.depth--; }, () => { this.depth--; });
    return result;
  }

  private async savePeople(people: Entry[]) {
    const directory: Directory = { version: 1, people };
    await save(join(this.folder, "people.json"), directory);
    this.directory = directory;
  }

  private actor(directory: Directory, token: string) {
    const key = digest(token);
    const actor = directory.people.find(person => person.key === key);
    if (!actor) throw noAccess();
    return actor;
  }

  private peer(directory: Directory, actor: Entry, peerId: string) {
    const peer = actor.contacts.includes(peerId) && directory.people.find(person => person.id === peerId);
    if (!peer || !peer.contacts.includes(actor.id)) throw noAccess();
    return peer;
  }

  enroll({ name }: RpcInput<typeof personEnrollRpc>) {
    return this.run(async directory => {
      if (directory.people.length >= PROFILE_LIMIT) throw new Error("The messaging profile limit has been reached.");
      const token = randomBytes(32).toString("base64url");
      const person: Entry = { id: randomUUID(), name, key: digest(token), contacts: [], invite: null };
      await this.savePeople([...directory.people, person]);
      return { token, profile: profile(person) };
    });
  }

  invite({ token }: RpcInput<typeof personInviteRpc>) {
    return this.run(async directory => {
      const actor = this.actor(directory, token);
      const code = randomBytes(16).toString("base64url");
      const expiresAt = new Date(this.now() + INVITE_TTL).toISOString();
      await this.savePeople(directory.people.map(p => p === actor ? { ...p, invite: { key: digest(code), expiresAt } } : p));
      return { code, expiresAt };
    });
  }

  pair({ token, code }: RpcInput<typeof personPairRpc>) {
    return this.run(async directory => {
      const actor = this.actor(directory, token);
      const key = digest(code);
      const owner = directory.people.find(p => p.invite?.key === key);
      if (!owner?.invite || owner === actor || Date.parse(owner.invite.expiresAt) <= this.now()) throw new Error("Invitation unavailable.");
      const connect = (a: Entry, b: Entry) => {
        if (a.contacts.includes(b.id)) return a;
        if (a.contacts.length >= PEOPLE_CONTACT_LIMIT) throw new Error("The contact limit has been reached.");
        return { ...a, contacts: [...a.contacts, b.id] };
      };
      await this.savePeople(directory.people.map(p => p === actor ? connect(p, owner) : p === owner ? { ...connect(p, actor), invite: null } : p));
      return { contact: profile(owner) };
    });
  }

  private async thread(pair: [string, string]): Promise<Thread> {
    const saved = await load(join(this.folder, `${pair.join("_")}.json`), Thread);
    if (!saved) return { version: 1, pair, sealed: 0, tail: [], receipts: {} };
    if (saved.pair[0] !== pair[0] || saved.pair[1] !== pair[1]) throw noAccess();
    return saved;
  }

  private summarize(key: string, thread: Thread): Summary {
    const last = thread.tail.at(-1);
    const summary = { preview: last?.text.slice(0, 160) ?? null, updatedAt: last?.at ?? null, latestSequence: last?.sequence ?? 0 };
    this.summaries.set(key, summary);
    return summary;
  }

  list({ token }: RpcInput<typeof peopleListRpc>) {
    return this.run(async directory => {
      const actor = this.actor(directory, token);
      const contacts: PersonContact[] = [];
      for (const id of actor.contacts) {
        const peer = this.peer(directory, actor, id);
        const pair = pairOf(actor.id, id), key = pair.join("_");
        const summary = this.summaries.get(key) ?? this.summarize(key, await this.thread(pair));
        contacts.push({ ...profile(peer), ...summary });
      }
      contacts.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") || a.name.localeCompare(b.name));
      return { profile: profile(actor), contacts };
    });
  }

  private async chunk(thread: Thread, index: number) {
    if (index === thread.sealed) return thread.tail;
    const chunk = await load(join(this.folder, `${thread.pair.join("_")}.${index}.json`), Segment);
    if (!chunk) throw new Error("Saved conversation history is unavailable.");
    return chunk;
  }

  messages({ token, peerId, before, after }: RpcInput<typeof peopleMessagesRpc>) {
    return this.run(async directory => {
      const actor = this.actor(directory, token);
      const peer = this.peer(directory, actor, peerId);
      const thread = await this.thread(pairOf(actor.id, peer.id));
      const total = thread.sealed * SEGMENT_SIZE + thread.tail.length;
      const end = Math.min(total, after !== undefined ? after + PEOPLE_PAGE_SIZE : before !== undefined ? before - 1 : total);
      const start = after !== undefined ? Math.min(total, after) : Math.max(0, end - PEOPLE_PAGE_SIZE);
      const messages: PeopleMessage[] = [];
      for (let i = start; i < end;) {
        const chunk = await this.chunk(thread, Math.floor(i / SEGMENT_SIZE));
        const stop = Math.min(end, i - i % SEGMENT_SIZE + chunk.length);
        for (; i < stop; i++) messages.push(chunk[i % SEGMENT_SIZE]!);
      }
      return { messages, hasOlder: start > 0, hasNewer: end < total };
    });
  }

  send({ token, peerId, clientRequestId, text }: RpcInput<typeof peopleSendRpc>) {
    return this.run(async directory => {
      const actor = this.actor(directory, token);
      const peer = this.peer(directory, actor, peerId);
      const thread = await this.thread(pairOf(actor.id, peer.id));
      const key = thread.pair.join("_"), request = digest(`${actor.id}:${clientRequestId}`);
      const prior = thread.receipts[request];
      if (prior !== undefined) {
        const chunk = await this.chunk(thread, Math.floor((prior - 1) / SEGMENT_SIZE));
        const message = chunk[(prior - 1) % SEGMENT_SIZE];
        if (message?.senderId !== actor.id || message.sequence !== prior) throw new Error("Saved conversation history is unavailable.");
        if (message.text !== text) throw new Error("This request was already used for different text.");
        return { message };
      }
      if (thread.tail.length === SEGMENT_SIZE) {
        // The old manifest still owns this tail until the replacement succeeds.
        await save(join(this.folder, `${key}.${thread.sealed}.json`), thread.tail);
        thread.sealed++;
        thread.tail = [];
      }
      const sequence = thread.sealed * SEGMENT_SIZE + thread.tail.length + 1;
      const message = { sequence, senderId: actor.id, at: new Date(this.now()).toISOString(), text };
      thread.tail.push(message);
      thread.receipts[request] = sequence;
      await save(join(this.folder, `${key}.json`), thread);
      this.summarize(key, thread);
      return { message };
    });
  }

  stop() { this.stopped = true; return this.writer; }
}

export function registerPeopleChat(server: PluginServerContext) {
  const store = new PeopleChat();
  server.handle(personEnrollRpc, input => store.enroll(input));
  server.handle(personInviteRpc, input => store.invite(input));
  server.handle(personPairRpc, input => store.pair(input));
  server.handle(peopleListRpc, input => store.list(input));
  server.handle(peopleMessagesRpc, input => store.messages(input));
  server.handle(peopleSendRpc, input => store.send(input));
  return () => store.stop();
}
