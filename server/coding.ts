import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoAgent } from "@getpaseo/client";
import { z } from "zod";
import { foldText, redactSecrets } from "../shared/activity";
import {
  CodingInput, CodingOrigin, CodingPreview, CodingSuggestion, CodingWork, CodingDecision,
  codingActionRpc, codingConfirmRpc, codingDeviceRpc, codingListRpc, codingPreviewRpc, routeSuggestion,
} from "../shared/coding";
import { codingEvidence } from "./coding-evidence";
import { pluginDataPath } from "./bot-home";
import { ensureRealDirectory, readJsonFile, writeJsonFile } from "./files";
import type { BotsHost } from "./host";
import type { PmBridge } from "./pm/bridge";
import {
  busy, chatMessages, checkProject, codingConfig, executors, hash, marker, originOf, overlapping, resolveSource,
  sourceKey, userMessage, verifyOrigin, workspaceChoices, workspaceIdentity, writingElsewhere,
} from "./coding-target";

const Attempt = z.strictObject({
  key: z.string(), signature: z.string(), messageId: z.uuid(), tokenHash: z.string(),
});
const RecordSchema = z.strictObject({
  work: CodingWork, owner: z.string(), workspace: z.string(), actor: z.string().optional(),
  attempts: z.array(Attempt).min(1), reservedAgent: z.uuid(),
});
type Record = z.infer<typeof RecordSchema>;
const Ledger = z.strictObject({
  format: z.literal(1), records: z.array(RecordSchema),
  suggestions: z.array(z.strictObject({ origin: CodingOrigin, key: z.string().optional(), suggestion: CodingSuggestion })),
});
type Ledger = z.infer<typeof Ledger>;
type Ticket = { input: CodingInput; signature: string; expires: number };
type Plan = { preview: CodingPreview; key?: string; workspace?: string; actor?: string; signature?: string; previous?: Record };
const closed = (work: CodingWork) => ["stopped", "reviewed", "not_sent", "taken_over"].includes(work.state);
const recent = (value: string) => foldText(redactSecrets(value), 780);
const invalid = () => new Error("This handoff changed or expired. Review the original request again.");
const same = (a: CodingOrigin, b: CodingOrigin) => a.botId === b.botId && a.agentId === b.agentId;
const getAttempt = (record: Record) => record.attempts[record.attempts.length - 1]!;

function update(record: Record, patch: Partial<CodingWork>) {
  const next = { ...record.work, ...patch };
  if (hash(record.work) !== hash(next)) record.work = { ...next, version: next.version + 1, updatedAt: Date.now() };
}

function matches(record: Record, agent: PaseoAgent | undefined) {
  return agent && !agent.archivedAt && agent.id === record.reservedAgent &&
    agent.workspaceId === record.work.target.id && agent.cwd === record.work.target.directory &&
    agent.metadata?.[marker] === record.work.id && agent.provider === record.work.target.provider &&
    agent.model === record.work.target.model;
}

export class CodingService {
  private tail: Promise<void> = Promise.resolve();
  private tickets = new Map<string, Ticket>();
  private confirming = new Map<string, Promise<CodingWork>>();
  constructor(private host: BotsHost, private bridge: PmBridge, private installationId: string,
    private root = pluginDataPath(), private now = Date.now) {}

  // Lock only the short read/modify/write operations. Never hold this lock over agent creation.
  private async store<T>(fn: (data: Ledger) => T): Promise<T> {
    const run = this.tail.then(async () => {
      const dir = join(this.root, "coding");
      await ensureRealDirectory(this.root, dir);
      const file = join(dir, hash(this.installationId) + ".json");
      const data = Ledger.parse(await readJsonFile(file, { format: 1, records: [], suggestions: [] }));
      const before = hash(data);
      const result = fn(data);
      if (hash(data) !== before) await writeJsonFile(file, Ledger.parse(data));
      return result;
    });
    this.tail = run.then(() => {}, () => {});
    return run;
  }

  private async hostId() {
    return (await this.host.requirePaseo().hosts.list()).self.serverId;
  }

  // Tool calls can save a suggestion against the latest actual user turn. No
  // credentials, RPC approval token, workspace or dispatch APIs are exposed.
  async suggest(origin: CodingOrigin, raw: unknown) {
    const { bot } = await verifyOrigin(this.host, origin);
    if (!origin.agentId || bot.codingSuggestions === false) throw invalid();
    const decision = CodingDecision.parse(raw);
    const candidates = await this.store(data => data.records.filter(r => same(r.work.origin, origin) && !closed(r.work)));
    // IDs are never supplied to a model. Only the host can bind a unique result.
    const action = routeSuggestion(decision, { eligible: true, targets: [], existing: candidates.length === 1 ? ["current"] : [], allowNew: true });
    if (decision.existingWorkRef || decision.targetRef) return "clarify";
    let continueId: string | undefined;
    if (action === "continue" || action === "status" || action === "stop") {
      if (candidates.length !== 1) return "clarify";
      const work = await this.reconcile(candidates[0]!);
      if (action === "status") {
        if (work.changed) return "status:files changed or unavailable, recheck required";
        if (work.state === "review" && work.reviewable) {
          const result = work.target.mode === "patch" ? "latest command exited 0" : "read-only evidence";
          return "status:review, " + result + ", " + (work.files?.length ?? 0) + " file versions recorded";
        }
        return "status:" + work.state;
      }
      if (action === "stop") return closed(work) ? "clarify" : "stop";
      if (!["review", "failed"].includes(work.state) || work.changed) return "status:" + work.state;
      continueId = work.id;
    } else if (action !== "propose_coding") return action;
    const { seq, id } = await userMessage(this.host.requirePaseo(), origin.agentId);
    const suggestion = CodingSuggestion.parse({
      seq, continueId, task: recent(decision.task), constraints: decision.constraints.map(redactSecrets),
      acceptance: decision.acceptance.map(redactSecrets), reason: redactSecrets(decision.reason),
    });
    return this.store(data => {
      const key = sourceKey({ ...origin, agentId: origin.agentId!, kind: "message", seq }, id);
      if (data.records.some(r => r.attempts.some(a => a.key === key))) return "recorded";
      const existing = data.suggestions.find(s => same(s.origin, origin) && s.key === key);
      if (existing) return existing.suggestion.continueId ? "followup" : "suggested";
      data.suggestions = [...data.suggestions, { origin: originOf(origin), key, suggestion }].slice(-200);
      return continueId ? "followup" : "suggested";
    });
  }

  private async plan(input: CodingInput): Promise<Plan> {
    const api = this.host.requirePaseo();
    const { source, continueId } = input;
    const hostId = await this.hostId();
    const { bot, text: request, previous, project, pm, key } = await resolveSource(this.host, this.bridge, source);
    // A short request can refer to a prior turn. Never forward the assistant's
    // paraphrase, tool output or earlier messages without an explicit preview.
    const combined = !continueId && !project && previous?.trim() && previous === redactSecrets(previous)
      ? "Previous user message (context only)\n" + previous + "\n\nCurrent request\n" + request : "";
    const canAttachPrevious = !!combined && combined.length <= 20000;
    if (input.attachPrevious && !canAttachPrevious) throw invalid();
    const text = input.attachPrevious ? combined : request;
    const preview: CodingPreview = { hostId, text, project, canAttachPrevious, choices: [], providers: [] };
    // Formal tasks belong to PM/Workbench. Their approved brief and execution
    // mapping cannot be substituted by a similarly named local repository.
    if (project?.taskId && pm?.revision) {
      preview.pm = { url: pm.url, taskId: project.taskId, revision: pm.revision };
      return { preview };
    }
    if (source.kind === "message") {
      const suggested = await this.store(data => data.suggestions.find(s => same(s.origin, source) && s.key === key));
      if (suggested?.suggestion.continueId && suggested.suggestion.continueId !== continueId) throw invalid();
    }
    const prior = continueId ? await this.store(data => data.records.find(r => r.work.id === continueId)) : undefined;
    if (continueId && (!prior || !same(prior.work.origin, source) || prior.owner !== hash(input.device) ||
      prior.work.hostId !== hostId || prior.actor !== pm?.actor || closed(prior.work) ||
      prior.work.changed || input.mode !== prior.work.target.mode ||
      (input.workspaceId && input.workspaceId !== prior.work.target.id) ||
      (input.provider && input.provider !== prior.work.target.provider) ||
      (input.model && input.model !== prior.work.target.model) || !["review","failed"].includes(prior.work.state))) throw invalid();
    const known = await this.store(data => data.records.find(r => r.attempts.some(a => a.key === key || a.key === sourceKey(source))));
    if (known) {
      if (known.owner !== hash(input.device) || known.work.hostId !== hostId ||
        known.actor !== pm?.actor || known.work.target.mode !== input.mode || (known.work.source !== text && known.work.supplement !== text) ||
        (input.workspaceId && known.work.target.id !== input.workspaceId) ||
        (input.model && known.work.target.model !== input.model) || (input.provider && known.work.target.provider !== input.provider) || (continueId && known.work.id !== continueId))
        throw invalid();
      preview.existing = known.work;
      return { preview };
    }
    preview.choices = await workspaceChoices(api);
    const choice = preview.choices.find(c => c.id === (prior?.work.target.id ?? input.workspaceId));
    if (!choice) {
      if (input.workspaceId || prior) preview.blocked = "unavailable";
      return { preview };
    }
    const workspace = await workspaceIdentity(api, choice);
    const available = await executors(api, choice.directory, bot);
    preview.providers = available.map(e => e.provider);
    const preferred = prior?.work.target.provider ?? input.provider;
    const executor = preferred ? available.find(e => e.provider === preferred) :
      available.find(e => e.provider === bot.provider) ?? available[0];
    preview.models = executor?.models;
    const model = prior?.work.target.model ?? input.model ?? executor?.preferred;
    if (!executor || !model || !executor.models.some(m => m.id === model)) {
      preview.blocked = "provider";
      return { preview };
    }
    const target = { ...choice, provider: executor.provider, model, mode: prior?.work.target.mode ?? input.mode };
    preview.target = target;
    if (prior) {
      if (prior.workspace !== workspace || hash(prior.work.target) !== hash(target) ||
        (await this.reconcile(prior)).version !== prior.work.version) throw invalid();
      const agent = (await api.agents.ref(prior.reservedAgent).refresh())?.agent;
      if (!matches(prior, agent) || !agent || busy(agent) ||
        (target.provider === "codex" && agent.currentModeId !== codingConfig(target).modeId)) throw invalid();
    }
    if (target.mode === "patch" && await writingElsewhere(api, target.directory, prior?.reservedAgent)) {
      preview.blocked = "busy";
      return { preview };
    }
    const signature = hash([this.installationId, hostId, input, key, text, project, pm?.actor,
      bot.updatedAt, bot.execution, bot.provider, bot.model, bot.contactBots, workspace, target, prior?.work.version]);
    return { preview, key, signature, workspace, actor: pm?.actor, previous: prior };
  }

  async preview(raw: CodingInput): Promise<CodingPreview> {
    const input = CodingInput.parse(raw);
    const { preview, signature } = await this.plan(input);
    if (!signature || !preview.target) return preview;
    const target = preview.target;
    if (await this.store(data => this.conflict(data, target, input.continueId))) return { ...preview, blocked: "conflict" };
    const token = randomUUID(), expires = this.now() + 5 * 60_000;
    for (const [id, ticket] of this.tickets) if (ticket.expires <= this.now()) this.tickets.delete(id);
    if (this.tickets.size >= 256) this.tickets.delete(this.tickets.keys().next().value!);
    this.tickets.set(token, { input, signature, expires });
    return { ...preview, token, expires };
  }

  private conflict(data: Ledger, target: CodingWork["target"], except?: string) {
    return target.mode === "patch" && data.records.some(({ work }) => work.id !== except &&
      work.target.mode === "patch" && !closed(work) && overlapping(work.target.directory, target.directory));
  }

  confirm(device: string, token: string): Promise<CodingWork> {
    const key = hash([device, token]);
    const pending = this.confirming.get(key);
    if (pending) return pending;
    const result = this.dispatch(device, token).finally(() => this.confirming.delete(key));
    this.confirming.set(key, result);
    return result;
  }

  private async dispatch(device: string, token: string): Promise<CodingWork> {
    const owner = hash(device), tokenHash = hash(token);
    const receipt = await this.store(data => data.records.find(r => r.owner === owner &&
      r.attempts.some(a => a.tokenHash === tokenHash)));
    if (receipt) return this.reconcile(receipt);
    const ticket = this.tickets.get(token);
    if (!ticket || ticket.input.device !== device || ticket.expires <= this.now()) throw invalid();
    const { input, signature } = ticket;
    const { source, continueId } = input;
    const { preview, signature: checked, key, workspace, actor, previous } = await this.plan(input);
    if (!key || !workspace || checked !== signature || !preview.target || ticket.expires <= this.now()) throw invalid();
    const { target, hostId, project, text } = preview;
    const messageId = randomUUID();
    const attempt = { key, signature, messageId, tokenHash };
    const api = this.host.requirePaseo();
    if (await workspaceIdentity(api, target) !== workspace) throw invalid();
    const record = await this.store(data => {
      const old = data.records.find(r => r.attempts.some(a => a.key === key));
      if (old) {
        if (old.owner !== owner || !old.attempts.some(a => a.key === key && a.signature === signature)) throw invalid();
        return old;
      }
      if (this.conflict(data, target, continueId)) throw invalid();
      if (source.kind === "message") {
        const offer = data.suggestions.find(s => same(s.origin, source) && s.key === key);
        if (offer?.suggestion.continueId && offer.suggestion.continueId !== continueId) throw invalid();
        data.suggestions = data.suggestions.filter(s => s !== offer);
      }
      if (previous) {
        const current = data.records.find(r => r.work.id === continueId);
        if (!current || current.work.version !== previous.work.version) throw invalid();
        current.attempts.push(attempt);
        update(current, { state: "unknown", summary: undefined, evidence: [], supplement: text, reviewable: false, changed: false });
        return current;
      }
      const work: CodingWork = { id: randomUUID(), origin: originOf(source), source: text,
        seq: source.kind === "message" ? source.seq : undefined, project, hostId, version: 1, target,
        agentId: null, evidence: [], state: "unknown", updatedAt: this.now() };
      const next = { owner, work, workspace, actor, reservedAgent: randomUUID(), attempts: [attempt] };
      data.records.push(next);
      return next;
    });
    this.tickets.delete(token);
    if (getAttempt(record).messageId !== messageId) return this.reconcile(record);
    let unsent = false;
    try {
      if (previous) {
        await api.agents.ref(record.reservedAgent).send(text, { messageId });
      } else {
        await api.workspaces.ref(target.id).agents.create({
          agentId: record.reservedAgent, idempotencyKey: record.reservedAgent, clientMessageId: messageId,
          onEvent: event => {
            if (event.phase === "failed" && !event.outcomeUnknown && !event.agentId && event.failedStage === "agent") unsent = true;
          },
          config: codingConfig(target), title: foldText(text, 90), prompt: text,
          labels: { [marker]: record.work.id }, metadata: { [marker]: record.work.id },
        });
      }
    } catch {
      if (unsent) return this.commit(record, { state: "not_sent" });
      // A timeout is not proof of non-delivery. Only the original agent and message can settle it.
    }
    return this.reconcile(record);
  }

  private async access(record: Record) {
    if (record.work.hostId !== await this.hostId()) throw invalid();
    const { bot } = await verifyOrigin(this.host, record.work.origin);
    if (record.actor !== (await checkProject(this.bridge, bot, record.work.project))?.actor) throw invalid();
  }

  private async commit(record: Record, patch: Partial<CodingWork>) {
    return this.store(data => {
      const current = data.records.find(r => r.work.id === record.work.id);
      if (!current || current.owner !== record.owner) throw invalid();
      if (current.work.version === record.work.version) update(current, patch);
      return current.work;
    });
  }

  private async reconcile(record: Record): Promise<CodingWork> {
    await this.access(record);
    const { work } = record;
    if (closed(work)) return work;
    const ref = this.host.requirePaseo().agents.ref(record.reservedAgent);
    try {
      const agent = (await ref.refresh())?.agent;
      if (!agent || !matches(record, agent)) return this.commit(record, { state: work.state === "stopping" ? "stopping" : "unknown", agentId: null });
      const page = await ref.timeline.refetch({ direction: "tail", projection: "projected", limit: 256 });
      const message = getAttempt(record).messageId;
      const index = page.entries.findLastIndex(({item}) => item.type === "user_message" &&
        (item.clientMessageId === message || item.messageId === message));
      if (index < 0) return this.commit(record, { state: work.state === "stopping" ? "stopping" : "unknown", agentId: agent.id });
      const items = page.entries.slice(index + 1).map(e => e.item);
      const otherTurn = items.findIndex(item => item.type === "user_message");
      const own = otherTurn < 0 ? items : items.slice(0, otherTurn);
      const reply = own.findLast(item => item.type === "assistant_message");
      // A human or another entry has continued the session. Never interrupt
      // their turn, claim its evidence or send another instruction into it.
      const state = otherTurn >= 0 ? "taken_over" : work.state === "stopping" ? (busy(agent) ? "stopping" : "stopped")
        : agent.pendingPermissions?.length ? "waiting" : busy(agent) ? "running"
        : agent.lastError || agent.status === "error" ? "failed"
        : own.length ? "review" : "sent";
      if (state === "review" && await workspaceIdentity(this.host.requirePaseo(), work.target) !== record.workspace) throw invalid();
      const { evidence, ...proof } = await codingEvidence(work, own, state === "review");
      return this.commit(record, { state, agentId: agent.id, ...proof, evidence: evidence.map(recent),
        summary: reply?.type === "assistant_message" ? recent(reply.text) : undefined });
    } catch {
      return this.commit(record, { state: work.state === "stopping" ? "stopping" : "unknown" });
    }
  }

  async action({device,id,action,version}: z.infer<typeof codingActionRpc.input>) {
    const saved = await this.store(data => data.records.find(r => r.work.id === id && r.owner === hash(device)));
    if (!saved || saved.work.version !== version || closed(saved.work)) throw invalid();
    const latest = await this.reconcile(saved);
    if (latest.version !== version || latest.state === "unknown") throw invalid();
    const ref = this.host.requirePaseo().agents.ref(saved.reservedAgent);
    const agent = (await ref.refresh())?.agent;
    if (!agent || !matches(saved, agent)) throw invalid();
    if (action === "review") {
      if (busy(agent) || saved.work.state !== "review" || !saved.work.reviewable) throw invalid();
      return this.commit(saved, { state: "reviewed" });
    }
    if (saved.work.state === "stopping") return this.reconcile(saved);
    const stopping = await this.store(data => {
      const current = data.records.find(r => r.work.id === id);
      if (!current || current.work.version !== version) throw invalid();
      update(current, { state: "stopping" });
      return current;
    });
    if (busy(agent)) {
      try { await ref.reload(); } catch { return stopping.work; }
    }
    return this.reconcile(stopping);
  }

  async list({device, origin}: z.infer<typeof codingListRpc.input>) {
    const { bot } = origin ? await verifyOrigin(this.host, origin) : { bot: null };
    const data = await this.store(data => ({
      records: device ? data.records.filter(r => r.owner === hash(device) && (origin ? same(origin, r.work.origin) : !closed(r.work))).slice(-24) : [],
      suggestions: !origin || !bot || bot.codingSuggestions === false ? [] :
        data.suggestions.filter(s => same(s.origin, origin)).slice(-10),
    }));
    const positions = new Map<string, number>();
    if (origin?.agentId && (data.records.length || data.suggestions.length)) {
      const messages = await chatMessages(this.host.requirePaseo(), origin.agentId);
      for (const message of messages) {
        const key = sourceKey({ ...origin, agentId: origin.agentId, kind: "message", seq: message.seq }, message.id);
        positions.set(key, message.seq);
      }
    }
    const items: CodingWork[] = [];
    for (const record of data.records) {
      try {
        const work = await this.reconcile(record);
        // Older or paged-out work stays accessible in the chat footer.
        items.push(origin && work.seq !== undefined ? { ...work, seq: positions.get(record.attempts[0]!.key) } : work);
      } catch { /* Stale sources and revoked projects are not visible. */ }
    }
    const suggestions = data.suggestions.flatMap(({ key, suggestion }) => {
      const seq = key ? positions.get(key) : undefined;
      if (seq === undefined || (suggestion.continueId && !items.some(w => w.id === suggestion.continueId &&
        !w.changed && ["review", "failed"].includes(w.state)))) return [];
      return [{ ...suggestion, seq }];
    });
    return { supported: true, suggestions, items };
  }
}

export function registerCoding(server: PluginServerContext, host: BotsHost, bridge: PmBridge) {
  const installationId = (server as PluginServerContext & { installationId?: string }).installationId;
  const service = installationId ? new CodingService(host, bridge, installationId) : null;
  const requireService = () => { if (!service) throw new Error("Update the host for coding handoffs."); return service; };
  server.handle(codingDeviceRpc, () => ({ device: randomBytes(32).toString("hex") }));
  server.handle(codingPreviewRpc, (input, {paseo}) => { host.attach(paseo); return requireService().preview(input); });
  server.handle(codingConfirmRpc, (input, {paseo}) => { host.attach(paseo); return requireService().confirm(input.device, input.token); });
  server.handle(codingActionRpc, (input, {paseo}) => { host.attach(paseo); return requireService().action(input); });
  server.handle(codingListRpc, (input, {paseo}) => {
    host.attach(paseo);
    return service ? service.list(input) : { supported: false, suggestions: [], items: [] };
  });
  return service;
}
