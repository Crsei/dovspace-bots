import { describe, expect, it } from "vitest";
import { nextSpeechReply, newestSpeechReply, speechChunks } from "../shared/speech";

describe("device speech", () => {
  it("reads prose without reading code, image addresses or link targets", () => {
    expect(speechChunks("# 项目报告\n```sh\nSECRET='abc'\n```\n~~~\nSENSITIVE\n~~~\n处理 [工单](https://example.com/secret)，不要念 `export KEY=oops`。 ![photo](https://example.com/pic)\nhttps://example.com/key")).toEqual(["项目报告 处理 工单，不要念 。"]);
    expect(speechChunks("\n```\nnot for speech")).toEqual([]);
  });
  it("bounds every sentence, including unspaced CJK and surrogate pairs", () => {
    const text = `A${"语🎵".repeat(800)}`;
    const chunks = speechChunks(text);
    expect(chunks.join("")).toBe(text);
    expect(chunks.every(chunk => chunk.length <= 220)).toBe(true);
    expect(chunks.every(chunk => !/[\uD800-\uDBFF]$/.test(chunk))).toBe(true);
  });
  it("reads only the newly observed complete reply, never history or stale rows", () => {
    const chat = { key: "bot/a", ready: true, idle: true, failed: false, enabled: true, expectNew: false, latest: { seq: 11, text: "old reply" } };
    const opened = nextSpeechReply(null, chat);
    expect(opened.speak).toBeNull();
    const partial = nextSpeechReply(opened.state, { ...chat, idle: false, latest: { seq: 22, text: "part of a reply" } });
    expect(partial.speak).toBeNull();
    const done = nextSpeechReply(partial.state, { ...chat, latest: { seq: 22, text: "complete reply" } });
    expect(done.speak).toEqual({ seq: 22, text: "complete reply" });
    expect(nextSpeechReply(done.state, { ...chat, latest: { seq: 22, text: "complete reply" } }).speak).toBeNull();
    expect(nextSpeechReply(done.state, { ...chat, key: "bot/another-chat" }).speak).toBeNull();
    expect(nextSpeechReply(null, { ...chat, key: "bot/new", expectNew: true }).speak).toEqual(chat.latest);
    expect(nextSpeechReply(opened.state, { ...chat, failed: true, latest: { seq: 99, text: "unfinished" } }).speak).toBeNull();
  });
  it("does not mistake the previous assistant for the reply to a newer user message", () => {
    expect(newestSpeechReply([
      { seqStart: 5, item: { type: "assistant_message", text: "Old" } },
      { seqStart: 7, item: { type: "user_message", text: "New question" } },
    ])).toBeNull();
  });
});
