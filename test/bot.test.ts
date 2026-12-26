import { describe, expect, it } from "vitest";
import { botProblems, botSettings, migrateV1Bot } from "../shared/bot";
import {
  intersectScopes,
  normalizeScope,
  resolveTarget,
  scopeAllows,
  type PmScope,
} from "../shared/pm";

const scope: PmScope = {
  workspaceId: "ws-1",
  projectIds: ["PRJ-1", "PRJ-2"],
  defaultProjectId: "PRJ-2",
  snapshotAt: "2026-11-29T00:00:00.000Z",
};

describe("bot settings migration", () => {
  it("moves the v1 flat workspace/project onto the PM scope", () => {
    const migrated = migrateV1Bot({
      id: "bot-1",
      name: "PM Bot",
      provider: "claude",
      pmWorkspaceId: "ws-1",
      pmProjectId: "PRJ-1",
      createdAt: "2026-01-01T00:00:00.000Z",
    }) as Record<string, unknown>;
    expect(migrated).toMatchObject({
      id: "bot-1",
      writeMode: "propose",
      pm: {
        workspaceId: "ws-1",
        projectIds: ["PRJ-1"],
        defaultProjectId: "PRJ-1",
      },
    });
  });

  it("keeps a bot without a workspace valid but reports it", () => {
    const migrated = migrateV1Bot({ id: "bot-2", name: "Empty", provider: "claude" }) as never;
    expect(botProblems(migrated)).toContain("Choose a PM workspace.");
  });
});

describe("v3 settings migration", () => {
  it("adds teams, presets and bookmarks while keeping v2 bots", () => {
    const migrated = botSettings.migrate!({ pmBaseUrl: "http://127.0.0.1:3225", bots: [] }, 2) as Record<string, unknown>;
    expect(migrated).toMatchObject({ teams: [], presets: [], bookmarks: [] });
  });
});

describe("PM scope", () => {
  it("normalizes a default that is outside the project list", () => {
    expect(
      normalizeScope({ workspaceId: "ws", projectIds: ["PRJ-1"], defaultProjectId: "PRJ-9", snapshotAt: "" }),
    ).toMatchObject({ defaultProjectId: "PRJ-1" });
  });

  it("allows workspace reads only when the bot has no projects", () => {
    expect(scopeAllows(scope, { workspaceId: "ws-1", projectId: null })).toBe(false);
    expect(scopeAllows(scope, { workspaceId: "ws-1", projectId: "PRJ-1" })).toBe(true);
    expect(scopeAllows(scope, { workspaceId: "ws-2", projectId: "PRJ-1" })).toBe(false);
    expect(scopeAllows(normalizeScope({ workspaceId: "ws-1", projectIds: [], defaultProjectId: null, snapshotAt: "" }), { workspaceId: "ws-1", projectId: null })).toBe(true);
  });

  it("uses the default project when the call omits one, but not for explicit null writes", () => {
    expect(resolveTarget(scope, undefined, { write: true })).toEqual({ workspaceId: "ws-1", projectId: "PRJ-2" });
    expect(() => resolveTarget(scope, null, { write: true })).toThrow(/explicit project/);
    expect(() => resolveTarget(scope, null, { write: false })).toThrow(/Workspace-wide/);
    expect(
      resolveTarget(
        normalizeScope({ workspaceId: "ws-1", projectIds: [], defaultProjectId: null, snapshotAt: "" }),
        null,
        { write: false },
      ),
    ).toEqual({ workspaceId: "ws-1", projectId: null });
  });

  it("rejects writes outside the selected projects", () => {
    expect(() => resolveTarget(scope, "PRJ-9", { write: true })).toThrow(/outside this bot's PM scope/);
  });

  it("intersects team scope instead of falling back to workspace", () => {
    expect(intersectScopes(scope, { workspaceId: "ws-1", projectIds: ["PRJ-3"], defaultProjectId: "PRJ-3", snapshotAt: "" })).toMatchObject({ projectIds: [] });
    expect(intersectScopes(scope, { workspaceId: "ws-2", projectIds: ["PRJ-1"], defaultProjectId: "PRJ-1", snapshotAt: "" })).toBeNull();
  });
});
