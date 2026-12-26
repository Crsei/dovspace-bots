import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { redactSecrets } from "../shared/activity";
import { BOT_LABEL } from "../shared/bot";
import {
  HANDOFF_APPROVAL_CARD, HandoffApprovalRefSchema, handoffApprovalDecideRpc, handoffApprovalGetRpc, handoffApprovalsListRpc,
  mcpPermissionId, preapprovableMcpTools, type HandoffApprovalView,
} from "../shared/bot-permissions";
import { PmScopeSchema, PM_TOOL_SERVER } from "../shared/pm";
import { WorkScopeSchema, workKey, type WorkScope } from "../shared/work-scope";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, ensureRealDirectory, readRegularText } from "./files";
import type { HandoffService } from "./handoffs";
import type { BotsHost, PaseoApi } from "./host";

const ApprovalSchema = HandoffApprovalRefSchema.extend({
  version: z.literal(1),
  requesterBotId: z.string(), requesterAgentId: z.string(), requesterName: z.string(),
  targetBotId: z.string(), targetName: z.string(),
  room: WorkScopeSchema.nullable(),
  privateOrigin: z.string().optional(),
  scope: PmScopeSchema,
  offerKey: z.string().regex(/^[a-f0-9]{64}$/),
  message: z.string().min(1).max(20_000), followUpChatId: z.string().nullable(),
  wait: z.boolean(), notify: z.boolean(),
  expiresAt: z.number().nullable(),
  decision: z.discriminatedUnion("status", [
    z.object({ status: z.literal("pending") }),
    z.object({ status: z.literal("rejected") }),
    z.object({ status: z.literal("dispatching") }),
    z.object({ status: z.literal("dispatched"), chatId: z.string(), dispatchedAt: z.number() }),
  ]),
});
export type HandoffApproval = z.infer<typeof ApprovalSchema>;
type ApprovalOrigin = { agentId: string } | { scope: WorkScope };
const TEAM_APPROVAL_MS = 15 * 60_000;
const MAX_APPROVAL_BYTES = 256 * 1024;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const namespace = (origin: ApprovalOrigin) => digest("agentId" in origin ? ["agent", origin.agentId] : ["room", workKey(origin.scope)]).slice(0, 32);

/** A changed scope or delivery preference must not make an exact rejected request eligible again. */
export function handoffApprovalId(intent: Pick<HandoffApproval, "requesterBotId" | "requesterAgentId" | "targetBotId" | "message" | "followUpChatId" | "room">) {
  return namespace(intent.room ? { scope: intent.room } : { agentId: intent.requesterAgentId })
    + digest([intent.requesterBotId, intent.requesterAgentId, intent.targetBotId, intent.followUpChatId, intent.message]).slice(0, 32);
}

async function approvalDirectory(key: string) {
  const root = pluginDataPath();
  const dir = join(root, "handoff-approvals", key);
  await ensureRealDirectory(root, dir);
  return dir;
}

export async function readHandoffApproval(approvalId: string): Promise<HandoffApproval | null> {
  HandoffApprovalRefSchema.parse({ approvalId });
  const dir = await approvalDirectory(approvalId.slice(0, 32));
  const text = await readRegularText(join(dir, `${approvalId}.json`), MAX_APPROVAL_BYTES);
  if (text === null) return null;
  const saved = ApprovalSchema.parse(JSON.parse(text));
  if (approvalId !== saved.approvalId || approvalId !== handoffApprovalId(saved)) throw new Error("This handoff approval could not be verified.");
  return saved;
}

export async function saveHandoffApproval(approval: HandoffApproval): Promise<void> {
  const { approvalId } = ApprovalSchema.parse(approval);
  const dir = await approvalDirectory(approvalId.slice(0, 32));
  const data = JSON.stringify(approval);
  if (Buffer.byteLength(data) > MAX_APPROVAL_BYTES) throw new Error("This handoff request is too large to save.");
  await atomicWrite(join(dir, `${approvalId}.json`), data);
}

export function newHandoffApproval(input: Omit<HandoffApproval, "approvalId" | "version" | "decision" | "expiresAt">): HandoffApproval {
  return { ...input, approvalId: handoffApprovalId(input), version: 1,
    expiresAt: input.room ? Date.now() + TEAM_APPROVAL_MS : null, decision: { status: "pending" } };
}

export function handoffApprovalStatus(approval: HandoffApproval): HandoffApprovalView["status"] {
  return approval.decision.status === "pending" && approval.expiresAt !== null && Date.now() >= approval.expiresAt
    ? "expired" : approval.decision.status;
}

export async function* listHandoffApprovals(origin: ApprovalOrigin, onUnreadable?: () => void): AsyncGenerator<HandoffApproval> {
  const key = namespace(origin);
  const directory = await approvalDirectory(key);
  for (const name of await readdir(directory)) {
    if (!name.startsWith(key) || !/^[a-f0-9]{64}\.json$/.test(name)) continue;
    let approval: HandoffApproval | null;
    try { approval = await readHandoffApproval(name.slice(0, -5)); }
    catch (error) {
      if (!onUnreadable) throw error;
      onUnreadable();
      continue;
    }
    if (approval && ("agentId" in origin ? !approval.room && approval.requesterAgentId === origin.agentId
      : approval.room && workKey(approval.room) === workKey(origin.scope))) yield approval;
  }
}

/** Only visit existing namespaces for verified chats and rooms. Don't create an
 * empty folder per historical agent just to discover there are no approvals. */
export async function* inboxHandoffs(origins: Iterable<ApprovalOrigin>, onUnreadable: () => void) {
  const root = pluginDataPath();
  const directory = join(root, "handoff-approvals");
  await ensureRealDirectory(root, directory);
  const keys = new Set(await readdir(directory));
  if (!keys.size) return;
  for (const origin of origins) {
    if (!keys.delete(namespace(origin))) continue;
    try {
      for await (const approval of listHandoffApprovals(origin, onUnreadable)) {
        const status = handoffApprovalStatus(approval);
        if (status === "pending" || status === "dispatching") yield approval;
      }
    } catch { onUnreadable(); }
    if (!keys.size) return;
  }
}

/** Pending human decisions are not ongoing MCP requests, but keep a current team run from finalizing. */
export async function hasPendingTeamHandoff(scope: WorkScope, agentId: string, checkedAt: number): Promise<boolean> {
  for await (const approval of listHandoffApprovals({ scope })) {
    if (approval.requesterAgentId !== agentId) continue;
    const decision = approval.decision;
    if (handoffApprovalStatus(approval) === "pending" ||
        (decision.status === "dispatching" && approval.expiresAt !== null && Date.now() < approval.expiresAt) ||
        (decision.status === "dispatched" && decision.dispatchedAt >= checkedAt)) return true;
  }
  return false;
}

export function handoffApprovalView(approval: HandoffApproval): HandoffApprovalView {
  return {
    approvalId: approval.approvalId, status: handoffApprovalStatus(approval), requesterName: approval.requesterName,
    targetName: approval.targetName, message: redactSecrets(approval.message), scope: approval.scope,
    followUpChatId: approval.followUpChatId, notify: approval.notify,
    resultChatId: approval.decision.status === "dispatched" ? approval.decision.chatId : null,
  };
}

export async function publishHandoffApproval(paseo: PaseoApi, approval: HandoffApproval): Promise<void> {
  try {
    await paseo.agents.ref(approval.requesterAgentId).timeline.append({
      type: "plugin", id: `handoff-approval:${approval.approvalId}`, ...HANDOFF_APPROVAL_CARD,
      data: { approvalId: approval.approvalId },
    });
  } catch {
    // The card is also discoverable from its durable record if appending fails.
    console.warn("dovspace-bots: a handoff approval timeline card could not be displayed");
  }
}

const mountedAgents = new WeakMap<BotsHost, Map<string, string>>();

/** Only sessions with this plugin's real relay mount can use its tool grants. */
export function recordBotPermissionMount(host: BotsHost, agentId: string, botId: string): void {
  let agents = mountedAgents.get(host);
  if (!agents) mountedAgents.set(host, agents = new Map());
  agents.set(agentId, botId);
}

export function registerBotPermissions(server: PluginServerContext, host: BotsHost, handoffs: HandoffService): void {
  server.handle(handoffApprovalGetRpc, ({ approvalId }, { paseo }) => {
    host.attach(paseo);
    return handoffs.approval(approvalId);
  });
  server.handle(handoffApprovalDecideRpc, ({ approvalId, decision }, { paseo }) => {
    host.attach(paseo);
    return handoffs.decideApproval(approvalId, decision);
  });
  server.handle(handoffApprovalsListRpc, (origin, { paseo }) => {
    host.attach(paseo);
    return handoffs.approvals(origin);
  });
  server.addHook("agent.close.after", async ({ agent }) => { mountedAgents.get(host)?.delete(agent.id); });
  server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
    if (request.provider !== "claude" || request.kind !== "tool") return;
    const tool = preapprovableMcpTools.find((candidate) => request.name === `mcp__${PM_TOOL_SERVER}__${candidate}`);
    const botId = mountedAgents.get(host)?.get(agent.id);
    if (!tool || !botId) return;
    const ref = paseo.agents.ref(agent.id);
    const snapshot = await ref.refresh();
    if (!snapshot || snapshot.agent.archivedAt || snapshot.agent.labels[BOT_LABEL] !== botId) return;
    const bot = await host.bot(botId);
    if (!bot || bot.archived || bot.provider !== "claude" || !bot.alwaysAllow?.includes(mcpPermissionId(tool))) return;
    // One pending native request only; no persistent provider approval or permission update is written.
    await ref.respondToPermission({ requestId: request.id, response: { behavior: "allow" } });
  });
}
