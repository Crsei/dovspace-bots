import { createHash } from "node:crypto";
import { lstat, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  importMessage, listImportsRpc, MAX_EXPORT_BYTES, MAX_PAGE_MESSAGES, previewAgentRpc, readImportRpc, removeImportRpc, savedDetail,
  savedSummary, saveImportRpc, scanAgentsRpc, type ImportMessage, type ImportSelection, type SavedImport,
} from "../shared/agent-import";
import { listAgentSources, parseAgentExport, readAgentSource, type SourceContent } from "./agent-sources";
import { pluginDataPath } from "./bot-home";
import { ensureRealDirectory, missingFile, readJsonFile, writeJsonFile } from "./files";

const pageSchema = z.array(importMessage);
const idPattern = /^[a-f0-9]{64}$/;
const MAX_PAGE_CHARS = 160_000;

// Bind the user's approval to exactly the portable content, not to a path or an mtime.
function describe(item: SourceContent) {
  const { messages, model, thinkingOptionId, instructions, ...info } = item;
  const hash = createHash("sha256").update(JSON.stringify([
    item.source, item.kind, item.title, item.subtitle, model, thinkingOptionId, instructions,
  ]));
  for (const message of messages) hash.update(JSON.stringify([message.role, message.at, message.text]));
  return { ...info, key: hash.digest("hex"), count: messages.length };
}

async function load(selection: ImportSelection) {
  if ("id" in selection) return [await readAgentSource(selection.source, selection.id)];
  if (Buffer.byteLength(selection.text) > MAX_EXPORT_BYTES) throw new Error("Source too large");
  return parseAgentExport(selection.source, selection.text, selection.format);
}

export function previewContent(item: SourceContent) {
  const { instructions, model, thinkingOptionId, messages } = item;
  return { ...describe(item), instructions, model, thinkingOptionId,
    messages: messages.slice(0, 4).map(m => ({ ...m, text: m.text.length > 600 ? m.text.slice(0, 600) + "…" : m.text })) };
}

/** A snapshot is immutable. A changed conversation creates another version, never a partially overwritten thread. */
export class AgentImportLibrary {
  private readonly folder: string;
  private writing: Promise<unknown> = Promise.resolve();
  constructor(private readonly root = pluginDataPath()) {
    this.folder = join(root, "agent-imports");
  }

  private change<T>(apply: () => Promise<T>) {
    const operation = this.writing.then(apply);
    this.writing = operation.catch(() => undefined);
    return operation;
  }

  private async location(key: string) {
    if (!idPattern.test(key)) throw new Error("Invalid import");
    await ensureRealDirectory(dirname(this.root), this.folder);
    const path = join(this.folder, key);
    const info = await lstat(path).catch((error: unknown) => {
      if (missingFile(error)) return null;
      throw error;
    });
    if (info && !info.isDirectory()) throw new Error("Invalid import");
    return { path, exists: !!info };
  }

  private async readMeta(path: string, key: string) {
    const item = savedDetail.parse(await readJsonFile(join(path, "summary.json"), null));
    if (item.key !== key) throw new Error("Invalid import");
    return item;
  }

  async list() {
    await ensureRealDirectory(dirname(this.root), this.folder);
    const items: SavedImport[] = [];
    let unavailable = 0;
    for (const entry of await readdir(this.folder, { withFileTypes: true })) {
      if (!idPattern.test(entry.name)) continue;
      if (!entry.isDirectory()) { unavailable++; continue; }
      try {
        const summary = savedSummary.parse(await readJsonFile(join(this.folder, entry.name, "summary.json"), null));
        if (summary.key === entry.name) items.push(summary); else unavailable++;
      } catch { unavailable++; }
    }
    items.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
    return { items, unavailable };
  }

  async read(key: string, page: number) {
    const { path, exists } = await this.location(key);
    if (!exists) throw new Error("Import unavailable");
    const item = await this.readMeta(path, key);
    if (!Number.isSafeInteger(page) || page < 0 || page >= item.pages) throw new Error("Invalid page");
    const messages = pageSchema.parse(await readJsonFile(join(path, `${page}.json`), null));
    return { item, messages };
  }

  save(content: SourceContent, key: string) {
    const summary = describe(content);
    if (key !== summary.key) throw new Error("Source changed");
    return this.change(async () => {
      const { path, exists } = await this.location(key);
      if (exists) return { saved: savedSummary.parse(await this.readMeta(path, key)), duplicate: true };
      const temp = await mkdtemp(join(this.folder, ".import-"));
      try {
        const { instructions, model, thinkingOptionId, messages } = content;
        let pages = 0, size = 0, rows: ImportMessage[] = [];
        for (const message of messages) {
          if (rows.length && (rows.length >= MAX_PAGE_MESSAGES || size + message.text.length > MAX_PAGE_CHARS)) {
            await writeJsonFile(join(temp, `${pages++}.json`), rows);
            rows = []; size = 0;
          }
          rows.push(message);
          size += message.text.length;
        }
        await writeJsonFile(join(temp, `${pages++}.json`), rows);
        const saved = savedSummary.parse({ ...summary, savedAt: new Date().toISOString(), pages });
        await writeJsonFile(join(temp, "summary.json"), { ...saved, instructions, model, thinkingOptionId });
        await rename(temp, path);
        return { saved, duplicate: false };
      } finally { await rm(temp, { recursive: true, force: true }); }
    });
  }

  /** Re-parse a submitted bundle once. Check the entire selection before publishing any of it. */
  async saveSelection(selection: ImportSelection, keys: string[]) {
    const contents = await load(selection);
    const requested = new Set(keys);
    const matches = new Map<string, SourceContent>();
    for (const item of contents) {
      const { key } = describe(item);
      if (requested.has(key)) matches.set(key, item);
    }
    if (matches.size !== requested.size) throw new Error("Source changed");
    const results = [];
    for (const key of requested) results.push(await this.save(matches.get(key)!, key));
    return { results };
  }

  remove(key: string, savedAt: string) {
    return this.change(async () => {
      const { path, exists } = await this.location(key);
      if (!exists) return { removed: false };
      if ((await this.readMeta(path, key)).savedAt !== savedAt) throw new Error("Source changed");
      const temp = await mkdtemp(join(this.folder, ".remove-"));
      try { await rename(path, join(temp, "snapshot")); }
      finally { await rm(temp, { recursive: true, force: true }); }
      return { removed: true };
    });
  }
}

const sourceErrors = new Set(["Source changed", "Source unavailable", "Source too large", "Too many items", "No importable content", "Invalid export"]);
async function publicResult<T>(request: Promise<T>): Promise<T> {
  try { return await request; } catch (error) {
    throw new Error(error instanceof Error && sourceErrors.has(error.message) ? error.message : "Import unavailable");
  }
}

export function registerAgentImports(server: PluginServerContext) {
  const library = new AgentImportLibrary();
  server.handle(scanAgentsRpc, ({ source }) => publicResult(listAgentSources(source)));
  server.handle(previewAgentRpc, selection => publicResult(load(selection).then(items => ({ items: items.map(previewContent) }))));
  server.handle(saveImportRpc, ({ selection, keys }) => publicResult(library.saveSelection(selection, keys)));
  server.handle(listImportsRpc, () => publicResult(library.list()));
  server.handle(readImportRpc, ({ key, page }) => publicResult(library.read(key, page)));
  server.handle(removeImportRpc, ({ key, savedAt }) => publicResult(library.remove(key, savedAt)));
}
