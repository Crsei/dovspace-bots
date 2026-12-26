import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { deliveryChangeRpc, deliveryChanges, deliveryCreateRpc, deliveryGetRpc, deliveryHistoryRpc, deliveryListRpc,
  DeliveryDetailSchema, documentCandidate, documentId, ReadbackSchema, VerificationSchema,
  type DeliveryDetail, type DeliveryEvent, type DeliveryPlan, type DeliverySummary } from "../shared/delivery";
import { workKey, type WorkScope } from "../shared/work-scope";
import type { WorkAccess } from "./work-scope";
import { acceptFinding, appendEvent, gate, GateError, markDue, ready, recordRelease, recordStaging, resetChecks, reviewRelease, setPlan,
  startAcceptance, startImplementation, type Auth, type Aggregate } from "./delivery-state";
import { GithubStagingAuthority, type ReleaseAuthority } from "./delivery-source";
import { DeliveryStore, hash } from "./delivery-store";

type Address = z.infer<typeof deliveryGetRpc.input>;
type Verify = z.infer<typeof VerificationSchema>;
type Review = z.infer<typeof ReadbackSchema>;
type Who = () => Promise<Auth>;
type Names = Map<string,string|null>;
type Task = { id: string; title: string };
type Lookup = (ref: string) => Promise<Task>;
type Notice = Address & {version: number};
export type DocumentInspection = Notice & {candidate: string; nextBodyOffset: number | null};
const HOST: Auth = { actor: "host", ref: null };
const receipt = (who: Auth, key: string) => hash(JSON.stringify([who.actor, who.ref, key]));

export class DeliveryService {
  private readonly observers = new Map<string,Set<(notice: Notice) => void>>();
  private readonly disposeObservers = new Set<() => void>();
  private recovered = false;
  private stopped = false;
  private readonly pending = new Map<string, {scope:WorkScope; id:string; at:number}>();
  constructor(private readonly access: Pick<WorkAccess, "require"|"requireLive"|"task"|"tasks"|"document">,
    private readonly source: ReleaseAuthority = new GithubStagingAuthority(), private readonly store = new DeliveryStore(),
    private readonly clock: () => Date = () => new Date()) {}

  private async names(scope: WorkScope): Promise<Names> {
    const roster = await this.access.require(scope);
    return new Map(roster.members.filter(b => !b.archived).map(b => [b.id,b.name === b.id ? null : b.name]));
  }
  private links(scope: WorkScope): Lookup {
    const seen = new Map<string,Promise<Task>>();
    return ref => {
      const known = seen.get(ref);
      if (known) return known;
      const task = this.access.task(scope,ref).then(t => { gate(t.id === ref, "Evidence is not in this project."); return {id:t.id,title:t.title === t.id ? "" : t.title}; });
      seen.set(ref,task);
      return task;
    };
  }
  private validateOwners(plan: DeliveryPlan, names: Names) {
    gate(names.has(plan.implementerRef) && plan.conditions.every(c => names.has(c.reviewerRef) && c.reviewerRef !== plan.implementerRef),
      "Choose active project members and assign a reviewer other than the implementer.");
  }
  private async load({scope,id}: Address) {
    const a = await this.store.read(scope,id);
    gate(a,"Delivery unavailable.");
    return a;
  }
  private summary(a: Aggregate, names: Names): DeliverySummary {
    let passed = 0, failed = 0;
    for (const test of a.tests) {
      if (test.finding?.outcome === "passed") passed++;
      else if (test.finding) failed++;
    }
    return { id: a.id, version: a.version, goal: a.plan.goal, taskRef: a.plan.taskRef, stage: a.stage,
      implementerName: names.get(a.plan.implementerRef) ?? null, passed, failed, missing: a.tests.length - passed - failed,
      required: a.tests.length, unresolved: a.issues.filter(i => !i.resolved).length, due: a.due, updatedAt: a.updatedAt };
  }
  private async detail(a: Aggregate, names: Names, link: Lookup): Promise<DeliveryDetail> {
    const task = await link(a.plan.taskRef);
    const conditions: DeliveryDetail["conditions"] = [];
    for (const [i,t] of a.tests.entries()) {
      const {title,reviewerRef} = a.plan.conditions[i]!;
      conditions.push({id:t.id,title,reviewerRef,reviewerName:names.get(reviewerRef) ?? null,outcome:t.finding?.outcome ?? "pending",
        evidence:t.finding ? await link(t.finding.evidenceRef) : null, measurement:t.finding?.measurement ?? null});
    }
    const issues: DeliveryDetail["issues"] = [];
    for (const i of a.issues) issues.push({id:i.id,title:i.title,candidate:i.candidate,resolved:i.resolved,evidence:await link(i.evidenceRef),at:i.at});
    const releases: DeliveryDetail["releases"] = [];
    for (const r of a.releases) releases.push({staging:r.staging, production:r.production, check:r.check, approvedAt:r.approval.approvedAt,
      baselineEvidence:await link(r.baselineRef), baselineAt:r.baselineAt,
      approverName:r.approval.approverName, notes:r.notes, rollback:r.rollback, baseline:r.baseline, reviewDueAt:r.reviewDueAt,
      review:r.review ? {outcome:r.review.outcome,measurement:r.review.measurement,evidence:await link(r.review.evidenceRef),at:r.review.at} : null});
    return DeliveryDetailSchema.parse({...this.summary(a,names),plan:a.plan,task,candidate:a.candidate,conditions,issues,staging:a.staging,
      releases,reviewDueAt:a.stage === "observing" ? a.releases.at(-1)!.reviewDueAt : null,
      availability:a.plan.kind === "document" ? { staging:false,production:false } : this.source.availability(a.scope)});
  }
  async get(address: Address) {
    const names = await this.names(address.scope);
    return this.detail(await this.load(address),names,this.links(address.scope));
  }
  /** A filtered page cannot distinguish resolved findings from revoked tasks.
   * Recheck the prior targets too, including their evidence, before reporting resolution. */
  async *riskItems(scope: WorkScope, botRef: string | null, previous: Set<string>, signal: AbortSignal) {
    const names = await this.names(scope);
    const link = this.links(scope);
    const now = this.clock().valueOf();
    for (const id of await this.store.ids(scope)) {
      if (signal.aborted) return;
      const a = await this.load({ scope, id });
      const known = previous.delete(id);
      const regression = a.issues.some(issue => !issue.resolved);
      // A manual check can precede the next delivery maintenance tick.
      const due = a.due || (a.stage === "observing" && Date.parse(a.releases.at(-1)!.reviewDueAt) <= now);
      if (!known && !due && !regression) continue;
      const assigned = !botRef || a.plan.implementerRef === botRef || a.plan.conditions.some(c => c.reviewerRef === botRef);
      if (!assigned && !known) continue;
      await this.detail(a, names, link);
      if (assigned) yield { id, taskRef: a.plan.taskRef, due, regression };
    }
    gate(!previous.size, "A watched delivery is unavailable.");
  }
  async list({scope,after,filter,taskRef,limit=50}: z.infer<typeof deliveryListRpc.input>) {
    const names = await this.names(scope);
    const visible = new Set((await this.access.tasks(scope)).map(t => t.id));
    const rows: {summary: DeliverySummary; priority: number}[] = [];
    const available = this.source.availability(scope);
    for (const id of await this.store.ids(scope)) {
      const a = await this.load({scope,id});
      if (!visible.has(a.plan.taskRef) || taskRef && a.plan.taskRef !== taskRef) continue;
      const summary = this.summary(a,names);
      const todo = a.stage === "draft" || a.stage === "implementation" || a.stage === "acceptance" ||
        a.stage === "ready" && (a.staging ? available.production : available.staging);
      if (filter === "due" && !a.due || filter === "todo" && !todo || filter === "risk" && !a.due && !summary.unresolved) continue;
      rows.push({summary,priority:a.due ? 3 : summary.unresolved ? 2 : todo ? 1 : 0});
    }
    rows.sort((a,b) => b.priority-a.priority || b.summary.updatedAt.localeCompare(a.summary.updatedAt) || a.summary.id.localeCompare(b.summary.id));
    const start = after ? rows.findIndex(x => x.summary.id === after)+1 : 0;
    gate(!after || start > 0, "Refresh the delivery list.");
    const items = rows.slice(start,start+limit).map(row=>row.summary);
    return {items,next:start+limit < rows.length ? items.at(-1)!.id : null};
  }
  async history({scope,id,before,limit=50}: z.infer<typeof deliveryHistoryRpc.input>) {
    const names = await this.names(scope);
    const a = await this.load({scope,id});
    const link = this.links(scope);
    await link(a.plan.taskRef);
    const end = Math.min(a.events.length,before === undefined ? a.events.length : before-1);
    const start = Math.max(0,end-limit);
    const items: DeliveryEvent[] = [];
    for (let i=end-1;i>=start;i--) {
      const e = a.events[i]!;
      items.push({version:e.version,at:e.at,kind:e.kind,actor:e.actor,actorName:e.actorRef ? names.get(e.actorRef) ?? null : null,
        candidate:e.candidate,subject:e.subject,proof:e.proof,measurement:e.measurement,evidence:e.evidenceRef ? await link(e.evidenceRef) : null});
    }
    return {items,next:start > 0 ? items.at(-1)!.version : null};
  }
  private track(a: Aggregate) {
    const key = `${workKey(a.scope)}:${a.id}`;
    if (a.stage === "observing" && !a.due) this.pending.set(key,{scope:a.scope,id:a.id,at:Date.parse(a.releases.at(-1)!.reviewDueAt)});
    else this.pending.delete(key);
  }
  private async commit(a: Aggregate) {
    await this.store.save(a);
    this.track(a);
    // No notification is authoritative. Clients catch up from persisted sequence/version after disconnect.
    for (const send of this.observers.get(workKey(a.scope)) ?? []) send({scope:a.scope,id:a.id,version:a.version});
  }
  async create(input: z.infer<typeof deliveryCreateRpc.input>) {
    const {scope,plan,requestId} = deliveryCreateRpc.input.parse(input);
    const id = hash(JSON.stringify([workKey(scope),"host",requestId]));
    return this.store.run(scope,id,async () => {
      const names = await this.names(scope);
      const link = this.links(scope);
      await link(plan.taskRef);
      const key = receipt(HOST,requestId);
      const fp = hash(JSON.stringify(["create",plan]));
      const existing = await this.store.read(scope,id);
      if (existing) {
        gate(existing.receipts[key] === fp,"This request was already used for a different change.");
        return this.detail(existing,names,link);
      }
      this.validateOwners(plan,names);
      const at = this.clock().toISOString();
      const a: Aggregate = {format:1,id,scope,version:0,stage:"draft",plan,candidate:null,updatedAt:at,due:false,tests:[],staging:null,
        issues:[],releases:[],events:[],receipts:{[key]:fp}};
      setPlan(a,plan);
      appendEvent(a,HOST,"create",at);
      const result = await this.detail(a,names,link);
      this.validateOwners(plan,await this.names(scope));
      await this.commit(a);
      return result;
    });
  }
  private mutate(input: Address & {requestId:string;version:number}, payload: unknown, who: Who,
    change: (a:Aggregate,auth:Auth,at:string,names:Names,link:Lookup)=>Promise<void>) {
    const {scope,id} = input;
    return this.store.run(scope,id,async () => {
      const auth = await who();
      const names = await this.names(scope);
      gate(auth.actor !== "bot" || !!auth.ref && names.has(auth.ref),"This reviewer no longer has access.");
      const link = this.links(scope);
      const a = await this.load(input);
      await link(a.plan.taskRef);
      const key = receipt(auth,input.requestId);
      const fp = hash(JSON.stringify(payload));
      if (a.receipts[key]) {
        gate(a.receipts[key] === fp,"This request was already used for a different change.");
        return this.detail(a,names,link);
      }
      gate(a.version === input.version,"This delivery changed. Refresh before trying again.");
      await change(a,auth,this.clock().toISOString(),names,link);
      // Recheck the pinned PM revision on submission, every finding and completion.
      // Rework clears the candidate so a superseded or removed document can be replaced.
      if (a.plan.kind === "document" && a.candidate) {
        const current = await this.access.document(scope, documentId(a.candidate));
        gate(documentCandidate(current) === a.candidate, "The document changed. Submit its current revision for independent acceptance.");
      }
      a.receipts[key] = fp;
      const result = await this.detail(a,names,link);
      this.validateOwners(a.plan,await this.names(scope));
      const current = await who();
      gate(current.actor === auth.actor && current.ref === auth.ref,"This reviewer no longer has access.");
      await this.commit(a);
      return result;
    });
  }
  async change(input: z.infer<typeof deliveryChangeRpc.input>) {
    const parsed = deliveryChangeRpc.input.parse(input);
    const {action,scope} = parsed;
    return this.mutate(parsed,action,async () => HOST,async (a,who,at,names,link) => {
      const candidate = a.candidate;
      switch (action.kind) {
        case "edit":
          this.validateOwners(action.plan,names); await link(action.plan.taskRef); setPlan(a,action.plan); break;
        case "implement": startImplementation(a); break;
        case "accept": startAcceptance(a,action.candidate); break;
        case "rework": gate(a.stage === "acceptance" || a.stage === "ready","This delivery cannot be returned to implementation."); resetChecks(a); break;
        case "finishDocument":
        case "ready": ready(a, action.kind); break;
        case "stage":
          gate(a.plan.kind !== "document" && a.stage === "ready" && this.source.availability(scope).staging,"Waiting for a verifiable staging record.");
          recordStaging(a,await this.source.staging(scope,action.recordRef),action.recordRef,this.clock().toISOString()); break;
        case "publish": {
          gate(a.plan.kind !== "document" && a.stage === "ready" && a.staging && this.source.availability(scope).production && this.source.production,
            "Waiting for valid independent production approval and rollout evidence.");
          const current = await this.source.staging(scope,a.staging.recordRef);
          gate(current.recordRef === a.staging.recordRef && current.at === a.staging.at && current.candidate === a.candidate,
            "Staging evidence changed. Verify the current candidate again.");
          const source = await this.source.production(scope,action.recordRef,a.plan.implementerRef);
          recordRelease(a,source,action,this.clock().toISOString()); break;
        }
      }
      appendEvent(a,who,action.kind,at,action.kind === "rework" ? {candidate} : undefined);
    });
  }
  /** Called only by authenticated relay tools; there is no client RPC for reviewer identity or evidence verdicts. */
  submit(input: Verify | Review, purpose: "verify" | "review", authenticate: () => Promise<string>, inspection?: DocumentInspection) {
    const verification = purpose === "verify" ? VerificationSchema.parse(input) : null;
    const parsed = verification ?? ReadbackSchema.parse(input);
    return this.mutate(parsed,{purpose,...parsed,version:undefined},async () => ({actor:"bot",ref:await authenticate()}),async (a,actor,at,_names,link) => {
      // The relay supplies this receipt, not the model. A lost acknowledgement can
      // still replay an existing finding without rereading a superseded version.
      if (verification?.candidate.startsWith("pm:")) {
        gate(inspection && inspection.id === a.id && inspection.version === a.version &&
          workKey(inspection.scope) === workKey(a.scope) && inspection.candidate === verification.candidate,
          "Call read_delivery for the current document candidate before reviewing.");
        gate(inspection.nextBodyOffset === null,
          `Document incomplete. Use pm_read at bodyOffset ${inspection.nextBodyOffset} for this revision. Call read_delivery for the exact nextDocumentRead input.`);
      }
      await link(parsed.evidenceTaskRef);
      const finding = {at,outcome:parsed.outcome,measurement:parsed.measurement,evidenceRef:parsed.evidenceTaskRef};
      if (verification) acceptFinding(a,parsed.candidate,verification.conditionId,actor,finding);
      else reviewRelease(a,parsed.candidate,actor,finding);
    });
  }
  async maintain() {
    if (!this.recovered) {
      for await (const a of this.store.recover()) {
        if (a.stage === "observing" && !a.due && !this.pending.has(`${workKey(a.scope)}:${a.id}`)) this.track(a);
      }
      this.recovered = true;
    }
    const now = this.clock();
    for (const address of this.pending.values()) {
      if (address.at > now.valueOf()) continue;
      try {
        await this.store.run(address.scope,address.id,async () => {
          const a = await this.load(address);
          await this.access.task(a.scope,a.plan.taskRef);
          if (markDue(a,now.toISOString())) await this.commit(a);
          else this.track(a);
        });
      } catch { console.warn("dovspace-bots: a delivery reminder is waiting for project access"); }
    }
  }
  async subscribe(scope:WorkScope, signal: AbortSignal, push:(n:Notice)=>Promise<void>) {
    const key = workKey(scope);
    await this.access.requireLive(scope);
    if (this.stopped || signal.aborted) return;
    await new Promise<void>(resolve => {
      const subscribers = this.observers.get(key) ?? new Set<(notice: Notice) => void>();
      this.observers.set(key,subscribers);
      const close = () => {
        subscribers.delete(send);
        if (!subscribers.size) this.observers.delete(key);
        this.disposeObservers.delete(close);
        signal.removeEventListener("abort",close);
        resolve();
      };
      const send = (notice:Notice) => {
        void (async () => {
          const a = await this.load(notice);
          await this.access.task(scope,a.plan.taskRef);
          if (!signal.aborted && subscribers.has(send)) await push(notice);
        })().catch(close);
      };
      subscribers.add(send);
      this.disposeObservers.add(close);
      signal.addEventListener("abort",close,{once:true});
    });
  }
  disconnect() { for (const close of this.disposeObservers) close(); }
  async stop() { this.stopped = true; this.disconnect(); await this.store.stop(); this.pending.clear(); }
}

export function registerDelivery(server: PluginServerContext, service: DeliveryService, attach: (context:PluginHandlerContext)=>void) {
  const safe = async <T>(context:PluginHandlerContext, operation:()=>Promise<T>) => {
    attach(context);
    try { return await operation(); } catch (e) { if (e instanceof GateError) throw e; throw new Error("This delivery or its project evidence is unavailable. Check project access and refresh."); }
  };
  server.handle(deliveryCreateRpc,(input,ctx)=>safe(ctx,()=>service.create(input)));
  server.handle(deliveryChangeRpc,(input,ctx)=>safe(ctx,()=>service.change(input)));
  server.handle(deliveryGetRpc,(input,ctx)=>safe(ctx,()=>service.get(input)));
  server.handle(deliveryListRpc,(input,ctx)=>safe(ctx,()=>service.list(input)));
  server.handle(deliveryHistoryRpc,(input,ctx)=>safe(ctx,()=>service.history(input)));
  server.handle(deliveryChanges,({scope},ctx)=>safe(ctx,()=>service.subscribe(scope,ctx.signal,ctx.push)));
  return () => service.disconnect();
}
