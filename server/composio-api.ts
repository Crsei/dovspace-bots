import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, sep } from "node:path";
import { z } from "zod";
import { ComposioAccountId, ComposioToolkit, ComposioToolSlug, type ComposioAccount, type ComposioGrant } from "../shared/composio";
import { redactSecrets } from "../shared/activity";
import { botsHomePath } from "./bot-home";

const ROOT = "https://backend.composio.dev/api/v3.1";
const VendorFailure = "Composio could not complete the request. Check the project key and account status.";
const Session = z.object({ session_id: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/) });
const Link = z.object({ redirect_url: z.url(), connected_account_id: ComposioAccountId });
const Page = z.object({ items: z.array(z.unknown()), next_cursor: z.string().nullish() });
const Account = z.object({ id: ComposioAccountId, toolkit: z.object({ slug: ComposioToolkit }),
  user_id: z.string().optional(), status: z.string(), is_disabled: z.boolean(),
  auth_config: z.object({ is_disabled: z.boolean(), auth_scheme: z.string() }),
  experimental: z.object({ account_type: z.string() }).optional() });
const Tool = z.object({ slug: ComposioToolSlug, toolkit: z.object({ slug: ComposioToolkit }), description: z.string(),
  no_auth: z.literal(false), is_deprecated: z.literal(false), tags: z.array(z.string()), input_parameters: z.record(z.string(), z.unknown()) });
const Execution = z.object({ result_type: z.literal("completed"), error: z.null(), data: z.record(z.string(), z.unknown()) });
// Neither generic invocation endpoints nor Composio's own helper tools are supported here.
const genericTool = /(?:^|_)(?:BASH|SHELL|TERMINAL|SSH|COMMAND|SENDCOMMAND|PROXY|WORKBENCH|WEBHOOK|SCRIPT|EVAL|EXECUTE|EXECUTION|CREDENTIALS?|TOKEN|API_KEY|PASSWORD|SECRET|WORKFLOW_DISPATCH|DISPATCH_WORKFLOW|INVOKE|HTTP_REQUEST|API_REQUEST|GRAPHQL)(?:_|$)/;
const SECRET_FIELD = /(?:password|secret|credential|token|api.?key|authorization|cookie|private.?key)/i;

export async function readComposioKey(): Promise<string | null> {
  const path = process.env.DOVSPACE_BOTS_COMPOSIO_API_KEY_FILE?.trim();
  if (!path) return null;
  try {
    if (!isAbsolute(path)) throw new Error();
    const resolved = await realpath(path);
    const withinBots = relative(botsHomePath(), resolved);
    if (resolved !== path || withinBots === "" || (!withinBots.startsWith(`..${sep}`) && withinBots !== ".." && !isAbsolute(withinBots))) throw new Error();
    const uid = process.getuid?.();
    for (let directory = dirname(path); ; directory = dirname(directory)) {
      const parent = await lstat(directory);
      if (!parent.isDirectory() || (uid !== undefined && parent.uid !== 0 && parent.uid !== uid) ||
          ((parent.mode & 0o022) !== 0 && !(parent.uid === 0 && (parent.mode & 0o1000) !== 0))) throw new Error();
      if (dirname(directory) === directory) break;
    }
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || (info.mode & 0o177) !== 0 || (uid !== undefined && info.uid !== uid) || info.size > 4096) throw new Error();
      const buffer = Buffer.alloc(info.size + 1);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead !== info.size) throw new Error();
      const key = buffer.subarray(0, bytesRead).toString("utf8").trim();
      if (!/^ak_[A-Za-z0-9_-]+$/.test(key)) throw new Error();
      return key;
    } finally { await file.close(); }
  } catch { throw new Error("Composio could not read the private project key file."); }
}

export interface CatalogTool { slug: string; description: string; parameters: Record<string, unknown> }
const sessionDefaults = {
  instant: false, workbench: { enable: false }, proxy_execute: { enable: false },
  multi_account: { enable: true, max_accounts_per_toolkit: 10, require_explicit_selection: true },
  manage_connections: { enable: false, enable_connection_removal: false },
  search: { enable: false }, execute: { enable_multi_execute: false },
};

export class ComposioApi {
  constructor(private readonly key: string, private readonly userId: string, private readonly send: typeof fetch = fetch) {}

  private async request<T>(path: string, schema: z.ZodType<T>, options: { method?: string; body?: object; signal?: AbortSignal } = {}): Promise<T> {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (options.signal?.aborted) cancel();
    else options.signal?.addEventListener("abort", cancel, { once: true });
    const timeout = setTimeout(cancel, 12_000);
    try {
      const response = await this.send(`${ROOT}${path}`, {
        method: options.method ?? "GET", redirect: "error",
        headers: { "x-api-key": this.key, ...(options.body && { "content-type": "application/json" }) },
        body: options.body && JSON.stringify(options.body),
        signal: controller.signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error();
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error();
      const parts: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 8 * 1024 * 1024) {
          await reader.cancel();
          throw new Error();
        }
        parts.push(chunk.value);
      }
      return schema.parse(JSON.parse(Buffer.concat(parts, size).toString("utf8")));
    } catch { throw new Error(VendorFailure); }
    finally {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", cancel);
    }
  }

  private async *pages(path: string, query: URLSearchParams, signal?: AbortSignal): AsyncGenerator<unknown> {
    for (let page = 0; page < 20; page++) {
      const { items, next_cursor } = await this.request(`${path}?${query}`, Page, { signal });
      yield* items;
      if (!next_cursor) return;
      if (next_cursor === query.get("cursor")) break;
      query.set("cursor", next_cursor);
    }
    throw new Error(VendorFailure);
  }

  async accounts(id?: string, signal?: AbortSignal): Promise<ComposioAccount[]> {
    const query = new URLSearchParams({ user_ids: this.userId, limit: "100" });
    if (id) query.set("connected_account_ids", ComposioAccountId.parse(id));
    const found: ComposioAccount[] = [];
    for await (const raw of this.pages("/connected_accounts", query, signal)) {
      const parsed = Account.safeParse(raw);
      if (!parsed.success) continue;
      const item = parsed.data;
      if ((id && item.id !== id) || (item.user_id !== undefined && item.user_id !== this.userId) ||
          (item.experimental && item.experimental.account_type !== "PRIVATE")) continue;
      const usable = !item.is_disabled && !item.auth_config.is_disabled && item.auth_config.auth_scheme !== "NO_AUTH";
      const status = usable && item.status === "ACTIVE" ? "active" : usable && ["INITIALIZING", "INITIATED"].includes(item.status) ? "pending" : "unavailable";
      found.push({ id: item.id, toolkit: item.toolkit.slug, status });
    }
    return found;
  }

  async tools(toolkit: string, signal?: AbortSignal): Promise<CatalogTool[]> {
    ComposioToolkit.parse(toolkit);
    if (toolkit.endsWith("_mcp") || toolkit.startsWith("custom_") || toolkit === "composio") return [];
    const query = new URLSearchParams({ toolkit_slug: toolkit, limit: "200", include_deprecated: "false" });
    const found: CatalogTool[] = [];
    for await (const raw of this.pages("/tools", query, signal)) {
      const parsed = Tool.safeParse(raw);
      if (!parsed.success) continue;
      const item = parsed.data;
      if (item.toolkit.slug !== toolkit || !item.slug.startsWith(`${toolkit.replaceAll("-", "_").toUpperCase()}_`) ||
          genericTool.test(item.slug) || item.tags.includes("mcpIgnore")) continue;
      found.push({ slug: item.slug, description: redactSecrets(item.description).split(this.key).join("[redacted]").slice(0, 700), parameters: item.input_parameters });
    }
    return found;
  }

  async connect(toolkit: string): Promise<{ url: string; accountId: string }> {
    ComposioToolkit.parse(toolkit);
    const { session_id } = await this.request("/tool_router/session", Session, { method: "POST", body: {
      ...sessionDefaults, user_id: this.userId, toolkits: { enable: [toolkit] },
    } });
    const result = await this.request(`/tool_router/session/${session_id}/link`, Link, { method: "POST", body: { toolkit } });
    const url = new URL(result.redirect_url);
    if (url.protocol !== "https:" || url.port || url.username || url.password ||
        (url.hostname !== "composio.dev" && !url.hostname.endsWith(".composio.dev")) || result.redirect_url.includes(this.key)) {
      throw new Error("Composio returned an unexpected sign-in link.");
    }
    return { url: url.toString(), accountId: result.connected_account_id };
  }

  async disconnect(id: string): Promise<void> {
    const accountId = ComposioAccountId.parse(id);
    await this.request(`/connected_accounts/${accountId}?revoke_on_delete=true`, z.object({ success: z.literal(true) }), { method: "DELETE" });
  }

  async scopedSession(grant: ComposioGrant, signal: AbortSignal): Promise<string> {
    const { session_id } = await this.request("/tool_router/session", Session, { signal, method: "POST", body: {
      ...sessionDefaults, user_id: this.userId, toolkits: { enable: [grant.toolkit] },
      connected_accounts: { [grant.toolkit]: [grant.accountId] }, tools: { [grant.toolkit]: { enable: [grant.tool] } },
    } });
    return session_id;
  }

  async run(sessionId: string, grant: ComposioGrant, args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    const { data } = await this.request(`/tool_router/session/${sessionId}/execute`, Execution, { signal, method: "POST", body: {
      tool_slug: grant.tool, account: grant.accountId, arguments: args,
    } });
    const text = JSON.stringify(data, (key, value: unknown) => SECRET_FIELD.test(key) ? "[redacted]"
      : typeof value === "string" ? redactSecrets(value).split(this.key).join("[redacted]") : value);
    return text.length <= 100_000 ? text : `${text.slice(0, 100_000)}\n[Result truncated]`;
  }
}
