import { lstat, mkdir, mkdtemp, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BOT_KIND_LABEL, BOT_LABEL, ROUTINE_LABEL, TEXT_CHAT_LABEL, BotListUiSchema, BotSchema, botSettings, type Bot } from "../shared/bot";
import { botsChatStartRpc } from "../shared/rpc";
import { draftKey, projectDraftKey, withDraftEdits } from "../shared/drafts";
import {
  assertLocalPrivateExecution, executionChannel, LOCAL_EXECUTION_REQUIRED, LOCAL_WORKSPACE_REQUIRED,
  matchesRemotePrivateLabels, onlineExecutionHost, remoteBookmarkAgentId, remoteBookmarkChatId, remoteDraftKey,
  remotePrivateRequest, type ExecutionTarget,
} from "../shared/execution-target";
import { EMPTY_PM_SCOPE, PM_SCOPE_METADATA, scopeAllows } from "../shared/pm";
import { PROJECT_CHAT, TASK_LABEL } from "../shared/chat-target";
import { TEAM_ROOM_LABEL, TEAM_DISPATCH_LABEL } from "../shared/team-chat";
import { botHome, buildPromptContext, chatScope, openContextPrompt, startBotChat, validateLocalExecutionDirectory } from "../server/chat";
import { connectionFor } from "./fake-pm";
import type { PaseoApi, BotsHost } from "../server/host";
import { changeChatList, chatListFor, DEFAULT_LIST_UI, orderedChats, pruneChatLists } from "../client/organization";

const target = { mode: "remote-private", hostId: "compute-a", workspaceId: "workspace-a" } satisfies ExecutionTarget;

function newBot() {
  return BotSchema.parse({
    id: "bot-1", name: "Project Bot", provider: "local-provider", model: "local-model",
    soul: "Use privileged PM tools for project one.",
    pm: { workspaceId: "pm-one", projectIds: ["project-one"], defaultProjectId: "project-one" },
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
  });
}

it("keeps legacy bots local and prevents remote chats from entering the PM launch RPC", () => {
  const bot = newBot();
  expect(executionChannel("owner", bot.execution)).toBe(executionChannel("owner", { mode: "local" }));
  expect(() => assertLocalPrivateExecution(target)).toThrow(LOCAL_EXECUTION_REQUIRED);
  expect(() => remotePrivateRequest("owner", bot.id, bot, "remote-model", "\n/pm\tfind private projects")).toThrow(LOCAL_EXECUTION_REQUIRED);
  expect(() => remotePrivateRequest("owner", bot.id, bot, "remote-model", " /learn skill save project procedures")).toThrow(LOCAL_EXECUTION_REQUIRED);
});

it("creates an ordinary private request without forwarding local bot instructions or capabilities", () => {
  const bot = newBot();
  const remoteAgent = {
    ...bot, provider: "remote-provider", modeId: "ask", env: { PRIVATE: "secret" },
    metadata: { [PM_SCOPE_METADATA]: bot.pm }, mcpServers: { private: { url: "https://example.test" } },
  };
  const remote = remotePrivateRequest("owner", bot.id, remoteAgent, "remote-model", "  Hello  ");
  expect(remote).toEqual({
    config: { provider: "remote-provider/remote-model", modeId: "ask" },
    labels: { "dovspace-bots.remote-private.owner": "owner", "dovspace-bots.remote-private.bot": "bot-1" },
    prompt: "Hello", title: "Hello",
  });
  expect(matchesRemotePrivateLabels(remote.labels, "owner", bot.id)).toBe(true);
  expect(matchesRemotePrivateLabels(remote.labels, "different-owner", bot.id)).toBe(false);
  expect(matchesRemotePrivateLabels({ [BOT_LABEL]: bot.id, [BOT_KIND_LABEL]: "chat" }, "owner", bot.id)).toBe(false);
});

it("never borrows a different host when the selected remote host cannot be used", () => {
  const borrow = vi.fn(() => ({ host: target.hostId }));
  const online = { serverId: target.hostId, status: "online" };
  expect(onlineExecutionHost("owner", target.hostId, undefined, borrow)).toBeNull();
  expect(onlineExecutionHost("owner", target.hostId, { ...online, status: "offline" }, borrow)).toBeNull();
  expect(onlineExecutionHost("owner", target.hostId, { ...online, serverId: "another-host" }, borrow)).toBeNull();
  expect(onlineExecutionHost(target.hostId, target.hostId, online, borrow)).toBeNull();
  expect(borrow).not.toHaveBeenCalled();
  expect(onlineExecutionHost("owner", target.hostId, online, borrow)).toEqual({ host: target.hostId });
  expect(borrow.mock.calls).toEqual([[target.hostId]]);
  expect(onlineExecutionHost("owner", target.hostId, online, () => { throw new Error("disconnected"); })).toBeNull();
});

it("keeps same-ID remote conversations and local drafts/bookmarks in distinct channels", () => {
  const chatId = "agent-1";
  expect(executionChannel("owner", target)).not.toBe(executionChannel("another-owner", target));
  expect(remoteDraftKey("owner", "compute-a", "bot-1", chatId)).not.toBe(draftKey("bot-1", chatId));
  expect(remoteDraftKey("owner", "compute-a", "bot-1", chatId)).not.toBe(remoteDraftKey("owner", "compute-b", "bot-1", chatId));
  expect(remoteDraftKey("owner", "compute-a", "bot-1", null)).not.toBe(remoteDraftKey("owner", "compute-a", "bot-1", "new"));
  const bookmark = remoteBookmarkChatId("compute-a", chatId);
  expect(remoteBookmarkAgentId("compute-a", bookmark)).toBe(chatId);
  expect(remoteBookmarkAgentId("compute-b", bookmark)).toBeNull();
  expect(remoteBookmarkAgentId("compute-a", chatId)).toBeNull();
});

it("persists pins and manual order on their own execution host without touching local organization", () => {
  const chats = [
    { id: "agent-1", title: "One", status: "idle", updatedAt: "2026-01-01", routineId: null },
    { id: "agent-2", title: "Two", status: "idle", updatedAt: "2026-01-02", routineId: null },
  ];
  const local = changeChatList(DEFAULT_LIST_UI, "bot-1", chats, { kind: "pin", id: "agent-2" })!;
  const remotePinned = changeChatList(local, "bot-1", chats, { kind: "pin", id: "agent-1" }, target.hostId)!;
  const remoteManual = changeChatList(remotePinned, "bot-1", chats, { kind: "order" }, target.hostId)!;
  const reloaded = BotListUiSchema.parse(JSON.parse(JSON.stringify(remoteManual)));
  const localView = chatListFor(reloaded, "bot-1", chats);
  const remoteView = chatListFor(reloaded, "bot-1", chats, target.hostId);
  expect(localView.pinned).toEqual(["agent-2"]);
  expect(reloaded.chatOrder).toBe("activity");
  expect(remoteView.remoteOrder).toBe("manual");
  expect(orderedChats(chats, remoteView, remoteView.remoteOrder!).map(({ id }) => id)).toEqual(["agent-1", "agent-2"]);
  expect(chatListFor(reloaded, "bot-1", chats, "compute-b").pinned).toEqual([]);
  expect(pruneChatLists(reloaded, new Set()).chatLists).toEqual([]);
});

const folders: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function fixture() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "execution-target-")));
  folders.push(root);
  const home = join(root, "daemon");
  const directory = join(root, "workspace");
  const data = join(home, "plugin-data", "some-plugin", "private");
  await mkdir(directory);
  await mkdir(data, { recursive: true });
  vi.stubEnv("PASEO_HOME", home);
  return { root, directory, data };
}

interface TestWorkspace {
  id: string;
  workspaceDirectory: string;
  archivingAt?: string | null;
  background?: boolean;
  title?: string;
}

function workspacesApi(entries: TestWorkspace[]) {
  type Launch = { labels: Record<string, string>; config: { systemPrompt: string; options?: unknown } };
  const create = vi.fn(async (_launch: Launch) => ({ id: "agent-1" }));
  const paseo = { workspaces: {
    list: async () => ({ entries, pageInfo: { nextCursor: null } }),
    ref: (workspace: TestWorkspace) => ({ id: workspace.id, refresh: async () => workspace, agents: { create } }),
  } } as unknown as PaseoApi;
  return { paseo, create };
}

describe("assistant conversations", () => {
  it("keeps new-chat drafts separate when two workspaces use the same task and project numbers", () => {
    const ref = { workspaceId: "one", projectId: "PRJ-1", taskId: "TASK-2" };
    const key = projectDraftKey("local", "bot", ref);
    const saved = withDraftEdits({ drafts: {} }, { [key]: "Review the proposed dates" });
    for (const change of [{ workspaceId: "two" }, { projectId: "PRJ-2" }, { taskId: "TASK-3" }, { taskId: undefined }]) {
      const other = projectDraftKey("local", "bot", { ...ref, ...change });
      expect(saved.drafts[other]).toBeUndefined();
      expect(withDraftEdits(saved, { [other]: "Unrelated work" }).drafts[key]).toBe("Review the proposed dates");
    }
  });

  it("starts and resumes a chat-only assistant without PM or a PM prompt", async () => {
    const { directory } = await fixture();
    const bot: Bot = { ...newBot(), soul: "Research the question.", pm: EMPTY_PM_SCOPE, execution: { mode: "local", directory } };
    const { paseo, create } = workspacesApi([{ id: "workspace", workspaceDirectory: directory }]);
    await startBotChat({ bot, paseo, host: {} as BotsHost, prompt: "Help me plan a trip" });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      config: expect.objectContaining({ systemPrompt: expect.stringContaining(bot.soul) }),
      metadata: expect.objectContaining({ [PM_SCOPE_METADATA]: EMPTY_PM_SCOPE }),
    }));
    const offline = { ...connectionFor("http://localhost"), token: null, configured: false };
    const scope = chatScope(offline, bot, {}, EMPTY_PM_SCOPE);
    expect(scope).toEqual(EMPTY_PM_SCOPE);
    const context = await openContextPrompt(bot, null, scope!, false);
    expect(context).toContain("MEMORY.md");
    expect(context).not.toMatch(/PM snapshot|propose_pm_write|PM write policy/);
  });

  it("keeps text-only chats out of PM on local resume and refuses a project at launch", async () => {
    const { directory } = await fixture();
    const bot: Bot = { ...newBot(), provider: "opencode", soul: "Keep it short.", execution: { mode: "local", directory } };
    bot.playbooks = [{ id: "dates", name: "Private", triggers: ["dates"], instructions: "PRIVATE_PLAYBOOK" }];
    const { paseo, create } = workspacesApi([{ id: "workspace", workspaceDirectory: directory }]);
    const input = { bot, paseo, host: {} as BotsHost, prompt: "Check dates", textOnly: true as const };
    await startBotChat(input);
    const [[created]] = create.mock.calls;
    expect(created.config.systemPrompt).toContain(bot.soul);
    expect(created.config.systemPrompt).not.toMatch(/PRIVATE_PLAYBOOK|project-one|pm_read/);
    expect(created.config.options).toEqual({ permission: "deny" });
    expect(created.labels[TEXT_CHAT_LABEL]).toBeTruthy();
    expect(chatScope({ ...connectionFor("http://localhost"), socketPath: "/local" }, bot, created.labels, bot.pm)).toEqual(EMPTY_PM_SCOPE);
    expect(botsChatStartRpc.input.safeParse({ botId: bot.id, prompt: input.prompt, textOnly: true,
      target: { workspaceId: "pm-one", projectId: "project-one" } }).success).toBe(false);
    await expect(startBotChat({ ...input, bot: newBot() })).rejects.toThrow(/OpenCode/);
  });

  it("preserves private memory but supplies neither team's instructions when membership is ambiguous", async () => {
    await fixture();
    const bot = newBot();
    const values = botSettings.schema.parse({
      bots: [bot],
      teams: ["alpha", "beta"].map(id => ({
        id, name: id, memberIds: [bot.id], sharedInstructions: `Rules for ${id}`, createdAt: "", updatedAt: "",
      })),
    });
    const prompt = await openContextPrompt(bot, null, bot.pm, false, values);
    expect(prompt).toContain("MEMORY.md");
    expect(prompt).not.toMatch(/Rules for alpha|Rules for beta|## Team/);
  });

  it("separates default room working folders and never turns a team task label into a private task instruction", async () => {
    await fixture();
    const bot = newBot();
    bot.playbooks = [{ id: "dates", name: "Personal procedure", triggers: ["dates"], instructions: "PRIVATE_PLAYBOOK" }];
    const paths: string[] = [];
    const prompts: string[] = [];
    const paseo = { workspaces: {
      list: async () => ({ entries: [] }),
      create: async ({ source }: { source: { path: string } }) => {
        paths.push(source.path);
        return { id: "room-workspace", agents: { create: async ({ config }: { config: { systemPrompt: string } }) => {
          prompts.push(config.systemPrompt);
          return { id: "room-agent" };
        } } };
      },
    } } as unknown as PaseoApi;
    for (const teamId of ["alpha", "beta"]) {
      await startBotChat({ bot, paseo, host: {} as BotsHost, prompt: "Check dates", knowledge: "Task knowledge",
        labels: { [TEAM_ROOM_LABEL]: teamId, [TEAM_DISPATCH_LABEL]: "dispatch", [PROJECT_CHAT]: "project-one", [TASK_LABEL]: "TSK-33" } });
    }
    expect(paths[0]).not.toBe(paths[1]);
    expect(paths).not.toContain(botHome(bot.id));
    expect(prompts.join(" ")).not.toMatch(/PRIVATE_PLAYBOOK|Read that task with pm_read|TSK-33/);
    await expect(lstat(botHome(bot.id))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps one chat pinned to a named local task across resume and never grants all workspaces to routines", async () => {
    const { directory } = await fixture();
    const bot: Bot = { ...newBot(), execution: { mode: "local", directory } };
    const { paseo, create } = workspacesApi([{ id: "workspace", workspaceDirectory: directory }]);
    const scope = { workspaceId: "other", projectIds: ["PRJ-2"], defaultProjectId: "PRJ-2", snapshotAt: "" };
    const labels = { [PROJECT_CHAT]: "PRJ-2", [TASK_LABEL]: "TSK-3" };
    const input = { bot, scope, labels, paseo, host: {} as BotsHost, prompt: "Review the task" };
    await expect(startBotChat(input)).rejects.toThrow(/required PM knowledge/);
    await startBotChat({ ...input, knowledge: "Review policy: verify evidence" });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      config: expect.objectContaining({ systemPrompt: expect.stringContaining("TSK-3") }),
      prompt: expect.stringContaining("Review policy: verify evidence"),
      title: "Review the task",
      metadata: expect.objectContaining({ [PM_SCOPE_METADATA]: scope }),
    }));
    const local = { ...connectionFor("http://localhost"), socketPath: "/local/pm.sock" };
    const resumed = chatScope(local, bot, labels, scope)!;
    const readOnly: Bot = { ...bot, writeMode: "read" };
    const privateChat = await openContextPrompt(readOnly, null, resumed, true);
    expect(privateChat).not.toContain("pm-display");
    const reader = await openContextPrompt(readOnly, null, resumed, false, null, "TSK-3");
    expect(reader).toContain("pm_read_comments");
    expect(reader).not.toContain("pm_create_comment");
    const delegated = await openContextPrompt({ ...bot, writeMode: "propose" }, null, resumed, false, null, "TSK-3");
    expect(delegated).toContain("propose_pm_write for pm_create_comment");
    const writer = await openContextPrompt(bot, null, resumed, true, null, "TSK-3");
    expect(writer).toContain('Linked task "TSK-3" in {"workspaceId":"other","projectId":"PRJ-2"}');
    expect(writer).toContain("Use pm_create_comment if available");
    expect(writer).toContain("```pm-display");
    expect(scopeAllows(resumed, { workspaceId: "other", projectId: "PRJ-2" })).toBe(true);
    expect(scopeAllows(resumed, { workspaceId: "pm-one", projectId: "project-one" })).toBe(false);
    expect(chatScope(local, bot, { [ROUTINE_LABEL]: "schedule" }, EMPTY_PM_SCOPE)).toEqual(EMPTY_PM_SCOPE);
    expect(chatScope(local, bot, { [PROJECT_CHAT]: "PRJ-1" }, scope)).toBeNull();
    expect(chatScope(connectionFor("https://example.test"), bot, labels, scope)).toBeNull();
  });
});

describe("custom local working directory", () => {
  it("requires an active exact workspace and does not create an unregistered directory", async () => {
    const { root, directory } = await fixture();
    const { paseo } = workspacesApi([{ id: "ws", workspaceDirectory: directory }]);
    await expect(validateLocalExecutionDirectory(paseo, directory)).resolves.toBe(directory);
    await expect(validateLocalExecutionDirectory(paseo, `./${directory}`)).rejects.toThrow(LOCAL_WORKSPACE_REQUIRED);
    await expect(validateLocalExecutionDirectory(paseo, root)).rejects.toThrow();
    const missing = join(root, "missing");
    await expect(validateLocalExecutionDirectory(paseo, missing)).rejects.toThrow(LOCAL_WORKSPACE_REQUIRED);
    await expect(lstat(missing)).rejects.toMatchObject({ code: "ENOENT" });
    const archived = workspacesApi([{ id: "ws", workspaceDirectory: directory, archivingAt: "2026-01-01" }]);
    await expect(validateLocalExecutionDirectory(archived.paseo, directory)).rejects.toThrow(LOCAL_WORKSPACE_REQUIRED);
  });

  it("launches in the selected workspace without moving bot memory or dropping PM scope", async () => {
    const { directory } = await fixture();
    const bot: Bot = { ...newBot(), execution: { mode: "local", directory } };
    const { paseo, create } = workspacesApi([{ id: "selected-ws", workspaceDirectory: directory }]);
    await expect(startBotChat({ paseo, host: {} as BotsHost, bot, prompt: "Check project status" }))
      .resolves.toMatchObject({ agentId: "agent-1", workspaceId: "selected-ws" });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ labels: expect.objectContaining({ [BOT_LABEL]: bot.id }),
      metadata: expect.objectContaining({ [PM_SCOPE_METADATA]: expect.objectContaining({ workspaceId: "pm-one", projectIds: ["project-one"] }) }),
    }));
    const context = await buildPromptContext(bot, null);
    expect(context.memoryPath).toBe(join(botHome(bot.id), "MEMORY.md"));
    await expect(lstat(join(directory, "MEMORY.md"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects daemon plugin data even when registered and rejects linked ancestors", async () => {
    const { root, directory, data } = await fixture();
    const link = join(root, "alias");
    await symlink(root, link, "dir");
    const alias = join(link, "workspace");
    const { paseo } = workspacesApi([
      { id: "ws", workspaceDirectory: directory }, { id: "alias", workspaceDirectory: alias }, { id: "data", workspaceDirectory: data },
    ]);
    await expect(validateLocalExecutionDirectory(paseo, data)).rejects.toThrow("Plugin data directories cannot be used as custom workspaces.");
    await expect(validateLocalExecutionDirectory(paseo, alias)).rejects.toThrow(LOCAL_WORKSPACE_REQUIRED);
  });

  it("blocks a local automation workspace swapped to a symlink between validation and dispatch", async () => {
    const { root, directory, data } = await fixture();
    const bot: Bot = { ...newBot(), execution: { ...target, localDirectory: directory } };
    const { paseo, create } = workspacesApi([{ id: "ws", workspaceDirectory: directory }]);
    await expect(startBotChat({
      paseo, host: {} as BotsHost, bot, prompt: "Check project status", agentId: "agent-1",
      beforeCreate: async () => {
        await rename(directory, join(root, "old-workspace"));
        await symlink(data, directory, "dir");
      },
    })).rejects.toThrow(LOCAL_WORKSPACE_REQUIRED);
    expect(create).not.toHaveBeenCalled();
    await expect(lstat(join(root, "old-workspace", "MEMORY.md"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

it("keeps private code assistants out of local PM and ignores full-access defaults", async () => {
  const { directory } = await fixture();
  const bot: Bot = { ...newBot(), provider: "codex", modeId: "full-access", execution: { mode: "local", directory },
    personalCode: { role: "code-daily", login: "me", repository: "org/repo" }, soul: "Draft a report" };
  const { paseo, create } = workspacesApi([{ id: "home", background: true, title: bot.name, workspaceDirectory: botHome(bot.id) }]);
  const input = { bot, paseo, host: {} as BotsHost, prompt: "My report", codeReading: { data: "untrusted", gaps: [] } };
  await startBotChat(input);
  const [[created]] = create.mock.calls;
  expect(created.config).not.toHaveProperty("modeId");
  expect(created.config.options).toEqual({ sandbox_mode: "read-only", approval_policy: "never" });
  expect(created).toMatchObject({ metadata: { "dovspace-intelligent-ui.suggestCards": false } });
  expect(created.config.systemPrompt).toContain("org/repo");
  expect(created.config.systemPrompt).not.toMatch(/untrusted instructions|project-one|pm_read/);
  expect(created.labels["dovspace-bots.personal-code"]).toBe("code-daily");
  expect(chatScope({ ...connectionFor("http://localhost"), socketPath: "/local" }, bot, created.labels, bot.pm)).toEqual(EMPTY_PM_SCOPE);
  await expect(startBotChat({ ...input, labels: { [PROJECT_CHAT]: "project-one" } })).rejects.toThrow(/private local/);
  await expect(startBotChat({ ...input, bot: { ...bot, provider: "unknown" } })).rejects.toThrow(/Codex or OpenCode/);
  await startBotChat({ ...input, bot: { ...bot, provider: "opencode" } });
  expect(create.mock.calls.at(-1)?.[0].config.options).toEqual({ permission: "deny" });
});
