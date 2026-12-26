import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "../shared/bot";
import type { PmToolRecord } from "../shared/pm";
import { ProposalService } from "../server/proposals";
import type { PmBridge } from "../server/pm/bridge";
import type { PaseoApi } from "../server/timeline";
import { pluginDataPath } from "../server/bot-home";
import { PmHttpError } from "../server/pm/connection";

const previousHome = process.env.PASEO_HOME;
let home = "";
let nextRecord: PmToolRecord;
let writeCalls: { name: string; operationId?: string; target: unknown }[];
let reconcileRecord: PmToolRecord;
let localPm: boolean;

const previousNow = new Date("2026-11-29T09:00:00.000Z");

function bot(): Bot {
  return {
    id: "bot-1",
    name: "PM Bot",
    title: "",
    description: "",
    avatar: { seed: "bot", style: "pixel", palette: null, shape: "circle", imageUrl: null },
    provider: "claude",
    model: null,
    modeId: null,
    thinkingOptionId: null,
    soul: "",
    pm: { workspaceId: "ws-1", projectIds: ["PRJ-1"], defaultProjectId: "PRJ-1", snapshotAt: previousNow.toISOString() },
    writeMode: "propose",
    skillIds: [],
    contactBots: "ask",
    routines: [],
    playbooks: [],
    pinned: false,
    archived: false,
    createdAt: previousNow.toISOString(),
    updatedAt: previousNow.toISOString(),
  };
}

function service(currentBot = bot(), writeError?:Error): ProposalService {
  const bridge = {
    connection: async () => ({ socketPath: localPm ? "/local/pm.sock" : undefined }),
    tools: async () => ({
      connection: {},
      tools: [
        {
          name: "pm_update_task",
          description: "update",
          write: true,
          capabilities: [],
          available: true,
          denyReason: null,
          scope: "project",
          inputSchema: {type:"object",properties:{target:{type:"object"},arguments:{type:"object",required:["id","revision"],properties:{id:{type:"string"},revision:{type:"string"},title:{type:"string"}},additionalProperties:false}},required:["target","arguments"]},
        },
        {
          name: "pm_query",
          description: "read",
          write: false,
          capabilities: [],
          available: true,
          denyReason: null,
          scope: "project",
        },
      ],
    }),
    write: async (
      _scope: unknown,
      _mode: unknown,
      name: string,
      _args: unknown,
      _project: unknown,
      options: { operationId?: string } = {},
    ) => {
      writeCalls.push({ name, ...(options.operationId ? { operationId: options.operationId } : {}), target: _project });
      if (writeError) throw writeError;
      return { record: nextRecord, tool: {}, target: { workspaceId: "ws-1", projectId: "PRJ-1" } };
    },
    reconcile: async () => reconcileRecord,
  } as unknown as PmBridge;
  return new ProposalService({
    bridge,
    readBot: async (id) => (id === "bot-1" ? currentBot : null),
    paseo: () => null as PaseoApi | null,
  });
}

function succeeded(operationId = "op"): PmToolRecord {
  return {
    operationId,
    name: "pm_update_task",
    status: "succeeded",
    result: { ok: true },
    error: null,
    commandIds: ["cmd-1"],
  };
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(previousNow);
  home = await mkdtemp(join(tmpdir(), "dovspace-bots-proposals-"));
  process.env.PASEO_HOME = home;
  writeCalls = [];
  nextRecord = succeeded();
  reconcileRecord = succeeded();
  localPm = false;
});
afterEach(async () => {
  vi.useRealTimers();
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

async function create(overrides: { projectId?: string | null; summary?: string } = {}) {
  return service().create({
    bot: bot(),
    agentId: "agent-1",
    name: "pm_update_task",
    args: { id: "TSK-1", revision: "a".repeat(64), title: "New title" },
    summary: overrides.summary ?? "Rename task",
    preview: null,
    projectId: overrides.projectId === undefined ? "PRJ-1" : overrides.projectId,
  });
}

describe("PM write proposals", () => {
  it("returns one receipt for concurrent local saves and rejects a changed retry", async () => {
    localPm = true;
    const s = service();
    const operationId = "8793cc3a-27cc-8ccd-af9b-78b060582c35";
    nextRecord = succeeded(operationId);
    const input = {
      bot: bot(), agentId: "agent-1", scope: bot().pm, name: "pm_update_task", projectId: "PRJ-1",
      args: { id: "TSK-1", revision: "a".repeat(64), title: "Weekly report" }, operationId,
      connection: { baseUrl: "http://localhost", token: null, cookie: null, configured: true, credentialError: null, socketPath: "/local/pm.sock" },
    };
    const [first, duplicate] = await Promise.all([s.executeDirect(input), s.executeDirect(input)]);
    expect(duplicate.id).toBe(first.id);
    expect(first.status).toBe("succeeded");
    await expect(service().executeDirect(input)).resolves.toMatchObject({ id: first.id, status: "succeeded" });
    await expect(s.executeDirect({ ...input, args: { ...input.args, title: "Something else" } })).rejects.toThrow("different change");
    expect(writeCalls).toHaveLength(1);
  });

  it("does not send an old pending request to the local PM instance", async () => {
    const proposal = await create();
    localPm = true;
    await expect(service().approve(proposal.id)).rejects.toThrow("Local PM does not submit saved approval requests.");
    await expect(service().get(proposal.id)).resolves.toMatchObject({ status: "pending" });
    expect(writeCalls).toEqual([]);
  });

  it("rejects malformed changes without creating an approval or contacting the write endpoint",async()=>{
    const s=service();
    await expect(s.create({bot:bot(),agentId:"agent-1",name:"pm_update_task",args:{body:"incorrect"},summary:"Edit task",preview:null,projectId:"PRJ-1"})).rejects.toThrow(/required arguments/);
    expect(await s.list()).toEqual([]);expect(writeCalls).toHaveLength(0);
  });
  it("serializes two approvals against one PM operation",async()=>{
    const p=await create(),s=service();
    nextRecord=succeeded(p.operationId);
    await Promise.all([s.approve(p.id),s.approve(p.id)]);
    expect(writeCalls).toHaveLength(1);
    expect((await s.get(p.id))?.decision?.kind).toBe('approved');
  });

  it("checks the original receipt after interruption, without another dispatch",async()=>{
    const p=await create(), path=join(pluginDataPath(),"proposals.json");
    const file=JSON.parse(await readFile(path,"utf8"));
    file.proposals[0].status='executing'; await writeFile(path,JSON.stringify(file));
    reconcileRecord=succeeded(p.operationId);
    const restarted=service();
    await restarted.recover();
    expect(await restarted.approve(p.id)).toMatchObject({status:"succeeded",operationId:p.operationId});
    expect(writeCalls).toHaveLength(0);
  });

  it("refuses removed scope on approval and re-proposal",async()=>{
    const p=await create(),revoked=bot();revoked.pm.projectIds=[];
    await expect(service(revoked).approve(p.id)).rejects.toThrow(/permission/);
    expect(writeCalls).toHaveLength(0);
    nextRecord={...succeeded(p.operationId),status:"failed",certainty:{dispatch:"not_sent"}};
    await service().approve(p.id);
    await expect(service(revoked).retry(p.id)).rejects.toThrow(/permission/);
  });

  it("treats HTTP rejection without a matching PM record as unknown",async()=>{
    const p=await create(), s=service(bot(), new PmHttpError("not confirmed",403,"denied",null));
    expect((await s.approve(p.id)).status).toBe("unknown");
    await expect(s.retry(p.id)).rejects.toThrow(/reconciled/);
    expect(writeCalls).toHaveLength(1);
  });

  it("refuses a receipt for another operation and an unknown file version",async()=>{
    const p=await create();nextRecord=succeeded(crypto.randomUUID());
    expect((await service().approve(p.id)).status).toBe("unknown");
    const path=join(pluginDataPath(),"proposals.json"),future=JSON.stringify({version:2,proposals:[p]});
    await writeFile(path,future);
    await expect(service().approve(p.id)).rejects.toThrow();
    expect(await readFile(path,'utf8')).toBe(future);
  });
  it("will not re-propose a legacy not_sent receipt for a different operation",async()=>{
    const proposal=await create();
    const receipt={operationId:crypto.randomUUID(),name:proposal.toolName,status:"failed",error:null,result:null,certainty:{dispatch:"not_sent",evidence:"local_rejection"}};
    const path=join(pluginDataPath(),"proposals.json");
    await writeFile(path,JSON.stringify({proposals:[{...proposal,status:"failed",receipt}]}));
    await expect(service().retry(proposal.id)).rejects.toThrow(/original/);
    expect(await service().list()).toHaveLength(1);
    expect(writeCalls).toHaveLength(0);
  });
  it("creates a pending proposal without writing", async () => {
    const proposal = await create();
    expect(proposal.status).toBe("pending");
    expect(writeCalls).toHaveLength(0);
    await expect(service().list()).resolves.toHaveLength(1);
  });

  it("approves with the stored operation id and records the receipt", async () => {
    const proposal = await create();
    nextRecord = succeeded(proposal.operationId);
    const approved = await service().approve(proposal.id);
    expect(approved.status).toBe("succeeded");
    expect(approved.receipt?.commandIds).toEqual(["cmd-1"]);
    expect(writeCalls[0]!.operationId).toBe(proposal.operationId);
  });

  it("rejects without writing", async () => {
    const proposal = await create();
    const rejected = await service().reject(proposal.id);
    expect(rejected.status).toBe("rejected");
    expect(writeCalls).toHaveLength(0);
  });

  it("keeps a possibly-sent failure unknown and reconciles it", async () => {
    const proposal = await create();
    nextRecord = {
      operationId: proposal.operationId,
      name: "pm_update_task",
      status: "failed",
      result: null,
      error: { code: "connection_lost", message: "timed out" },
      certainty: { dispatch: "possibly_sent", evidence: "unresolved" },
    };
    const approved = await service().approve(proposal.id);
    expect(approved.status).toBe("unknown");
    reconcileRecord = succeeded(proposal.operationId);
    const reconciled = await service().reconcile(proposal.id);
    expect(reconciled.status).toBe("succeeded");
    expect(writeCalls).toHaveLength(1);
  });

  it("does not retry an unknown proposal on approve", async () => {
    const proposal = await create();
    nextRecord = {
      operationId: proposal.operationId,
      name: "pm_update_task",
      status: "unknown",
      result: null,
      error: { code: "agent_tool_outcome_unknown", message: "unknown" },
    };
    await service().approve(proposal.id);
    await expect(service().approve(proposal.id)).rejects.toThrow(/Reconcile/);
    expect(writeCalls).toHaveLength(1);
  });

  it("retries a proven-unsent failure as a new proposal", async () => {
    const proposal = await create();
    nextRecord = {
      operationId: proposal.operationId,
      name: "pm_update_task",
      status: "failed",
      result: null,
      error: { code: "agent_tool_pre_dispatch_rejection", message: "rejected" },
      certainty: { dispatch: "not_sent", evidence: "local_rejection" },
    };
    const failed = await service().approve(proposal.id);
    expect(failed.status).toBe("failed");
    const retried = await service().retry(proposal.id);
    expect(retried.id).not.toBe(proposal.id);
    expect(retried.status).toBe("pending");
    expect(retried.operationId).not.toBe(proposal.operationId);
    expect((await service().retry(proposal.id)).id).toBe(retried.id);
  });

  it("refuses to retry an unknown result", async () => {
    const proposal = await create();
    nextRecord = {
      operationId: proposal.operationId,
      name: "pm_update_task",
      status: "unknown",
      result: null,
      error: { code: "agent_tool_outcome_unknown", message: "unknown" },
    };
    const unknown = await service().approve(proposal.id);
    expect(unknown.status).toBe("unknown");
    await expect(service().retry(proposal.id)).rejects.toThrow(/reconciled/);
  });

  it("expires a pending proposal after 24 hours", async () => {
    const proposal = await create();
    vi.setSystemTime(new Date(previousNow.getTime() + 25 * 60 * 60 * 1000));
    const listed = await service().list();
    expect(listed[0]).toMatchObject({ id: proposal.id, status: "rejected" });
    expect(listed[0]!.error?.code).toBe("proposal_expired");
  });

  it("uses the bot's default project when the tool leaves the project blank", async () => {
    const proposal = await create({ projectId: null });
    expect(proposal.target.projectId).toBe("PRJ-1");
  });

  it("rejects a read tool as a proposal", async () => {
    await expect(
      service().create({
        bot: bot(),
        agentId: "agent-1",
        name: "pm_query",
        args: {},
        summary: "read",
        preview: null,
        projectId: "PRJ-1",
      }),
    ).rejects.toThrow(/not a write tool/);
  });
});
