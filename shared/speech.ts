import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { redactSecrets } from "./activity";

export const botSpeechSettings = defineSettings({
  id: "speech",
  scope: "device",
  version: 1,
  schema: z.object({ autoRead: z.boolean().default(false), voiceId: z.string().max(500).nullable().default(null) }),
});

const CHUNK_SIZE = 220;
const MAX_READING = 24_000;

/** Remove executable examples and link targets; read text only through a local device voice. */
export function speechChunks(markdown: string): string[] {
  const prose = redactSecrets(markdown.slice(0, MAX_READING))
    .replace(/(?:^|\n) {0,3}(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?(?:\n {0,3}\1[ \t]*(?=\n|$)|$)|$)/g, " ")
    .replace(/(`+)[^\n]*?\1/g, " ")
    .replace(/!\[[^\]]*\]\([^\n)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^\n)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/^\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/[*_~|#]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chunks: string[] = [];
  let start = 0;
  while (start < prose.length) {
    let end = Math.min(prose.length, start + CHUNK_SIZE);
    if (end < prose.length) {
      const window = prose.slice(start, end);
      const sentenceEnd = window.search(/[.!?。！？][^.!?。！？]*$/);
      const space = window.lastIndexOf(" ");
      if (sentenceEnd >= CHUNK_SIZE / 2) end = start + sentenceEnd + 1;
      else if (space >= CHUNK_SIZE / 2) end = start + space;
      else if (/[\uD800-\uDBFF]/.test(prose[end - 1]!)) end--;
    }
    const piece = prose.slice(start, end).trim();
    if (piece) chunks.push(piece);
    start = end;
  }
  return chunks;
}

export interface ReplyToRead { seq: number; text: string }
export interface SpeechTimelineEntry {
  seqStart: number;
  item: { type: string; text?: string };
}

/** Sequence IDs remain stable across refreshes and when older entries are prepended. */
export function newestSpeechReply(entries: readonly SpeechTimelineEntry[]): ReplyToRead | null {
  for (let index = entries.length - 1; index >= 0; index--) {
    const { item, seqStart } = entries[index]!;
    if (item.type === "user_message") return null;
    if (item.type === "assistant_message" && item.text?.trim()) return { seq: seqStart, text: item.text };
  }
  return null;
}

export function nextSpeechReply(
  state: { key: string; seen: number } | null,
  current: { key: string; ready: boolean; idle: boolean; failed: boolean; enabled: boolean; expectNew: boolean; latest: ReplyToRead | null },
): { state: { key: string; seen: number } | null; speak: ReplyToRead | null } {
  if (!current.ready) return { state: state?.key === current.key ? state : null, speak: null };
  const seq = current.latest?.seq ?? -1;
  if (!current.enabled || (state?.key !== current.key && !current.expectNew)) {
    return { state: { key: current.key, seen: state?.key === current.key ? Math.max(state.seen, seq) : seq }, speak: null };
  }
  const seen = state?.key === current.key ? state.seen : -1;
  if (current.failed) return { state: { key: current.key, seen: Math.max(seen, seq) }, speak: null };
  if (!current.idle || seq <= seen) return { state: { key: current.key, seen }, speak: null };
  return { state: { key: current.key, seen: seq }, speak: current.latest };
}
