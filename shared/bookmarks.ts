import { z } from "zod";

export const MAX_MESSAGE_BOOKMARKS = 500;

/** A device-synced reference to a message in Paseo's timeline; the text is a local excerpt. */
export const MessageBookmarkSchema = z.object({
  botId: z.string().min(1).max(120),
  chatId: z.string().min(1).max(200),
  /** `e<seqStart>`; a replaced timeline must not remap a bookmark silently. */
  rowKey: z.string().max(32).regex(/^e\d+$/),
  role: z.enum(["user", "assistant"]),
  chatTitle: z.string().max(200).default(""),
  text: z.string().max(4000).default(""),
  createdAt: z.string(),
});
export type MessageBookmark = z.infer<typeof MessageBookmarkSchema>;

export function bookmarkKey(bookmark: Pick<MessageBookmark, "botId" | "chatId" | "rowKey">): string {
  return `${bookmark.botId}\0${bookmark.chatId}\0${bookmark.rowKey}`;
}

export function setMessageBookmark(
  current: readonly MessageBookmark[],
  bookmark: MessageBookmark,
  saved: boolean,
): MessageBookmark[] {
  const key = bookmarkKey(bookmark);
  const exists = current.some((entry) => bookmarkKey(entry) === key);
  if (!saved) return current.filter((entry) => bookmarkKey(entry) !== key);
  if (exists) return [...current];
  if (current.length >= MAX_MESSAGE_BOOKMARKS) {
    throw new Error(`You have ${MAX_MESSAGE_BOOKMARKS} saved messages. Remove one before saving another.`);
  }
  return [MessageBookmarkSchema.parse(bookmark), ...current];
}

export function bookmarksFor(
  all: readonly MessageBookmark[],
  botId: string,
  chatId?: string,
): MessageBookmark[] {
  return all.filter((entry) => entry.botId === botId && (chatId === undefined || entry.chatId === chatId));
}

export function quoteMessage(text: string, role: "user" | "assistant"): string {
  if (!text.trim()) return "";
  if (text.length > 64_000) throw new Error("This message is too long to quote in full.");
  return `> ${role === "user" ? "You wrote" : "Bot replied"}:\n${text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n")}\n\n`;
}
