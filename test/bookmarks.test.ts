import { describe, expect, it } from "vitest";
import {
  MAX_MESSAGE_BOOKMARKS,
  bookmarkKey,
  bookmarksFor,
  quoteMessage,
  setMessageBookmark,
} from "../shared/bookmarks";

function bookmark(chatId = "chat-1", rowKey = "e1") {
  return {
    botId: "bot-1",
    chatId,
    rowKey,
    role: "assistant" as const,
    chatTitle: "A chat",
    text: "Hello",
    createdAt: "2026-11-29T00:00:00.000Z",
  };
}

describe("message bookmarks", () => {
  it("adds once, removes, and scopes by bot/chat", () => {
    const first = setMessageBookmark([], bookmark(), true);
    const second = setMessageBookmark(first, bookmark(), true);
    expect(second).toHaveLength(1);
    expect(bookmarksFor(second, "bot-1")).toHaveLength(1);
    expect(bookmarksFor(second, "bot-1", "chat-2")).toHaveLength(0);
    expect(setMessageBookmark(second, bookmark(), false)).toHaveLength(0);
    expect(bookmarkKey(bookmark())).toContain("chat-1");
  });

  it("caps bookmarks", () => {
    const all = Array.from({ length: MAX_MESSAGE_BOOKMARKS }, (_, index) => bookmark(`chat-${index}`, `e${index}`));
    expect(() => setMessageBookmark(all, bookmark("new", "e999"), true)).toThrow(/saved messages/);
  });

  it("quotes without submitting or dropping lines", () => {
    expect(quoteMessage("one\ntwo", "assistant")).toBe("> Bot replied:\n> one\n> two\n\n");
    expect(quoteMessage("  ", "user")).toBe("");
  });
});
