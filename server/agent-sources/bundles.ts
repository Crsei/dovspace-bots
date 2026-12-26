import { MAX_EXPORT_ITEMS } from "../../shared/agent-import";
import type { Payload } from "../agent-sources";
import { history } from "./history";
import { markdown } from "./preferences";
import { type Fields, label, object, type Warnings } from "./privacy";

function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** A Grok Bot export is a set of independent skills and app names, not a runnable Bot. */
export function grokBundle(text: string, warnings: Warnings): Payload[] {
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(text);
  let data: unknown;
  try { data = JSON.parse(fenced?.[1] ?? text); } catch { throw new Error("Invalid export"); }
  if (object(data) && ((data.format && data.format !== "grok-bot-export" && data.format !== "openmaus.grok/1")
    || (data.version != null && data.version !== 1))) throw new Error("Invalid export");
  const bots = object(data) ? (Array.isArray(data.bots) ? data.bots : [data]) : array(data);
  const items: Payload[] = [];
  if (bots.length > MAX_EXPORT_ITEMS) throw new Error("Too many items");
  for (const bot of bots) {
    if (!object(bot)) { warnings.add("partial"); continue; }
    const owner = label(bot.name, warnings, 64);
    if (!owner) { warnings.add("partial"); continue; }
    if (Object.keys(bot).some(key => !["name", "skills", "apps", "plugins", "integrations"].includes(key))) warnings.add("unsupported");
    for (const skill of array(bot.skills)) {
      if (!object(skill)) { warnings.add("partial"); continue; }
      const name = label(skill.name ?? skill.title, warnings);
      const body = skill.instructions ?? skill.body ?? skill.content ?? skill.text;
      if (!name || typeof body !== "string") { warnings.add("partial"); continue; }
      const item = markdown(body.trim(), name, "skill", warnings);
      if (!item) { warnings.add("partial"); continue; }
      item.title = name;
      item.subtitle = [owner, label(skill.description ?? skill.summary, warnings, 120)].filter(Boolean).join(" · ");
      items.push(item);
      if (items.length > MAX_EXPORT_ITEMS) throw new Error("Too many items");
    }
    const apps = new Set<string>();
    for (const app of array(bot.apps ?? bot.plugins ?? bot.integrations)) {
      const name = object(app) ? app.name ?? app.label : app;
      if (typeof name !== "string" || !/^[\p{L}\p{N}_. -]{1,64}$/u.test(name)) { warnings.add("partial"); continue; }
      const remote = object(app) && !!(app.mcp_url || app.mcpUrl || app.url);
      apps.add(`${label(name, warnings)} · ${remote ? "Remote MCP" : "App"}`);
      if (apps.size > 100) throw new Error("Too many items");
    }
    if (apps.size) items.push({ kind: "connector", messages: [], title: owner, subtitle: [...apps].join(" · ").slice(0, 120), instructions: [...apps].join("\n") });
    if (items.length > MAX_EXPORT_ITEMS) throw new Error("Too many items");
  }
  return items;
}

// A ChatGPT mapping includes discarded edits and alternative replies. Never enumerate it as a linear chat.
function branch(conversation: Fields): Fields[] | null {
  const nodes = conversation.mapping;
  let id = conversation.current_node;
  if (!object(nodes) || typeof id !== "string") return null;
  const seen = new Set<string>();
  const rows: Fields[] = [];
  while (id != null) {
    if (typeof id !== "string" || !Object.hasOwn(nodes, id) || seen.has(id) || seen.size >= 100_000) return null;
    seen.add(id);
    const node: unknown = nodes[id];
    if (!object(node) || !("parent" in node)) return null;
    id = node.parent;
    const m = node.message;
    if (!object(m) || !object(m.author) || !object(m.content) || m.content.content_type !== "text" || m.hidden || m.isHidden
      || m.isMeta || m.isSidechain || (m.recipient && m.recipient !== "all") || (m.channel && m.channel !== "final")) continue;
    if (object(m.metadata) && (m.metadata.is_visually_hidden_from_conversation || m.metadata.is_user_system_message)) continue;
    const role = m.author.role;
    if (role === "user" || role === "assistant") rows.push({ role, content: array(m.content.parts).filter(p => typeof p === "string"), time: m.create_time });
  }
  return rows.reverse();
}

export function chatGptBundle(data: unknown, warnings: Warnings): Payload[] {
  const conversations = Array.isArray(data) ? data : [data];
  if (conversations.length > MAX_EXPORT_ITEMS) throw new Error("Too many items");
  const items: Payload[] = [];
  for (const conversation of conversations) {
    const messages = object(conversation) ? branch(conversation) : null;
    const chat = messages && history("chatgpt", { title: conversation.title, messages }, warnings);
    if (chat) items.push(chat);
    else warnings.add("partial");
  }
  return items;
}
