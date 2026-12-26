import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { z } from "zod";
import { newProposalId, type Bot } from "../shared/bot";
import { PM_PROPOSAL_CARD, PM_RECEIPT_CARD } from "../shared/cards";
import {
  isProvenUnsent,
  resolveTarget,
  scopeAllows,
  PmWriteProposalSchema,
  type PmScope,
  type PmTarget,
  type PmToolRecord,
  type PmWriteProposal,
  type PmWriteProposalStatus,
} from "../shared/pm";
import { pluginDataPath } from "./bot-home";
import { readJsonFile, writeJsonFile } from "./files";
import { toPmError, type PmConnection } from "./pm/connection";
import type { PmBridge } from "./pm/bridge";
import { appendCard } from "./timeline";
import type { PaseoApi } from "./timeline";

const KEEP_PROPOSALS = 300;
const PROPOSAL_TTL_MS = 24 * 60 * 60 * 1000;

const ProposalFileSchema = z.strictObject({ version: z.literal(1).optional(), proposals: z.array(PmWriteProposalSchema) });

// Cache by catalog schema identity; refreshing the daemon's catalog invalidates the validator.
const validators = new WeakMap<object,z.ZodType>();

interface ProposalDeps {
  bridge: PmBridge;
  readBot(botId: string): Promise<Bot | null>;
  authorizeChat?(proposal: Pick<PmWriteProposal,"agentId"|"botId"|"target">, connection: PmConnection): Promise<PmScope | void>;
  paseo(): PaseoApi | null;
}

function proposalPath(): string {
  return join(pluginDataPath(), "proposals.json");
}

function receiptStatus(record: PmToolRecord): "succeeded" | "failed" | "unknown" {
  if (record.status === "succeeded") return "succeeded";
  if (record.status === "failed" && isProvenUnsent(record)) return "failed";
  return "unknown";
}

/** Persisted PM write proposals: validation, approval, rejection and reconciliation. */
export class ProposalService {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: ProposalDeps) {}

  private withLock<T>(id: string, work: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    const next = previous.then(work);
    const settled = next.catch(() => {});
    this.locks.set(id, settled);
    void settled.then(() => { if (this.locks.get(id) === settled) this.locks.delete(id); });
    return next;
  }

  private async readAll(): Promise<PmWriteProposal[]> {
    return ProposalFileSchema.parse(await readJsonFile(proposalPath(), {proposals:[]})).proposals;
  }

  private async save(proposals: PmWriteProposal[]): Promise<void> {
    // Never evict a pending approval, a possible dispatch, or a retry lineage.
    const finished = proposals.filter(p => !p.retryProposalId && (p.status === "succeeded" || p.status === "rejected"));
    const evict = new Set(finished.slice(0, Math.max(0, finished.length - KEEP_PROPOSALS)));
    await writeJsonFile(proposalPath(), {version:1,proposals:proposals.filter(p => !evict.has(p))});
  }

  private mutate<T>(work: (proposals: PmWriteProposal[]) => Promise<T> | T): Promise<T> {
    const run = async () => {
      const proposals = await this.readAll();
      const result = await work(proposals);
      await this.save(proposals);
      return result;
    };
    const next = this.queue.then(run);
    this.queue = next.catch(() => {});
    return next;
  }

  /** Claim the operation before dispatch. A lost response must never turn one save into two PM writes. */
  private async recordIntent(proposal: PmWriteProposal) {
    return this.mutate(rows => {
      const existing = rows.find(row => row.operationId === proposal.operationId);
      if (!existing) {
        rows.push(proposal);
        return null;
      }
      if (existing.agentId !== proposal.agentId || existing.botId !== proposal.botId || existing.toolName !== proposal.toolName
        || !isDeepStrictEqual(existing.target, proposal.target) || !isDeepStrictEqual(existing.arguments, proposal.arguments)) {
        throw new Error("This operation already belongs to a different change.");
      }
      return existing;
    });
  }

  async create(input: {
    bot: Bot;
    agentId: string;
    name: string;
    args: unknown;
    summary: string;
    preview: string | null;
    projectId: string | null;
    workspaceId?: string;
    scope?: PmScope;
    operationId?: string;
  }): Promise<PmWriteProposal> {
    if (input.bot.archived) throw new Error("This bot is archived. Restore it before proposing a PM write.");
    if (input.bot.writeMode === "read") throw new Error("This bot's write policy is read only.");
    const connection = await this.deps.bridge.connection();
    if (connection.socketPath) throw new Error("Local PM changes use direct write tools and do not need approval.");
    const scope: PmScope = input.scope ?? input.bot.pm;
    const target = resolveTarget(scope, input.projectId ?? undefined, { write: true, ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}) });
    if (!scope.allWorkspaces && !scopeAllows(input.bot.pm, target)) throw new Error("The project is outside the current bot scope.");
    await this.validateWrite(scope,input.name,input.args,target,connection);
    const now = new Date();
    const proposal: PmWriteProposal = {
      id: newProposalId(),
      botId: input.bot.id,
      agentId: input.agentId,
      operationId: input.operationId ?? randomUUID(),
      target,
      toolName: input.name,
      arguments: input.args,
      summary: input.summary,
      preview: input.preview,
      status: "pending",
      receipt: null,
      error: null,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + PROPOSAL_TTL_MS).toISOString(),
      resolvedAt: null,
    };
    const existing = await this.recordIntent(proposal);
    if (existing) return existing;
    await this.appendProposalCard(proposal);
    return proposal;
  }

  /** Persist intent before PM is contacted. All write modes share the same receipt path. */
  async executeDirect(input:{bot:Bot;agentId:string;scope:PmScope;name:string;args:unknown;projectId:string|null;workspaceId?:string;operationId:string;connection:PmConnection}) {
    const target = resolveTarget(input.scope,input.projectId,{write:true,...(input.workspaceId ? { workspaceId: input.workspaceId } : {})});
    const now = new Date().toISOString();
    const proposal: PmWriteProposal = {id:newProposalId(),botId:input.bot.id,agentId:input.agentId,operationId:input.operationId,target,toolName:input.name,arguments:input.args,summary:"Direct project change",preview:null,status:"executing",receipt:null,error:null,createdAt:now,expiresAt:now,resolvedAt:null};
    return this.withLock(proposal.id, async () => {
      const {connection} = input;
      const {bot} = await this.authorizedBot(proposal,connection);
      if (!connection.socketPath && bot.writeMode !== "write") throw new Error("Direct project changes are not allowed.");
      await this.validateWrite(input.scope,input.name,input.args,target,connection);
      const existing = await this.recordIntent(proposal);
      return existing ?? this.dispatch(proposal, input.scope, connection);
    });
  }

  private async validateWrite(scope:PmScope,name:string,args:unknown,target:PmTarget,connection:PmConnection) {
    const {tools}=await this.deps.bridge.tools(scope,target.workspaceId,connection);
    const tool=tools.find(t=>t.name===name);
    if (!tool) throw new Error("This change is not in the current PM catalog.");
    if (!tool.write) throw new Error(`PM tool ${name} is not a write tool.`);
    if (!tool.available) throw new Error("This project change is not available.");
    const schema=tool.inputSchema;
    if (!schema || typeof schema !== "object" || Array.isArray(schema)) throw new Error("The project service did not provide a verifiable change format.");
    let validator=validators.get(schema);
    if (!validator) {
      validator=z.fromJSONSchema(schema as Record<string,unknown>);
      validators.set(schema,validator);
    }
    if (!validator.safeParse({target,arguments:args}).success) throw new Error("Invalid project change. Read describe_pm_write and supply exactly the required arguments.");
    if (args && typeof args==="object" && "projectId" in args && args.projectId!=null && args.projectId!==target.projectId) throw new Error("The change is for another project.");
  }

  private async authorizedBot(proposal: PmWriteProposal, connection: PmConnection) {
    const bot = await this.deps.readBot(proposal.botId);
    if (!bot || bot.archived || (!connection.socketPath && bot.writeMode === "read") || !proposal.target.projectId) {
      throw new Error("The bot no longer has permission to change this project.");
    }
    const chatScope = await this.deps.authorizeChat?.(proposal, connection);
    const scope = connection.socketPath && (chatScope?.allWorkspaces || chatScope?.localProject) ? chatScope : bot.pm;
    if (!scopeAllows(scope, proposal.target)) throw new Error("The bot no longer has permission to change this project.");
    return {bot, scope};
  }

  private async dispatch(proposal: PmWriteProposal, scope: PmScope, connection: PmConnection) {
    let receipt: PmToolRecord|null = null;
    let error: PmWriteProposal["error"] = null;
    try {
      const {record} = await this.deps.bridge.write(scope,"write",proposal.toolName,proposal.arguments,proposal.target.projectId,{operationId:proposal.operationId,workspaceId:proposal.target.workspaceId,connection});
      this.checkReceipt(proposal,record);
      receipt = record;
      error = record.error;
    } catch (cause) { error = toPmError(cause); }
    await this.resolve(proposal, receipt ? receiptStatus(receipt) : "unknown", receipt, error);
    return (await this.get(proposal.id))!;
  }

  private checkReceipt(proposal:PmWriteProposal,record:PmToolRecord) {
    if (record.operationId!==proposal.operationId || record.name!==proposal.toolName ||
      (record.target && (record.target.workspaceId!==proposal.target.workspaceId || record.target.projectId!==proposal.target.projectId))) {
      throw new Error("The receipt does not identify the original project change.");
    }
  }

  async list(filter: { botId?: string; status?: PmWriteProposalStatus } = {}): Promise<PmWriteProposal[]> {
    await this.expirePending();
    return (await this.readAll())
      .filter((proposal) => (!filter.botId || proposal.botId === filter.botId) && (!filter.status || proposal.status === filter.status))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async get(id: string): Promise<PmWriteProposal | null> {
    await this.expirePending();
    return (await this.readAll()).find((proposal) => proposal.id === id) ?? null;
  }

  async approve(id: string): Promise<PmWriteProposal> {
    return this.withLock(id, async () => {
      const proposal = await this.get(id);
      if (!proposal) throw new Error("Proposal not found.");
      if (proposal.status === "succeeded" || proposal.status === "failed") return proposal;
      if (proposal.status === "unknown") throw new Error("This write's outcome is unknown. Reconcile it instead of running it again.");
      if (proposal.status === "rejected") throw new Error("This proposal was rejected.");
      if (proposal.status === "executing") return this.inspect(proposal);
      if (proposal.status !== "pending") throw new Error("This change is not pending approval.");
      if (Date.now() > Date.parse(proposal.expiresAt)) {
        await this.resolve(proposal, "rejected", null, { code: "proposal_expired", message: "Proposal expired before approval." });
        return (await this.get(id))!;
      }
      const connection = await this.deps.bridge.connection();
      if (connection.socketPath) throw new Error("Local PM does not submit saved approval requests. Ask Boots for a new change instead.");
      const {scope} = await this.authorizedBot(proposal,connection);
      await this.validateWrite(scope,proposal.toolName,proposal.arguments,proposal.target,connection);
      await this.mutate(rows => {
        const row = rows.find(p => p.id === id);
        if (row?.status !== "pending" || Date.parse(row.expiresAt) <= Date.now()) throw new Error("This approval is no longer pending.");
        row.status = "executing";
        row.decision = {kind:"approved",at:new Date().toISOString()};
      });
      return this.dispatch(proposal,scope,connection);
    });
  }

  /** Re-propose a failed write with a new operation id; unknown results must be reconciled instead. */
  async retry(id: string): Promise<PmWriteProposal> {
    return this.withLock(id, async () => {
      const proposal = await this.get(id);
      if (!proposal) throw new Error("Proposal not found.");
      if (proposal.status !== "failed" || !proposal.receipt || !isProvenUnsent(proposal.receipt)) {
        throw new Error("Only a failed write can be retried. Unknown results must be reconciled, not resent.");
      }
      this.checkReceipt(proposal,proposal.receipt);
      const connection = await this.deps.bridge.connection();
      if (connection.socketPath) throw new Error("Local PM does not create approval requests. Ask Boots for a new change instead.");
      const {scope} = await this.authorizedBot(proposal,connection);
      if (proposal.retryProposalId) {
        const previous = await this.get(proposal.retryProposalId);
        if (!previous) throw new Error("This change was already re-proposed.");
        return previous;
      }
      await this.validateWrite(scope,proposal.toolName,proposal.arguments,proposal.target,connection);
      const now = new Date();
      const replacement:PmWriteProposal = {...proposal,id:newProposalId(),operationId:randomUUID(),createdAt:now.toISOString(),expiresAt:new Date(+now+PROPOSAL_TTL_MS).toISOString(),resolvedAt:null,receipt:null,error:null,status:"pending"};
      delete replacement.decision;
      await this.mutate(rows => {
        rows.find(p=>p.id===id)!.retryProposalId = replacement.id;
        rows.push(replacement);
      });
      await this.appendProposalCard(replacement);
      return replacement;
    });
  }

  async reject(id: string): Promise<PmWriteProposal> {
    return this.withLock(id, async () => {
      const proposal = await this.get(id);
      if (!proposal) throw new Error("Proposal not found.");
      if (proposal.status === "pending") {
        await this.resolve(proposal,"rejected",null,null);
      }
      return (await this.get(id))!;
    });
  }

  async reconcile(id: string): Promise<PmWriteProposal> {
    return this.withLock(id, async () => {
      const proposal = await this.get(id);
      if (!proposal) throw new Error("Proposal not found.");
      if (proposal.status !== "executing" && proposal.status !== "unknown" && proposal.status !== "succeeded" && proposal.status !== "failed") {
        throw new Error("Only a write with an unknown or recorded result can be reconciled.");
      }
      return this.inspect(proposal);
    });
  }

  async recover() {
    for (const p of await this.list({status:"executing"})) await this.reconcile(p.id);
  }

  private async inspect(proposal:PmWriteProposal) {
      try {
        const record = await this.deps.bridge.reconcile({
          target: proposal.target,
          name: proposal.toolName,
          arguments: proposal.arguments,
          operationId: proposal.operationId,
        });
        this.checkReceipt(proposal,record);
        const status = receiptStatus(record);
        await this.resolve(proposal, status, record, record.error);
      } catch (error) {
        const pmError = toPmError(error);
        await this.resolve(proposal, proposal.status==="executing" ? "unknown" : proposal.status, proposal.receipt, pmError);
      }
      return (await this.get(proposal.id))!;
  }

  private async expirePending(): Promise<void> {
    const proposals = await this.readAll();
    const expired = proposals.filter(
      (proposal) => proposal.status === "pending" && Date.now() > Date.parse(proposal.expiresAt),
    );
    if (expired.length === 0) return;
    await this.mutate((all) => {
      const now = new Date().toISOString();
      for (const proposal of all) {
        if (proposal.status !== "pending" || Date.now() <= Date.parse(proposal.expiresAt)) continue;
        proposal.status = "rejected";
        proposal.error = { code: "proposal_expired", message: "Proposal expired before approval." };
        proposal.resolvedAt = now;
      }
    });
    for (const proposal of expired) {
      await this.appendProposalCard({ ...proposal, status: "rejected" });
    }
  }


  private async resolve(
    proposal: PmWriteProposal,
    status: PmWriteProposalStatus,
    receipt: PmToolRecord | null,
    error: { code: string; message: string } | null,
  ): Promise<void> {
    let saved: PmWriteProposal | null = null;
    await this.mutate((proposals) => {
      const found = proposals.find((candidate) => candidate.id === proposal.id);
      if (!found) return;
      found.status = status;
      found.receipt = receipt;
      found.error = error;
      if (status === "rejected" && !error) found.decision = {kind:"rejected",at:new Date().toISOString()};
      found.resolvedAt = new Date().toISOString();
      saved = { ...found };
    });
    if (!saved) return;
    if (status === "succeeded" || status === "failed" || status === "unknown") {
      await appendCard(
        this.deps.paseo(),
        proposal.agentId,
        {
          ...PM_RECEIPT_CARD,
          data: { proposalId: proposal.id },
        },
      );
    } else {
      await this.appendProposalCard(saved);
    }
  }

  private async appendProposalCard(proposal: PmWriteProposal): Promise<void> {
    await appendCard(this.deps.paseo(), proposal.agentId, {
      ...PM_PROPOSAL_CARD,
      data: { proposalId: proposal.id },
    });
  }
}

export function proposalTargetLabel(target: PmTarget): string {
  return `${target.projectId ?? "workspace scope"}`;
}
