import { CODE_CHAT_LABEL } from "../shared/code-profile";
import { randomUUID } from "node:crypto";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { BOT_LABEL, TEXT_CHAT_LABEL } from "../shared/bot";
import { TEAM_ROOM_LABEL } from "../shared/team-chat";
import { mcpConnectionsAssignRpc, mcpConnectionsListRpc, mcpConnectionsOAuthRpc, mcpConnectionsRemoveRpc, mcpConnectionsSaveRpc,
  mcpConnectionsTestRpc, type McpConnectionView } from "../shared/mcp-connections";
import { verifyBotAgent } from "./composio-identity";
import type { BotsHost } from "./host";
import { localMcpOrigins, mcpDeadline, McpNetwork, McpNotice, mcpUrl } from "./mcp-network";
import { McpOAuth, oauthMcpTransport } from "./mcp-oauth";
import { probeMcpConnection } from "./mcp-probe";
import { McpProxy } from "./mcp-proxy";
import { mcpOperatorCommands, McpStore, type McpEntry, type McpOperatorCommand } from "./mcp-store";

async function safeMcpRpc<T>(handler: () => Promise<T>): Promise<T> {
  try { return await handler(); }
  catch (error) {
    if (error instanceof McpNotice) throw error;
    // Network response bodies and validation errors may contain user or service credentials.
    throw new Error("The MCP operation failed. Check the daemon connection and MCP configuration.");
  }
}

export function registerMcpConnections(server: PluginServerContext, host: BotsHost): () => Promise<void> {
  const store = new McpStore();
  // Invalid operator configuration disables that feature without taking PM offline.
  let local = new Set<string>();
  let commands = new Map<string, McpOperatorCommand>();
  try { local = localMcpOrigins(process.env.DOVSPACE_BOTS_MCP_LOOPBACK_ORIGINS); } catch { /* Fail closed. */ }
  try { commands = mcpOperatorCommands(process.env.DOVSPACE_BOTS_MCP_STDIO); } catch { /* Fail closed. */ }
  const configuredPort = process.env.DOVSPACE_BOTS_MCP_PORT;
  const port = configuredPort && /^\d{1,5}$/.test(configuredPort) ? Number(configuredPort) : 0;
  const preferredPort = port > 0 && port <= 65535 ? port : undefined;
  const botAllowed = async (botId: string) => {
    const bot = await host.bot(botId);
    return !!bot && !bot.archived;
  };
  const tests = new Map<string, { controller: AbortController; done: Promise<{ tools: string[]; more: boolean }> }>();
  const oauth = new McpOAuth(store, local, (entryId) => {
    proxy.revoke({ entryId });
    tests.get(entryId)?.controller.abort();
  });
  const proxy = new McpProxy({ store, oauth, local, commands, botAllowed, preferredPort });
  let stopping = false;

  const requireEntry = async (id: string) => {
    const entry = await store.get(id);
    if (!entry) throw new McpNotice("This MCP connection no longer exists.");
    return entry;
  };
  const status = (entry: McpEntry): McpConnectionView["status"] => {
    const { transport } = entry;
    if (transport.type === "stdio") return commands.has(transport.operatorId) ? "ready" : "operator-disabled";
    const grant = entry.grant;
    return (transport.auth.kind === "none" || (transport.auth.kind === "headers" && entry.headers) ||
      (transport.auth.kind === "oauth" && grant && (grant.expiresAt === null || grant.expiresAt > Date.now() || grant.refreshToken))) ? "ready" : "credentials-needed";
  };
  const view = (entry: McpEntry, botId?: string): McpConnectionView => ({
    id: entry.id, name: entry.name, transport: entry.transport, status: status(entry), assigned: !!botId && entry.bots.includes(botId),
  });

  server.handle(mcpConnectionsListRpc, ({ botId }) => safeMcpRpc(async () => {
    if (botId && !await botAllowed(botId)) throw new McpNotice("This bot is not available on the current daemon.");
    return { items: (await store.list()).map((entry) => view(entry, botId)), stdio: [...commands.keys()] };
  }));
  server.handle(mcpConnectionsSaveRpc, ({ id, draft, headers }) => safeMcpRpc(async () => {
    const transport = draft.transport;
    if (transport.type === "stdio") {
      if (!commands.has(transport.operatorId)) throw new McpNotice("This MCP command is not enabled on the daemon.");
    } else {
      const deadline = mcpDeadline(6000);
      try {
        const resource = mcpUrl(transport.url);
        await new McpNetwork(resource, local).target(resource, deadline.signal, transport.auth.kind !== "none");
        transport.url = resource.href;
        if (transport.auth.kind === "oauth") {
          const issuer = mcpUrl(transport.auth.issuer);
          await new McpNetwork(issuer, local).target(issuer, deadline.signal, true);
        }
      } finally { deadline.close(); }
    }
    if (headers && (transport.type === "stdio" || transport.auth.kind !== "headers")) throw new McpNotice("Select API-key headers before entering credentials.");
    const entryId = id ?? randomUUID();
    let changed = false;
    const entry = await store.update(entryId, (previous) => {
      if (id && !previous) throw new McpNotice("This MCP connection no longer exists.");
      const same = !!previous && JSON.stringify(previous.transport) === JSON.stringify(transport);
      const savedHeaders = headers ?? (same ? previous?.headers : undefined);
      if (transport.type !== "stdio" && transport.auth.kind === "headers" && !savedHeaders) {
        throw new McpNotice("Add an authorization or API-key header for this endpoint.");
      }
      const unchanged = same && headers === undefined;
      changed = !!previous && !unchanged;
      return { ...draft, id: entryId, revision: unchanged ? previous!.revision : randomUUID(), bots: previous?.bots ?? [],
        headers: savedHeaders, grant: unchanged ? previous?.grant : undefined };
    });
    if (!entry) throw new McpNotice("The MCP connection could not be saved.");
    if (changed) oauth.invalidate(entryId);
    return view(entry);
  }));
  server.handle(mcpConnectionsRemoveRpc, ({ id }) => safeMcpRpc(async () => {
    await store.update(id, () => undefined);
    oauth.invalidate(id);
    return {};
  }));
  server.handle(mcpConnectionsAssignRpc, ({ id, botId, assigned }) => safeMcpRpc(async () => {
    if (!await botAllowed(botId)) throw new McpNotice("This bot is not available on the current daemon.");
    const entry = await store.update(id, (current) => {
      if (!current) throw new McpNotice("This MCP connection no longer exists.");
      if (current.bots.includes(botId) === assigned) return current;
      return { ...current, bots: assigned ? [...current.bots, botId] : current.bots.filter((value) => value !== botId) };
    });
    if (!assigned) proxy.revoke({ entryId: id, botId });
    return view(entry!, botId);
  }));
  server.handle(mcpConnectionsTestRpc, ({ id }) => safeMcpRpc(async () => {
    const current = tests.get(id);
    if (current) return current.done;
    if (stopping || tests.size >= 8) throw new McpNotice("Too many MCP connection tests are running.");
    const controller = new AbortController();
    const done = requireEntry(id).then((entry) => probeMcpConnection(entry, oauth, local, commands, controller.signal)).finally(() => tests.delete(id));
    tests.set(id, { controller, done });
    return done;
  }));
  server.handle(mcpConnectionsOAuthRpc, (args) => safeMcpRpc(async () => {
    const entry = await requireEntry(args.id);
    oauthMcpTransport(entry);
    const redirectUrl = `${await proxy.origin()}/oauth/callback`;
    if (args.action === "begin") await oauth.begin(entry, redirectUrl, args);
    else if (args.action === "finish") await oauth.finish(entry, args.callbackUrl);
    else if (args.action === "cancel") oauth.cancel(args.id);
    else if (args.action === "disconnect") {
      oauth.invalidate(args.id);
      await store.update(args.id, (stored) => stored && { ...stored, revision: randomUUID(), grant: undefined });
      oauth.invalidate(args.id);
    }
    return oauth.status(await requireEntry(args.id), redirectUrl);
  }));

  const unsubscribe = host.settings.subscribe(async (state) => {
    if (state.status !== "ready") proxy.revoke({});
    else {
      const bots = new Set(state.values.bots.filter((bot) => !bot.archived).map((bot) => bot.id));
      proxy.revokeUnavailableBots(bots);
    }
  });
  const before = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    const botId = request.labels[BOT_LABEL];
    if (stopping || !botId || request.purpose === "history" || TEAM_ROOM_LABEL in request.labels || request.labels[TEXT_CHAT_LABEL] || request.labels[CODE_CHAT_LABEL]) return;
    try {
      if (!await botAllowed(botId) || !await verifyBotAgent(request.agentId, request.workspaceId, botId, request.metadata)) return;
      const assigned = (await store.list()).filter((entry) => entry.bots.includes(botId) && status(entry) === "ready");
      proxy.revoke({ agentId: request.agentId });
      if (!assigned.length) return;
      const agent = paseo.agents.ref(request.agentId);
      const verify = async () => {
        const snapshot = await agent.refresh().catch(() => null);
        if (!snapshot || snapshot.agent.archivedAt || snapshot.agent.status === "closed" || snapshot.agent.labels[BOT_LABEL] !== botId ||
          snapshot.agent.workspaceId !== request.workspaceId) return false;
        return verifyBotAgent(request.agentId, request.workspaceId, botId, snapshot.agent.metadata ?? {});
      };
      const mounts = { ...request.mcpServers };
      for (const entry of assigned) {
        // Paseo's Codex path accepts Streamable HTTP but not legacy SSE.
        if (entry.transport.type === "sse" && request.provider.split("/", 1)[0] !== "claude") continue;
        const name = `dovspace-addon-${entry.id.replaceAll("-", "").slice(0, 20)}`;
        if (Object.hasOwn(mounts, name)) continue;
        try { mounts[name] = await proxy.mount(entry, botId, request.agentId, verify); }
        catch { /* Unavailable optional servers never skip or replace PM approval. */ }
      }
      return { ...request, mcpServers: mounts };
    } catch { /* Optional add-ons cannot make the bot skip its independent PM hook. */ }
  });
  const closed = server.addHook("agent.close.after", async ({ agent }) => { proxy.revoke({ agentId: agent.id }); });
  const archived = server.addHook("agent.archive.after", async ({ agent }) => { proxy.revoke({ agentId: agent.id }); });

  return async () => {
    stopping = true;
    before(); closed(); archived(); await unsubscribe();
    oauth.stop();
    for (const { controller } of tests.values()) controller.abort();
    await proxy.stop();
    await Promise.allSettled([...tests.values()].map(({ done }) => done));
    await store.stop();
  };
}
