import { describe, expect, it } from "vitest";
import { countChatUsage, type BotUsage } from "../shared/bot-usage";

describe("reported bot usage", () => {
  it("counts conversations without guessing omitted tokens or charges", () => {
    const usage: BotUsage = { chats: 0, inputTokens: null, outputTokens: null, totalCostUsd: null };
    countChatUsage(usage, null);
    countChatUsage(usage, { inputTokens: 7, outputTokens: 0 });
    expect(usage).toEqual({ chats: 2, inputTokens: 7, outputTokens: 0, totalCostUsd: null });
    countChatUsage(usage, { inputTokens: 3, totalCostUsd: 0 });
    expect(usage).toEqual({ chats: 3, inputTokens: 10, outputTokens: 0, totalCostUsd: 0 });
  });

  it("adds reported amounts without treating invalid provider numbers as usage", () => {
    const usage: BotUsage = { chats: 0, inputTokens: null, outputTokens: null, totalCostUsd: null };
    countChatUsage(usage, { inputTokens: NaN, outputTokens: 2, totalCostUsd: -1 });
    countChatUsage(usage, { inputTokens: 0, outputTokens: 4, totalCostUsd: 0.005 });
    countChatUsage(usage, { totalCostUsd: 0.01 });
    expect(usage).toEqual({ chats: 3, inputTokens: 0, outputTokens: 6, totalCostUsd: 0.015 });
  });
});
