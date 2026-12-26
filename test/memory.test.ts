import { lstat, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureBotHome } from "../server/bot-home";
import {
  appendDailyLog,
  injectedMemory,
  listLogDays,
  listMemory,
  projectMemory,
  readLogDay,
  readMemory,
  writeMemory,
} from "../server/memory";
import {
  listMemoryHistory,
  undoMemoryHistory,
  writeMemoryWithHistory,
} from "../server/journal";

const previousHome = process.env.PASEO_HOME;
let home = "";

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "dovspace-bots-memory-"));
  process.env.PASEO_HOME = home;
});
afterEach(async () => {
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe("bot memory", () => {
  it("creates the home and applies the injection budget", async () => {
    await ensureBotHome("bot-1");
    const initial = await readMemory("bot-1", "MEMORY.md");
    await writeMemory("bot-1", "MEMORY.md", Array.from({ length: 205 }, (_, i) => `- fact ${i}`).join("\n"), initial.revision);
    const injected = await injectedMemory("bot-1");
    expect(injected.truncated).toBe(true);
    expect(injected.injectedLines).toBe(200);
  });

  it("never creates a file through a dangling MEMORY.md symlink", async () => {
    const { path } = await ensureBotHome("bot-1");
    const memory = join(path, "MEMORY.md");
    const outside = join(home, "outside-memory.txt");
    await rm(memory);
    await symlink(outside, memory);
    await expect(ensureBotHome("bot-1")).rejects.toThrow("The bot memory file is not a regular file.");
    await expect(lstat(outside)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a stale write instead of overwriting", async () => {
    await ensureBotHome("bot-1");
    const initial = await readMemory("bot-1", "MEMORY.md");
    await writeMemory("bot-1", "MEMORY.md", "- one", initial.revision);
    await expect(writeMemory("bot-1", "MEMORY.md", "- two", initial.revision)).rejects.toThrow(/changed in another window/);
    expect((await readMemory("bot-1", "MEMORY.md")).text).toBe("- one");
  });

  it("records history and undoes an edit", async () => {
    await ensureBotHome("bot-1");
    const initial = await readMemory("bot-1", "MEMORY.md");
    await writeMemoryWithHistory({ botId: "bot-1", name: "MEMORY.md", text: "- known", by: "app", expectedRevision: initial.revision });
    const history = await listMemoryHistory("bot-1");
    expect(history[0]).toMatchObject({ file: "MEMORY.md", added: 1 });
    await undoMemoryHistory("bot-1", history[0]!.id);
    expect((await readMemory("bot-1", "MEMORY.md")).text).toBe("");
  });

  it("reads project memory only for the requested project", async () => {
    await ensureBotHome("bot-1");
    await writeMemory("bot-1", "projects/PRJ-1.md", "- release on Friday", null);
    expect(await projectMemory("bot-1", ["PRJ-1"])).toEqual([
      { projectId: "PRJ-1", text: "- release on Friday" },
    ]);
    expect(await projectMemory("bot-1", ["PRJ-2"])).toEqual([]);
  });

  it("writes and lists daily logs", async () => {
    await ensureBotHome("bot-1");
    const at = new Date(2026, 10, 29, 9, 5);
    await appendDailyLog("bot-1", "- 09:05 · from chat \"x\" · hello", at);
    const days = await listLogDays("bot-1");
    expect(days.days[0]).toMatchObject({ day: "2026-11-29", lines: 1 });
    expect(await readLogDay("bot-1", "2026-11-29")).toContain("hello");
    expect((await listMemory("bot-1")).files.some((file) => file.name === "MEMORY.md")).toBe(true);
  });

  it("rejects path traversal", async () => {
    await ensureBotHome("bot-1");
    await expect(readMemory("bot-1", "../escape.md")).rejects.toThrow(/memory (file name|topic)/);
    await expect(readMemory("bot-1", "projects/../escape.md")).rejects.toThrow(/Invalid PM project id/);
  });
});
