import type { TeamMessage, TeamPage } from "../shared/team-chat";

type Window = { after?: number; before?: number };
type FetchPage = (window: Window) => Promise<TeamPage>;

/** Messages are immutable; sequence ordering is local to exactly one room. */
function merge(saved: TeamMessage[], incoming: TeamMessage[]): TeamMessage[] {
  if (!incoming.length) return saved;
  if (!saved.length || saved[saved.length - 1]!.sequence < incoming[0]!.sequence) return saved.concat(incoming);
  if (incoming[incoming.length - 1]!.sequence < saved[0]!.sequence) return incoming.concat(saved);
  let i = 0, j = 0;
  const rows: TeamMessage[] = [];
  while (i < saved.length && j < incoming.length) {
    const old = saved[i]!, next = incoming[j]!;
    if (old.sequence < next.sequence) { rows.push(old); i++; }
    else { rows.push(next); j++; if (old.sequence === next.sequence) i++; }
  }
  return rows.concat(saved.slice(i), incoming.slice(j));
}

type Snapshot = Pick<TeamPage, "messages" | "collaborations" | "notices" | "topics" | "version" | "readThrough"> & {
  through: number | null; older: boolean; fetchingOlder: boolean; failed: boolean; olderFailed: boolean;
};

/** A thread has its own read window; it can never advance the room's receipt. */
export class TeamHistory {
  private value: Snapshot = { messages: [], collaborations: [], notices: [], version: -1, readThrough: 0,
    through: null, older: false, fetchingOlder: false, failed: false, olderFailed: false };
  private first = 0;
  private requested = false;
  private running = false;
  private listeners = new Set<() => void>();
  constructor(private fetchPage: FetchPage, private thread = false) {}
  snapshot = () => this.value;
  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  private publish(changes: Partial<Snapshot>) {
    this.value = { ...this.value, ...changes };
    this.listeners.forEach(fn => fn());
  }
  private apply(page: TeamPage, changes: Partial<Snapshot>) {
    this.publish({ ...(page.version >= this.value.version ? { version: page.version, collaborations: page.collaborations,
      topics: page.topics, notices: page.notices, readThrough: page.readThrough } : {}), messages: merge(this.value.messages, page.messages), ...changes });
  }
  /** An acknowledged send can arrive before missing history. It is not a resume cursor. */
  acknowledge(message: TeamMessage) { this.publish({ messages: merge(this.value.messages, [message]) }); }
  async refresh() {
    this.requested = true;
    if (this.running) return;
    this.running = true;
    try {
      while (this.requested) {
        this.requested = false;
        const cursor = this.value.through;
        const page = await this.fetchPage(cursor === null ? {} : { after: cursor });
        const through = this.thread ? (cursor === null || !page.hasMore ? page.latestSequence : page.messages.at(-1)!.sequence) : page.throughSequence;
        if (cursor === null) {
          this.first = page.messages[0]?.sequence ?? 0;
          this.apply(page, { through, older: page.hasMore, failed: false });
        } else {
          if (!this.first && page.messages.length) this.first = page.messages[0]!.sequence;
          this.apply(page, { through, failed: false });
          if (page.hasMore) this.requested = true;
        }
      }
    } catch { this.publish({ failed: true }); }
    finally { this.running = false; }
  }
  async previous() {
    if (!this.value.older || this.value.fetchingOlder) return;
    this.publish({ fetchingOlder: true, olderFailed: false });
    try {
      const page = await this.fetchPage({ before: this.first });
      this.first = page.messages[0]?.sequence ?? this.first;
      this.apply(page, { older: page.hasMore, fetchingOlder: false });
    } catch { this.publish({ fetchingOlder: false, olderFailed: true }); }
  }
}
