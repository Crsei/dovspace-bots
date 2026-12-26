import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { pluginDataPath } from "./bot-home";
import { readJsonFile, writeJsonFile } from "./files";
import { deleteMemory, readMemory, writeMemory } from "./memory";

const KEEP_ENTRIES = 200;

export type MemoryWriter = "app" | "chat" | "undo";

export interface MemoryHistoryEntry {
  id: string;
  at: string;
  by: MemoryWriter;
  file: string;
  before: string | null;
  after: string | null;
  added: number;
  removed: number;
  undoable: boolean;
}

interface HistoryFile {
  entries: MemoryHistoryEntry[];
}

function historyPath(botId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(botId)) throw new Error("Invalid bot ID.");
  return join(pluginDataPath(), "memory-history", `${botId}.json`);
}

async function readHistory(botId: string): Promise<HistoryFile> {
  return readJsonFile<HistoryFile>(historyPath(botId), { entries: [] });
}

async function appendHistory(botId: string, entry: MemoryHistoryEntry): Promise<void> {
  const file = await readHistory(botId);
  await writeJsonFile(historyPath(botId), {
    entries: [...file.entries, entry].slice(-KEEP_ENTRIES),
  });
}

function lineCounts(before: string | null, after: string | null): { added: number; removed: number } {
  const old = new Map<string, number>();
  for (const line of (before ?? "").split("\n")) old.set(line, (old.get(line) ?? 0) + 1);
  let added = 0;
  let same = 0;
  for (const line of (after ?? "").split("\n")) {
    const count = old.get(line) ?? 0;
    if (count > 0) {
      old.set(line, count - 1);
      same++;
    } else {
      added++;
    }
  }
  const totalOld = before === null ? 0 : before.split("\n").length;
  return { added: after === null ? 0 : added, removed: before === null ? 0 : totalOld - same };
}

export async function writeMemoryWithHistory(input: {
  botId: string;
  name: string;
  text: string;
  by: MemoryWriter;
  expectedRevision: string | null;
}): Promise<{ revision: string }> {
  const before = await readMemory(input.botId, input.name);
  const result = await writeMemory(input.botId, input.name, input.text, input.expectedRevision);
  await appendHistory(input.botId, {
    id: `mh-${randomBytes(6).toString("hex")}`,
    at: new Date().toISOString(),
    by: input.by,
    file: input.name,
    before: before.text,
    after: input.text,
    ...lineCounts(before.text, input.text),
    undoable: true,
  });
  return result;
}

export async function deleteMemoryWithHistory(input: {
  botId: string;
  name: string;
  by: MemoryWriter;
  expectedRevision: string | null;
}): Promise<{ ok: boolean }> {
  const before = await readMemory(input.botId, input.name);
  const result = await deleteMemory(input.botId, input.name, input.expectedRevision);
  await appendHistory(input.botId, {
    id: `mh-${randomBytes(6).toString("hex")}`,
    at: new Date().toISOString(),
    by: input.by,
    file: input.name,
    before: before.text,
    after: null,
    ...lineCounts(before.text, null),
    undoable: true,
  });
  return result;
}

export async function listMemoryHistory(botId: string): Promise<MemoryHistoryEntry[]> {
  return (await readHistory(botId)).entries;
}

export async function undoMemoryHistory(botId: string, id: string): Promise<{ ok: boolean }> {
  const file = await readHistory(botId);
  const entry = file.entries.find((candidate) => candidate.id === id);
  if (!entry || !entry.undoable) throw new Error("That memory change is no longer available to undo.");
  const current = await readMemory(botId, entry.file);
  if (entry.before === null) {
    await deleteMemory(botId, entry.file, current.revision);
  } else {
    await writeMemory(botId, entry.file, entry.before, current.revision);
  }
  const undone = new Set([entry.id]);
  await writeJsonFile(historyPath(botId), {
    entries: file.entries.map((candidate) =>
      undone.has(candidate.id)
        ? { ...candidate, undoable: false }
        : candidate.undoable && candidate.file === entry.file && candidate.at > entry.at
          ? { ...candidate, undoable: false }
          : candidate,
    ),
  });
  return { ok: true };
}
