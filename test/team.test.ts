import { describe, expect, it } from "vitest";
import { botSettings, RoutineSchema, TeamSchema, type Bot, type Team } from "../shared/bot";
import { catalogZh } from "../client/catalog-i18n";
import { profileZh } from "../client/profile-i18n";
import { EMPTY_PM_SCOPE } from "../shared/pm";
import { teamPresetBatch, teamPresetDraft } from "../shared/presets";
import { TEAM_TEMPLATES } from "../shared/team-templates";
import { rolePrompts } from "../shared/templates";
import { activeParticipantIds, handoffScope, saveTeam, teamDuty, teamOf, teamPrompt, teamTabs, withoutBot } from "../shared/team";
import { roomContextPrompt } from "../shared/prompt";

function bot(id: string, overrides: Partial<Bot> = {}): Bot {
  const now = new Date().toISOString();
  return {
    id,
    name: id,
    title: "",
    description: "",
    avatar: { seed: id, style: "pixel", palette: null, shape: "circle", imageUrl: null },
    provider: "claude",
    model: null,
    modeId: null,
    thinkingOptionId: null,
    soul: "",
    pm: { workspaceId: "ws-1", projectIds: ["PRJ-1", "PRJ-2"], defaultProjectId: "PRJ-1", snapshotAt: now },
    writeMode: "propose",
    skillIds: [],
    contactBots: "ask",
    routines: [],
    playbooks: [],
    pinned: false,
    archived: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function team(id: string, lead: string, members: string[]): Team {
  return {
    id,
    name: id,
    logo: null,
    leadBotId: lead,
    memberIds: members,
    sharedInstructions: "Be kind.",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("teams", () => {
  it("creates independent localized teammates with safe profiles and the preset's actual participation rules", () => {
    const zh = { ...profileZh, ...catalogZh };
    const settings = { provider: "codex", model: "chosen", modeId: "ask", thinkingOptionId: "high", writeMode: "read" as const };
    for (const preset of TEAM_TEMPLATES) {
      const draft = teamPresetDraft(preset, [], [], text => zh[text]!);
      const batch = teamPresetBatch(draft, settings, EMPTY_PM_SCOPE);
      const { teams: [created], bots } = botSettings.schema.parse(batch);
      expect(created.memberIds).toEqual(bots.map(bot => bot.id));
      expect(created.leadBotId).toBe(bots[0].id);
      expect(created.sharedInstructions).toMatch(/\p{Script=Han}/u);
      expect(activeParticipantIds(created, bots)).toEqual(bots.filter((_, i) => preset.roster[i].mode === "active").map(bot => bot.id));
      for (const bot of bots) {
        expect(bot).toMatchObject({ ...settings, pm: EMPTY_PM_SCOPE, contactBots: "ask", routines: [] });
        expect(bot).not.toHaveProperty("alwaysAllow");
        expect(bot).not.toHaveProperty("execution");
        expect(bot.soul).toMatch(/\p{Script=Han}/u);
        expect(teamDuty(created, bot.id)).toMatch(/\p{Script=Han}/u);
        expect(rolePrompts(bot).length).toBeGreaterThan(0);
      }
    }
  });

  it("keeps renamed and archived profiles separate when creating a preset again and applies edits only to the new team", () => {
    const preset = TEAM_TEMPLATES.find(item => item.id === "launch")!;
    const settings = { provider: "claude", model: null, modeId: null, thinkingOptionId: null, writeMode: "propose" as const };
    const first = teamPresetBatch(teamPresetDraft(preset, [], [], text => text), settings, EMPTY_PM_SCOPE);
    first.bots[0].name = first.bots[0].name.toUpperCase();
    first.bots[0].archived = true;
    first.bots[0].soul = "My own review process";
    const next = teamPresetDraft(preset, first.bots, first.teams, text => text);
    next.members[1].bot.soul = "Only check the mobile build";
    next.members[1].duty = "Check Android";
    next.members[1].active = false;
    next.leadBotId = next.members[1].bot.id;
    const scope = { workspaceId: "ws", projectIds: ["selected"], defaultProjectId: "selected", snapshotAt: "" };
    const second = teamPresetBatch(next, settings, scope);
    const created = second.teams[0];
    expect(created.name).not.toBe(first.teams[0].name);
    expect(created.id).not.toBe(first.teams[0].id);
    expect(created.leadBotId).toBe(second.bots[1].id);
    expect(teamDuty(created, second.bots[1].id)).toBe("Check Android");
    expect(second.bots[1].soul).toBe("Only check the mobile build");
    expect(first.bots[0]).toMatchObject({ soul: "My own review process", archived: true, pm: EMPTY_PM_SCOPE });
    for (const bot of second.bots) {
      expect(first.teams[0].memberIds).not.toContain(bot.id);
      expect(first.bots.map(item => item.name.toLowerCase())).not.toContain(bot.name.toLowerCase());
      expect(bot.pm).toEqual(scope);
    }
  });

  it("reuses a lead as a specialist without changing the original team or inheriting either duty", () => {
    const original = { ...team("first", "a", ["a", "b"]), seats: [{ botId: "a", duty: "Own releases", active: false }] };
    const next = saveTeam([original], null, { ...team("second", "c", ["a", "c"]),
      seats: [{ botId: "a", duty: "Verify exports", active: true }] }, "second");
    expect(next[0]).toEqual(original);
    expect(teamOf("a", next)).toBeNull();
    expect(teamOf("a", next, "first")?.leadBotId).toBe("a");
    expect(teamDuty(teamOf("a", next, "second")!, "a")).toBe("Verify exports");
    expect(teamOf("a", next, "unknown")).toBeNull();
    const removed = saveTeam(next, "second", { ...next[1]!, memberIds: ["c"] }, "unused");
    expect(removed[0]).toEqual(original);
    expect(teamDuty(removed[1]!, "a")).toBe("");
    expect(activeParticipantIds(removed[1]!, [bot("a")])).toEqual([]);
  });

  it("keeps participation opt-in, scoped, unique and limited to two non-leads", () => {
    const roster = [bot("a"), bot("b"), bot("c"), bot("d")];
    const legacy = TeamSchema.parse(team("team", "a", roster.map(b => b.id)));
    expect(activeParticipantIds(legacy, roster)).toEqual([]);
    const seats = ["b", "c"].map(botId => ({ botId, active: true, duty: "" }));
    const active = TeamSchema.parse({ ...legacy, seats });
    expect(activeParticipantIds(active, roster)).toEqual(["b", "c"]);
    expect(activeParticipantIds(active, [bot("a"), bot("b", { archived: true }), bot("d")])).toEqual([]);
    for (const id of ["a", "b", "d", "outsider"]) {
      expect(TeamSchema.safeParse({ ...legacy, seats: [...seats, { botId: id, active: true }] }).success).toBe(false);
    }
    const changed = saveTeam([active], active.id, { ...active, leadBotId: "b" }, "unused")[0]!;
    expect(activeParticipantIds(changed, roster)).toEqual(["c"]);
    expect(withoutBot([active], "b")[0]?.seats).toEqual([seats[1]]);
  });

  it("uses only the selected team's role and eligible roster in shared replies and handoffs", () => {
    const current = { ...team("release", "a", ["a", "b", "not-in-project"]),
      seats: [{ botId: "b", duty: "Check weekly dates", active: false }], sharedInstructions: "Confirm timezone" };
    const specialist = bot("b", { routines: [RoutineSchema.parse({
      id: "private", name: "PRIVATE_REMINDER", prompt: "personal", schedule: { kind: "webhook" }, createdAt: "",
    })] });
    for (const handoff of [false, true]) {
      const prompt = roomContextPrompt(specialist, { ...specialist.pm, projectIds: ["PRJ-1"] },
        current, [bot("a"), specialist], handoff, false);
      expect(prompt).toContain("Check weekly dates");
      expect(prompt).toContain("Confirm timezone");
      expect(prompt).not.toMatch(/PRJ-2|not-in-project|PRIVATE_REMINDER|MEMORY.md|Recent work/);
      if (handoff) expect(prompt).not.toContain("ask_bot");
    }
    expect(() => roomContextPrompt(specialist, { ...specialist.pm, projectIds: ["PRJ-1"] }, current, [bot("a")], false, false))
      .toThrow(/cannot access/);
  });

  it("removes a deleted bot and its lead role", () => {
    const cleaned = withoutBot([team("t", "a", ["a", "b"])], "a");
    expect(cleaned[0]).toMatchObject({ leadBotId: null, memberIds: ["b"] });
  });

  it("builds tabs with other bots last", () => {
    const tabs = teamTabs([team("t", "a", ["a", "b"])], [bot("a"), bot("b"), bot("c")]);
    expect(tabs.map((tab) => tab.id)).toEqual(["t", "other"]);
    expect(tabs[1]!.bots.map((entry) => entry.id)).toEqual(["c"]);
  });

  it("prompts the lead and members differently", () => {
    const teamValue = team("t", "a", ["a", "b"]);
    expect(teamPrompt(teamValue, bot("a"), [bot("a"), bot("b")])).toContain("Chief of Staff");
    expect(teamPrompt(teamValue, bot("b"), [bot("a"), bot("b")])).toContain("a leads it");
    expect(teamPrompt(teamValue, bot("b"), [bot("a"), bot("b")])).toContain("intersection");
  });
});

describe("handoff scope", () => {
  const caller = bot("caller").pm;
  it("uses the project intersection", () => {
    const target = { workspaceId: "ws-1", projectIds: ["PRJ-2", "PRJ-3"], defaultProjectId: "PRJ-2", snapshotAt: "" };
    expect(handoffScope(caller, target)?.projectIds).toEqual(["PRJ-2"]);
  });
  it("refuses an empty project intersection and never widens to workspace", () => {
    expect(handoffScope(caller, { workspaceId: "ws-1", projectIds: ["PRJ-9"], defaultProjectId: "PRJ-9", snapshotAt: "" })).toBeNull();
    expect(handoffScope(caller, { workspaceId: "ws-2", projectIds: ["PRJ-1"], defaultProjectId: "PRJ-1", snapshotAt: "" })).toBeNull();
  });
  it("keeps both workspace-only scopes workspace-only", () => {
    const empty = { workspaceId: "ws-1", projectIds: [], defaultProjectId: null, snapshotAt: "" };
    expect(handoffScope(empty, empty)).toMatchObject({ workspaceId: "ws-1", projectIds: [] });
  });
});

describe("ask_bot anti-loop", () => {
  it("refuses to delegate from a chat started by another bot", async () => {
    const { botTools } = await import("../server/tools/bots");
    const ask = botTools.find((tool) => tool.name === "ask_bot")!;
    const caller = {
      bot: bot("b", { contactBots: "allow" }),
      agentId: "agent-b",
      scope: bot("b").pm,
      host: {
        chatOf: async () => ({ labels: { "dovspace-bots.asked-by": "a" } }),
      },
      handoffs: {
        targets: async () => [],
        start: async () => {
          throw new Error("should not start");
        },
      },
    };
    await expect(
      ask.run({ bot: "a", message: "help", wait: false, notify: true }, caller as never),
    ).rejects.toThrow(/cannot delegate again/);
  });
});
