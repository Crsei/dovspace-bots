import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Bot, Team } from "../shared/bot";
import { botSettings } from "../shared/bot";
import { botsShareExportTeamRpc, botsShareImportTeamRpc } from "../shared/rpc";
import { botDataPath, ensureBotHome } from "../server/bot-home";
import { exportBot, exportTeam, importBotJson, importTeamJson } from "../server/share";
import { writeMemory, readMemory } from "../server/memory";

const previousHome = process.env.PASEO_HOME;
let home = "";

function bot(id: string, name: string): Bot {
  const now = new Date().toISOString();
  return {
    id,
    name,
    title: "Planner",
    description: "Plans things",
    avatar: { seed: id, style: "pixel", palette: 2, shape: "rounded", imageUrl: null },
    provider: "claude",
    model: null,
    modeId: null,
    thinkingOptionId: null,
    soul: "Careful.",
    pm: { workspaceId: "ws-1", projectIds: ["PRJ-1"], defaultProjectId: "PRJ-1", snapshotAt: now },
    writeMode: "write",
    skillIds: ["release"],
    contactBots: "allow",
    routines: [
      {
        id: "rt-1",
        name: "Daily",
        prompt: "Do it",
        enabled: true,
        target: { workspaceId: "ws-1", projectId: "PRJ-1" },
        schedule: { kind: "pm-event", projectIds: ["PRJ-1"], eventTypes: ["updated"], aggregateKinds: [], debounceMs: 5000 },
        pmOutput: { kind: "none" },
        resultsChatId: "chat-1",
        createdAt: now,
      },
    ],
    playbooks: [],
    pinned: true,
    archived: false,
    createdAt: now,
    updatedAt: now,
  };
}

function team(lead: string, members: string[]): Team {
  return {
    id: "team-1",
    name: "Ops",
    logo: null,
    leadBotId: lead,
    memberIds: members,
    sharedInstructions: "Ship small.",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

/** A valid 1×1 PNG with a tEXt chunk, long enough to cross the former 2,000-character cap. */
function uploadedPicture(): string {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNwCq8HAAH3ARk55Rp2AAAAAElFTkSuQmCC", "base64");
  return `data:image/png;base64,${Buffer.concat([
    png.subarray(0, -12),
    Buffer.from("0000080874455874436f6d6d656e7400", "hex"),
    Buffer.alloc(2_048, "a"),
    Buffer.from("4f4a1042", "hex"),
    png.subarray(-12),
  ]).toString("base64")}`;
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "dovspace-bots-share-"));
  process.env.PASEO_HOME = home;
});
afterEach(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe("bot export/import", () => {
  it("exports no PM scope, write policy, credentials or results chats", async () => {
    await ensureBotHome("bot-1");
    const initial = await readMemory("bot-1", "MEMORY.md");
    await writeMemory("bot-1", "MEMORY.md", "PM_INTEGRATION_TOKEN=super-secret\npm_v4_session=cookie-secret\n- fact", initial.revision);
    await mkdir(join(botDataPath("bot-1"), "skills", "release"), { recursive: true });
    await writeFile(join(botDataPath("bot-1"), "skills", "release", "SKILL.md"), "# Release\n", "utf8");
    const exported = await exportBot({ bot: bot("bot-1", "One"), includeMemory: true });
    expect(exported.json).not.toContain("super-secret");
    expect(exported.json).not.toContain("cookie-secret");
    expect(exported.json).not.toContain('"writeMode"');
    expect(exported.json).not.toContain('"pm"');
    const payload = JSON.parse(exported.json) as {
      bot: { routines: { enabled: boolean; resultsChatId: string | null }[] };
      skills: { id: string }[];
    };
    expect(exported.json).not.toContain("PRJ-1");
    expect(exported.json).not.toContain("ws-1");
    expect(payload.bot.routines[0]).toMatchObject({ enabled: false, target: null, resultsChatId: null, schedule: { projectIds: [] } });
    expect(payload.skills.map((skill) => skill.id)).toContain("release");
    expect(exported.json).toContain("fact");
  });

  it("imports a new bot with empty PM scope and paused routines", async () => {
    await ensureBotHome("bot-1");
    await mkdir(join(botDataPath("bot-1"), "skills", "release"), { recursive: true });
    await writeFile(join(botDataPath("bot-1"), "skills", "release", "SKILL.md"), "# Release\n", "utf8");
    const initial = await readMemory("bot-1", "MEMORY.md");
    await writeMemory("bot-1", "MEMORY.md", "- fact", initial.revision);
    const agent = { provider: "custom-provider", model: "model-x", modeId: "ask", thinkingOptionId: "high" };
    const avatar = { ...bot("bot-1", "One").avatar, seed: "editable-seed", imageUrl: "https://example.com/picture.png?size=128" };
    const exported = await exportBot({ bot: { ...bot("bot-1", "One"), ...agent, avatar }, includeMemory: true });
    const imported = await importBotJson(exported.json);
    expect(imported.id).not.toBe("bot-1");
    expect(imported.pm).toMatchObject({ workspaceId: null, projectIds: [] });
    expect(imported.writeMode).toBe("propose");
    expect(imported).toMatchObject(agent);
    expect(imported.avatar).toEqual(avatar);
    expect(imported.routines).toHaveLength(1);
    expect(imported.routines[0]!.enabled).toBe(false);
    expect(imported.skillIds).toContain("release");
    expect((await readMemory(imported.id, "MEMORY.md")).text).toContain("fact");
    expect((await readFile(join(botDataPath(imported.id), "skills", "release", "SKILL.md"), "utf8"))).toContain("Release");
  });

  it("accepts a paseo-bots v1 file", async () => {
    const imported = await importBotJson(
      JSON.stringify({
        format: "paseo-bots",
        version: 1,
        bot: { name: "Legacy", provider: "claude", socket: "ignored", routines: bot("source", "Private").routines },
        files: {},
      }),
    );
    expect(imported.name).toBe("Legacy");
    expect(imported.routines[0]).toMatchObject({ target: null, enabled: false, schedule: { projectIds: [] } });
    expect(imported.pm.workspaceId).toBeNull();
    expect(imported.avatar).toEqual({ seed: "bot", style: "pixel", palette: null, shape: "circle", imageUrl: null });
  });

  it.each([
    "file:///tmp/picture.png",
    "https://example.com/picture.%73vg",
    "data:image/svg+xml;base64,PHN2Zz4=",
    "data:image/png;base64,PHN2Zz4=",
    `data:image/png;base64,${"iVBORw0KGgoA".repeat(6_000)}`,
  ])("preserves the generated picture for an unsupported custom source %#", async (imageUrl) => {
    const imported = await importBotJson(JSON.stringify({
      format: "paseo-bots", version: 2, bot: { name: "Fallback", avatar: { seed: "keep-me", palette: 2, imageUrl } },
    }));
    expect(imported.avatar).toMatchObject({ seed: "keep-me", palette: 2, imageUrl: null });
  });
});

describe("team export/import", () => {
  it("transfers uploaded pictures, preserves generated pictures, and maps members to new ids", async () => {
    await ensureBotHome("bot-a");
    await ensureBotHome("bot-b");
    const a = bot("bot-a", "A");
    const b = bot("bot-b", "B");
    const imageUrl = uploadedPicture();
    const avatar = { ...a.avatar, imageUrl };
    const logo = { seed: "custom team", palette: 4, imageUrl };
    const stored = botSettings.schema.parse({
      bots: [{ ...a, avatar }, b],
      teams: [
        { ...team("bot-a", ["bot-a", "bot-b"]), logo, seats: [{ botId: "bot-b", duty: "Review", active: true }] },
        { ...team("bot-b", ["bot-b"]), id: "team-2", seats: [{ botId: "bot-b", duty: "Coordinate", active: false }] },
      ],
    });
    const exported = botsShareExportTeamRpc.output.parse(await exportTeam({ ...stored, includeMemory: false }));
    const imported = botsShareImportTeamRpc.output.parse(await importTeamJson(botsShareImportTeamRpc.input.parse(exported).json));
    expect(imported.bots).toHaveLength(2);
    const importedTeam = imported.teams[0]!;
    expect(importedTeam.seats).toEqual([{ botId: imported.bots[1]!.id, duty: "Review", active: false }]);
    expect(imported.teams[1]).toMatchObject({ leadBotId: imported.bots[1]!.id,
      seats: [{ botId: imported.bots[1]!.id, duty: "Coordinate", active: false }] });
    expect(imported.bots[0]!.avatar).toEqual(avatar);
    expect(imported.bots[1]!.avatar).toEqual(b.avatar);
    expect(importedTeam.logo).toEqual(logo);
    expect(importedTeam.leadBotId).toBe(imported.bots[0]!.id);
    expect(importedTeam.memberIds).toEqual([imported.bots[0]!.id, imported.bots[1]!.id]);
    expect(imported.bots.every((entry) => entry.routines.every((routine) => !routine.enabled))).toBe(true);
    expect(imported.bots.every((entry) => entry.pm.workspaceId === null)).toBe(true);
  });
});
