import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTimelineItem, ToolCallDetail } from "@getpaseo/protocol/agent-types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureFiles, collectToolEvidence, commandPassed, verifyFiles } from "../server/autonomy-evidence";
import { botHome } from "../server/chat";
import { BotSchema, TeamSchema, type Bot } from "../shared/bot";
import { workKey, type WorkScope } from "../shared/work-scope";
import { changeTeamFollowupRpc, teamFollowupRpc } from "../shared/team-followup";
import { roomConfirmations } from "../server/attention";
import { TeamRooms } from "../server/team-chat";
import { changeTeamFollowup, currentTeamLessons, listTeamFollowup } from "../server/team-followup";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function workspace() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "bots-evidence-")));
  roots.push(root);
  vi.stubEnv("PASEO_HOME", join(root, "daemon"));
  const directory = join(root, "project");
  await mkdir(directory);
  const stamp = "2026-01-01T00:00:00.000Z";
  const bot = BotSchema.parse({
    id: "bot-1", name: "Implementer", soul: "Implement exports.", provider: "opencode", model: "local-model",
    createdAt: stamp, updatedAt: stamp, execution: { mode: "local", directory },
    pm: { workspaceId: "one", projectIds: ["project-one"], defaultProjectId: "project-one" },
  });
  return { root, directory, bot };
}

describe("local candidates", () => {
  it("rehashes every file in mixed evidence and detects same-length changes or missing files", async () => {
    const { bot, directory } = await workspace();
    const reviewer: Bot = { ...bot, id: "bot-2", execution: {
      mode: "remote-private", hostId: "elsewhere", workspaceId: "private", localDirectory: directory,
    } };
    const binary = Buffer.from([0, 255, 128]);
    await mkdir(join(directory, "src"));
    await writeFile(join(directory, "src/export.ts"), "first");
    await writeFile(join(directory, "data"), binary);
    const files = await captureFiles(bot, ["src/export.ts", "data"]);
    expect(files[1]).toMatchObject({ kind: "file", label: "data", revision: createHash("sha256").update(binary).digest("hex") });
    expect(JSON.stringify(files)).not.toContain(directory);
    const evidence = [files[0]!, { kind: "source" as const, label: "https://example.org/" }, files[1]!];
    expect(await verifyFiles(reviewer, evidence)).toBe(true);
    expect(await verifyFiles(reviewer, [evidence[1]!])).toBe(false);
    expect(await verifyFiles(reviewer, [files[0]!, { ...files[1]!, revision: undefined }])).toBe(false);
    await writeFile(join(directory, "data"), Buffer.from([0, 254, 128]));
    expect(await verifyFiles(reviewer, evidence)).toBe(false);
    await writeFile(join(directory, "data"), binary);
    await rm(join(directory, "src/export.ts"));
    expect(await verifyFiles(reviewer, evidence)).toBe(false);
  });

  it("does not substitute an identical copy in a different bot home or fall back from a missing workspace", async () => {
    const { bot, root } = await workspace();
    const author: Bot = { ...bot, execution: { mode: "local" } };
    const reviewer: Bot = { ...author, id: "bot-2" };
    for (const member of [author, reviewer]) {
      await mkdir(botHome(member.id), { recursive: true });
      await writeFile(join(botHome(member.id), "report.md"), "Same content");
    }
    const evidence = await captureFiles(author, ["report.md"]);
    expect(await verifyFiles(author, evidence)).toBe(true);
    expect(await verifyFiles(reviewer, evidence)).toBe(false);
    const moved: Bot = { ...author, execution: { mode: "local", directory: join(root, "missing") } };
    await expect(captureFiles(moved, ["report.md"])).rejects.toThrow(/directory/i);
  });

  it("rejects traversal, linked components, hard links and a link substituted after capture", async () => {
    const { bot, root, directory } = await workspace();
    const outside = join(root, "project-other");
    await mkdir(outside);
    await writeFile(join(outside, "notes"), "private");
    await writeFile(join(directory, "notes"), "private");
    const pinned = await captureFiles(bot, ["notes"]);
    await rm(join(directory, "notes"));
    await symlink(join(outside, "notes"), join(directory, "notes"));
    await symlink(outside, join(directory, "linked"), "dir");
    await writeFile(join(outside, "other"), "private");
    await link(join(outside, "other"), join(directory, "alias"));
    await mkdir(join(directory, "folder"));
    expect(await verifyFiles(bot, pinned)).toBe(false);
    for (const label of ["../project-other/notes", "..\\project-other\\notes", join(outside, "notes"), "notes", "linked/notes", "alias", "folder"]) {
      await expect(captureFiles(bot, [label])).rejects.toThrow(/candidate/i);
    }
    const linked: Bot = { ...bot, execution: { mode: "local", directory: join(directory, "linked") } };
    await expect(captureFiles(linked, ["notes"])).rejects.toThrow(/candidate/i);
  });

  it("rejects oversized and incomplete sets without disclosing untrusted paths", async () => {
    const { bot, directory } = await workspace();
    await writeFile(join(directory, "small"), "ok");
    await writeFile(join(directory, "large"), "");
    await truncate(join(directory, "large"), 64 * 1024 * 1024);
    await expect(captureFiles(bot, ["small", "large"])).rejects.toThrow(/limit/i);
    await expect(captureFiles(bot, ["small", "small"])).rejects.toThrow(/once/i);
    await expect(captureFiles(bot, ["small", "sensitive-path"])).rejects.toMatchObject({
      message: expect.not.stringMatching(/sensitive-path|bots-evidence-/),
    });
  });
});

function completed(callId: string, detail: ToolCallDetail, name = String(detail.type)) {
  return { type: "tool_call", callId, name, status: "completed", error: null, detail } as const satisfies AgentTimelineItem;
}
const shell = { type: "shell", command: "npm test", output: "6 tests passed" } as const;

async function teamProject() {
  const { root, directory, bot } = await workspace();
  const scope = { teamId: "exporters", workspaceId: "one", projectId: "project-one" };
  const reviewer = { ...bot, id: "bot-2", name: "Reviewer" };
  const team = TeamSchema.parse({ id: scope.teamId, name: "Exports", leadBotId: bot.id, memberIds: [reviewer.id],
    createdAt: bot.createdAt, updatedAt: bot.updatedAt });
  const state = { revision: "a".repeat(64), members: [bot, reviewer], authorized: true };
  const require = async (target: WorkScope) => {
    if (!state.authorized || workKey(scope) !== workKey(target)) throw new Error("Access denied");
    const pm = { workspaceId: scope.workspaceId, projectIds: [scope.projectId], defaultProjectId: scope.projectId, snapshotAt: bot.pm.snapshotAt };
    return { team, lead: bot, members: state.members, pm };
  };
  const rooms = new TeamRooms({
    require, requireLive: require,
    task: async (_scope, id, revision) => {
      if (revision && revision !== state.revision) throw new Error("Stale task");
      return { id, title: "Export" };
    },
    objective: async () => ({ title: "Export", revision: state.revision, body: "Filter dates", nextBodyOffset: null }),
    knowledge: async () => { throw new Error("Unexpected knowledge export"); },
    inspectKnowledge: async () => [],
  }, join(root, "rooms"));
  const finish = (reply: unknown, items: AgentTimelineItem[] = []) => rooms.transaction(scope, async room => {
    const job = room.jobs[0]!;
    await rooms.autonomy.prepare(room, job, state.members, [], team);
    rooms.autonomy.offered(room, job);
    job.phase = "running";
    rooms.autonomy.phase(room, job);
    await rooms.autonomy.finish(room, job, state.members, JSON.stringify(reply), items);
    return { value: room.works[0]!, changed: true };
  });
  await rooms.autonomy.start({ scope, goal: "Export by date", taskRef: "export", clientRequestId: "weekly" });
  return { scope, directory, bot, reviewer, rooms, finish, state };
}

describe("team follow-up from real work receipts", () => {
  it("uses only a confirmed note, suspends it on lost evidence, and never restores a withdrawn version", async () => {
    const { scope, directory, bot, reviewer, rooms, finish, state } = await teamProject();
    const author = { id: "edit", kind: "implement", title: "Filter", botRef: bot.id, instruction: "Filter exports",
      reason: "Maintainer", output: "Date range", dependsOn: [] };
    await finish({ kind: "plan", summary: "Date range", steps: [
      author, { ...author, id: "check", kind: "verify", botRef: reviewer.id, dependsOn: [author.id] },
    ] });
    const file = join(directory, "export.ts");
    await writeFile(file, "first");
    await finish({ kind: "done", text: "Edited", files: ["export.ts"] });
    await finish({ kind: "passed", text: "Checked" }, [completed("run", shell)]);
    const work = await finish({ kind: "done", text: "Original report" });
    const source = { workId: work.id, version: work.version };
    const list = async () => teamFollowupRpc.output.parse(await listTeamFollowup(rooms, scope));
    const context = async () => currentTeamLessons(rooms, await rooms.snapshot(scope));
    expect((await list()).candidates).toEqual([{ ...source, goal: work.goal }]);
    expect(await context()).toBe("");
    const action = { ...source, kind: "confirm", text: "Include the last day" } as const;
    expect(changeTeamFollowupRpc.input.safeParse({ scope, revision: 0, action: { ...action, text: "a".repeat(281) } }).success).toBe(false);
    await expect(changeTeamFollowup(rooms, { scope, revision: 0, action: { ...action, text: `Bearer ${"a".repeat(24)}` } })).rejects.toThrow(/credentials/);
    await changeTeamFollowup(rooms, { scope, revision: 0, action });
    const prompt = await context();
    expect(prompt).toContain(action.text);
    expect(prompt).not.toMatch(/Original report|npm test|6 tests passed|export\.ts/);
    await expect(listTeamFollowup(rooms, { ...scope, projectId: "other" })).rejects.toThrow(/denied/);
    await changeTeamFollowup(rooms, { scope, revision: 1, action: { ...action, text: "Compare in UTC" } });
    await expect(changeTeamFollowup(rooms, { scope, revision: 1, action })).rejects.toThrow(/changed/);
    expect(await context()).toContain("Compare in UTC");
    state.members = [bot];
    expect(await context()).toBe("");
    state.members = [bot, reviewer];
    state.revision = "b".repeat(64);
    expect(await context()).toBe("");
    state.revision = "a".repeat(64);
    await writeFile(file, "other");
    expect(await context()).toBe("");
    expect((await list()).lessons[0]?.text).toBeNull();
    await expect(changeTeamFollowup(rooms, { scope, revision: 2, action })).rejects.toThrow(/changed/);
    await changeTeamFollowup(rooms, { scope, revision: 2, action: { kind: "withdraw", ...source } });
    await writeFile(file, "first");
    expect(await context()).toBe("");
    expect((await list()).lessons).toEqual([]);
  });

  it("does not promote an unverified answer into project context", async () => {
    const { scope, rooms, finish } = await teamProject();
    const work = await finish({ kind: "answer", text: "Already checked" });
    expect((await listTeamFollowup(rooms, scope)).candidates).toEqual([]);
    await expect(changeTeamFollowup(rooms, { scope, revision: 0, action: {
      kind: "confirm", workId: work.id, version: work.version, text: "Assume correct",
    } })).rejects.toThrow(/verified/);
  });

  it("only adds inactive work to Needs You after opt-in and a full day without progress", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
      const { rooms, scope } = await teamProject();
      vi.setSystemTime(new Date("2026-03-01T23:59:59Z"));
      await changeTeamFollowup(rooms, { scope, revision: 0, action: { kind: "track", tracking: ["quiet"] } });
      expect(await roomConfirmations(rooms, scope)).toEqual([]);
      vi.setSystemTime(new Date("2026-03-02T00:00:00Z"));
      expect(await roomConfirmations(rooms, scope)).toMatchObject([{ recordId: "autonomy:weekly", risks: ["quiet"] }]);
      await changeTeamFollowup(rooms, { scope, revision: 1, action: { kind: "track", tracking: [] } });
      expect(await roomConfirmations(rooms, scope)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tracks once per work, preserves required replies when disabled, and clears resolved issues without dispatch", async () => {
    const { scope, rooms, finish, state } = await teamProject();
    const work = await finish({ kind: "question", text: "Which timezone?" });
    const list = () => listTeamFollowup(rooms, scope);
    const track = (revision: number, enabled: boolean) => changeTeamFollowup(rooms, { scope, revision,
      action: { kind: "track", tracking: enabled ? ["blocked", "blocked"] : [] } });
    expect((await list()).risks).toEqual([]);
    await track(0, true);
    const before = await rooms.snapshot(scope);
    for (let i = 0; i < 2; i++) {
      expect((await list()).risks).toEqual([{ workId: work.id, version: work.version, goal: work.goal, reasons: ["blocked"], updatedAt: work.updatedAt }]);
      expect(await roomConfirmations(rooms, scope)).toMatchObject([{ recordId: `autonomy:${work.id}`, risks: ["blocked"] }]);
    }
    expect(await rooms.snapshot(scope)).toEqual(before);
    await track(1, false);
    expect((await list()).risks).toEqual([]);
    expect(await roomConfirmations(rooms, scope)).toMatchObject([{ recordId: `autonomy:${work.id}` }]);
    await track(2, true);
    await rooms.autonomy.change({ scope, id: work.id, version: work.version, action: { kind: "cancel" }, clientRequestId: "stop" });
    expect(await roomConfirmations(rooms, scope)).toEqual([]);
    expect((await list()).risks).toEqual([]);
    state.authorized = false;
    await expect(list()).rejects.toThrow(/denied/);
    await expect(track(3, false)).rejects.toThrow(/denied/);
  });
});

describe("projected tool receipts", () => {
  it("uses real OpenCode shell output even without a numeric exit, not messages, input or unfinished tools", () => {
    const result = collectToolEvidence([
      { type: "assistant_message", text: "I ran npm test, exit 0, all tests passed." },
      completed("empty", { type: "shell", command: "npm test", output: "  ", exitCode: 0 }),
      completed("claim", { type: "unknown", input: { command: "npm test" }, output: "passed" }, "shell"),
      completed("read", { type: "read", filePath: "README", content: "npm test: passed" }),
      { ...completed("running", shell), status: "running" },
      { ...completed("failed", shell), status: "failed", error: "interrupted" },
      { ...completed("canceled", shell), status: "canceled" },
      completed("real", shell),
    ]);
    expect(result).toEqual([expect.objectContaining({ kind: "command", label: "npm test", detail: expect.stringContaining("6 tests passed") })]);
    expect(commandPassed(result[0]!)).toBe(true);
    expect(commandPassed({ kind: "command", label: "npm test", detail: "passed" })).toBe(false);
  });

  it("does not borrow a successful check from an earlier turn or a superseded tool state", () => {
    const results = collectToolEvidence([
      completed("old", shell),
      { type: "user_message", text: "Check the repaired candidate." },
      completed("current", shell),
      { ...completed("current", shell), status: "canceled" },
    ]);
    expect(results).toEqual([]);
  });

  it("does not turn completed tools with contradictory results into passing checks", () => {
    const calls = [
      completed("nonzero", { ...shell, exitCode: 1 }),
      { ...completed("metadata", shell), metadata: { exit: 2 } },
      { ...completed("conflict", { ...shell, exitCode: 0 }), metadata: { exit_code: "127" } },
      { ...completed("signal", shell), metadata: { signal: "SIGTERM" } },
      completed("text", { ...shell, output: "6 tests passed\nExit code: 1" }),
      completed("tail", { ...shell, output: `${"ok ".repeat(3000)}\nProcess exited with code 12` }),
      completed("failed-tests", { ...shell, output: "6 tests passed, 1 failed" }),
    ];
    const results = collectToolEvidence(calls);
    expect(results).toHaveLength(calls.length);
    expect(results.some(commandPassed)).toBe(false);
    expect(collectToolEvidence([completed("zero", { ...shell, output: "6 passed, 0 failed", exitCode: 0 }, "Bash")]).some(commandPassed)).toBe(true);
  });

  it("distinguishes labelled failure counts from the preceding passed count", () => {
    const summaries = ["summary total=14 passed=14 failed=0", "passed: 4 failed: 0", "failed=0",
      "summary total=14 passed=13 failed=1", "passed: 0 failed: 4", "1 failed, 13 passed"];
    const rows = collectToolEvidence(summaries.map((output, i) => completed(String(i), { ...shell, output, exitCode: 0 })));
    expect(rows.map(commandPassed)).toEqual([true, true, true, false, false, false]);
  });

  it("omits secrets and limits retained history without dropping the newest receipt", () => {
    const items = Array.from({ length: 100 }, (_, i) => completed(String(i), {
      ...shell, command: `npm test case-${i}`, output: "ok ".repeat(2000),
    }));
    const evidence = collectToolEvidence([...items, completed("last", {
      ...shell, command: "PM_INTEGRATION_TOKEN=private-value npm test", output: "passed ghp_1234567890abcdefghijk",
    })]);
    expect(commandPassed(evidence.at(-1)!)).toBe(true);
    const saved = JSON.stringify(evidence);
    expect(saved).not.toMatch(/private-value|1234567890abcdefghijk|case-0"/);
    expect(saved).toContain("case-99");
    expect(saved.length).toBeLessThan(12000);
  });

  it("retains only web results and successful fetches, stripping signed URL components and response bodies", () => {
    const sources = collectToolEvidence([
      completed("search", { type: "search", query: "research", webResults: [
        { title: "Reference", url: "https://example.org/docs?token=private#section" },
        { title: "Not a web link", url: "file:///private" },
      ] }),
      completed("missing", { type: "fetch", url: "https://example.org/input-only" }),
      completed("denied", { type: "fetch", url: "https://example.org/login", code: 403, result: "Forbidden" }),
      completed("fetch", { type: "fetch", url: "https://example.org/data", code: 200, result: "private response" }),
      completed("web", { type: "unknown", input: { url: "https://example.org/article" }, output: "private article" }, "webfetch"),
    ]);
    expect(sources.map(item => item.label)).toEqual(["https://example.org/docs", "https://example.org/data", "https://example.org/article"]);
    expect(sources.every(item => item.kind === "source" && !commandPassed(item))).toBe(true);
    expect(JSON.stringify(sources)).not.toContain("private");
  });
});
