import { chmod, lstat, mkdir } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { McpConnectionDraftSchema, McpHeadersSchema } from "../shared/mcp-connections";
import { pluginDataPath } from "./bot-home";
import { atomicWrite, ensureRealDirectory, readRegularText } from "./files";
import { McpNotice } from "./mcp-network";

const MAX_FILE = 2 * 1024 * 1024;
const MAX_CONNECTIONS = 64;
const MAX_BOTS = 512;
export const OAuthGrantSchema = z.object({
  issuer: z.string().max(2048), resource: z.string().max(2048), tokenEndpoint: z.string().max(2048),
  clientId: z.string().min(1).max(512), clientSecret: z.string().min(1).max(2048).optional(),
  clientAuth: z.enum(["none", "client_secret_basic", "client_secret_post"]),
  accessToken: z.string().min(1).max(16384).regex(/^[A-Za-z0-9._~+/-]+=*$/),
  refreshToken: z.string().min(1).max(16384).optional(), expiresAt: z.number().nullable(), scope: z.string().max(4096).optional(),
});
export type OAuthGrant = z.infer<typeof OAuthGrantSchema>;
const Entry = McpConnectionDraftSchema.extend({
  id: z.string().uuid(), revision: z.string().uuid(), bots: z.array(z.string().max(160)).max(MAX_BOTS),
  headers: McpHeadersSchema.optional(), grant: OAuthGrantSchema.optional(),
});
export type McpEntry = z.infer<typeof Entry>;
const Data = z.object({ version: z.literal(1), entries: z.array(Entry).max(MAX_CONNECTIONS) });
type Data = z.infer<typeof Data>;

export class McpStore {
  private data?: Promise<Data>;
  private pending: Promise<unknown> = Promise.resolve();
  constructor(private readonly root = pluginDataPath()) {}

  private async load(): Promise<Data> {
    const directory = join(this.root, "mcp-local");
    await ensureRealDirectory(this.root);
    await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new McpNotice("MCP storage is not a real directory.");
    if ((info.mode & 0o077) !== 0) await chmod(directory, 0o700);
    const text = await readRegularText(join(directory, "connections.json"), MAX_FILE);
    return text ? Data.parse(JSON.parse(text)) : { version: 1, entries: [] };
  }

  async list(): Promise<readonly McpEntry[]> {
    this.data ??= this.load().catch(() => { this.data = undefined; throw new McpNotice("The daemon could not read its private MCP store."); });
    return (await this.data).entries;
  }

  async get(id: string): Promise<McpEntry | undefined> {
    return (await this.list()).find((entry) => entry.id === id);
  }

  update(id: string, change: (current: McpEntry | undefined) => McpEntry | undefined): Promise<McpEntry | undefined> {
    const pending = this.pending.catch(() => {}).then(async () => {
      const entries = await this.list();
      const current = entries.find((entry) => entry.id === id);
      const next = change(current);
      if (next === current) return current;
      const newEntries = current ? next ? entries.map((entry) => entry === current ? next : entry) : entries.filter((entry) => entry !== current)
        : next ? [...entries, next] : [];
      if (newEntries.length > MAX_CONNECTIONS || (next && next.bots.length > MAX_BOTS)) throw new McpNotice("The MCP registration or assignment limit was reached.");
      const data: Data = { version: 1, entries: newEntries };
      const text = JSON.stringify(data);
      if (Buffer.byteLength(text) > MAX_FILE) throw new McpNotice("The private MCP store is full.");
      await atomicWrite(join(this.root, "mcp-local", "connections.json"), text).catch(() => { throw new McpNotice("The daemon could not save its private MCP store."); });
      this.data = Promise.resolve(data);
      return next;
    });
    this.pending = pending;
    return pending;
  }

  async stop(): Promise<void> { await this.pending.catch(() => {}); }
}

const OperatorCommand = z.object({
  command: z.string().max(1024).refine(isAbsolute),
  args: z.array(z.string().max(1024).refine((arg) => !arg.includes("\0"))).max(32).default([]),
});
export type McpOperatorCommand = z.infer<typeof OperatorCommand>;
export function mcpOperatorCommands(value: string | undefined): Map<string, McpOperatorCommand> {
  if (!value) return new Map();
  if (value.length > 32768) throw new McpNotice("Host-configured MCP stdio entries exceed the size limit.");
  const parsed = z.record(z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/), OperatorCommand).safeParse(JSON.parse(value));
  if (!parsed.success || Object.keys(parsed.data).length > 32) throw new McpNotice("Host-configured MCP stdio entries are invalid.");
  return new Map(Object.entries(parsed.data));
}
