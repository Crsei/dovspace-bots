import { expect, it } from "vitest";
import { BotSchema, TeamSchema } from "../shared/bot";
import { workKey } from "../shared/work-scope";
import { botPreviewKey, contactKey, conversationRows, previewLine, samePreview, visibleRows } from "../client/conversation-list";
import { DEFAULT_LIST_UI } from "../client/organization";

it("opens and searches each project independently and drops revoked previews and counts", () => {
  const bot = BotSchema.parse({ id: "lead", name: "Lead", provider: "mock", createdAt: "", updatedAt: "", pinned: true, pm: { workspaceId: "ws", projectIds: ["a", "b"], defaultProjectId: "a", snapshotAt: "" } });
  const team = TeamSchema.parse({ id: "room", name: "Delivery", leadBotId: bot.id, createdAt: "", updatedAt: "" });
  const a = { teamId: team.id, workspaceId: "ws", projectId: "a" }, b = { ...a, projectId: "b" };
  const previews = { [workKey(a)]: { at: "2026-01-01T00:00:00Z", unread: 1, text: "Earlier", projectName: "Contracts" }, [workKey(b)]: { at: "2026-01-02T00:00:00Z", unread: 2, text: "Acceptance boundary", projectName: "Reporting" } };
  const person = { id: bot.id, name: "Lead", preview: "A separate private message", updatedAt: null, latestSequence: 1 };
  const rows = conversationRows("host", [bot], [team], [person], previews, DEFAULT_LIST_UI, null);
  expect(visibleRows(rows, "all", "", false).map(r => r.kind)).toEqual(["bot", "group", "group", "person"]);
  expect(visibleRows(rows, "group", "", false)).toMatchObject([
    { key: workKey(b), scope: b, unread: 2 }, { key: workKey(a), scope: a, unread: 1 },
  ]);
  expect(visibleRows(rows, "group", "BOUNDARY", false)).toMatchObject([{ scope: b, unread: 2 }]);
  expect(visibleRows(rows, "group", "contracts", true)).toMatchObject([{ scope: a, text: "Earlier" }]);
  expect(visibleRows(rows, "person", "private", true)).toMatchObject([{ person }]);
  const narrowed = conversationRows("host", [{ ...bot, pm: { ...bot.pm, projectIds: ["a"] } }], [team], [person], previews, DEFAULT_LIST_UI, null);
  expect(visibleRows(narrowed, "all", "boundary", false)).toEqual([]);
  expect(visibleRows(narrowed, "group", "", false)).toMatchObject([{ scope: a, unread: 1 }]);
});

it("keeps empty and unavailable rooms addressable without falling back to the default project", () => {
  const bot = BotSchema.parse({ id: "lead", name: "Lead", provider: "mock", createdAt: "", updatedAt: "", pm: { workspaceId: "ws", projectIds: ["a", "b", "b"], defaultProjectId: "a" } });
  const team = TeamSchema.parse({ id: "room", name: "Delivery", leadBotId: bot.id, createdAt: "", updatedAt: "" });
  const a = { teamId: team.id, workspaceId: "ws", projectId: "a" }, b = { ...a, projectId: "b" };
  const previews = { [workKey(a)]: { unavailable: true }, [workKey({ ...b, workspaceId: "old" })]: { text: "Private", unread: 7 } };
  const groups = (lead: typeof bot) => visibleRows(conversationRows("host", [lead], [team], [], previews, DEFAULT_LIST_UI, null), "group", "", true);
  expect(groups(bot)).toMatchObject([
    { key: workKey(a), scope: a, unavailable: true, ready: true },
    { key: workKey(b), scope: b, unavailable: false, ready: false, unread: 0, text: "Lead" },
  ]);
  expect(groups({ ...bot, archived: true })).toMatchObject([{ key: contactKey("group", team.id), unread: 0, ready: true }]);
  expect(samePreview({ unread: 1 }, { unread: 1, projectName: "Renamed" })).toBe(false);
  expect(samePreview({ chatId: "a", status: "running" }, { chatId: "a", status: "idle" })).toBe(false);
});

it("filters live and unread conversations without dropping an active project or leaking archived agents", () => {
  const agent = BotSchema.parse({ id: "busy", name: "Busy", provider: "opencode", model: "ollama/qwen3:8b", createdAt: "", updatedAt: "", pm: { workspaceId: "ws", projectIds: ["a", "b"] } });
  const lead = { ...agent, id: "lead", name: "Lead" }, archived = { ...agent, id: "old", archived: true };
  const team = TeamSchema.parse({ id: "room", name: "Test", leadBotId: lead.id, createdAt: "", updatedAt: "" });
  const previews = {
    [botPreviewKey("host", agent)]: { status: "running", text: "Processing", sentByMe: true },
    [botPreviewKey("host", archived)]: { status: "failed" },
    [workKey({ teamId: team.id, workspaceId: "ws", projectId: "a" })]: { status: "waiting", unread: 0 },
    [workKey({ teamId: team.id, workspaceId: "ws", projectId: "b" })]: { unread: 3 },
  };
  const rows = conversationRows("host", [agent, lead, archived], [team], [], previews, { ...DEFAULT_LIST_UI, showArchived: true }, null);
  expect(visibleRows(rows, "all", "", false, true)).toMatchObject([{ name: "Busy", sentByMe: true }, { status: "waiting" }, { unread: 3 }]);
  expect(visibleRows(rows, "bot", "QWEN3", false, true)).toMatchObject([{ name: "Busy" }]);
  expect(previewLine("## **Review**\n[changes](https://example.org)")).toBe("Review changes");
  expect(samePreview({ text: "OK", sentByMe: true }, { text: "OK", sentByMe: false })).toBe(false);
});

it("distinguishes equally named projects and only finds a teammate in rooms they can join", () => {
  const lead = BotSchema.parse({ id: "lead", name: "Lead", provider: "mock", createdAt: "", updatedAt: "", pm: { workspaceId: "ws", projectIds: ["a", "b"] } });
  const member = { ...lead, id: "qa", name: "Reviewer", pm: { ...lead.pm, projectIds: ["b"] } };
  const team = TeamSchema.parse({ id: "room", name: "Delivery", leadBotId: lead.id, memberIds: [lead.id, member.id], createdAt: "", updatedAt: "" });
  const a = { teamId: team.id, workspaceId: "ws", projectId: "a" }, b = { ...a, projectId: "b" };
  const previews = { [workKey(a)]: { projectName: "Reports" }, [workKey(b)]: { projectName: "Reports" } };
  const rows = conversationRows("host", [lead, member], [team], [], previews, DEFAULT_LIST_UI, null);
  const rooms = visibleRows(rows, "group", "", true);
  expect(rooms[0]!.name).not.toBe(rooms[1]!.name);
  expect(visibleRows(rows, "group", "Reviewer", true)).toMatchObject([{ scope: b }]);
});

it("does not open a local session or a former host’s session after a bot changes execution host", () => {
  const bot = BotSchema.parse({ id: "qa", name: "QA", provider: "mock", createdAt: "", updatedAt: "", title: "Reviews" });
  const remote = { ...bot, execution: { mode: "remote-private" as const, hostId: "remote", workspaceId: "ws" } };
  const previews = { [botPreviewKey("owner", bot)]: { chatId: "local-secret", text: "local only" }, [botPreviewKey("other", remote)]: { chatId: "other-secret", text: "other owner only" } };
  const rows = conversationRows("owner", [remote], [], [], previews, DEFAULT_LIST_UI, null);
  expect(rows).toMatchObject([{ agentId: undefined, ready: false, text: "Reviews" }]);
  expect(visibleRows(rows, "all", "only", false)).toEqual([]);
});
