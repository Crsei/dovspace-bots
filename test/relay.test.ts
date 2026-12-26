import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Bot } from "../shared/bot";
import { Relay } from "../server/relay";
import { PmBridge } from "../server/pm/bridge";
import { ToolCatalog } from "../server/pm/catalog";
import { ProposalService } from "../server/proposals";
import type { RoutineScheduler } from "../server/routines";
import type { HandoffService } from "../server/handoffs";
import type { BotsHost } from "../server/host";
import { discoverProjects } from "../server/pm/client";
import { EMPTY_PM_SCOPE } from "../shared/pm";
import { projectItems } from "../server/workspace-overview";
import { resolveChatTarget } from "../server/chat-target";
import { connectionFor, startFakePm, type FakePm } from "./fake-pm";

let pm: FakePm;
let relay: Relay;
const suggest = vi.fn(async (_origin: unknown, _decision: unknown) => "suggested");
let mounted: { url: string; headers: Record<string, string> };
let received: unknown[];

function bot(): Bot {
  const now = new Date().toISOString();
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
    pm: { workspaceId: "ws-1", projectIds: ["PRJ-1"], defaultProjectId: "PRJ-1", snapshotAt: now },
    writeMode: "propose",
    skillIds: [],
    contactBots: "ask",
    routines: [],
    playbooks: [],
    pinned: false,
    archived: false,
    createdAt: now,
    updatedAt: now,
  };
}

async function rpc(message: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(mounted.url, {
    method: "POST",
    headers: { ...mounted.headers, "content-type": "application/json" },
    body: JSON.stringify(message),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

beforeEach(async () => {
  pm = await startFakePm();
  received = [];
  const activeBot = bot();
  const host = {
    bot: async () => activeBot,
    paseo: null,
    values: async () => ({ bots: [activeBot], pmBaseUrl: pm.baseUrl }),
    requirePaseo: () => {
      throw new Error("no paseo");
    },
  } as unknown as BotsHost;
  const proposals = {
    list: async () => [],
    create: async ({ name, projectId }: Parameters<ProposalService["create"]>[0]) => ({
      id: "prop-1", operationId: "op-1", status: "pending", toolName: name,
      target: { workspaceId: activeBot.pm.workspaceId, projectId: projectId ?? activeBot.pm.defaultProjectId },
    }),
    reconcile: async () => ({}),
  } as unknown as ProposalService;
  const scheduler = {
    status: async () => ({ scheduler: false, timeZone: "UTC", error: null, routines: {} }),
  } as unknown as RoutineScheduler;
  const handoffs = {
    targets: async () => [],
    start: async () => {
      throw new Error("no handoffs in this test");
    },
    check: async () => {
      throw new Error("no handoffs in this test");
    },
  } as unknown as HandoffService;
  const bridge = new PmBridge(new ToolCatalog(), async () => connectionFor(pm.baseUrl));
  suggest.mockClear();
  relay = new Relay({ host, bridge, proposals, handoffs, scheduler: () => scheduler,
    coding: { suggest } as unknown as import("../server/coding").CodingService });
  mounted = await relay.mount("bot-1", "agent-1", activeBot.pm, "propose");
});

afterEach(async () => {
  relay.stop();
  await pm.close();
});

describe("loopback MCP relay", () => {
  it("only offers a proposal on opted-in private turns and never takes target authority from the model", async () => {
    const name = "suggest_coding_work";
    const list = async () => JSON.stringify((await rpc({jsonrpc:"2.0",id:1,method:"tools/list"})).body.result);
    expect(await list()).not.toContain(name);
    mounted = await relay.mount("bot-1","agent-1",EMPTY_PM_SCOPE,"read",undefined,undefined,undefined,undefined,true);
    expect(await list()).toContain(name);
    const args = {action:"propose_coding",targetRef:null,existingWorkRef:null,task:"Fix dates",constraints:["No commits"],
      acceptance:[],requestedActions:["edit"],question:null,reason:"Requested a code change"};
    const call = (input:unknown)=>rpc({jsonrpc:"2.0",id:2,method:"tools/call",params:{name,arguments:input}});
    await call({...args, directory:"/tmp", approved:true});
    expect(suggest).not.toHaveBeenCalled();
    await call(args);
    expect(suggest).toHaveBeenCalledWith({botId:"bot-1",agentId:"agent-1"},args);
    suggest.mockResolvedValueOnce("stop");
    const stop = await call({...args,action:"stop"});
    expect(JSON.stringify(stop.body.result)).toContain("尚未发送停止请求");
    suggest.mockResolvedValueOnce("status:review");
    const progress = await call({...args,action:"status"});
    expect(JSON.stringify(progress.body.result)).toContain("Verified work status: review");
    mounted = await relay.mount("bot-1","room",EMPTY_PM_SCOPE,"read",undefined,undefined,undefined,"room",true);
    expect(await list()).not.toContain(name);
    await call(args);
    expect(suggest).toHaveBeenCalledTimes(3);
  });

  it("refreshes a pinned task after a decision is retired without exposing a different task or a general chat", async () => {
    const ask = (args: unknown) => rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "read_task_decisions", arguments: args } });
    pm.decisions = [{ id: "4a03762a-b8c8-4b62-9cab-392a28484137", version: 2, state: "approved", title: "Visitor", choice: "Trial", summary: "Write offline", rationale: "Quick entry" }];
    expect(JSON.stringify((await ask({})).body)).not.toContain("Write offline");
    mounted = await relay.mount("bot-1", "linked-task", bot().pm, "read", undefined, undefined, "TASK-1");
    expect(JSON.stringify((await ask({})).body)).toContain("Write offline");
    expect(JSON.stringify((await ask({ taskId: "TASK-2" })).body)).not.toContain("Write offline");
    pm.decisions = [];
    const current = JSON.stringify((await ask({})).body);
    expect(current).toContain("[]");
    expect(current).not.toContain("Write offline");
  });

  it("limits progress proposals to this linked task and its own confirmed operations", async () => {
    const propose = async (taskId: string, previous: object | null = null) => JSON.stringify((await rpc({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "propose_pm_write", arguments: {
        name: "pm_report_progress", summary: "Testing", arguments: { projectId: "PRJ-1", taskId, stage: "checking", summary: "Testing", next: null, previous },
      } },
    })).body);
    expect(await propose("TASK-1")).toContain("linked task");
    mounted = await relay.mount("bot-1", "task-reader", bot().pm, "propose", undefined, undefined, "TASK-1");
    expect(await propose("TASK-2")).toContain("linked task");
    expect(await propose("TASK-1", { operationId: "foreign" })).toContain("confirmed progress receipt");
    expect(await propose("TASK-1")).toContain("must approve");
  });

  it("offers assistant tools without advertising unconfigured project reads or writes", async () => {
    mounted = await relay.mount("bot-1", "chat-only", EMPTY_PM_SCOPE, "propose");
    const response = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const names = z.object({ tools: z.array(z.object({ name: z.string() })) }).parse(response.body.result).tools.map(t => t.name);
    expect(names).toContain("propose_bot_setup");
    expect(names).not.toContain("pm_query");
    expect(names).not.toContain("propose_pm_write");
    expect(names).not.toContain("check_pm_receipt");
  });

  it("scopes all pages of records, ignores archived tasks and refuses repeated cursors", async () => {
    const bridge = new PmBridge(new ToolCatalog(), async () => connectionFor(pm.baseUrl));
    let loop = false;
    pm.callHandler = body => {
      const { after } = z.object({ after: z.string().nullable() }).parse(body.arguments);
      const task = { id: after ? "TSK-2" : "TSK-1", entity: "work_item", projectId: "PRJ-1", title: after ? "Two" : "One" };
      return { status: 200, body: { operationId: body.operationId, name: body.name, status: "succeeded",
        result: { items: [task, { ...task, projectId: "PRJ-2" }, { ...task, archived: true }, { ...task, entity: "document" }], nextCursor: !after || loop ? "TSK-1" : null } } };
    };
    expect((await projectItems(bridge, bot().pm, "PRJ-1", "work_item")).map(item => item.title)).toEqual(["One", "Two"]);
    loop = true;
    await expect(projectItems(bridge, bot().pm, "PRJ-1", "work_item")).rejects.toThrow("repeated");
    await expect(resolveChatTarget(bridge, connectionFor(pm.baseUrl), bot(), { workspaceId: "ws-1", projectId: "PRJ-2" })).rejects.toThrow("no longer available");
  });

  it("lists PM reads and native proposal tools in propose mode", async () => {
    const response = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const result = response.body.result as { tools: { name: string }[] };
    const names = result.tools.map((tool) => tool.name);
    expect(names).toContain("pm_query");
    expect(names).not.toContain("pm_update_task");
    expect(names).toContain("propose_pm_write");
    expect(names).toContain("check_pm_receipt");
  });

  it("denies private tools to rooms even for direct calls and prevents a handoff from delegating again", async () => {
    for (const kind of ["room", "handoff"] as const) {
      mounted = await relay.mount("bot-1", kind, bot().pm, "propose", undefined, undefined, undefined, kind);
      const { body } = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const names = z.object({ tools: z.array(z.object({ name: z.string() })) }).parse(body.result).tools.map(t => t.name);
      expect(names).toContain("pm_query");
      expect(names.includes("ask_bot")).toBe(kind === "room");
      for (const name of ["list_routines", "run_routine", "propose_bot_setup", "read_skill"]) {
        expect(names).not.toContain(name);
        const response = await rpc({ id: 2, method: "tools/call", params: { name, arguments: {} } });
        expect(response.body.error).toMatchObject({ code: -32602 });
      }
    }
  });

  it("keeps standalone handoffs out of autonomous work and unrelated searches out of a pinned review", async () => {
    for (const role of ["research", "implement", "verify"] as const) {
      mounted = await relay.mount("bot-1", `turn-${role}`, bot().pm, "propose", undefined, role);
      const { body } = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      const names = z.object({ tools: z.array(z.object({ name: z.string() })) }).parse(body.result).tools.map(t => t.name);
      expect(names).not.toContain("ask_bot");
      expect(names.includes("pm_query")).toBe(role !== "verify");
      expect(names.includes("propose_pm_write")).toBe(role === "implement");
      const request = { name: "ask_bot", arguments: {} };
      expect((await rpc({ id: 2, method: "tools/call", params: request })).body.error).toMatchObject({ code: -32602 });
    }
  });

  it("lets a proposal-only agent inspect but not execute an available write", async () => {
    const lookup=await rpc({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"describe_pm_write",arguments:{name:"pm_update_task"}}});
    const result=lookup.body.result as {content:{text:string}[]};
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({name:"pm_update_task",inputSchema:{type:"object"}});
    expect(pm.calls).toHaveLength(0);
  });

  it("checks current team context before each tool in a batch, not just at connection time", async () => {
    let checked=0;
    mounted=await relay.mount("bot-1","agent-1",bot().pm,"propose",async name=>{
      if (name && ++checked>1) throw new Error("The conversation has changed.");
    });
    const call=(id:number)=>({jsonrpc:"2.0",id,method:"tools/call",params:{name:"pm_query",arguments:{query:"qa"}}});
    const response=await rpc([call(1),call(2)]);
    expect(JSON.stringify(response.body)).toContain("The conversation has changed.");
    expect(pm.calls).toHaveLength(1);
  });

  it("never drops an explicit project target when the model flattens PM input", async () => {
    const target = { workspaceId: "ws-1", projectId: "PRJ-2" };
    const response = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "pm_query", arguments: { target, query: "customer" } } });
    expect(response.body.result).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(/arguments/) }] });
    expect(pm.calls).toHaveLength(0);
  });

  it("proxies a read with the chat scope", async () => {
    pm.callHandler = (body) => {
      received.push(body);
      return {
        status: 200,
        body: {
          operationId: body.operationId,
          name: body.name,
          status: "succeeded",
          result: { items: [{ id: "TSK-1", title: "Relay smoke" }] },
          error: null,
        },
      };
    };
    const response = await rpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "pm_query", arguments: { query: "smoke" } },
    });
    expect(JSON.stringify(response.body)).toContain("TSK-1");
    expect(received[0]).toMatchObject({
      name: "pm_query",
      executionRoot: "external",
      target: { workspaceId: "ws-1", projectId: "PRJ-1" },
    });
  });

  it("refuses a non-POST request and an invalid token", async () => {
    const get = await fetch(mounted.url, { method: "GET" });
    expect(get.status).toBe(405);
    const bad = await fetch(mounted.url, {
      method: "POST",
      headers: { authorization: "Bearer nope", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(bad.status).toBe(401);
  });
});

it("queries and writes local PM without saved targets or a write policy", async () => {
  const directory = await mkdtemp(join(tmpdir(), "boots-pm-"));
  const socketPath = join(directory, "pm.sock");
  const local = await startFakePm(socketPath);
  const connection = { baseUrl: local.baseUrl, socketPath, token: null, cookie: null, configured: true, credentialError: null };
  const botWithoutTargets = { ...bot(), pm: EMPTY_PM_SCOPE, writeMode: "read" as const };
  const scope = { ...EMPTY_PM_SCOPE, allWorkspaces: true as const };
  const bridge = new PmBridge(new ToolCatalog(), async () => connection);
  const proposals = new ProposalService({ bridge, readBot: async () => botWithoutTargets, authorizeChat: async () => scope, paseo: () => null });
  const localRelay = new Relay({
    host: { bot: async () => botWithoutTargets, paseo: null } as unknown as BotsHost,
    bridge,
    proposals,
    handoffs: {} as HandoffService,
    scheduler: () => ({} as RoutineScheduler),
  });
  try {
    vi.stubEnv("PASEO_HOME", directory);
    mounted = await localRelay.mount(botWithoutTargets.id, "agent-local", scope, botWithoutTargets.writeMode);
    const call = async (name: string, args: unknown) => {
      const { body } = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      const result = body.result as { isError?: boolean; content: [{ text: string }] };
      expect(result.isError, result.content[0].text).not.toBe(true);
      return result.content[0].text;
    };
    expect(JSON.parse(await call("list_pm_workspaces", {}))).toEqual([
      { id: "ws-1", name: "Workspace One" },
      { id: "ws-2", name: "Workspace Two" },
    ]);
    for (const workspaceId of ["ws-1", "ws-2"]) {
      const target = { workspaceId, projectId: "PRJ-7" };
      await call("pm_query", { target, arguments: { projectId: "PRJ-7" } });
      expect(local.calls.at(-1)).toMatchObject({ path: `/api/v1/workspaces/${workspaceId}/agent-tools/call`, body: { target } });
    }

    const { body } = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = body.result as { tools: { name: string }[] };
    expect(tools.tools.map(({ name }) => name)).toContain("pm_update_task");
    expect(tools.tools.map(({ name }) => name)).not.toContain("propose_pm_write");
    const target = { workspaceId: "ws-2", projectId: "PRJ-7" };
    const args = { id: "TSK-1", title: "Changed without approval" };
    await call("pm_update_task", { target, arguments: args });
    const writes = local.calls.filter(({ body }) => body?.name === "pm_update_task");
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ path: "/api/v1/workspaces/ws-2/agent-tools/call", body: { target, arguments: args } });
    const [result] = await proposals.list();
    expect(result).toMatchObject({ status: "succeeded", target, operationId: writes[0]?.body?.operationId });
    expect(result?.decision).toBeUndefined();

    local.callHandler = (body) => {
      const args = body.arguments;
      const next = args && typeof args === "object" && "after" in args && args.after;
      return {
        status: 200, body: { operationId: body.operationId, name: body.name, status: "succeeded", error: null,
          result: { items: [{ id: next ? "PRJ-2" : "PRJ-1", title: next ? "Second" : "First" }], nextCursor: next ? null : "next" } },
      };
    };
    await expect(discoverProjects(connection, { id: "ws-2", projectIds: null })).resolves.toEqual([
      { id: "PRJ-1", name: "First" }, { id: "PRJ-2", name: "Second" },
    ]);
  } finally {
    localRelay.stop();
    await local.close();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});
