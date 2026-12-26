import { parse as parseToml } from "smol-toml";
import stripJsonComments from "strip-json-comments";
import { parse as parseYaml } from "yaml";
import { sourceCatalog } from "../../shared/agent-catalog";
import type { Payload, Source } from "../agent-sources";
import { effort, type Fields, label, modelName, object, publicText, type Warnings } from "./privacy";

export function configDocument(source: Source, text: string): unknown {
  try {
    const paths = sourceCatalog[source].settings;
    if (!text.startsWith("{") && paths?.some(path => path.endsWith(".toml"))) return parseToml(text);
    if (!text.startsWith("{") && paths?.some(path => /\.ya?ml$/.test(path))) {
      return parseYaml(text, { schema: "core", maxAliasCount: 0, logLevel: "silent" });
    }
    if (paths?.some(path => path.endsWith(".jsonc"))) {
      return JSON.parse(stripJsonComments(text, { trailingCommas: true }));
    }
    return JSON.parse(text);
  } catch {
    // Parser diagnostics can quote sensitive lines from the original file.
    throw new Error("Invalid export");
  }
}

function instructions(text: string, warnings: Warnings): string {
  const cleaned = publicText(text, warnings);
  if (cleaned.length > 20_000) warnings.add("limited");
  return cleaned.slice(0, 20_000);
}

export function markdown(text: string, name: string, kind: "skill" | "settings", warnings: Warnings): Payload | null {
  let title = label(name, warnings);
  let body = text.replace(/\r\n/g, "\n");
  if (body.startsWith("---\n")) {
    const end = /^---[ \t]*$/gm;
    end.lastIndex = 4;
    const closing = end.exec(body);
    if (!closing) throw new Error("Invalid export");
    const header = body.slice(4, closing.index);
    const declaredName = /^name:[ \t]*["']?([^\n"']+)["']?[ \t]*$/m.exec(header)?.[1];
    if (kind === "skill" && declaredName) title = label(declaredName, warnings);
    if (/^(?:hooks|allowed-tools|permissions|env|command|tools):/m.test(header)) warnings.add("unsupported");
    body = body.slice(end.lastIndex).trim();
  }
  // Claude skills can interpolate shell output. Only carry the static prose.
  if (body.includes("!`")) {
    body = body.replace(/!`[^`]*(?:`|$)/g, "");
    warnings.add("unsupported");
  }
  const value = instructions(body, warnings);
  return value ? { kind, title, subtitle: kind === "skill" ? "SKILL.md" : "", instructions: value, messages: [] } : null;
}

function connectors(servers: Fields, warnings: Warnings): Payload | null {
  const summary: string[] = [];
  for (const key of Object.keys(servers)) {
    if (summary.length === 100) {
      warnings.add("limited");
      break;
    }
    const server = servers[key];
    if (!object(server)) continue;
    const remote = typeof server.url === "string" || typeof server.serverUrl === "string" || typeof server.httpUrl === "string";
    if (!remote && typeof server.command !== "string" && !Array.isArray(server.command)) continue;
    // No URLs (even hostnames), auth/header names, arguments or command fragments.
    if (!/^[\p{L}\p{N}_. -]{1,64}$/u.test(key)) {
      warnings.add("redacted");
      continue;
    }
    const name = label(key, warnings);
    if (name) summary.push(`${name} · ${remote ? "Remote MCP" : "Local MCP"}`);
  }
  if (!summary.length) return null;
  warnings.add("unsupported");
  return { kind: "connector", title: "MCP", subtitle: summary.join(" · ").slice(0, 120),
    instructions: summary.join("\n"), messages: [] };
}

function modelSettings(source: Source, input: Fields, warnings: Warnings): Payload | null {
  let rawModel = input.model, rawEffort = input.effortLevel;
  let prompt: string | undefined;
  if (source === "codex") {
    const profile = object(input.profiles) && typeof input.profile === "string" && Object.hasOwn(input.profiles, input.profile)
      ? input.profiles[input.profile] : null;
    const selected = object(profile) ? profile : {};
    rawModel = selected.model ?? input.model;
    rawEffort = selected.model_reasoning_effort ?? input.model_reasoning_effort;
    const raw = selected.developer_instructions ?? input.developer_instructions;
    if (typeof raw === "string") prompt = instructions(raw, warnings);
  } else if (source === "kimi") {
    const id = input.default_model;
    const active = typeof id === "string" && object(input.models) && Object.hasOwn(input.models, id) ? input.models[id] : null;
    rawModel = object(active) ? active.model ?? id : id ?? input.model;
    rawEffort = object(active) ? active.default_effort : input.default_effort;
  } else if (source === "pi" || source === "omp") {
    const model = input.defaultModel ?? (object(input.modelRoles) ? input.modelRoles.default : input.model);
    const provider = modelName(input.defaultProvider);
    rawModel = provider && typeof model === "string" && !model.includes("/") ? `${provider}/${model}` : model;
    rawEffort = input.defaultThinkingLevel ?? input.thinkingLevel;
  } else if (source === "mistral") {
    rawModel = input.active_model ?? input.model;
  } else if (object(rawModel)) {
    rawModel = rawModel.name ?? rawModel.default ?? rawModel.modelId ?? rawModel.id;
  } else if (source === "antigravity") {
    rawModel = rawModel ?? input.defaultModel ?? input.modelId;
  }
  const model = modelName(rawModel);
  const thinkingOptionId = effort(rawEffort);
  if (!model && !thinkingOptionId && !prompt) return null;
  if (Object.keys(input).some(key => !["model", "model_reasoning_effort", "effortLevel", "developer_instructions", "default_model",
    "default_effort", "defaultProvider", "defaultModel", "defaultThinkingLevel", "active_model", "modelId"].includes(key))) {
    warnings.add("unsupported");
  }
  return {
    kind: "settings", title: sourceCatalog[source].settings?.[0].split("/").at(-1) ?? "settings.json",
    subtitle: [model, thinkingOptionId].filter(Boolean).join(" · "),
    messages: [], model, thinkingOptionId, instructions: prompt || undefined,
  };
}

// Do not let one category hide another (e.g. Qwen settings.json or Codex config.toml).
export function preferences(source: Source, input: unknown, warnings: Warnings, connectorsOnly = false): Payload[] {
  if (!object(input)) return [];
  const spec = sourceCatalog[source];
  const items: Payload[] = [];
  if (!connectorsOnly && (spec.settings || source === "workbuddy")) {
    const settings = modelSettings(source, input, warnings);
    if (settings) items.push(settings);
  }
  if (spec.connectors) {
    const servers = input.mcpServers ?? input.mcp_servers ?? input["amp.mcpServers"] ??
      (source === "zcode" && object(input.mcp) ? input.mcp.servers : input.mcp);
    const notes = object(servers) ? connectors(servers, warnings) : null;
    if (notes) items.push(notes);
  }
  return items;
}
