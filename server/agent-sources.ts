import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { sourceCatalog } from "../shared/agent-catalog";
import { type ImportItem, type ImportMessage, type ImportSelection, type ImportSource, MAX_EXPORT_BYTES } from "../shared/agent-import";
import { chatGptBundle, grokBundle } from "./agent-sources/bundles";
import { type Candidate, discover } from "./agent-sources/discovery";
import { CONFIG_LIMIT, HISTORY_LIMIT, SourceFiles } from "./agent-sources/files";
import { history } from "./agent-sources/history";
import { configDocument, markdown, preferences } from "./agent-sources/preferences";
import { object, timestamp, type Warning, type Warnings } from "./agent-sources/privacy";

export type Source = ImportSource;
export type ImportKind = ImportItem["kind"];
export type SourceItem = ImportItem;
export type SourceMessage = ImportMessage;
export interface SourceContent extends SourceItem {
  messages: SourceMessage[];
  model?: string;
  thinkingOptionId?: string;
  instructions?: string;
  warnings: Warning[];
}
export type Payload = Omit<SourceContent, "id" | "source" | "updatedAt" | "size" | "warnings">;
type Format = Extract<ImportSelection, { text: string }>["format"];
interface Inventory {
  items: SourceItem[];
  warnings: Warning[];
}

function single(item: Payload | null): Payload[] { return item ? [item] : []; }

function exported(source: Source, text: string, warnings: Warnings, format: Format): Payload[] {
  const spec = sourceCatalog[source];
  if (!text) return [];
  if (format === "rules" || format === "skill") {
    if (format === "rules" ? !spec.rules : !spec.skills) return [];
    // Don't turn an uploaded credentials/settings file into standing instructions.
    if (/^(?:\{|\[\s*\{|[A-Z][A-Z0-9_]*\s*=)/.test(text)) throw new Error("Invalid export");
    return single(markdown(text, format === "skill" ? "SKILL.md" : spec.name, format === "skill" ? "skill" : "settings", warnings));
  }
  if (source === "grok-bot") return grokBundle(text, warnings);
  if (spec.skills && /^---\r?\n/.test(text) && !spec.settings?.some(path => /\.ya?ml$/.test(path))) {
    return single(markdown(text, "SKILL.md", "skill", warnings));
  }
  let data: unknown;
  try {
    data = source === "codex" && /^\[\s*\{/.test(text) ? JSON.parse(text) : configDocument(source, text);
  } catch {
    if (spec.history && source !== "chatgpt" && text.startsWith("{") && /\n\s*\{/.test(text)) {
      return single(history(source, text, warnings));
    }
    throw new Error("Invalid export");
  }
  if (source === "chatgpt") return chatGptBundle(data, warnings);
  if (!object(data) && !Array.isArray(data)) throw new Error("Invalid export");
  // A conversation envelope must never become a profile if all its messages are hidden.
  if (!object(data) || ["messages", "messageList", "history", "conversation", "data", "type", "role", "isMeta", "isHidden", "hidden", "isSidechain"]
    .some(key => key in data)) return spec.history ? single(history(source, data, warnings)) : [];
  return preferences(source, data, warnings);
}

export function parseAgentExport(source: Source, text: string, format: Format = "auto"): SourceContent[] {
  const size = Buffer.byteLength(text);
  if (size > MAX_EXPORT_BYTES) throw new Error("Source too large");
  const warnings: Warnings = new Set();
  const payloads = exported(source, text.trim(), warnings, format);
  if (!payloads.length) throw new Error("No importable content");
  const items = new Map<string, SourceContent>();
  for (const payload of payloads) {
    // Never hash credential-bearing input. Identical skills in the same bundle need only one approval.
    const id = createHash("sha256").update(source).update("\0export\0").update(JSON.stringify(payload)).digest("hex");
    items.set(id, { ...payload, id, source, size, updatedAt: payload.messages.at(-1)?.at ?? null, warnings: [...warnings] });
  }
  return [...items.values()];
}

function metadata(source: Source, id: string, entry: Candidate, payload: Payload): SourceItem {
  return {
    source, id, size: entry.info.size, updatedAt: timestamp(entry.info.mtimeMs),
    kind: payload.kind, title: payload.title || `${sourceCatalog[source].name} · ${id.slice(0, 8)}`, subtitle: payload.subtitle,
  };
}

const jsonlFile = /\.jsonl(?:\.zst)?$/;
function readLimit(source: Source, entry: Candidate, preview: boolean) {
  if (sourceCatalog[source].bundle) return MAX_EXPORT_BYTES;
  if (entry.kind !== "history") return CONFIG_LIMIT;
  if (jsonlFile.test(entry.parts.at(-1)!)) return preview ? 128 * 1024 : HISTORY_LIMIT;
  return MAX_EXPORT_BYTES;
}

async function load(files: SourceFiles, source: Source, entry: Candidate, preview: boolean): Promise<Payload[]> {
  const { parts, info, kind } = entry;
  const name = parts.at(-1)!;
  const jsonl = jsonlFile.test(name);
  const limit = readLimit(source, entry, preview);
  if (info.size > limit && !jsonl) throw new Error("Source too large");
  const { text, truncated } = await files.read(parts, info, limit);
  if (truncated && !jsonl) throw new Error("Source too large");
  if (truncated && !preview) files.warnings.add("limited");
  if (source === "grok-bot") return grokBundle(text.trim(), files.warnings);
  if (kind === "history") {
    if (!jsonl) return single(history(source, configDocument(source, text.trim()), files.warnings));
    const complete = truncated ? text.slice(0, text.lastIndexOf("\n") + 1) : text;
    const payload = history(source, complete, files.warnings);
    if (!payload && preview && truncated) {
      // A single Codex session_meta can exceed the whole preview window.
      return [{ kind, title: "", subtitle: "", messages: [] }];
    }
    return single(payload);
  }
  if (/\.(mdc?|markdown|txt)$/i.test(name)) {
    return single(markdown(text.trim(), kind === "skill" ? parts.at(-2)! : name, kind === "skill" ? kind : "settings", files.warnings));
  }
  const payloads = preferences(source, configDocument(source, text.trim()), files.warnings, kind === "connector");
  for (const payload of payloads) if (payload.kind === "settings") payload.title = name;
  return payloads;
}

// Do not retain raw data. Multiple items in one file are addressed by the file's opaque id and item position.
interface Index {
  home: string;
  entries: Map<string, { candidate: Candidate; position: number }>;
  timer: NodeJS.Timeout;
}
const indexes = new Map<Source, Index>();

export async function listAgentSources(source: Source, home = homedir()): Promise<Inventory> {
  const files = new SourceFiles(home);
  const candidates = await discover(source, files);
  const items: SourceItem[] = [];
  const entries: Index["entries"] = new Map();
  let budget = HISTORY_LIMIT;
  function include(candidate: Candidate, payload: Payload, position: number) {
    const id = position === 0 ? candidate.id : createHash("sha256").update(`${candidate.id}:${position}`).digest("hex");
    entries.set(id, { candidate, position });
    items.push(metadata(source, id, candidate, payload));
  }
  for (const candidate of candidates) {
    const limit = readLimit(source, candidate, true);
    const name = candidate.parts.at(-1)!;
    const cost = name.endsWith(".zst") ? limit : Math.min(candidate.info.size, limit);
    if (cost > budget) {
      files.warnings.add("limited");
      if (jsonlFile.test(name)) include(candidate, { kind: "history", title: "", subtitle: "", messages: [] }, 0);
      continue;
    }
    budget -= cost;
    try {
      const payloads = await load(files, source, candidate, true);
      for (const [position, payload] of payloads.entries()) {
        if (items.length === 2048) { files.warnings.add("limited"); break; }
        include(candidate, payload, position);
      }
      if (items.length === 2048) break;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      if (error.message === "Source too large" || error.message === "Too many items") files.warnings.add("limited");
      else if (error.message === "Invalid export") files.warnings.add("partial");
      else if (error.message === "Source unavailable") files.warnings.add("unreadable");
      else throw error;
    }
  }
  if (source !== "workbuddy") {
    clearTimeout(indexes.get(source)?.timer);
    const timer = setTimeout(() => indexes.delete(source), 300_000).unref();
    indexes.set(source, { home, entries, timer });
  }
  return { items, warnings: [...files.warnings] };
}

export async function readAgentSource(source: Source, id: string, home = homedir()): Promise<SourceContent> {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error("Source unavailable");
  const files = new SourceFiles(home);
  let candidate: Candidate | undefined;
  let position = 0;
  if (source === "workbuddy") {
    // Its active account and manifest declarations may change after discovery.
    candidate = (await discover(source, files)).find(item => item.id === id);
  } else {
    if (indexes.get(source)?.home !== home) await listAgentSources(source, home);
    const index = indexes.get(source);
    const match = index?.home === home ? index.entries.get(id) : undefined;
    if (match) ({ candidate, position } = match);
  }
  if (!candidate) throw new Error("Source unavailable");
  const info = await files.stat(candidate.parts);
  if (!info?.isFile()) throw new Error("Source unavailable");
  const current = { ...candidate, info };
  const payload = (await load(files, source, current, false))[position];
  if (!payload) throw new Error("No importable content");
  return { ...payload, ...metadata(source, id, current, payload), warnings: [...files.warnings] };
}
