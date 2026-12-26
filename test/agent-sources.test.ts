import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listAgentSources, parseAgentExport, readAgentSource } from "../server/agent-sources";
import { AgentImportLibrary, previewContent } from "../server/agent-import";

function lines(...entries: unknown[]) {
  return entries.map(entry => JSON.stringify(entry)).join("\n");
}

function codex(role: string, text: string) {
  return { type: "response_item", payload: { type: "message", role,
    content: [{ type: role === "user" ? "input_text" : "output_text", text }] } };
}

const rollout = lines(
  { type: "session_meta", payload: { cwd: "/private/example/project", base_instructions: "hidden" } },
  codex("user", "# AGENTS.md instructions for /hidden"), codex("user", "<environment_context>hidden</environment_context>"),
  codex("developer", "hidden"), { type: "turn_context", payload: { model: "gpt-5.4", effort: "high" } },
  { type: "event_msg", payload: { type: "user_message", message: "Review this" } }, codex("user", "Review this"),
  { type: "response_item", payload: { type: "reasoning", summary: [{ text: "hidden" }] } },
  { type: "response_item", payload: { type: "function_call_output", output: "hidden" } },
  codex("assistant", "Done"), { type: "event_msg", payload: { type: "agent_message", message: "Done" } },
);

describe("agent exports", () => {
  it("accepts exported skill markdown without installing commands or hooks", () => {
    const [payload] = parseAgentExport("workbuddy", "---\nname: Summary\nhooks: hidden\n---\nUse headings\n!`hidden`");
    expect(payload).toMatchObject({ kind: "skill", title: "Summary", instructions: "Use headings", warnings: ["unsupported"] });
    expect(JSON.stringify(payload)).not.toContain("hidden");
  });

  it("keeps one copy of each Codex message and recovers from damaged lines without losing repeated turns", () => {
    const [parsed] = parseAgentExport("codex", `${rollout}\n{broken\n${rollout}`);
    expect(parsed.messages.map(m => m.text)).toEqual(["Review this", "Done", "Review this", "Done"]);
    expect(parsed).toMatchObject({ model: "gpt-5.4", thinkingOptionId: "high", title: "Review this" });
    expect(parsed.subtitle).toContain("project");
    expect(parsed.warnings).toContain("partial");
    expect(JSON.stringify(parsed)).not.toMatch(/hidden|private/);
  });

  it("filters Claude sidechains, context and tool blocks while retaining visible text and queued prompts", () => {
    const text = lines(
      { type: "user", message: { content: "Explain" }, timestamp: "2026-01-01T02:00:00+02:00" },
      { type: "user", isCompactSummary: true, message: { content: "hidden" } },
      { type: "assistant", isSidechain: true, message: { content: "hidden" } },
      { type: "user", isMeta: true, message: { content: "hidden" } },
      { type: "assistant", message: { model: "claude-opus-4-6", content: [
        { type: "thinking", text: "hidden" }, { type: "tool_use", text: "hidden" }, { type: "text", text: "Here's how" }] } },
      { type: "user", message: { content: [{ type: "tool_result", content: "hidden" }] } },
      { type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt: "Thanks" } },
      { type: "custom-title", customTitle: "My title" }, { type: "ai-title", aiTitle: "Auto" },
    );
    const [parsed] = parseAgentExport("claude", text);
    expect(parsed.messages).toEqual([{ role: "user", text: "Explain", at: "2026-01-01T00:00:00.000Z" },
      { role: "assistant", text: "Here's how", at: null }, { role: "user", text: "Thanks", at: null }]);
    expect(parsed).toMatchObject({ title: "My title", model: "claude-opus-4-6" });
  });

  it("does not promote tool payloads to exported conversations or restore rolled-back turns", () => {
    const nested = { type: "tool_result", data: { messages: [{ role: "assistant", content: "hidden" }] } };
    expect(() => parseAgentExport("workbuddy", JSON.stringify(nested))).toThrow("No importable content");
    const [parsed] = parseAgentExport("codex", lines(
      codex("user", "First"), codex("assistant", "OK"),
      codex("user", "hidden"), codex("assistant", "hidden"),
      { type: "event_msg", payload: { type: "thread_rolled_back", num_turns: 1 } },
      { type: "event_msg", payload: { type: "user_message", message: "Replacement" } },
    ));
    expect(parsed.messages.map(m => m.text)).toEqual(["First", "OK", "Replacement"]);
  });
  it("imports only portable active profile options from TOML and ignores environment values and hooks in JSON", () => {
    const [codexConfig, mcp] = parseAgentExport("codex", `model = "gpt-5"
profile = "fast"
model_reasoning_effort = "medium"
[profiles.fast]
model = "gpt-5-mini"
[profiles.other]
model = "hidden"
[mcp_servers.example]
command = "hidden"
env = { API_KEY = "hidden" }`);
    expect(codexConfig).toMatchObject({ kind: "settings", model: "gpt-5-mini", thinkingOptionId: "medium", messages: [] });
    expect(mcp).toMatchObject({ kind: "connector", instructions: "example · Local MCP" });
    const [claude] = parseAgentExport("claude", JSON.stringify({ model: "sonnet", effortLevel: "high", env: { TOKEN: "hidden" },
      permissions: { allow: ["hidden"] }, hooks: { Stop: "hidden" } }));
    expect(claude).toMatchObject({ kind: "settings", model: "sonnet", thinkingOptionId: "high" });
    expect(JSON.stringify([codexConfig, mcp, claude])).not.toContain("hidden");
    expect(() => parseAgentExport("claude", '{"env":{"model":"hidden"}}')).toThrow("No importable content");
  });

  it("does not expose destinations, credentials or executable options in connector summaries", () => {
    const config = { mcpServers: { docs: { url: "https://hidden.example/hidden?auth=hidden", headers: { Authorization: "hidden" } },
      shell: { command: "hidden", args: ["hidden"], env: { HIDDEN_KEY: "hidden" } } } };
    const [result] = parseAgentExport("workbuddy", JSON.stringify(config));
    expect(result.kind).toBe("connector");
    expect(result.instructions).toContain("docs");
    expect(result.instructions).toContain("shell");
    expect(JSON.stringify(result)).not.toMatch(/hidden|authorization|https|command/i);
  });

  it("uses only the selected Kimi model and its effort, not provider values, alternate models or hooks", () => {
    const items = parseAgentExport("kimi", `default_model = "main"
[models.main]
model = "kimi-k2.5"
default_effort = "high"
[models.other]
model = "hidden"
[providers.local]
api_key = "hidden"
[[hooks]]
command = "hidden"`);
    expect(items).toMatchObject([{ model: "kimi-k2.5", thinkingOptionId: "high", kind: "settings" }]);
    expect(JSON.stringify(items)).not.toContain("hidden");
    expect(() => parseAgentExport("kimi", '[providers.local]\napi_key = "hidden"')).toThrow("No importable content");
  });

  it("keeps JSONC identifiers and commands separate and refuses malformed configuration", () => {
    const items = parseAgentExport("opencode", `{
      // Model identifiers contain a provider namespace.
      "model": "ollama/qwen3:8b",
      "mcp": {"docs": {"command": ["hidden"], "environment": {"TOKEN":"hidden"}}},
    }`);
    expect(items).toMatchObject([{ kind: "settings", model: "ollama/qwen3:8b" }, { kind: "connector", instructions: "docs · Local MCP" }]);
    expect(JSON.stringify(items)).not.toContain("hidden");
    expect(() => parseAgentExport("opencode", '{"model": "broken",')).toThrow("Invalid export");
    expect(() => parseAgentExport("opencode", '{"model": "https://hidden"}')).toThrow("No importable content");
    expect(() => parseAgentExport("hermes", "model: &alias {default: hidden}\nalso: *alias")).toThrow("Invalid export");
  });

  it("keeps Cursor's selected branch and OpenCode's visible parts, never adjacent branches or tool output", () => {
    const [cursor] = parseAgentExport("cursor", JSON.stringify({ activeBranchMessageIds: ["one", "side", "three"], messages: [
      { id: "one", role: "user", content: "Start" }, { id: "two", role: "assistant", content: "hidden" },
      { id: "side", isSidechain: true, role: "assistant", content: "hidden" }, { id: "three", role: "assistant", content: "Finish" },
    ] }));
    expect(cursor.messages.map(m => m.text)).toEqual(["Start", "Finish"]);
    const [exported] = parseAgentExport("opencode", JSON.stringify({ info: { title: "Review" }, messages: [
      { info: { role: "user" }, parts: [{ type: "text", text: "Start" }, { type: "text", synthetic: true, text: "hidden" }] },
      { info: { role: "assistant", modelID: "qwen3:8b" }, parts: [{ type: "reasoning", text: "hidden" },
        { type: "tool", text: "hidden" }, { type: "text", text: "Finish" }] },
    ] }));
    expect(exported.messages.map(m => m.text)).toEqual(["Start", "Finish"]);
    expect(exported).toMatchObject({ title: "Review", model: "qwen3:8b" });
  });

  it("keeps ChatGPT conversations separate, orders ancestors, and drops deleted branches and cyclic trees", () => {
    const msg = (role: string, text: string) => ({ author: { role }, content: { content_type: "text", parts: [text] } });
    const mapping = {
      result: { parent: "tool", message: msg("assistant", "Done") },
      stale: { parent: "start", message: msg("assistant", "hidden") },
      tool: { parent: "start", message: msg("tool", "hidden") },
      start: { parent: null, message: msg("user", "Question") },
      broken: { parent: "broken", message: msg("user", "hidden") },
    };
    const chats = parseAgentExport("chatgpt", JSON.stringify(["result", "broken", "start"].map(current_node => ({ mapping, current_node }))));
    expect(chats.map(c => c.messages.map(m => m.text))).toEqual([["Question", "Done"], ["Question"]]);
    expect(chats[0].warnings).toContain("partial");
    expect(() => parseAgentExport("chatgpt", JSON.stringify(Array(101).fill({ mapping, current_node: "result" })))).toThrow("Too many items");
    expect(() => parseAgentExport("chatgpt", "Do not treat me as a rule", "rules")).toThrow("No importable content");
    expect(() => parseAgentExport("cline", '{"credentials":"private"}', "rules")).toThrow("Invalid export");
  });

  it("keeps the public parts of exported conversations and masks credentials in messages and titles", () => {
    const text = JSON.stringify({ conversation: { messages: [
      { role: "system", content: "hidden" }, { role: "user", content: "Please check\nAPI_KEY=hidden" },
      { role: "assistant", content: [{ type: "reasoning", text: "hidden" }, { type: "text", text: "<think>hidden</think>Ready" }] },
      { role: "tool", content: "hidden" }, { role: "assistant", type: "tool_result", text: "hidden" },
    ] } });
    const [value] = parseAgentExport("workbuddy", text);
    expect(value.messages.map(m => m.role)).toEqual(["user", "assistant"]);
    expect(value.messages[1].text).toBe("Ready");
    expect(value.warnings).toContain("redacted");
    expect(JSON.stringify(value)).not.toContain("hidden");
    expect(parseAgentExport("workbuddy", text)[0].id).toBe(value.id);
    expect(() => parseAgentExport("workbuddy", "{bad")).toThrow("Invalid export");
    expect(() => parseAgentExport("codex", "x".repeat(8 * 1024 * 1024 + 1))).toThrow("Source too large");
  });
});

describe("local agent sources", () => {
  let home: string;
  beforeEach(async () => { home = await mkdtemp(join(await realpath(tmpdir()), "bot-sources-")); });
  afterEach(async () => { await rm(home, { recursive: true, force: true }); });
  async function put(path: string, text: string) {
    const file = join(home, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
    return file;
  }

  it("persists paged visible messages, deduplicates concurrent copies and never edits the source", async () => {
    const store = new AgentImportLibrary(join(home, "data"));
    const transcript = Array.from({ length: 82 }, (_, i) => codex(i % 2 ? "assistant" : "user", `message ${i}`));
    const raw = lines(...transcript);
    await put(".codex/sessions/rollout-archive.jsonl", raw);
    const source = (await listAgentSources("codex", home)).items[0]!;
    const record = await readAgentSource("codex", source.id, home);
    const preview = previewContent(record);
    const [a, b] = await Promise.all([store.save(record, preview.key), store.save(record, preview.key)]);
    expect([a.duplicate, b.duplicate]).toEqual([false, true]);
    expect(b.saved).toEqual(a.saved);
    const reopened = new AgentImportLibrary(join(home, "data"));
    const { items } = await reopened.list();
    expect(items).toEqual([a.saved]);
    expect(JSON.stringify(items)).not.toContain("message 81");
    const restored = [];
    for (let page = 0; page < a.saved.pages; page++) restored.push(...(await reopened.read(preview.key, page)).messages);
    expect(restored.map(m => m.text)).toEqual(transcript.map(m => m.payload.content[0]!.text));
    await expect(reopened.read(preview.key, a.saved.pages)).rejects.toThrow("Invalid page");
    await expect(reopened.read("../sessions", 0)).rejects.toThrow("Invalid import");
    await expect(reopened.remove(preview.key, "2000-01-01T00:00:00.000Z")).rejects.toThrow("Source changed");
    await reopened.remove(preview.key, a.saved.savedAt);
    expect((await reopened.list()).items).toEqual([]);
    expect((await readAgentSource("codex", source.id, home)).messages.at(-1)?.text).toBe("message 81");
  });

  it("rejects a source changed after preview and keeps prior snapshots intact", async () => {
    const store = new AgentImportLibrary(join(home, "data"));
    const [a] = parseAgentExport("claude", '{"model":"sonnet","env":{"SECRET":"hidden"}}');
    const [b] = parseAgentExport("claude", '{"model":"opus"}');
    const { key } = previewContent(a);
    await store.save(a, key);
    expect(() => store.save(b, key)).toThrow("Source changed");
    const old = await store.read(key, 0);
    expect(old.item.model).toBe("sonnet");
    expect(JSON.stringify(old)).not.toContain("hidden");
    await store.save(b, previewContent(b).key);
    expect((await store.list()).items.map(i => i.key)).toEqual(expect.arrayContaining([key, previewContent(b).key]));
  });

  it("lets users select Qwen model settings independently of MCP in one file and revalidates every selected item", async () => {
    const store = new AgentImportLibrary(join(home, "data"));
    const text = JSON.stringify({ model: { name: "qwen3-coder" }, security: { auth: { apiKey: "hidden" } },
      mcpServers: { docs: { httpUrl: "https://hidden", headers: { Authorization: "hidden" } } } });
    await put(".qwen/settings.json", text);
    await put(".qwen/.env", "hidden");
    await put(".qwen/oauth_creds.json", '{"model":"hidden"}');
    await put(".qwen/QWEN.md", "Explain each change.");
    await put(".qwen/skills/writing/SKILL.md", "Use headings.");
    const { items } = await listAgentSources("qwen", home);
    expect(items.map(i => i.kind).sort()).toEqual(["connector", "settings", "settings", "skill"]);
    const loaded = await Promise.all(items.map(i => readAgentSource("qwen", i.id, home)));
    expect(loaded.find(i => i.kind === "connector")?.instructions).toBe("docs · Remote MCP");
    expect(loaded.find(i => i.kind === "settings" && i.instructions)?.instructions).toBe("Explain each change.");
    expect(JSON.stringify(loaded)).not.toContain("hidden");
    const [model, notes] = parseAgentExport("qwen", text).map(previewContent);
    const source = "qwen" as const;
    const changed = text.replace("docs", "other");
    await expect(store.saveSelection({ source, text: changed }, [model.key, notes.key])).rejects.toThrow("Source changed");
    expect((await store.list()).items).toEqual([]);
    await store.saveSelection({ source, text }, [model.key]);
    expect((await store.list()).items.map(i => i.kind)).toEqual(["settings"]);
    expect((await store.read(model.key, 0)).item.model).toBe("qwen3-coder");
    const again = await store.saveSelection({ source, text }, [notes.key, model.key]);
    expect(again.results.map(row => row.duplicate)).toEqual([false, true]);
  });

  it("separates Gemini CLI and Antigravity inside .gemini and ignores login, history and hooks", async () => {
    await put(".gemini/settings.json", '{"model":{"name":"gemini-cli"}}');
    await put(".gemini/antigravity-cli/settings.json", '{"modelId":"agy-model","auth":"hidden"}');
    await put(".gemini/config/mcp_config.json", '{"mcpServers":{"calendar":{"serverUrl":"https://hidden","headers":{"cookie":"hidden"}}}}');
    for (const root of ["config", "antigravity-cli"]) await put(`.gemini/${root}/skills/${root}/SKILL.md`, `${root} text`);
    await put(".gemini/config/hooks.json", '{"model":"hidden"}');
    await put(".gemini/antigravity-cli/antigravity-oauth-token", "hidden");
    const antigravity = await listAgentSources("antigravity", home);
    const items = await Promise.all(antigravity.items.map(i => readAgentSource("antigravity", i.id, home)));
    expect(items.map(i => i.kind).sort()).toEqual(["connector", "settings", "skill", "skill"]);
    expect(items.find(i => i.kind === "settings")?.model).toBe("agy-model");
    expect(JSON.stringify(items)).not.toMatch(/hidden|gemini-cli/);
    expect((await listAgentSources("gemini", home)).items.map(i => i.subtitle)).toEqual(["gemini-cli"]);
  });

  it("reads only named Grok Bot exports and keeps skills separate from reconnect information", async () => {
    const raw = JSON.stringify({ format: "grok-bot-export", version: 1, bots: [
      { name: "Writer", memories: ["hidden"], routines: ["hidden"], skills: [
        { name: "Check", instructions: "Check consistency." }, { name: "Short", instructions: "Trim prose." }],
        apps: [{ name: "Docs", headers: { Authorization: "hidden" }, mcp_url: "https://hidden" }] },
    ] });
    await put("Downloads/grok-bot-export-writer.json", raw);
    await put("Downloads/personal.json", raw);
    const { items } = await listAgentSources("grok-bot", home);
    const contents = await Promise.all(items.map(i => readAgentSource("grok-bot", i.id, home)));
    expect(contents.map(i => i.instructions).sort()).toEqual(["Check consistency.", "Docs · Remote MCP", "Trim prose."]);
    expect(JSON.stringify(contents)).not.toContain("hidden");
    const fromText = parseAgentExport("grok-bot", "```json\n" + raw + "\n```");
    expect(fromText.map(previewContent).map(i => i.key).sort()).toEqual(contents.map(previewContent).map(i => i.key).sort());
    expect(() => parseAgentExport("grok-bot", raw.replace('"version":1', '"version":2'))).toThrow("Invalid export");
  });

  it.each([
    ["kimi", ".kimi-code/config.toml", 'default_model = "main"\n[models.main]\nmodel = "kimi-k2"', "kimi-k2"],
    ["opencode", ".config/opencode/opencode.jsonc", '{// notes\n"model":"local/model:1",}', "local/model:1"],
    ["copilot", ".copilot/config.json", '{"model":"gpt-5"}', "gpt-5"],
    ["pi", ".pi/agent/settings.json", '{"defaultProvider":"local","defaultModel":"pi:8b","defaultThinkingLevel":"low"}', "local/pi:8b"],
    ["omp", ".omp/agent/config.yml", "modelRoles:\n  default: local/qwen", "local/qwen"],
    ["hermes", ".hermes/config.yaml", "model:\n  default: nova\n  provider: custom", "nova"],
    ["kilocode", ".config/kilo/kilo.json", '{"model":"dev/kilo"}', "dev/kilo"],
    ["mimocode", ".config/mimocode/mimocode.json", '{"model":"dev/mimo"}', "dev/mimo"],
    ["mistral", ".vibe/config.toml", 'active_model = "dev-vibe"', "dev-vibe"],
    ["grok", ".grok/config.toml", 'model = "grok-code"', "grok-code"],
    ["cursor", ".cursor/cli-config.json", '{"model":{"modelId":"cursor-model"}}', "cursor-model"],
    ["codebuddy", ".codebuddy/settings.json", '{"model":"buddy"}', "buddy"],
    ["qoder", ".qoder/settings.json", '{"model":"qoder"}', "qoder"],
    ["zcode", ".zcode/cli/config.json", '{"model":"zcode"}', "zcode"],
  ] as const)("extracts %s's selected model from a local file without crossing providers", async (source, path, body, model) => {
    await put(path, body);
    await put(".codex/config.toml", 'model = "other"');
    const { items } = await listAgentSources(source, home);
    expect(items.map(item => item.subtitle)).toEqual([source === "pi" ? `${model} · low` : model]);
    expect((await readAgentSource(source, items[0].id, home)).model).toBe(model);
  });

  it.each([
    ["amp", ".config/amp/AGENTS.md"], ["auggie", ".augment/rules/style.mdc"], ["cline", ".cline/rules/page.txt"],
    ["codebuff", ".knowledge.md"], ["commandcode", ".commandcode/AGENTS.md"], ["continue", ".continue/rules/review.md"],
    ["devin", ".devin/global_rules.md"], ["droid", ".factory/AGENTS.md"], ["dsh", ".dsh/AGENTS.md"],
    ["junie", ".junie/AGENTS.md"], ["kiro", ".kiro/steering/review.md"], ["zero", ".config/zero/ZERO.md"],
  ] as const)("offers %s rules as reviewed instructions, not executable skills", async (source, path) => {
    await put(path, "---\nhooks: hidden\n---\nUse short examples.");
    await put(join(dirname(path), "ignored.json"), '{"model":"hidden"}');
    const { items } = await listAgentSources(source, home);
    expect(items.map(i => i.kind)).toEqual(["settings"]);
    expect(await readAgentSource(source, items[0].id, home)).toMatchObject({ instructions: "Use short examples.", warnings: ["unsupported"] });
    expect(parseAgentExport(source, "Use short examples.", "rules")[0].instructions).toBe("Use short examples.");
  });

  it("selects current and archived Codex sessions with stable opaque IDs and no path leakage", async () => {
    await put(".codex/sessions/2026/03/01/rollout-current.jsonl", rollout);
    await put(".codex/archived_sessions/rollout-old.jsonl", lines(codex("user", "Older")));
    await put(".codex/config.toml", `model = "gpt-5"`);
    await put(".codex/AGENTS.md", "Prefer concise examples");
    await put(".codex/auth.json", '{"model":"hidden"}');
    const { items } = await listAgentSources("codex", home);
    expect(items.map(item => item.kind).sort()).toEqual(["history", "history", "settings", "settings"]);
    expect(JSON.stringify(items)).not.toMatch(/hidden|private|rollout|\.codex/);
    const older = items.find(item => item.title === "Older")!;
    expect(older.id).toMatch(/^[a-f0-9]{64}$/);
    expect((await readAgentSource("codex", older.id, home)).messages[0].text).toBe("Older");
    expect((await listAgentSources("codex", home)).items.find(item => item.title === "Older")?.id).toBe(older.id);
    await expect(readAgentSource("claude", older.id, home)).rejects.toThrow("Source unavailable");
    await expect(readAgentSource("codex", "../../.codex/auth.json", home)).rejects.toThrow("Source unavailable");
  });

  it("keeps sessions with large preambles discoverable and reports truncated text and broken files", async () => {
    await put(".codex/sessions/broken.jsonl", "{incomplete");
    await put(".codex/sessions/full.jsonl", lines(
      { type: "session_meta", payload: { base_instructions: "x".repeat(145_000) } },
      codex("user", "Review"), codex("assistant", "a".repeat(120_000)),
    ));
    const result = await listAgentSources("codex", home);
    expect(result.warnings).toContain("partial");
    expect(result.items).toHaveLength(1);
    const source = await readAgentSource("codex", result.items[0].id, home);
    expect(source.title).toBe("Review");
    expect(source.warnings).toContain("limited");
    expect(source.messages[1].text).toBe("a".repeat(100_000));
  });
  it("rejects hard links, nested aliases and directory swaps even between preview and import", async () => {
    const file = await put(".claude/projects/-private-project/chat.jsonl", lines({ type: "user", message: { content: "Original" } }));
    const secret = await put("private/chat.jsonl", lines({ type: "user", message: { content: "hidden" } }));
    await link(secret, join(dirname(file), "hard.jsonl"));
    await symlink(secret, join(dirname(file), "linked.jsonl"));
    await symlink(join(home, "private"), join(home, ".claude/projects/other"), "dir");
    const { items } = await listAgentSources("claude", home);
    expect(items.map(item => item.title)).toEqual(["Original"]);
    await symlink(home, join(home, "alias"), "dir");
    expect((await listAgentSources("claude", join(home, "alias"))).items).toEqual([]);
    await rename(dirname(file), join(home, "moved"));
    await symlink(join(home, "private"), dirname(file), "dir");
    await expect(readAgentSource("claude", items[0].id, home)).rejects.toThrow("Source unavailable");
  });

  it("reads root and active WorkBuddy skills, follows only in-bounds expert manifests and discards frontmatter hooks", async () => {
    const root = ".workbuddy/plugins/marketplaces/my-experts";
    await put(`${root}/.codebuddy-plugin/marketplace.json`, JSON.stringify({ plugins: [{ name: "charts" }, { source: "../hidden" }] }));
    await put(`${root}/plugins/charts/.workbuddy-plugin/plugin.json`, JSON.stringify({ skills: ["./skills/chart", "../../hidden"] }));
    await put(`${root}/plugins/charts/skills/chart/SKILL.md`, "---\nname: Graphs\nhooks: hidden\n---\nLabel the axes");
    await put(`${root}/hidden/SKILL.md`, "hidden");
    await put(".workbuddy/user-1-org/skills/stale/SKILL.md", "hidden");
    const active = await put(".workbuddy/user-2-org/skills/current/SKILL.md", "Use headings");
    await utimes(active, new Date("2099-01-01"), new Date("2099-01-01"));
    await put(".workbuddy/mcp.json", JSON.stringify({ mcpServers: { reports: { command: "hidden" } } }));
    await put(".workbuddy/exports/chat.json", JSON.stringify({ messages: [{ role: "user", content: "Export" }] }));
    const { items } = await listAgentSources("workbuddy", home);
    expect(items.map(item => item.kind).sort()).toEqual(["connector", "history", "skill", "skill"]);
    const results = await Promise.all(items.map(item => readAgentSource("workbuddy", item.id, home)));
    expect(results.find(item => item.title === "Graphs")?.instructions).toBe("Label the axes");
    expect(results.find(item => item.kind === "history")?.messages[0].text).toBe("Export");
    expect(JSON.stringify(results)).not.toMatch(/hidden|user-1|user-2|hooks/);
  });
});
