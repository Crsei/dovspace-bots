import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BotSetupService } from "../server/bot-setup";
import type { ChatIdentity } from "../server/host";
import { BOT_KIND_LABEL, botSettings, type BotSettingsValues } from "../shared/bot";
import { applyBotSetupDecision, type BotSetupDecision } from "../shared/bot-setup";
import { recordBotSettingsHistory } from "../shared/settings-history";

interface SetupFixture {
  service: BotSetupService;
  reopen(): BotSetupService;
  values(): BotSettingsValues;
  changeSoul(soul: string): void;
  commit(decision: BotSetupDecision): boolean;
}

function settingsAt(root: string): SetupFixture {
  const stamp = "2026-01-01T00:00:00.000Z";
  let values = botSettings.schema.parse({ bots: [
    { id: "alpha", name: "Alpha", provider: "codex", soul: "Original", writeMode: "read", createdAt: stamp, updatedAt: stamp },
    { id: "beta", name: "Beta", provider: "codex", createdAt: stamp, updatedAt: stamp },
  ] });
  let revision = 0;
  const host = {
    settings: { read: async () => ({ status: "ready" as const, revision: String(revision), values }) },
    async chatOf(agentId: string): Promise<ChatIdentity | null> {
      if (!["chat", "second", "other", "routine"].includes(agentId)) return null;
      return { botId: agentId === "other" ? "beta" : "alpha", title: null, scope: null,
        routineId: agentId === "routine" ? "nightly" : null, labels: { [BOT_KIND_LABEL]: agentId === "routine" ? "routine" : "chat" } };
    },
  };
  return {
    service: new BotSetupService(host, root),
    reopen: () => new BotSetupService(host, root),
    values: () => values,
    changeSoul(soul: string) {
      values = recordBotSettingsHistory(values, { ...values, bots: [{ ...values.bots[0]!, soul }, values.bots[1]!] });
      revision++;
    },
    commit(decision: BotSetupDecision) {
      if (decision.revision !== String(revision)) return false;
      values = recordBotSettingsHistory(values, applyBotSetupDecision(values, decision));
      revision++;
      return true;
    },
  };
}

async function withSetup(test: (fixture: SetupFixture, root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "dovspace-bot-setup-"));
  try { await test(settingsAt(root), root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

describe("bot setup proposals", () => {
  it("limits a proposal to identity fields in its own private user chat", () => withSetup(async ({ service }) => {
    await expect(service.create("alpha", "chat", { soul: "New", botId: "beta", pm: { workspaceId: "other" }, writeMode: "write" })).rejects.toThrow();
    await expect(service.create("alpha", "other", { soul: "New" })).rejects.toThrow("does not belong");
    await expect(service.create("alpha", "routine", { soul: "New" })).rejects.toThrow("private user chats only");
    expect(await service.list("alpha", "chat")).toEqual([]);
    await service.create("alpha", "chat", { soul: "New" });
    const [proposal] = await service.list("alpha", "chat");
    await expect(service.prepare("alpha", "second", proposal!.proposalId, "apply")).rejects.toThrow("unavailable");
  }));

  it("blocks stale proposals, including an edit after preparation and changes reverted before review", () => withSetup(async ({ service, changeSoul, commit, values }) => {
    await service.create("alpha", "chat", { soul: "Suggested" });
    const [proposal] = await service.list("alpha", "chat");
    const decision = await service.prepare("alpha", "chat", proposal!.proposalId, "apply");
    changeSoul("Edited in settings");
    expect(commit(decision)).toBe(false);
    expect(values().bots[0]!.soul).toBe("Edited in settings");
    changeSoul("Original");
    await expect(service.prepare("alpha", "chat", proposal!.proposalId, "apply")).rejects.toThrow("changed after");
    const rejection = await service.prepare("alpha", "chat", proposal!.proposalId, "reject");
    expect(commit(rejection)).toBe(true);
    expect(values().bots[0]!.soul).toBe("Original");
    expect((await service.list("alpha", "chat"))[0]!.status).toBe("rejected");
  }));

  it("applies one reviewed change with its receipt and recovers the decision after reopening", () => withSetup(async ({ service, reopen, commit, values }) => {
    await Promise.all([
      service.create("alpha", "chat", { name: "Configured", soul: "New instructions" }),
      service.create("alpha", "chat", { soul: "New instructions", name: "Configured" }),
    ]);
    const persisted = reopen();
    const [proposal] = await persisted.list("alpha", "chat");
    expect(proposal).toMatchObject({ before: { name: "Alpha", soul: "Original" }, status: "pending" });
    const decision = await persisted.prepare("alpha", "chat", proposal!.proposalId, "apply");
    const competing = await service.prepare("alpha", "chat", proposal!.proposalId, "reject");
    expect(commit(decision)).toBe(true);
    expect(commit(competing)).toBe(false);
    expect(values().bots[0]).toMatchObject({ name: "Configured", soul: "New instructions", writeMode: "read" });
    expect(values().bots[1]!.name).toBe("Beta");
    expect(values().history?.map(({ snapshot }) => snapshot.soul)).toEqual(["Original"]);
    expect((await reopen().list("alpha", "chat")).map((entry) => entry.status)).toEqual(["applied"]);
    await expect(service.prepare("alpha", "chat", proposal!.proposalId, "apply")).rejects.toThrow("already been decided");
  }));

  it("does not follow a proposal directory symlink outside plugin data", () => withSetup(async ({ service }, root) => {
    const outside = await mkdtemp(join(tmpdir(), "dovspace-bot-setup-outside-"));
    try {
      await symlink(outside, join(root, "setup-proposals"), "dir");
      await expect(service.create("alpha", "chat", { soul: "New" })).rejects.toThrow("not a link or file");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  }));
});
