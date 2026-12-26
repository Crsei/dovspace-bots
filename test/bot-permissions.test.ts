import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT_LABEL, BotSchema, TeamSchema, type Team } from "../shared/bot";
import { attentionRpc } from "../shared/attention";
import { TEAM_DISPATCH_LABEL, TEAM_ROOM_LABEL } from "../shared/team-chat";
import { listAttention } from "../server/attention";
import { pluginDataPath } from "../server/bot-home";
import { TeamRooms } from "../server/team-chat";
import { HANDOFF_APPROVAL_CARD } from "../shared/bot-permissions";
import { ASKED_IN_LABEL, HANDOFF_REQUEST_METADATA } from "../shared/handoff";
import { PM_SCOPE_METADATA } from "../shared/pm";
import { HandoffService, type HandoffStart } from "../server/handoffs";
import type { StartChatInput } from "../server/chat";
import type { BotsHost, PaseoApi } from "../server/host";
import { hasPendingTeamHandoff, newHandoffApproval, saveHandoffApproval } from "../server/bot-permissions";

function handoffs() {
  const pm = { workspaceId: "workspace", projectIds: ["dates"], defaultProjectId: "dates", snapshotAt: "" };
  const requester = BotSchema.parse({ id: "lead", name: "Lead", provider: "test", createdAt: "", updatedAt: "", pm });
  const target = BotSchema.parse({ id: "reviewer", name: "Reviewer", provider: "test", createdAt: "", updatedAt: "", pm });
  type Agent = { id: string; labels: Record<string, string>; metadata: Record<string, unknown>; title: string; status: string; archivedAt?: string };
  const source = { id: "origin", labels: { [BOT_LABEL]: requester.id }, metadata: { [PM_SCOPE_METADATA]: pm }, title: "Weekly report", status: "idle" };
  const agents = new Map<string, Agent>([[source.id, source]]);
  const append = vi.fn(async (_item: unknown) => {});
  const send = vi.fn(async (_message: string, _options: { messageId: string }) => {});
  const waitForFinish = vi.fn(async () => {});
  const paseo = { agents: {
    ref: (id: string) => ({ refresh: async () => agents.has(id) ? { agent: agents.get(id) } : null,
      timeline: { append, refetch: async () => ({ entries: [] }) }, send, waitForFinish,
      setMetadata: async (patch: Record<string, unknown>) => Object.assign(agents.get(id)!.metadata, patch),
    }),
    list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
  } } as unknown as PaseoApi;
  const teams: Team[] = [];
  const host = { paseo, requirePaseo: () => paseo, values: async () => ({ bots: [requester, target], teams }),
    chatOf: async (id: string) => id === source.id ? { botId: requester.id, scope: pm, labels: source.labels } : null,
  } as unknown as BotsHost;
  const create = vi.fn(async (input: StartChatInput) => {
    await input.beforeCreate!();
    const id = input.agentId!;
    agents.set(id, { id, title: input.title!, status: "idle", labels: { [BOT_LABEL]: input.bot.id, ...input.labels },
      metadata: { ...input.metadata, [PM_SCOPE_METADATA]: input.scope } });
    return { agentId: id, workspaceId: "targetWorkspace" };
  });
  const live = vi.fn(async () => {});
  const service = () => new HandoffService(host, undefined, create, live);
  const start: HandoffStart = { caller: { bot: requester, agentId: source.id, scope: pm }, target, wait: true, notify: true, message: "Check the due dates." };
  return { requester, target, source, pm, agents, append, send, create, waitForFinish, live, service, start, teams, host };
}

async function queue(service: HandoffService, input: HandoffStart) {
  const result = await service.start(input);
  if (!("approvalId" in result)) throw new Error("The handoff launched without approval.");
  return result.approvalId;
}

describe("durable Bot handoff approval", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "dovspace-approval-"));
    vi.stubEnv("PASEO_HOME", home);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });

  it("finds only live chat and team requests, even with a damaged sibling approval", async () => {
    const { requester, target, source, pm, start, service, teams } = handoffs();
    const team = TeamSchema.parse({ id: "group", name: "Team", leadBotId: requester.id, memberIds: [target.id], createdAt: "", updatedAt: "" });
    teams.push(team);
    const privateId = await queue(service(), start);
    const damagedId = await queue(service(), { ...start, message: "Another request" });
    await writeFile(join(pluginDataPath(), "handoff-approvals", damagedId.slice(0, 32), `${damagedId}.json`), "{");
    const scope = { teamId: team.id, workspaceId: pm.workspaceId, projectId: pm.projectIds[0]! };
    const approval = newHandoffApproval({
      scope: pm, room: scope, requesterAgentId: "dispatch", requesterBotId: requester.id, requesterName: requester.name,
      targetBotId: target.id, targetName: target.name, offerKey: "f".repeat(64), message: "Internal dispatch instructions",
      followUpChatId: null, wait: false, notify: true,
    });
    await saveHandoffApproval(approval);
    const chat = { ...source, updatedAt: "2026-11-02T10:00:00Z", pendingPermissions: [
      { kind: "question", input: { text: "Private input" } }, { kind: "tool", name: "Internal tool" },
    ] };
    const teamChat = { ...chat, id: "dispatch", title: "Transport instructions",
      labels: { ...chat.labels, [TEAM_ROOM_LABEL]: team.id, [TEAM_DISPATCH_LABEL]: "dispatch" } };
    const api = { agents: {
      list: async ({ page }: { page: { cursor?: string } }) => page.cursor
        ? { entries: [{ agent: chat }, { agent: teamChat }], pageInfo: { nextCursor: null } }
        : { entries: [{ agent: { ...chat, id: "old", archivedAt: "yesterday" } }, { agent: { ...chat, id: "hidden", internal: true } },
          { agent: { ...chat, id: "foreign", labels: { [BOT_LABEL]: "someone-else" } } }], pageInfo: { nextCursor: "more" } },
      ref: (id: string) => ({ refresh: async () => ({ agent: id === teamChat.id ? teamChat : chat }) }),
    } };
    const host = { requirePaseo: () => api, values: async () => ({ bots: [requester, target], teams: [team] }) } as unknown as BotsHost;
    const require = async () => ({ team, lead: requester, members: [requester, target], pm });
    const unexpectedRead = async () => { throw new Error("Unexpected PM read"); };
    const rooms = new TeamRooms({ require, requireLive: require, task: unexpectedRead, knowledge: unexpectedRead, inspectKnowledge: unexpectedRead });
    const scheduler = { status: async () => { throw new Error("Unexpected routine read"); } };
    const read = async () => attentionRpc.output.parse(await listAttention(host, rooms, new HandoffService(host, rooms.access), scheduler));
    const snapshot = await read();
    expect(snapshot.unavailable).toEqual(["handoffs"]);
    expect(snapshot.chats).toMatchObject([
      { agentId: source.id, questions: 1, permissions: 1, scope: null },
      { agentId: teamChat.id, scope, title: "" },
    ]);
    expect(snapshot.handoffs.map(h => h.approvalId).sort()).toEqual([privateId, approval.approvalId].sort());
    expect(JSON.stringify(snapshot)).not.toMatch(/Transport instructions|Internal dispatch|Private input|Internal tool|Check the due dates/);
    requester.pm = { ...pm, projectIds: [] };
    const changed = await read();
    expect(changed.chats.map(c => c.agentId)).toEqual([source.id]);
    expect(changed.handoffs.map(h => h.approvalId)).toEqual([privateId]);
  });
  it("pins private approval to the original membership and never falls back to unrestricted delegation", async () => {
    const { teams, requester, target, service, start, create } = handoffs();
    const team = TeamSchema.parse({ id: "alpha", name: "Alpha", leadBotId: requester.id, memberIds: [target.id], createdAt: "", updatedAt: "" });
    teams.push(team);
    const id = await queue(service(), start);
    teams.push({ ...team, id: "beta" });
    await expect(service().start(start)).rejects.toThrow(/intended team room/);
    teams.shift();
    await expect(service().decideApproval(id, "approve")).rejects.toThrow(/membership changed/);
    teams.pop();
    await expect(service().decideApproval(id, "approve")).rejects.toThrow(/membership changed/);
    expect(create).not.toHaveBeenCalled();
  });

  it("lists only eligible teammates and the current room's duty, never another team's projects", async () => {
    const { teams, requester, target, source, pm, host } = handoffs();
    const team = TeamSchema.parse({ id: "current", name: "Current", leadBotId: requester.id, memberIds: [target.id],
      seats: [{ botId: target.id, duty: "Check dates" }], createdAt: "", updatedAt: "" });
    teams.push({ ...team, id: "other", seats: [{ botId: target.id, duty: "Private role", active: false }] }, team);
    target.pm = { ...pm, projectIds: ["dates", "other-project"] };
    const require = async () => ({ team, lead: requester, members: [requester, target], pm });
    const service = new HandoffService(host, { require, requireLive: require });
    expect(await service.targets(requester, source.id)).toEqual([]);
    Object.assign(source.labels, { [TEAM_ROOM_LABEL]: team.id, [TEAM_DISPATCH_LABEL]: source.id });
    expect(await service.targets(requester, source.id)).toMatchObject([{ id: target.id, title: "Check dates", pm: { projectIds: ["dates"] } }]);
    team.memberIds = [];
    expect(await service.targets(requester, source.id)).toEqual([]);
  });

  it("returns a durable approval without launching or waiting, and approves the saved request once", async () => {
    const { service, start, create, append, waitForFinish, live, pm } = handoffs();
    const id = await queue(service(), start);
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ ...HANDOFF_APPROVAL_CARD, data: { approvalId: id } }));
    expect(await queue(service(), { ...start, notify: false })).toBe(id);
    expect(create).not.toHaveBeenCalled();
    expect(waitForFinish).not.toHaveBeenCalled();

    const restarted = service();
    expect(await restarted.approval(id)).toMatchObject({ status: "pending", message: start.message, notify: true });
    const result = await restarted.decideApproval(id, "approve");
    expect(result).toMatchObject({ status: "dispatched", resultChatId: expect.any(String) });
    expect(live).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: pm.workspaceId, projectIds: pm.projectIds }));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ prompt: expect.stringContaining(start.message) }));
    expect(await service().decideApproval(id, "approve")).toEqual(result);
    expect(await queue(service(), start)).toBe(id);
    expect(create).toHaveBeenCalledTimes(1);
    expect(waitForFinish).not.toHaveBeenCalled();
  });

  it("never launches a rejected intent even when a later retry can delegate directly", async () => {
    const { service, start, requester, create } = handoffs();
    const id = await queue(service(), start);
    expect(await service().decideApproval(id, "reject")).toMatchObject({ status: "rejected" });
    requester.contactBots = "allow";
    expect(await service().decideApproval(id, "approve")).toMatchObject({ status: "rejected" });
    expect(await service().start({ ...start, notify: false, wait: false })).toMatchObject({ approvalId: id, text: expect.stringMatching(/rejected/) });
    expect(create).not.toHaveBeenCalled();
  });

  it("recognizes a launch whose acknowledgement was lost without offering it again", async () => {
    const { service, start, create } = handoffs();
    const id = await queue(service(), start);
    const launch = create.getMockImplementation()!;
    create.mockImplementationOnce(async (input) => {
      await launch(input);
      throw new Error("lost acknowledgement");
    });
    await expect(service().decideApproval(id, "approve")).rejects.toThrow(/lost acknowledgement/);
    const recovered = await service().approval(id);
    expect(recovered).toMatchObject({ status: "dispatched", resultChatId: expect.any(String) });
    expect(await service().decideApproval(id, "approve")).toEqual(recovered);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("does not hold a finished team run indefinitely for a human decision", async () => {
    const { start, requester, target, pm } = handoffs();
    const scope = { teamId: "team", workspaceId: pm.workspaceId, projectId: pm.projectIds[0]! };
    const approval = newHandoffApproval({
      scope: pm, room: scope, requesterAgentId: start.caller.agentId, requesterBotId: requester.id, requesterName: requester.name,
      targetBotId: target.id, targetName: target.name, offerKey: "a".repeat(64), message: start.message, followUpChatId: null,
      wait: false, notify: true,
    });
    await saveHandoffApproval(approval);
    expect(await hasPendingTeamHandoff(scope, start.caller.agentId, Date.now())).toBe(true);
    await saveHandoffApproval({ ...approval, expiresAt: Date.now() - 1 });
    expect(await hasPendingTeamHandoff(scope, start.caller.agentId, Date.now())).toBe(false);
  });

  it("rechecks policy, the chat origin, and PM scope before dispatching", async () => {
    const { service, start, requester, source, target, live, create, agents } = handoffs();
    const id = await queue(service(), start);
    requester.contactBots = "off";
    await expect(service().decideApproval(id, "approve")).rejects.toThrow(/may not contact/);
    requester.contactBots = "ask";
    target.archived = true;
    await expect(service().decideApproval(id, "approve")).rejects.toThrow(/not a teammate/);
    target.archived = false;
    agents.get(source.id)!.archivedAt = "now";
    await expect(service().decideApproval(id, "approve")).rejects.toThrow(/may not delegate/);
    delete agents.get(source.id)!.archivedAt;
    expect(create).not.toHaveBeenCalled();
    live.mockRejectedValueOnce(new Error("Project access revoked"));
    await expect(service().decideApproval(id, "approve")).rejects.toThrow(/revoked/);
    expect(agents.size).toBe(1);
    expect(await service().approval(id)).toMatchObject({ status: "pending" });
  });

  it("asks again for a follow-up and never sends it twice", async () => {
    const { service, start, send, agents } = handoffs();
    const initial = await queue(service(), start);
    const { resultChatId } = await service().decideApproval(initial, "approve");
    const next = { ...start, chatId: resultChatId!, message: "Please include the due date month.", notify: false };
    const id = await queue(service(), next);
    expect(send).not.toHaveBeenCalled();
    const handoff = agents.get(resultChatId!)!;
    handoff.labels[ASKED_IN_LABEL] = "different-origin";
    await expect(service().decideApproval(id, "approve")).rejects.toThrow(/only continue/);
    expect(send).not.toHaveBeenCalled();
    handoff.labels[ASKED_IN_LABEL] = start.caller.agentId;
    expect(await service().decideApproval(id, "approve")).toMatchObject({ status: "dispatched", resultChatId });
    expect(await service().decideApproval(id, "approve")).toMatchObject({ status: "dispatched", resultChatId });
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(next.message), { messageId: expect.any(String) });
    expect(handoff.metadata[HANDOFF_REQUEST_METADATA]).toMatchObject({ notify: false });
  });
});
