import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { McpEntry, McpOperatorCommand, McpStore } from "./mcp-store";
import { boundedMcpBody, MAX_MCP_REQUEST, mcpDeadline, McpNetwork, McpNotice, mcpUrl } from "./mcp-network";
import { mcpSseEvents } from "./mcp-sse";
import type { McpOAuth } from "./mcp-oauth";

const PREFIX = "/mcp/";
const CALLBACK = "/oauth/callback";
const STREAM_MS = 5 * 60_000;
const LEASE_LIMIT = 500;
const STDIO_LIMIT = 8;
const REQUEST_LIMIT = 64;
const SAFE_HEADERS = ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id"] as const;
const SAFE_RESPONSE = ["content-type", "mcp-session-id", "mcp-protocol-version"] as const;

type Lease = {
  entryId: string; revision: string; botId: string; agentId: string; verify: () => Promise<boolean>;
  requests: Set<AbortController>; endpoints: Map<string, URL>; stdio?: Promise<StdioBridge>;
};
type Mount = { type: "http" | "sse"; url: string };
type StdioBridge = { transport: StreamableHTTPServerTransport; close: () => Promise<void> };

function proxyError(response: ServerResponse, status: number, message: string) {
  if (response.destroyed || response.writableEnded) return;
  if (response.headersSent) { response.destroy(); return; }
  response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", Connection: "close" });
  response.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }));
}

export function mcpStdioClient(config: McpOperatorCommand) {
  return new StdioClientTransport({ ...config, stderr: "ignore", maxBufferSize: MAX_MCP_REQUEST, cwd: "/" });
}

async function requestBody(request: IncomingMessage): Promise<Buffer> {
  if (Number(request.headers["content-length"]) > MAX_MCP_REQUEST || !/^application\/json\s*(?:;|$)/i.test(request.headers["content-type"] ?? "")) {
    throw new McpNotice("Invalid MCP request body.");
  }
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of request) {
    size += part.length;
    if (size > MAX_MCP_REQUEST) throw new McpNotice("MCP request is too large.");
    parts.push(part);
  }
  return Buffer.concat(parts, size);
}

/** Random launch-only URL capabilities are not upstream credentials. Every operation checks the live assignment and signed agent. */
export class McpProxy {
  private readonly leases = new Map<string, Lease>();
  private readonly closing = new Set<Promise<unknown>>();
  private stdioCount = 0;
  private active = 0;
  private port = 0;
  private starting?: Promise<number>;
  private stopped = false;
  private readonly server = createServer({ maxHeaderSize: 12 * 1024, headersTimeout: 10_000, requestTimeout: 15_000, keepAliveTimeout: 5000 }, (request, response) => {
    void this.route(request, response).catch(() => proxyError(response, 502, "The assigned MCP connection could not complete this request."));
  });

  constructor(private readonly deps: { store: McpStore; oauth: McpOAuth; local: ReadonlySet<string>;
    commands: ReadonlyMap<string, McpOperatorCommand>; preferredPort?: number; botAllowed: (botId: string) => Promise<boolean> }) {
    this.server.maxConnections = 96;
  }

  async origin(): Promise<string> {
    if (this.stopped) throw new McpNotice("MCP services are stopping.");
    this.starting ??= new Promise<number>((accept, reject) => {
      const failed = () => reject(new McpNotice("The daemon could not open its loopback MCP listener."));
      this.server.once("error", failed);
      this.server.listen(this.deps.preferredPort ?? 0, "127.0.0.1", () => {
        this.server.removeListener("error", failed);
        const address = this.server.address();
        if (address && typeof address !== "string") { this.port = address.port; accept(this.port); }
        else failed();
      });
      this.server.unref();
    }).catch((error: unknown) => { this.starting = undefined; throw error; });
    const port = await this.starting;
    if (this.stopped) throw new McpNotice("MCP services are stopping.");
    return `http://127.0.0.1:${port}`;
  }

  async mount(entry: McpEntry, botId: string, agentId: string, verify: Lease["verify"]): Promise<Mount> {
    const origin = await this.origin();
    while (this.leases.size >= LEASE_LIMIT) this.drop(this.leases.keys().next().value!);
    const token = randomBytes(32).toString("base64url");
    this.leases.set(token, { entryId: entry.id, revision: entry.revision, botId, agentId, verify, requests: new Set(), endpoints: new Map() });
    return { type: entry.transport.type === "sse" ? "sse" : "http", url: `${origin}${PREFIX}${token}` };
  }

  private drop(token: string) {
    const lease = this.leases.get(token);
    if (!lease) return;
    this.leases.delete(token);
    for (const request of lease.requests) request.abort();
    if (lease.stdio) {
      const closing = lease.stdio.then((bridge) => bridge.close(), () => {}).finally(() => this.closing.delete(closing));
      this.closing.add(closing);
    }
  }

  revoke(filter: { entryId?: string; botId?: string; agentId?: string }) {
    for (const [token, lease] of this.leases) if ((!filter.entryId || filter.entryId === lease.entryId)
      && (!filter.botId || filter.botId === lease.botId) && (!filter.agentId || filter.agentId === lease.agentId)) this.drop(token);
  }

  revokeUnavailableBots(bots: ReadonlySet<string>) {
    for (const [token, lease] of this.leases) if (!bots.has(lease.botId)) this.drop(token);
  }

  async stop() {
    this.stopped = true;
    await this.starting?.catch(() => {});
    this.server.close(); this.server.closeAllConnections();
    for (const token of this.leases.keys()) this.drop(token);
    await Promise.allSettled(this.closing);
  }

  private async route(request: IncomingMessage, response: ServerResponse) {
    const base = `http://127.0.0.1:${this.port}`;
    const path = request.url ?? "";
    if (this.stopped || request.headers.host !== `127.0.0.1:${this.port}` || path.length > 8192) {
      return proxyError(response, 403, "Invalid MCP listener request.");
    }
    if (path.startsWith(`${CALLBACK}?`) && request.method === "GET" && !request.headers.origin) {
      if (this.active >= REQUEST_LIMIT) return proxyError(response, 429, "The MCP listener is busy.");
      this.active++;
      let success = false;
      try { await this.deps.oauth.callback(`${base}${path}`); success = true; } catch { /* No callback data in browser output. */ }
      finally { this.active--; }
      response.writeHead(success ? 200 : 400, { "Content-Type": "text/plain; charset=utf-8", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
        "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", Connection: "close" });
      return response.end(success ? "MCP authorization completed. Return to Paseo and refresh the connection." : "MCP authorization was not completed. Return to Paseo and connect again.");
    }
    if (request.headers.origin || request.headers["sec-fetch-site"] || !["GET", "POST", "DELETE"].includes(request.method ?? "")) {
      return proxyError(response, 403, "Only local MCP clients may use this listener.");
    }
    const match = /^\/mcp\/([a-zA-Z0-9_-]{43})(?:\/([a-zA-Z0-9_-]{22}))?$/.exec(path);
    const token = match?.[1];
    const lease = token ? this.leases.get(token) : undefined;
    if (!lease) return proxyError(response, 403, "This MCP mount is not authorized.");
    if (lease.requests.size >= 8 || this.active >= REQUEST_LIMIT) return proxyError(response, 429, "The MCP listener is busy.");
    const controller = new AbortController();
    const deadline = mcpDeadline(request.method === "GET" ? STREAM_MS : 60_000, controller.signal);
    const requestClosed = () => deadline.cancel();
    const expired = () => proxyError(response, 504, "The MCP request ended or its authorization was revoked.");
    deadline.signal.addEventListener("abort", expired, { once: true });
    lease.requests.add(controller); this.active++;
    response.on("close", requestClosed);
    try {
      const initial = await this.deps.store.get(lease.entryId);
      if (!initial || initial.revision !== lease.revision || !initial.bots.includes(lease.botId)
        || !await this.deps.botAllowed(lease.botId) || !await lease.verify() || deadline.signal.aborted || this.leases.get(token!) !== lease) {
        return proxyError(response, 403, "This MCP mount is no longer authorized.");
      }
      const body = request.method === "POST" ? await requestBody(request) : undefined;
      const current = await this.deps.store.get(lease.entryId);
      if (!current || current.revision !== lease.revision || !current.bots.includes(lease.botId) || deadline.signal.aborted || this.leases.get(token!) !== lease) {
        return proxyError(response, 403, "This MCP mount is no longer authorized.");
      }
      if (current.transport.type === "stdio") {
        if (match?.[2]) return proxyError(response, 404, "Unknown MCP endpoint.");
        await this.stdio(request, response, lease, current.transport.operatorId, body, deadline.signal);
      } else {
        await this.remote(request, response, lease, current, match?.[2], body, `${base}${PREFIX}${token}`, deadline.signal);
      }
    } finally {
      lease.requests.delete(controller); this.active--;
      response.removeListener("close", requestClosed);
      deadline.signal.removeEventListener("abort", expired);
      deadline.close();
    }
  }

  private async remote(request: IncomingMessage, response: ServerResponse, lease: Lease, entry: McpEntry, endpointKey: string | undefined,
    body: Buffer | undefined, localUrl: string, signal: AbortSignal) {
    const transport = entry.transport;
    if (transport.type === "stdio") return;
    const root = mcpUrl(transport.url);
    const endpoint = endpointKey ? lease.endpoints.get(endpointKey) : root;
    if (!endpoint || (transport.type === "http" && endpointKey) || (transport.type === "sse" && request.method !== (endpointKey ? "POST" : "GET"))) {
      return proxyError(response, 404, "Unknown MCP endpoint.");
    }
    const headers = await this.deps.oauth.headers(entry);
    if (signal.aborted) return;
    for (const name of SAFE_HEADERS) {
      const value = request.headers[name];
      if (typeof value === "string" && !headers.has(name)) headers.set(name, value);
    }
    const network = new McpNetwork(root, this.deps.local);
    const upstream = await network.request(endpoint, { method: request.method!, headers, body, signal, secure: transport.auth.kind !== "none" });
    const status = upstream.statusCode ?? 502;
    if (status >= 400) {
      upstream.destroy();
      if (status === 401 && transport.auth.kind === "oauth") await this.deps.oauth.rejectAccess(entry, headers.get("authorization"));
      return proxyError(response, status === 404 ? 404 : status === 405 ? 405 : 502, "The MCP server rejected this request. Check the connection and credentials.");
    }
    const allowed = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as Record<string, string>;
    for (const name of SAFE_RESPONSE) {
      const value = upstream.headers[name];
      if (typeof value === "string") allowed[name] = value;
    }
    const sse = (allowed["content-type"] ?? "").split(";")[0] === "text/event-stream";
    if (sse && transport.type === "sse" && !endpointKey && lease.endpoints.size >= 8) {
      upstream.destroy();
      return proxyError(response, 429, "Too many active MCP event streams.");
    }
    if (!sse && status === 200 && !(allowed["content-type"] ?? "").startsWith("application/json")) {
      upstream.destroy();
      return proxyError(response, 502, "The MCP server did not return an MCP response.");
    }
    response.writeHead(status, allowed);
    response.flushHeaders();
    const chunks = boundedMcpBody(upstream);
    let key: string | undefined;
    try {
      const output = sse && transport.type === "sse" && !endpointKey ? mcpSseEvents(chunks, (location) => {
        if (!location || location.length > 2048 || /[\s\\]/.test(location)) throw new McpNotice("Invalid MCP SSE endpoint.");
        const target = mcpUrl(new URL(location, root), true);
        if (target.origin !== root.origin) throw new McpNotice("MCP SSE endpoints must stay on the configured origin.");
        if (key) lease.endpoints.delete(key);
        key = randomBytes(16).toString("base64url");
        lease.endpoints.set(key, target);
        return `${localUrl}/${key}`;
      }) : chunks;
      for await (const part of output) if (!response.write(part)) await once(response, "drain", { signal });
      response.end();
    } finally {
      if (key) lease.endpoints.delete(key);
      upstream.destroy();
    }
  }

  private async stdio(request: IncomingMessage, response: ServerResponse, lease: Lease, operatorId: string, body: Buffer | undefined, signal: AbortSignal) {
    const config = this.deps.commands.get(operatorId);
    if (!config) return proxyError(response, 403, "This MCP command is not enabled on the daemon.");
    let payload: unknown;
    if (body) {
      try { payload = JSON.parse(body.toString("utf8")); }
      catch { return proxyError(response, 400, "Invalid MCP request body."); }
    }
    if (!lease.stdio) {
      if (request.method !== "POST" || !isInitializeRequest(payload)) {
        return proxyError(response, 400, "Initialize the MCP session before use.");
      }
      if (this.stdioCount >= STDIO_LIMIT) return proxyError(response, 429, "Too many active MCP processes.");
      this.stdioCount++;
      const child = mcpStdioClient(config);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
      let closing: Promise<void> | undefined;
      const close = () => closing ??= Promise.resolve().then(async () => {
        await Promise.allSettled([transport.close(), child.close()]);
        this.stdioCount--; lease.stdio = undefined;
      });
      transport.onmessage = (message) => { void child.send(message).catch(close); };
      child.onmessage = (message) => { void transport.send(message).catch(close); };
      transport.onclose = () => { void close(); };
      child.onclose = () => { void close(); };
      child.onerror = () => { void close(); };
      lease.stdio = child.start().then(() => ({ transport, close }), async (error: unknown) => { await close(); throw error; });
    }
    const bridge = await lease.stdio;
    if (!signal.aborted) await bridge.transport.handleRequest(request, response, payload);
  }
}
