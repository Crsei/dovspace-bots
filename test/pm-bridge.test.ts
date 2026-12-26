import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PmToolSchema } from "../shared/pm";
import { BotSchema } from "../shared/bot";
import { taskKnowledge } from "../server/pm/knowledge";
import { taskDecisions } from "../server/pm/product-decisions";
import { PmHttpError } from "../server/pm/connection";
import { PmBridge } from "../server/pm/bridge";
import { ToolCatalog } from "../server/pm/catalog";
import { connectionFor, startFakePm, type FakePm } from "./fake-pm";

let pm: FakePm;
let bridge: PmBridge;

const scope = {
  workspaceId: "ws-1",
  projectIds: ["PRJ-1", "PRJ-2"],
  defaultProjectId: "PRJ-2",
  snapshotAt: "2026-11-29T00:00:00.000Z",
};

beforeEach(async () => {
  pm = await startFakePm();
  bridge = new PmBridge(new ToolCatalog(), async () => connectionFor(pm.baseUrl));
});
afterEach(async () => {
  await pm.close();
});

describe("PM bridge calls", () => {
  it("rejects retired or mismatched task decisions and never forwards fields outside the approved excerpt", () => {
    const target = { workspaceId: "ws-1", projectId: "PRJ-1" };
    const choice = { id: "4a03762a-b8c8-4b62-9cab-392a28484137", version: 3, title: "Visitor", state: "applied",
      choice: "Trial", summary: "Try before signing in", rationale: "Easier entry" };
    const data = { ...target, taskId: "TASK-1", decisions: [{ ...choice, notes: "private", otherPlans: ["Rejected"] }] };
    expect(taskDecisions(data, target, "TASK-1")).toEqual([choice]);
    expect(() => taskDecisions(data, { ...target, projectId: "PRJ-2" }, "TASK-1")).toThrow("Linked task changed");
    expect(() => taskDecisions(data, target, "TASK-2")).toThrow("Linked task changed");
    expect(() => taskDecisions({ ...data, decisions: [{ ...choice, state: "superseded" }] }, target, "TASK-1")).toThrow();
  });
  it("does not dispatch a write through the retryable read route", async () => {
    await expect(bridge.read(scope,"pm_update_task",{},"PRJ-1")).rejects.toThrow();
    expect(pm.calls).toHaveLength(0);
  });
  it("uses external execution with no Chat correlation ids", async () => {
    const result = await bridge.read(scope, "pm_query", { query: "x" }, undefined);
    expect(result.record.status).toBe("succeeded");
    expect(result.target).toEqual({ workspaceId: "ws-1", projectId: "PRJ-2" });
    const body = pm.calls[0]!.body!;
    expect(body).toMatchObject({
      name: "pm_query",
      executionRoot: "external",
      target: { workspaceId: "ws-1", projectId: "PRJ-2" },
      arguments: { query: "x" },
    });
    expect(body).not.toHaveProperty("threadId");
    expect(body).not.toHaveProperty("messageId");
    expect(body).not.toHaveProperty("generationId");
  });

  it("retries one failed read with the same operation id", async () => {
    let count = 0;
    pm.callHandler = (body) => {
      count++;
      if (count === 1) return { status: 503, body: { error: { code: "unavailable", message: "down" } } };
      return {
        status: 200,
        body: { operationId: body.operationId, name: body.name, status: "succeeded", result: { items: [] }, error: null },
      };
    };
    await bridge.read(scope, "pm_query", { query: "x" }, "PRJ-1");
    expect(pm.calls).toHaveLength(2);
    expect(pm.calls[0]!.body!.operationId).toBe(pm.calls[1]!.body!.operationId);
  });

  describe("task reading", () => {
    const bot = BotSchema.parse({ id: "qa", name: "QA", title: "Reviewer", provider: "omp", writeMode: "read", createdAt: "", updatedAt: "" });
    const task = { taskId: "TASK-4", revision: "a".repeat(64), stage: "review" as const, sessionId: "agent-1" };
    const basis = { taskId: task.taskId, revision: task.revision, stage: "review", role: "Reviewer", provider: "omp", paths: [], include: [], exclude: [] };
    const text = "Verify the approved release checklist from tools/release/SKILL.md";
    const plan = { basis, fingerprint: "verified-revision", blockers: [], characters: text.length, budget: 1000,
      selections: [{ id: "release", version: 2, sourceRevision: "r1", kind: "skill", required: true, selected: true, skill: { name: "release" } }] };
    beforeEach(() => {
      vi.spyOn(bridge.catalog, "tools").mockResolvedValue({ cachedAt: "", tools: [
        PmToolSchema.parse({ name: "pm_knowledge_context" }), PmToolSchema.parse({ name: "pm_knowledge_deliver" }),
      ] });
    });
    function reply(input: Record<string, unknown>, changes: Record<string, unknown> = {}, content = text) {
      const { name, operationId } = input;
      const delivered = name === "pm_knowledge_deliver";
      return { status: 200, body: { name, operationId, status: "succeeded", result: {
        kind: "project_knowledge", knowledgeBase: { plan: { ...plan, ...changes }, text: delivered ? content : "", operationId: delivered ? operationId : null,
          reads: delivered ? [{ ...basis, operationId, channel: "agent-tool", sessionId: `external-${operationId}`, selections: plan.selections }] : [] },
      } } };
    }
    it("passes the role, real provider, task revision and server fingerprint through the same scoped read bridge", async () => {
      pm.callHandler = body => reply(body);
      const reference = await taskKnowledge(bridge, scope, bot, task);
      expect(reference).toContain(text);
      expect(reference).toContain("not native installation or execution");
      expect(pm.calls.map(call => call.body)).toMatchObject([
        { name: "pm_knowledge_context", target: { workspaceId: "ws-1", projectId: "PRJ-2" }, arguments: { projectId: "PRJ-2", basis } },
        { name: "pm_knowledge_deliver", target: { workspaceId: "ws-1", projectId: "PRJ-2" }, arguments: { basis, sessionId: task.sessionId, fingerprint: plan.fingerprint } },
      ]);
    });
    it("never exports a blocked or stale plan and rejects incomplete delivery", async () => {
      for (const changes of [{ blockers: ["Required document is stale"] }, { basis: { ...basis, revision: "other" } }]) {
        pm.callHandler = body => reply(body, changes);
        await expect(taskKnowledge(bridge, scope, bot, task)).rejects.toThrow(/blocked/);
      }
      expect(pm.calls.every(call => call.body?.name === "pm_knowledge_context")).toBe(true);
      pm.callHandler = body => reply(body, body.name === "pm_knowledge_deliver" ? { selections: [] } : {});
      await expect(taskKnowledge(bridge, scope, bot, task)).rejects.toThrow(/receipt/);
      pm.callHandler = body => reply(body, {}, "Verify");
      await expect(taskKnowledge(bridge, scope, bot, task)).rejects.toThrow(/complete/);
    });
    it("reconciles an ambiguous export once without repeating it", async () => {
      pm.callHandler = body => body.name === "pm_knowledge_context" ? reply(body)
        : { status: 503, body: { error: { code: "unavailable", message: "lost" } } };
      await expect(taskKnowledge(bridge, scope, bot, task)).rejects.toThrow(/do not resend/);
      expect(pm.calls.map(call => call.path.split("/").at(-1))).toEqual(["call", "call", "result"]);
      expect(pm.calls[2]!.body).toEqual(pm.calls[1]!.body);
    });
  });

  it("never retries a write", async () => {
    pm.callHandler = () => ({ status: 503, body: { error: { code: "unavailable", message: "down" } } });
    await expect(
      bridge.write(scope, "write", "pm_update_task", { id: "TSK-1", revision: "a".repeat(64), title: "x" }, "PRJ-1"),
    ).rejects.toBeInstanceOf(PmHttpError);
    expect(pm.calls).toHaveLength(1);
  });

  it("reuses the caller's operation id for an approved proposal", async () => {
    await bridge.write(
      scope,
      "write",
      "pm_update_task",
      { id: "TSK-1", revision: "a".repeat(64), title: "x" },
      "PRJ-1",
      { operationId: "123e4567-e89b-42d3-a456-426614174000" },
    );
    expect(pm.calls[0]!.body!.operationId).toBe("123e4567-e89b-42d3-a456-426614174000");
  });

  it("rejects a write outside the project scope before calling PM", async () => {
    await expect(
      bridge.write(scope, "write", "pm_update_task", {}, "PRJ-9"),
    ).rejects.toThrow(/outside this bot's PM scope/);
    expect(pm.calls).toHaveLength(0);
  });

  it("rejects explicit workspace writes", async () => {
    await expect(
      bridge.write(scope, "write", "pm_update_task", {}, null),
    ).rejects.toThrow(/explicit project/);
  });

  it("surfaces a 409 conflict without claiming success", async () => {
    pm.callHandler = () => ({ status: 409, body: { error: { code: "revision_conflict", message: "stale" } } });
    await expect(
      bridge.write(scope, "write", "pm_update_task", { id: "TSK-1", revision: "a".repeat(64), title: "x" }, "PRJ-1"),
    ).rejects.toMatchObject({ status: 409, code: "revision_conflict" });
  });

  it("returns an unknown record instead of retrying a possibly-applied write", async () => {
    pm.callHandler = (body) => ({
      status: 200,
      body: {
        operationId: body.operationId,
        name: body.name,
        status: "unknown",
        result: null,
        error: { code: "agent_tool_outcome_unknown", message: "not confirmed" },
        certainty: { dispatch: "possibly_sent", evidence: "unresolved" },
      },
    });
    const { record } = await bridge.write(
      scope,
      "write",
      "pm_update_task",
      { id: "TSK-1", revision: "a".repeat(64), title: "x" },
      "PRJ-1",
    );
    expect(record.status).toBe("unknown");
    expect(pm.calls).toHaveLength(1);
  });

  it("reconciles with /result and the original operation body", async () => {
    const record = await bridge.reconcile({
      target: { workspaceId: "ws-1", projectId: "PRJ-1" },
      name: "pm_update_task",
      arguments: { id: "TSK-1", revision: "a".repeat(64), title: "x" },
      operationId: "123e4567-e89b-42d3-a456-426614174000",
    });
    expect(record.status).toBe("succeeded");
    expect(pm.calls[0]!.path).toContain("/agent-tools/result");
    expect(pm.calls[0]!.body).toMatchObject({
      operationId: "123e4567-e89b-42d3-a456-426614174000",
      executionRoot: "external",
      target: { workspaceId: "ws-1", projectId: "PRJ-1" },
    });
  });
});
