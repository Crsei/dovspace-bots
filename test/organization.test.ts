import { describe, expect, it } from "vitest";
import { BotListUiSchema, BotSchema, TeamSchema, type Bot, type BotListUi } from "../shared/bot";
import type { BotsChatList } from "../shared/rpc";
import { botMoveTarget, changeChatList, chatListFor, DEFAULT_LIST_UI, finishBotDuplicate, orderedBots, orderedChats, pruneChatLists, swapBots } from "../client/organization";

function bot(id: string, overrides: Partial<Bot> = {}) {
  return BotSchema.parse({ id, name: id, provider: "codex", createdAt: "", updatedAt: "", ...overrides });
}

function chat(id: string, day: number, archived = false): BotsChatList["chats"][number] {
  return { id, title: id, status: "idle", updatedAt: `2026-12-0${day}T00:00:00.000Z`, routineId: null, archived };
}

const readOrder = (ui: BotListUi, chats: BotsChatList["chats"]) =>
  orderedChats(chats, chatListFor(ui, "bot-a", chats), ui.chatOrder).map(({ id }) => id);

it("moves bots inside their team and pin group without shifting other slots", () => {
  const z = bot("z"), other = bot("other"), archived = bot("archived", { archived: true });
  const pin = bot("pin", { pinned: true }), a = bot("a");
  const bots = [z, other, archived, pin, a];
  const team = TeamSchema.parse({ id: "team-a", name: "A team", leadBotId: z.id, memberIds: [z.id, a.id, pin.id, archived.id], createdAt: "", updatedAt: "" });

  expect(botMoveTarget(bots, [team], a, 1)).toBeUndefined();
  const secondary = { ...team, id: "team-b", leadBotId: a.id, memberIds: [a.id] };
  expect(botMoveTarget(bots, [team, secondary], a, -1)).toBeUndefined();
  expect(botMoveTarget(bots, [team], pin, -1)).toBeUndefined();
  const target = botMoveTarget(bots, [team], a, -1)!;
  const reloaded = BotSchema.array().parse(JSON.parse(JSON.stringify(swapBots(bots, a, target))));
  expect(reloaded.map(({ id }) => id)).toEqual(["a", "other", "archived", "pin", "z"]);
  expect(orderedBots(reloaded.filter((entry) => !entry.archived), "manual").map(({ id }) => id)).toEqual(["pin", "a", "other", "z"]);
});

describe("chat organization", () => {
  it("uses only active owned IDs for changing preferences and keeps archives visible at the tail", () => {
    const chats = [chat("active", 1), chat("archived", 3, true), chat("recent", 2)];
    const ui: BotListUi = { ...DEFAULT_LIST_UI, chatLists: [
      { botId: "bot-a", pinned: ["archived", "missing", "foreign"], manual: ["foreign", "active", "archived"] },
      { botId: "bot-b", pinned: ["foreign"], manual: [] },
    ] };
    expect(changeChatList(ui, "bot-a", chats, { kind: "pin", id: "foreign" })).toBeNull();
    expect(changeChatList(ui, "bot-a", chats, { kind: "pin", id: "archived" })).toBeNull();
    const next = changeChatList(ui, "bot-a", chats, { kind: "pin", id: "active" })!;
    expect(readOrder(next, chats)).toEqual(["active", "recent", "archived"]);
    expect(pruneChatLists(next, new Set(["bot-a"])).chatLists).toEqual([
      { botId: "bot-a", pinned: ["active"], manual: ["active"] },
    ]);
  });

  it("preserves manual ranks across activity changes, sorting toggles, and a settings reload", () => {
    const chats = [chat("older", 1), chat("newer", 3), chat("pinned", 2)];
    const pinned = changeChatList(DEFAULT_LIST_UI, "bot-a", chats, { kind: "pin", id: "pinned" })!;
    const manual = changeChatList(pinned, "bot-a", chats, { kind: "order" })!;
    const moved = changeChatList(manual, "bot-a", chats, { kind: "move", id: "older", direction: -1 })!;
    const activity = changeChatList(moved, "bot-a", chats, { kind: "order" })!;
    const refreshed = [chat("appended", 5), chat("older", 4), chat("newer", 4), chat("pinned", 1)];
    expect(readOrder(activity, refreshed)).toEqual(["pinned", "appended", "newer", "older"]);
    const reloaded = BotListUiSchema.parse(JSON.parse(JSON.stringify(activity)));
    const restored = changeChatList(reloaded, "bot-a", refreshed, { kind: "order" })!;
    expect(readOrder(restored, refreshed)).toEqual(["pinned", "older", "newer", "appended"]);
    expect(changeChatList(restored, "bot-a", refreshed, { kind: "move", id: "pinned", direction: 1 })).toBeNull();
    const unpinned = changeChatList(restored, "bot-a", refreshed, { kind: "pin", id: "pinned" })!;
    expect(readOrder(unpinned, refreshed)).toEqual(["older", "pinned", "newer", "appended"]);
  });
});

it("finishes a duplicate without importing any source execution scope or grants", () => {
  const source = bot("source", {
    name: "Planner", modeId: "bypassPermissions", alwaysAllow: ["Bash"], writeMode: "write", contactBots: "allow",
    avatar: { seed: "custom", shape: "square", palette: 1, style: "pixel", imageUrl: "https://example.com/avatar.png" },
    pm: { workspaceId: "ws", projectIds: ["prj"], defaultProjectId: "prj", snapshotAt: "" },
    soul: "PM_INTEGRATION_TOKEN=private-token\nKeep the summary short.",
    routines: [{ id: "run", name: "Review", prompt: "Check triage.", enabled: true, createdAt: "",
      resultsChatId: "old-chat", pmOutput: { kind: "comment", taskId: "pm-task" },
      target: { workspaceId: "ws", projectId: "prj" },
      schedule: { kind: "pm-event", projectIds: ["prj"], eventTypes: ["updated"], aggregateKinds: [], debounceMs: 5000 } }],
  });
  const duplicate = finishBotDuplicate({ ...source, id: "new-bot" }, [source, bot("prior", { name: "Planner (Copy)" })], "Copy");
  expect(duplicate.name).toBe("Planner (Copy 2)");
  expect(duplicate.id).toBe("new-bot");
  expect(duplicate.avatar).toEqual(source.avatar);
  expect(duplicate.soul).toContain("Keep the summary short.");
  expect(duplicate.soul).not.toContain("private-token");
  expect(duplicate).toMatchObject({ modeId: null, contactBots: "off", writeMode: "propose", pm: { workspaceId: null, projectIds: [] } });
  expect(duplicate.alwaysAllow).toBeUndefined();
  expect(Object.hasOwn(duplicate, "alwaysAllow")).toBe(false);
  expect(duplicate.routines[0]).toMatchObject({ enabled: false, target: null, resultsChatId: null, pmOutput: { kind: "none" }, schedule: { projectIds: [] } });
  expect(source.routines[0]).toMatchObject({ enabled: true, resultsChatId: "old-chat", schedule: { projectIds: ["prj"] } });
});
