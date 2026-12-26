import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { sourceIds } from "./agent-catalog";
export const importKinds = { history: "Conversation", settings: "Agent settings", skill: "Skill", connector: "Connector notes" } as const;
export const importSources = z.enum(sourceIds);
export type ImportSource = z.infer<typeof importSources>;
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const warnings = z.array(z.enum(["partial", "limited", "redacted", "unsupported", "unreadable"]));
const sourceItem = z.object({
  id: sha, source: importSources, kind: z.enum(["history", "settings", "skill", "connector"]),
  title: z.string(), subtitle: z.string(), updatedAt: z.string().nullable(), size: z.number().nonnegative(),
});
export type ImportItem = z.infer<typeof sourceItem>;
export const importMessage = z.object({ role: z.enum(["user", "assistant"]), text: z.string(), at: z.string().nullable() });
export type ImportMessage = z.infer<typeof importMessage>;
export const importSummary = sourceItem.extend({ key: sha, count: z.number().int().nonnegative(), warnings });
export const savedSummary = importSummary.extend({ savedAt: z.iso.datetime(), pages: z.number().int().positive() });
export type SavedImport = z.infer<typeof savedSummary>;
const settings = z.object({ model: z.string().optional(), thinkingOptionId: z.string().optional(), instructions: z.string().optional() });
export const importPreview = importSummary.extend({ ...settings.shape, messages: z.array(importMessage) });
export type ImportPreview = z.infer<typeof importPreview>;
export const savedDetail = savedSummary.extend(settings.shape);
export type SavedDetail = z.infer<typeof savedDetail>;
export const MAX_EXPORT_BYTES = 8 * 1024 * 1024;
export const MAX_PAGE_MESSAGES = 40;
export const MAX_IMPORT_BATCH = 20;
export const MAX_EXPORT_ITEMS = 100;
const selection = z.union([
  z.strictObject({ source: importSources, id: sha }),
  z.strictObject({ source: importSources, text: z.string().min(1).max(MAX_EXPORT_BYTES), format: z.enum(["auto", "rules", "skill"]).optional() }),
]);
export type ImportSelection = z.infer<typeof selection>;
export const scanAgentsRpc = defineRpc({ name: "bots.import.scan", input: z.strictObject({ source: importSources }),
  output: z.object({ items: z.array(sourceItem), warnings }) });
export const previewAgentRpc = defineRpc({ name: "bots.import.preview", input: selection, output: z.object({ items: z.array(importPreview).max(MAX_EXPORT_ITEMS) }) });
export const saveImportRpc = defineRpc({ name: "bots.import.save", input: z.strictObject({ selection, keys: z.array(sha).min(1).max(MAX_IMPORT_BATCH) }),
  output: z.object({ results: z.array(z.object({ saved: savedSummary, duplicate: z.boolean() })) }) });
export const listImportsRpc = defineRpc({ name: "bots.import.list", input: z.strictObject({}),
  output: z.object({ items: z.array(savedSummary), unavailable: z.number().int().nonnegative() }) });
export const readImportRpc = defineRpc({ name: "bots.import.read", input: z.strictObject({ key: sha, page: z.number().int().nonnegative() }),
  output: z.object({ item: savedDetail, messages: z.array(importMessage) }) });
export const removeImportRpc = defineRpc({ name: "bots.import.remove", input: z.strictObject({ key: sha, savedAt: z.iso.datetime() }),
  output: z.object({ removed: z.boolean() }) });
