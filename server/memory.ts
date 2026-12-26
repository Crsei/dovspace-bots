import { createHash } from "node:crypto";
import { appendFile, lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { localDay, parseLog, type LogEntry } from "../shared/activity";
import { clipMemory } from "../shared/prompt";
import { botDataPath, ensureBotHome } from "./bot-home";
import { atomicWrite, ensureRealDirectory, missingFile, readRegularText } from "./files";

export const MAIN_MEMORY = "MEMORY.md";
export const MAX_MEMORY_FILE_BYTES = 2 * 1024 * 1024;
const TOPIC_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,120}\.md$/;
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,100}$/;
const LOG_DAY = /^\d{4}-\d{2}-\d{2}$/;

function assertProjectId(projectId: string): void {
  if (!PROJECT_ID.test(projectId)) throw new Error("Invalid PM project id for project memory.");
}

function assertTopicName(name: string): void {
  if (!TOPIC_NAME.test(name) || name.includes("/") || name === MAIN_MEMORY) {
    throw new Error("Use a simple .md file name for a memory topic.");
  }
}

/** MEMORY.md, memory/<topic>.md, memory/projects/<PRJ>.md. */
export function memoryFilePath(botId: string, name: string): string {
  if (name === MAIN_MEMORY) return join(botDataPath(botId), MAIN_MEMORY);
  if (name.startsWith("projects/")) {
    const projectId = name.slice("projects/".length).replace(/\.md$/, "");
    assertProjectId(projectId);
    return join(botDataPath(botId), "memory", "projects", `${projectId}.md`);
  }
  assertTopicName(name);
  return join(botDataPath(botId), "memory", name);
}

async function readText(path: string): Promise<string> {
  return (await readRegularText(path, MAX_MEMORY_FILE_BYTES)) ?? "";
}

async function topicNames(botId: string): Promise<string[]> {
  const directory = join(botDataPath(botId), "memory");
  const info = await lstat(directory).catch((error: unknown) => {
    if (missingFile(error)) return null;
    throw error;
  });
  if (!info) return [];
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error("The memory folder must be a real directory.");
  }
  return (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && TOPIC_NAME.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

export function memoryRevision(text: string | null): string | null {
  return text === null ? null : createHash("sha256").update(text).digest("hex");
}

export async function readMemory(botId: string, name: string): Promise<{ text: string; revision: string }> {
  const text = await readText(memoryFilePath(botId, name));
  return { text, revision: memoryRevision(text)! };
}

/** Compare-and-swap write. `expectedRevision: null` requires a new file. */
export async function writeMemory(
  botId: string,
  name: string,
  text: string,
  expectedRevision: string | null,
): Promise<{ revision: string }> {
  await ensureBotHome(botId);
  const path = memoryFilePath(botId, name);
  const current = await readRegularText(path, MAX_MEMORY_FILE_BYTES);
  const currentRevision = memoryRevision(current);
  if (currentRevision !== expectedRevision) {
    throw new Error(
      current === null
        ? `${name} does not exist yet. Reload before creating it.`
        : `${name} changed in another window. Reload and merge before saving.`,
    );
  }
  await atomicWrite(path, text);
  return { revision: memoryRevision(text)! };
}

export async function deleteMemory(
  botId: string,
  name: string,
  expectedRevision: string | null,
): Promise<{ ok: boolean }> {
  const path = memoryFilePath(botId, name);
  const current = await readRegularText(path, MAX_MEMORY_FILE_BYTES);
  if (memoryRevision(current) !== expectedRevision) {
    throw new Error(`${name} changed in another window. Reload before deleting it.`);
  }
  await rm(path, { force: true });
  return { ok: true };
}

export async function injectedMemory(botId: string): Promise<{
  text: string;
  truncated: boolean;
  injectedLines: number;
  injectedBytes: number;
}> {
  const text = await readText(join(botDataPath(botId), MAIN_MEMORY));
  const clipped = clipMemory(text);
  return {
    text: clipped.text,
    truncated: clipped.truncated,
    injectedLines: clipped.text ? clipped.text.split("\n").length : 0,
    injectedBytes: Buffer.byteLength(clipped.text, "utf8"),
  };
}

export async function listMemory(botId: string) {
  const files: { name: string; bytes: number; lines: number; topic: boolean }[] = [];
  const main = await readText(join(botDataPath(botId), MAIN_MEMORY));
  files.push({
    name: MAIN_MEMORY,
    bytes: Buffer.byteLength(main, "utf8"),
    lines: main ? main.split("\n").length : 0,
    topic: false,
  });
  for (const name of await topicNames(botId)) {
    const text = await readText(join(botDataPath(botId), "memory", name));
    files.push({
      name,
      bytes: Buffer.byteLength(text, "utf8"),
      lines: text ? text.split("\n").length : 0,
      topic: true,
    });
  }
  const projectsDir = join(botDataPath(botId), "memory", "projects");
  const info = await lstat(projectsDir).catch(() => null);
  if (info?.isDirectory() && !info.isSymbolicLink()) {
    for (const entry of await readdir(projectsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      const text = await readText(join(projectsDir, entry.name));
      files.push({
        name: `projects/${entry.name}`,
        bytes: Buffer.byteLength(text, "utf8"),
        lines: text ? text.split("\n").length : 0,
        topic: true,
      });
    }
  }
  const injected = await injectedMemory(botId);
  return {
    folder: botDataPath(botId),
    files,
    injectedLines: injected.injectedLines,
    injectedBytes: injected.injectedBytes,
    truncated: injected.truncated,
  };
}

/** Project memory for the current chat scope only. */
export async function projectMemory(
  botId: string,
  projectIds: readonly string[],
): Promise<{ projectId: string; text: string }[]> {
  const result: { projectId: string; text: string }[] = [];
  for (const projectId of projectIds) {
    if (!PROJECT_ID.test(projectId)) continue;
    const text = await readText(join(botDataPath(botId), "memory", "projects", `${projectId}.md`));
    if (text.trim()) result.push({ projectId, text });
  }
  return result;
}

function logFolder(botId: string): string {
  return join(botDataPath(botId), "memory", "log");
}

function logPath(botId: string, day: string): string {
  if (!LOG_DAY.test(day)) throw new Error(`Not a log day: ${day}`);
  return join(logFolder(botId), `${day}.md`);
}

export async function appendDailyLog(botId: string, line: string, at = new Date()): Promise<void> {
  await ensureBotHome(botId);
  await ensureRealDirectory(botDataPath(botId), logFolder(botId));
  const path = logPath(botId, localDay(at));
  const info = await lstat(path).catch((error: unknown) => {
    if (missingFile(error)) return null;
    throw error;
  });
  if (info && !info.isFile()) throw new Error("The daily log must be a regular file.");
  await appendFile(path, `${line}\n`, { encoding: "utf8", mode: 0o600 });
}

export async function listLogDays(botId: string) {
  const folder = logFolder(botId);
  const info = await lstat(folder).catch(() => null);
  if (!info) return { days: [] as { day: string; lines: number }[] };
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("The log folder must be a real directory.");
  const names = (await readdir(folder, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && LOG_DAY.test(entry.name.replace(/\.md$/, "")) && entry.name.endsWith(".md"))
    .map((entry) => entry.name.replace(/\.md$/, ""));
  const days: { day: string; lines: number }[] = [];
  for (const day of names.sort().reverse()) {
    const text = await readText(logPath(botId, day));
    days.push({ day, lines: text.split("\n").filter((line) => line.trim()).length });
  }
  return { days };
}

export async function readLogDay(botId: string, day: string): Promise<string> {
  return readText(logPath(botId, day));
}

export async function deleteLogDay(botId: string, day: string): Promise<{ ok: boolean }> {
  await rm(logPath(botId, day), { force: true });
  return { ok: true };
}

/** Log entries from the last `days` days, oldest first. */
export async function recentLogEntries(botId: string, days: number, now = new Date()): Promise<LogEntry[]> {
  const entries: LogEntry[] = [];
  for (let back = days - 1; back >= 0; back--) {
    const day = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() - back));
    entries.push(...parseLog(day, await readText(logPath(botId, day))));
  }
  return entries;
}
