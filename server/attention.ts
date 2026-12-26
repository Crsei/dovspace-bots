import type { PluginServerContext } from "@getpaseo/plugin/server";
import { foldText, redactSecrets } from "../shared/activity";
import { attentionRpc, botDirectory, requestSummary, type AttentionSnapshot } from "../shared/attention";
import { BOT_LABEL, ROUTINE_LABEL, type Bot } from "../shared/bot";
import { REMOTE_PRIVATE_BOT_LABEL } from "../shared/execution-target";
import { ASKED_BY_LABEL } from "../shared/handoff";
import { PM_SCOPE_METADATA, PmScopeSchema, scopeAllows } from "../shared/pm";
import { displayPrivatePrompt } from "../shared/prompt";
import type { RoutineRecord } from "../shared/run";
import { TEAM_DISPATCH_LABEL, TEAM_ROOM_LABEL, teamRunScope } from "../shared/team-chat";
import { workKey, type WorkScope } from "../shared/work-scope";
import { inboxHandoffs } from "./bot-permissions";
import type { HandoffService } from "./handoffs";
import type { BotsHost } from "./host";
import type { RoutineScheduler } from "./routines";
import { TeamRooms } from "./team-chat";
import { trackedWorkRisks } from "./team-followup";
import type { WorkAccess } from "./work-scope";

type Unavailable = AttentionSnapshot["unavailable"][number];

export function routineIssues(bots: readonly Bot[], records: Record<string, RoutineRecord>) {
  const issues: AttentionSnapshot["routines"] = [];
  for (const bot of bots) {
    if (bot.archived) continue;
    for (const routine of bot.routines) {
      const run = records[routine.id]?.runs.findLast(r => r.botId === bot.id && r.routineId === routine.id);
      if (!run || run.status === "running") continue;
      const status = run.pmOperations.some(op => op.status === "unknown") ? "unknown" : run.status;
      if (status === "succeeded" || status === "canceled") continue;
      issues.push({ botId: bot.id, routineId: routine.id, startedAt: run.startedAt, status, agentId: run.agentId });
    }
  }
  return issues;
}

export async function roomConfirmations(rooms: TeamRooms, scope: WorkScope) {
  // Listing is read-only. In particular, opening the inbox must not mark a room read.
  const room = await rooms.snapshot(scope);
  const confirmations: AttentionSnapshot["confirmations"] = [];
  const covered = new Set<string>();
  const tracking = room.followup?.tracking;
  const now = Date.now();
  for (const work of room.works) {
    // Tracking enriches the original action, never duplicates or hides a required answer.
    const risks = tracking?.length ? trackedWorkRisks(work, tracking, now) : undefined;
    if (work.status !== "attention" && !risks?.length) continue;
    confirmations.push({ scope, recordId: `autonomy:${work.id}`, botId: work.ownerRef,
      topic: foldText(redactSecrets(work.goal), 120), task: foldText(redactSecrets(work.question ?? work.task?.title ?? ""), 120),
      ...(risks?.length && { risks }) });
  }
  for (const c of room.collaborations) {
    if (c.status !== "confirmation" && !room.jobs.some(j => j.collaborationId === c.id && j.unavailable)) continue;
    confirmations.push({ scope, recordId: c.id, botId: c.ownerRef, topic: foldText(redactSecrets(c.topic), 120), task: foldText(redactSecrets(c.task.title), 120) });
    covered.add(c.sourceRef);
  }
  for (const job of room.jobs) {
    const source = job.sources.at(-1)!;
    if (job.workId || (!job.unavailable && job.phase !== "unknown" && job.phase !== "confirmation") || covered.has(source)) continue;
    covered.add(source);
    confirmations.push({ scope, recordId: `message:${source}`, botId: job.botRef, topic: "", task: "" });
  }
  return confirmations;
}

export async function listAttention(host: BotsHost, rooms: TeamRooms, handoffs: HandoffService, scheduler: Pick<RoutineScheduler, "status">): Promise<AttentionSnapshot> {
  const values = await host.values();
  if (!values) throw new Error("Bot settings are unavailable.");
  const bots = new Map(values.bots.filter(bot => !bot.archived).map(bot => [bot.id, bot]));
  const scopes = new Map<string, WorkScope>();
  const result: AttentionSnapshot = { chats: [], handoffs: [], confirmations: [], routines: [], unavailable: [] };
  const unavailable = new Set<Unavailable>();
  const agents = new Map<string, { botId: string; scope: WorkScope | null; routineId?: string }>();
  const api = host.requirePaseo();

  for (const team of values.teams) {
    const lead = team.leadBotId && bots.get(team.leadBotId);
    if (!lead || !lead.pm.workspaceId) continue;
    for (const projectId of new Set(lead.pm.projectIds)) {
      const scope = { teamId: team.id, workspaceId: lead.pm.workspaceId, projectId };
      try {
        result.confirmations.push(...await roomConfirmations(rooms, scope));
        scopes.set(workKey(scope), scope);
      } catch { unavailable.add("teams"); }
    }
  }

  for (const bot of bots.values()) {
    try {
      const directory = botDirectory({ [BOT_LABEL]: bot.id }, options => api.agents.list(options));
      for await (const page of directory) for (const { agent } of page) {
        const labels = agent.labels;
        if (agent.archivedAt || agent.internal || labels[BOT_LABEL] !== bot.id || labels[REMOTE_PRIVATE_BOT_LABEL] || agents.has(agent.id)) continue;
        let scope: WorkScope | null = null;
        if (TEAM_ROOM_LABEL in labels || TEAM_DISPATCH_LABEL in labels) {
          const pm = PmScopeSchema.safeParse(agent.metadata?.[PM_SCOPE_METADATA]);
          if (!pm.success) continue;
          try { scope = teamRunScope(labels, pm.data); } catch { continue; }
          if (!scope || !scopes.has(workKey(scope)) || !scopeAllows(bot.pm, scope)) continue;
          const team = values.teams.find(t => t.id === labels[TEAM_ROOM_LABEL]);
          if (!team || (team.leadBotId !== bot.id && !team.memberIds.includes(bot.id))) continue;
        }
        agents.set(agent.id, { botId: bot.id, scope, routineId: labels[ROUTINE_LABEL] });
        if (!agent.pendingPermissions?.length) continue;
        // Team dispatch titles may be generated from internal transport instructions.
        const title = scope || labels[ASKED_BY_LABEL] ? "" : displayPrivatePrompt(agent.title ?? "", true);
        result.chats.push({ agentId: agent.id, botId: bot.id, scope, at: agent.updatedAt,
          ...requestSummary(agent.pendingPermissions, title) });
      }
    } catch { unavailable.add("chats"); unavailable.add("handoffs"); }
  }

  function* origins() {
    for (const scope of scopes.values()) yield { scope };
    for (const [agentId, agent] of agents) if (!agent.scope) yield { agentId };
  }
  const unreadable = () => unavailable.add("handoffs");
  try {
    for await (const approval of inboxHandoffs(origins(), unreadable)) {
      const agent = agents.get(approval.requesterAgentId);
      if (!agent || agent.botId !== approval.requesterBotId) continue;
      if (agent.scope ? !approval.room || workKey(approval.room) !== workKey(agent.scope) : approval.room) continue;
      try {
        // Resolve a lost dispatch acknowledgement against the existing offer ledger. Never re-offer it.
        const { status } = await handoffs.approval(approval.approvalId);
        if (status !== "pending" && status !== "dispatching") continue;
        result.handoffs.push({ approvalId: approval.approvalId, status, agentId: approval.requesterAgentId,
          botId: agent.botId, scope: agent.scope, targetBotId: approval.targetBotId });
      } catch { unreadable(); }
    }
  } catch { unreadable(); }

  if (values.bots.some(bot => !bot.archived && bot.routines.length)) {
    try {
      result.routines = routineIssues(values.bots, (await scheduler.status()).routines);
      for (const issue of result.routines) {
        const source = issue.agentId ? agents.get(issue.agentId) : undefined;
        if (source?.botId !== issue.botId || source.routineId !== issue.routineId || source.scope) issue.agentId = null;
      }
    } catch { unavailable.add("routines"); }
  }
  result.unavailable = [...unavailable];
  return result;
}

export function registerAttention(server: PluginServerContext, host: BotsHost, access: WorkAccess, handoffs: HandoffService, scheduler: RoutineScheduler) {
  const rooms = new TeamRooms(access);
  server.handle(attentionRpc, (_input, { paseo }) => {
    host.attach(paseo);
    return listAttention(host, rooms, handoffs, scheduler);
  });
}
