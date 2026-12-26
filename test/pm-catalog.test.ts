import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToolCatalog, exposedTools, findTool } from "../server/pm/catalog";
import { connectionFor, startFakePm, type FakePm } from "./fake-pm";

let pm: FakePm;

beforeEach(async () => {
  pm = await startFakePm();
});
afterEach(async () => {
  await pm.close();
});

describe("PM tool catalog", () => {
  it("caches a workspace for 60 seconds and can be invalidated", async () => {
    const catalog = new ToolCatalog();
    const connection = connectionFor(pm.baseUrl);
    const first = await catalog.tools(connection, "ws-1");
    const second = await catalog.tools(connection, "ws-1");
    expect(first.tools.map((tool) => tool.name)).toEqual(["pm_query", "pm_update_task", "pm_delete_task"]);
    expect(second.cachedAt).toBe(first.cachedAt);
    expect(pm.calls.length).toBe(0);
    catalog.invalidate("ws-1");
    await catalog.tools(connection, "ws-1");
  });

  it("filters write tools by policy and unavailable tools always", async () => {
    const catalog = new ToolCatalog();
    const { tools } = await catalog.tools(connectionFor(pm.baseUrl), "ws-1");
    const scope = { workspaceId: "ws-1", projectIds: ["PRJ-1"], defaultProjectId: "PRJ-1", snapshotAt: "" };
    expect(exposedTools(tools, "propose", scope).map((tool) => tool.name)).toEqual(["pm_query"]);
    expect(exposedTools(tools, "read", scope).map((tool) => tool.name)).toEqual(["pm_query"]);
    expect(exposedTools(tools, "write", scope).map((tool) => tool.name)).toEqual(["pm_query", "pm_update_task"]);
    expect(findTool(tools, "pm_delete_task")?.available).toBe(false);
  });

  it("does not offer project writes when the scope is workspace-only", async () => {
    const catalog = new ToolCatalog();
    const { tools } = await catalog.tools(connectionFor(pm.baseUrl), "ws-1");
    const scope = { workspaceId: "ws-1", projectIds: [], defaultProjectId: null, snapshotAt: "" };
    expect(exposedTools(tools, "write", scope).map((tool) => tool.name)).toEqual(["pm_query"]);
  });
});
