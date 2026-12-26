import { describe, expect, it } from "vitest";
import { BotSchema, botSettings } from "../shared/bot";
import { recordBotSettingsHistory, restoreBotSettingsVersion } from "../shared/settings-history";

const stamp = "2026-01-01T00:00:00.000Z";
const alpha = BotSchema.parse({ id: "alpha", name: "Alpha", provider: "codex", soul: "Original instructions", createdAt: stamp, updatedAt: stamp });
const beta = BotSchema.parse({ id: "beta", name: "Beta", provider: "codex", createdAt: stamp, updatedAt: stamp });

function initial() {
  return botSettings.schema.parse({ bots: [alpha, beta] });
}

describe("bot configuration history", () => {
  it("ignores timestamp-only edits and records only the bot that actually changed", () => {
    const previous = initial();
    const timestampOnly = { ...alpha, updatedAt: "later", pm: { ...alpha.pm, snapshotAt: "later" } };
    const noChange = recordBotSettingsHistory(previous, { ...previous, bots: [timestampOnly, beta] });
    expect(noChange.history).toBeUndefined();
    const next = { ...noChange, bots: [{ ...timestampOnly, soul: "New instructions" }, beta] };
    const changed = recordBotSettingsHistory(noChange, next);
    expect(changed.history?.map(({ botId, snapshot }) => [botId, snapshot.soul])).toEqual([["alpha", "Original instructions"]]);
  });

  it("restores only the selected bot and preserves the previous configuration as undo", () => {
    const previous = initial();
    const current = recordBotSettingsHistory(previous, {
      ...previous, bots: [{ ...alpha, soul: "Changed instructions", writeMode: "read" }, { ...beta, name: "Beta 2" }],
    });
    const alphaVersion = current.history!.find((entry) => entry.botId === "alpha")!;
    const betaVersion = current.history!.find((entry) => entry.botId === "beta")!;
    expect(() => restoreBotSettingsVersion(current, "alpha", betaVersion.id)).toThrow("unavailable");
    const restored = recordBotSettingsHistory(current, restoreBotSettingsVersion(current, "alpha", alphaVersion.id));
    expect(restored.bots.map(({ name, soul, writeMode }) => ({ name, soul, writeMode }))).toEqual([
      { name: "Alpha", soul: alpha.soul, writeMode: "propose" },
      { name: "Beta 2", soul: beta.soul, writeMode: beta.writeMode },
    ]);
    expect(restored.history?.[0]?.snapshot).toMatchObject({ id: "alpha", soul: "Changed instructions", writeMode: "read" });
    expect(restored.history?.find((entry) => entry.botId === "beta")).toEqual(betaVersion);
    const undo = restoreBotSettingsVersion(restored, "alpha", restored.history![0]!.id);
    expect(undo.bots[0]).toMatchObject({ soul: "Changed instructions", writeMode: "read" });
  });

  it("keeps newer versions without letting one frequently edited bot consume all history", () => {
    const previous = initial();
    let current = recordBotSettingsHistory(previous, { ...previous, bots: [alpha, { ...beta, name: "Beta 2" }] });
    for (let n = 0; n < 12; n++) {
      current = recordBotSettingsHistory(current, { ...current, bots: [{ ...alpha, soul: `Edit ${n}` }, current.bots[1]!] });
    }
    expect(current.history?.filter((entry) => entry.botId === "alpha").map((entry) => entry.snapshot.soul))
      .toEqual(Array.from({ length: 8 }, (_, index) => `Edit ${10 - index}`));
    expect(current.history?.find((entry) => entry.botId === "beta")?.snapshot.name).toBe("Beta");
  });
});
