import { describe, expect, it } from "vitest";
import { automaticBotProvider, BotSchema, botSettings, botStartSettings, changeAgentModel, changeAgentProvider, presetFromBot } from "../shared/bot";
import { BOT_TEMPLATES, newBot, newBotFromTemplate, rolePrompts, templateById } from "../shared/templates";

const agent = { provider: "stored-provider", model: "pinned-model", modeId: "ask", thinkingOptionId: "high" };

describe("new bot settings", () => {
  it("uses persisted agent settings and PM policy for both blank and role starts, even when the provider is not ready", () => {
    const defaults = { ...agent, writeMode: "read" as const };
    const settings = botSettings.schema.parse(JSON.parse(JSON.stringify({ defaults })));
    const template = BOT_TEMPLATES[0]!;
    const blank = botStartSettings({ defaults: settings.defaults, readyProvider: "claude" });
    const role = botStartSettings({ defaults: settings.defaults, readyProvider: "claude", rolePolicy: template.writeMode });

    expect(blank).toEqual(defaults);
    expect(role && newBotFromTemplate({ template, ...role })).toMatchObject(defaults);
  });

  it("prefers explicit creation selections and falls back to role policy only without a saved policy", () => {
    const selected = { provider: "codex", model: null, modeId: null, thinkingOptionId: null };
    expect(botStartSettings({ defaults: { ...agent, writeMode: "read" }, agent: selected, writeMode: "write" }))
      .toEqual({ ...selected, writeMode: "write" });
    expect(botStartSettings({ readyProvider: "codex", rolePolicy: "read" })).toMatchObject({ provider: "codex", writeMode: "read" });
    expect(botStartSettings({})).toBeNull();
  });

  it("keeps role examples separate after a rename and does not infer a role from a custom name", () => {
    const research = newBotFromTemplate({ template: templateById("research")!, ...agent });
    const qa = newBotFromTemplate({ template: templateById("qa")!, ...agent });
    const custom = newBot({ ...agent, writeMode: "read" });
    const prompts = rolePrompts({ ...research, name: qa.name, title: "Analyst", soul: "Cite everything." });
    expect(prompts).toEqual(rolePrompts(research));
    expect(prompts).not.toEqual([]);
    expect(rolePrompts(qa)).not.toEqual([]);
    expect(rolePrompts(qa)).not.toEqual(prompts);
    expect(rolePrompts({ ...custom, name: qa.name, title: qa.title })).toEqual([]);
  });

  it("starts a fresh assistant from a profile without copying execution, PM, automation or grants", () => {
    const source = BotSchema.parse({
      ...newBotFromTemplate({ template: templateById("qa")!, ...agent }),
      id: "source", pinned: true, archived: true, alwaysAllow: ["Bash"], contactBots: "allow" as const,
      execution: { mode: "remote-private", hostId: "other", workspaceId: "private" },
      pm: { workspaceId: "ws", projectIds: ["secret"], defaultProjectId: "secret", snapshotAt: "" },
      routines: [{ id: "private-run", name: "Weekly", prompt: "Review", schedule: { kind: "daily", time: "09:00" },
        createdAt: "2026-05-01T00:00:00Z", resultsChatId: "private-chat" }], writeMode: "write",
      playbooks: [{ id: "case", name: "Case", triggers: [], instructions: "Record evidence." }],
    });
    const start = { provider: "local", model: null, modeId: null, thinkingOptionId: null, writeMode: "read" as const };
    const copy = newBot(start, source);
    expect(copy.id).not.toBe(source.id);
    expect(copy).toMatchObject({
      ...start, soul: source.soul, playbooks: source.playbooks, contactBots: "ask",
      pm: { workspaceId: null, projectIds: [], defaultProjectId: null }, routines: [], pinned: false, archived: false,
    });
    expect(copy).not.toHaveProperty("execution");
    expect(copy).not.toHaveProperty("alwaysAllow");
    expect(rolePrompts(copy)).toEqual(rolePrompts(source));
  });

  it("automatically picks a ready, enabled provider with a selectable model", () => {
    const loading = { provider: "claude", enabled: true, status: "loading", models: [{}] };
    const disabled = { provider: "disabled", enabled: false, status: "ready", models: [{}] };
    const unselectable = { provider: "hidden", enabled: true, status: "ready", models: [{ isSelectable: false }] };
    const ready = { provider: "codex", enabled: true, status: "ready", models: [{}] };
    expect(automaticBotProvider([loading, disabled, unselectable])).toBeUndefined();
    expect(automaticBotProvider([loading, disabled, unselectable, ready])).toBe("codex");
    expect(automaticBotProvider([ready, { ...loading, status: "ready" }])).toBe("claude");
  });

  it("clears only settings tied to the provider or model that changed", () => {
    expect(changeAgentProvider(agent, "codex")).toEqual({ provider: "codex", model: null, modeId: null, thinkingOptionId: null });
    expect(changeAgentModel(agent, "other-model")).toEqual({ ...agent, model: "other-model", thinkingOptionId: null });
    expect(changeAgentModel(agent, agent.model)).toEqual(agent);
  });
});

it("saves identity and process knowledge as a preset, not permissions or scheduled work", () => {
  const playbooks = [{ id: "qa", name: "Review", triggers: ["review"], instructions: "Review the selected work." }];
  const bot = {
    ...newBotFromTemplate({ template: BOT_TEMPLATES[0]!, ...agent, writeMode: "write" }),
    playbooks,
    skillIds: ["shared:sample"],
    contactBots: "allow" as const,
    alwaysAllow: ["lookup"],
    pm: { workspaceId: "ws", projectIds: ["project"], defaultProjectId: "project", snapshotAt: "" },
  };
  const saved = botSettings.schema.parse({ presets: [presetFromBot(bot)] }).presets[0]!;
  expect(saved).toMatchObject({ name: bot.name, soul: bot.soul, playbooks, skillIds: ["shared:sample"] });
  for (const key of ["writeMode", "pm", "alwaysAllow", "routines", "provider", "contactBots"]) {
    expect(saved).not.toHaveProperty(key);
  }
});
