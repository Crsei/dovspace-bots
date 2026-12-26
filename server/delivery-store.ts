import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { workKey, type WorkScope } from "../shared/work-scope";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, ensureRealDirectory, missingFile, readRegularText } from "./files";
import { AggregateSchema, GateError, gate, type Aggregate } from "./delivery-state";
import { sameDeliveryScope } from "./delivery-source";

export const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const scopeKey = (scope: WorkScope) => hash(workKey(scope));
const safe = /^[a-f0-9]{64}$/;
const MAX_BYTES = 8 * 1024 * 1024;

/** One file per delivery, including immutable events, receipts and due state. No cross-file commit. */
export class DeliveryStore {
  private queues = new Map<string, Promise<unknown>>();
  private stopped = false;
  constructor(private readonly root = join(pluginDataPath(), "deliveries")) {}
  private file(scope: WorkScope, id: string) {
    gate(safe.test(id), "Delivery unavailable.");
    return join(this.root, scopeKey(scope), `${id}.json`);
  }
  async read(scope: WorkScope, id: string): Promise<Aggregate | null> {
    const value = await this.readFile(this.file(scope,id));
    gate(!value || value.id === id && sameDeliveryScope(scope, value.scope), "Delivery unavailable.");
    return value;
  }
  private async readFile(file: string) {
    const text = await readRegularText(file, MAX_BYTES);
    if (text === null) return null;
    try { return AggregateSchema.parse(JSON.parse(text)); }
    catch { throw new GateError("This delivery format cannot be read by this version. Its record has not been changed."); }
  }
  run<T>(scope: WorkScope, id: string, fn: () => Promise<T>): Promise<T> {
    gate(!this.stopped, "Delivery service unavailable.");
    const key = this.file(scope,id);
    const result = (this.queues.get(key) ?? Promise.resolve()).then(fn,fn);
    this.queues.set(key,result);
    void result.finally(() => { if (this.queues.get(key) === result) this.queues.delete(key); }).catch(() => {});
    return result;
  }
  async save(a: Aggregate) {
    const file = this.file(a.scope,a.id);
    const value = JSON.stringify(a);
    gate(Buffer.byteLength(value) <= MAX_BYTES, "This delivery has reached its storage limit. Its history is preserved.");
    await ensureRealDirectory(this.root, join(this.root,scopeKey(a.scope)));
    await atomicWrite(file,value);
  }
  private async entries(folder: string) {
    try { return await readdir(folder,{withFileTypes:true}); }
    catch (err) { if (missingFile(err)) return []; throw err; }
  }
  async ids(scope: WorkScope) { return this.idsForFolder(scopeKey(scope)); }
  private async idsForFolder(folder: string) {
    return (await this.entries(join(this.root,folder))).filter(row => row.isFile() && /^[a-f0-9]{64}\.json$/.test(row.name)).map(row => row.name.slice(0,-5));
  }
  async *recover() {
    for (const folder of await this.entries(this.root)) {
      if (!folder.isDirectory() || !safe.test(folder.name)) continue;
      for (const id of await this.idsForFolder(folder.name)) {
        // Unknown formats do not disable due checks for unrelated aggregates. Never rewrite them.
        try {
          const a = await this.readFile(join(this.root,folder.name,`${id}.json`));
          if (a && a.id === id && scopeKey(a.scope) === folder.name) yield a;
        } catch { console.warn("dovspace-bots: could not recover a delivery reminder"); }
      }
    }
  }
  async stop() { this.stopped = true; await Promise.allSettled(this.queues.values()); }
}
