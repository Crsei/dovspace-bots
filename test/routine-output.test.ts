import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Bot, Routine } from "../shared/bot";
import type { PmToolRecord } from "../shared/pm";
import type { PmBridge } from "../server/pm/bridge";
import type { ProposalService } from "../server/proposals";
import { postRoutineOutput } from "../server/routine-output";

const previousHome = process.env.PASEO_HOME;
let home = "";
let writes: { name: string; args: Record<string, unknown> }[];
let proposals: { name: string; args: Record<string, unknown>; projectId: string | null }[];
let record: PmToolRecord;

function bot(writeMode: Bot["writeMode"]): Bot {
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
    writeMode,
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

function routine(pmOutput: Routine["pmOutput"]): Routine {
  return {
    id: "rt-1",
    name: "Standup",
    prompt: "Summarize",
    enabled: true,
    schedule: { kind: "interval", minutes: 60 },
    pmOutput,
    resultsChatId: null,
    createdAt: new Date().toISOString(),
  };
}

function deps(localPm = false) {
  const bridge = {
    connection: async () => ({ socketPath: localPm ? "/local/pm.sock" : undefined }),
    read: async () => ({ record: { ...record, result: { revision: "a".repeat(64) } }, tool: {}, target: { workspaceId: "ws-1", projectId: "PRJ-1" } }),
  } as unknown as PmBridge;
  const proposalService = {
    create: async (input: { name: string; args: Record<string, unknown>; projectId: string | null; operationId?: string }) => {
      proposals.push({ name: input.name, args: input.args, projectId: input.projectId });
      return { id: "prop-1", operationId: "op-proposal", status: "pending" };
    },
    executeDirect: async ({name,args}:{name:string;args:Record<string,unknown>}) => {
      writes.push({name,args});
      return {id:"prop-direct-1",status:record.status,receipt:record};
    },
  } as unknown as ProposalService;
  return { bridge, proposals: proposalService, paseo: () => null };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "dovspace-bots-output-"));
  process.env.PASEO_HOME = home;
  writes = [];
  proposals = [];
  record = {
    operationId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    name: "pm_create_comment",
    status: "succeeded",
    result: { items: [{ id: "comment-1" }] },
    error: null,
    commandIds: ["cmd-1"],
  };
});
afterEach(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe("routine PM output", () => {
  it("publishes to the selected project even when the assistant defaults to a different project", async () => {
    const assistant = bot("write");
    assistant.pm.projectIds.push("PRJ-2");
    const target = { workspaceId: "ws-1", projectId: "PRJ-2" };
    const selected = { ...routine({ kind: "comment", taskId: "TSK-1" }), target };
    expect((await postRoutineOutput(deps(true), assistant, selected, "Finished.", "agent-1")).status).toBe("succeeded");
    expect(writes[0]).toMatchObject({ args: { projectId: "PRJ-2" } });
    expect(assistant.pm.defaultProjectId).toBe("PRJ-1");
  });

  it("does not redirect a stale project or conflicting legacy document to a default", async () => {
    const assistant = bot("write");
    const target = { workspaceId: "ws-1", projectId: "PRJ-2" };
    const selected = { ...routine({ kind: "comment", taskId: "task" }), target };
    const doc = { ...routine({ kind: "document", documentId: null, title: null, projectId: "PRJ-2" }), target: { ...target, projectId: "PRJ-1" } };
    for (const entry of [selected, doc]) {
      expect((await postRoutineOutput(deps(true), assistant, entry, "Finished.", "agent-1")).status).toBe("failed");
    }
    expect(writes).toEqual([]);
    expect(proposals).toEqual([]);
  });
  it("creates a proposal in propose mode and marks the run partial", async () => {
    const result = await postRoutineOutput(
      deps(),
      bot("propose"),
      routine({ kind: "comment", taskId: "TSK-1" }),
      "Finished.",
      "agent-1",
    );
    expect(result.status).toBe("partial");
    expect(proposals[0]).toMatchObject({
      name: "pm_create_comment",
      projectId: "PRJ-1",
      args: { projectId: "PRJ-1", taskId: "TSK-1", content: "Finished." },
    });
    expect(writes).toHaveLength(0);
  });

  it("writes a comment directly in write mode", async () => {
    const result = await postRoutineOutput(
      deps(),
      bot("write"),
      routine({ kind: "comment", taskId: "TSK-1" }),
      "Finished.",
      "agent-1",
    );
    expect(result.status).toBe("succeeded");
    expect(writes[0]).toMatchObject({ name: "pm_create_comment", args: { taskId: "TSK-1", content: "Finished." } });
  });

  it.each(["read", "propose"] as const)("writes local routine output even when the saved policy is %s", async (mode) => {
    const result = await postRoutineOutput(deps(true), bot(mode), routine({ kind: "comment", taskId: "TSK-1" }), "Finished.", "agent-1");
    expect(result).toMatchObject({ status: "succeeded", operations: [{ status: "succeeded" }] });
    expect(proposals).toEqual([]);
    expect(writes).toEqual([{ name: "pm_create_comment", args: { projectId: "PRJ-1", taskId: "TSK-1", content: "Finished." } }]);
  });

  it("creates a document when no document id is set", async () => {
    record = { ...record, name: "pm_create_document" };
    const result = await postRoutineOutput(
      deps(),
      bot("write"),
      routine({ kind: "document", documentId: null, projectId: null, title: "Standup notes" }),
      "Body",
      "agent-1",
    );
    expect(result.status).toBe("succeeded");
    expect(writes[0]).toMatchObject({
      name: "pm_create_document",
      args: { projectId: "PRJ-1", title: "Standup notes", body: "Body" },
    });
  });

  it("updates task fields after reading the current revision", async () => {
    record = { ...record, name: "pm_update_task" };
    const result = await postRoutineOutput(
      deps(),
      bot("write"),
      routine({
        kind: "task",
        taskId: "TASK-1",
        title: "New title",
        description: null,
        priority: "high",
        assigneeId: null,
        startDate: null,
        dueDate: "",
        labels: ["release"],
      }),
      "Body",
      "agent-1",
    );
    expect(result.status).toBe("succeeded");
    expect(writes[0]).toMatchObject({
      name: "pm_update_task",
      args: {
        id: "TASK-1",
        revision: "a".repeat(64),
        title: "New title",
        description: null,
        assigneeId: null,
        startDate: null,
        priority: "high",
        dueDate: "",
        labels: ["release"],
      },
    });
  });

  it("refuses PM output for a read-only bot", async () => {
    const result = await postRoutineOutput(
      deps(),
      bot("read"),
      routine({ kind: "comment", taskId: "TSK-1" }),
      "Finished.",
      "agent-1",
    );
    expect(result.status).toBe("failed");
    expect(writes).toHaveLength(0);
  });
});
