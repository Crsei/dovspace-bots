import { lstat, mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { BOT_ID } from "../shared/bot";
import { ensureRealDirectory, missingFile } from "./files";

function pluginDataRoot(): string {
  return join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "plugin-data");
}

export function pluginDataPath(): string {
  return join(pluginDataRoot(), "dovspace-bots");
}

/** All bot workspaces live under one Paseo project directory. */
export function botsHomePath(): string {
  return join(pluginDataPath(), "shared", "Dovspace Bots");
}

export function botDataPath(botId: string): string {
  if (!BOT_ID.test(botId)) throw new Error("Invalid bot ID.");
  return join(botsHomePath(), botId);
}

const PROJECT_ICON = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#5179b0"/><g transform="translate(12.8 12.8) scale(1.6)" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/></g></svg>`;

let homePreparation: Promise<void> | null = null;

/** Creates the shared project folder and its icon once per process. */
export function ensureBotsHome(): Promise<void> {
  homePreparation ??= (async () => {
    const path = botsHomePath();
    await mkdir(path, { recursive: true, mode: 0o700 });
    await writeFile(
      join(path, "README.md"),
      "Dovspace Bots: one folder per bot, each the working folder of that bot's Paseo workspace.\n",
      { flag: "w", mode: 0o600 },
    );
    await writeFile(join(path, "icon.svg"), PROJECT_ICON, { flag: "w", mode: 0o600 });
  })();
  return homePreparation;
}

/** The bot's folder, with MEMORY.md and memory/ in place. */
export async function ensureBotHome(botId: string): Promise<{ root: string; path: string }> {
  await ensureBotsHome();
  const root = botsHomePath();
  const path = botDataPath(botId);
  const info = await lstat(path).catch(() => null);
  if (info && (!info.isDirectory() || info.isSymbolicLink())) {
    throw new Error(`The bot folder is not a real directory: ${path}`);
  }
  await ensureRealDirectory(root, path);
  await ensureRealDirectory(path, join(path, "memory"));
  await ensureRealDirectory(path, join(path, "memory", "projects"));
  await ensureRealDirectory(path, join(path, "memory", "log"));
  const memory = join(path, "MEMORY.md");
  let memoryInfo = await lstat(memory).catch((error: unknown) => {
    if (missingFile(error)) return null;
    throw error;
  });
  if (!memoryInfo) {
    try {
      // Exclusive creation also refuses a symlink installed after lstat.
      await writeFile(memory, "", { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
      memoryInfo = await lstat(memory);
    }
  }
  if (memoryInfo && !memoryInfo.isFile()) throw new Error("The bot memory file is not a regular file.");
  return { root, path };
}
