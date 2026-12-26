import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it } from "vitest";
import { McpNetwork, mcpUrl, publicMcpAddress } from "../server/mcp-network";
import { MCP_INITIALIZE, McpOAuth } from "../server/mcp-oauth";
import { probeMcpConnection } from "../server/mcp-probe";
import { McpProxy } from "../server/mcp-proxy";
import { mcpOperatorCommands, McpStore, type McpEntry } from "../server/mcp-store";

async function fixture(listener: (request: IncomingMessage, response: ServerResponse) => Promise<void> | void) {
  const server = createServer((request, response) => {
    void Promise.resolve(listener(request, response)).catch(() => response.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No loopback fixture port");
  return { origin: `http://127.0.0.1:${address.port}`, async stop() {
    server.close(); server.closeAllConnections(); await once(server, "close");
  } };
}

async function text(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function json(response: ServerResponse, payload: unknown) {
  response.writeHead(200, { "Content-Type": "application/json" });
  response.end(JSON.stringify(payload));
}

function replyToMcp(body: { method: string; id?: number; params?: { protocolVersion?: string } }) {
  if (body.id === undefined) return undefined;
  const result = body.method === "initialize" ? { protocolVersion: body.params?.protocolVersion, capabilities: { tools: {} },
    serverInfo: { name: "test fixture", version: "1" } } : body.method === "tools/list" ? {
      tools: [{ name: "weather", inputSchema: { type: "object" } }],
    } : null;
  return result ? { jsonrpc: "2.0", id: body.id, result } : { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unknown" } };
}

it("pins DNS for the operation and rejects private, mixed, cross-origin and insecure credential targets", async () => {
  const target = mcpUrl("https://tools.example/mcp");
  const signal = new AbortController().signal;
  let lookups = 0;
  const pinned = new McpNetwork(target, new Set(), async () => {
    return ++lookups === 1 ? [{ address: "1.1.1.1", family: 4 }] : [{ address: "10.2.3.4", family: 4 }];
  });
  await expect(pinned.target(target, signal, true)).resolves.toMatchObject({ address: { address: "1.1.1.1" } });
  await expect(pinned.target("https://tools.example/events", signal, true)).resolves.toMatchObject({ address: { address: "1.1.1.1" } });
  await expect(pinned.target("https://other.example/events", signal, true)).rejects.toThrow("configured origin");
  const mixed = new McpNetwork(target, new Set(), async () => [{ address: "1.1.1.1", family: 4 }, { address: "169.254.1.3", family: 4 }]);
  await expect(mixed.target(target, signal)).rejects.toThrow("public");
  const plain = mcpUrl("http://1.1.1.1/mcp");
  await expect(new McpNetwork(plain, new Set()).target(plain, signal, true)).rejects.toThrow("HTTPS");
  expect(publicMcpAddress("::ffff:127.0.0.1")).toBe(false);
  expect(publicMcpAddress("fd00::1")).toBe(false);
});

it("initializes and paginates tools only on an explicitly configured unauthenticated loopback endpoint", async () => {
  const methods: string[] = [];
  const service = await fixture(async (request, response) => {
    if (request.method !== "POST") { response.writeHead(405).end(); return; }
    const message = JSON.parse(await text(request));
    methods.push(message.method);
    if (message.method === "tools/list" && !message.params?.cursor) {
      json(response, { jsonrpc: "2.0", id: message.id, result: { tools: [], nextCursor: "page-two" } });
      return;
    }
    const reply = replyToMcp(message);
    if (reply) json(response, reply); else response.writeHead(202).end();
  });
  const root = await mkdtemp(join(tmpdir(), "dov-mcp-"));
  const store = new McpStore(root);
  const local = new Set([service.origin]);
  const oauth = new McpOAuth(store, local, () => {});
  const entry: McpEntry = { name: "Example", id: randomUUID(), revision: randomUUID(), bots: [],
    transport: { type: "http", url: `${service.origin}/mcp`, auth: { kind: "none" } } };
  try {
    const signal = new AbortController().signal;
    await expect(probeMcpConnection(entry, oauth, new Set(), new Map(), signal)).rejects.toThrow("public");
    expect(methods).toEqual([]);
    await expect(probeMcpConnection(entry, oauth, local, new Map(), signal)).resolves.toEqual({ tools: ["weather"], more: false });
    expect(methods).toEqual(expect.arrayContaining(["initialize", "notifications/initialized", "tools/list"]));
    expect(methods.filter((method) => method === "tools/list")).toEqual(["tools/list", "tools/list"]);
    const needsCredentials: McpEntry = { ...entry, transport: { type: "http", url: `${service.origin}/mcp`, auth: { kind: "headers" } } };
    await expect(probeMcpConnection(needsCredentials, oauth, local, new Map(), signal)).rejects.toThrow("Set credentials");
  } finally { await service.stop(); await rm(root, { force: true, recursive: true }); }
});

it("can test a daemon-configured stdio server but never runs an unregistered command", async () => {
  const root = await mkdtemp(join(tmpdir(), "dov-mcp-stdio-"));
  const local = new Set<string>();
  const oauth = new McpOAuth(new McpStore(root), local, () => {});
  const entry: McpEntry = { name: "Operator fixture", id: randomUUID(), revision: randomUUID(), bots: [],
    transport: { type: "stdio", operatorId: "test" } };
  const fixtureScript = `
    const reply = ${replyToMcp.toString()};
    require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
      const response = reply(JSON.parse(line));
      if (response) process.stdout.write(JSON.stringify(response) + "\\n");
    });`;
  try {
    const signal = new AbortController().signal;
    await expect(probeMcpConnection(entry, oauth, local, new Map(), signal)).rejects.toThrow("not enabled");
    await expect(probeMcpConnection(entry, oauth, local, new Map([["test", {
      command: process.execPath, args: ["-e", fixtureScript],
    }]]), signal)).resolves.toEqual({ tools: ["weather"], more: false });
  } finally { await rm(root, { force: true, recursive: true }); }
});

it("keeps credentials upstream and checks assignment, client origin, and live agent on every proxy request", async () => {
  const upstream: Array<string | undefined> = [];
  const service = await fixture(async (request, response) => {
    upstream.push(request.headers.authorization);
    json(response, replyToMcp(JSON.parse(await text(request))));
  });
  const root = await mkdtemp(join(tmpdir(), "dov-mcp-"));
  const store = new McpStore(root);
  const local = new Set([service.origin]);
  const oauth = new McpOAuth(store, local, () => {});
  const proxy = new McpProxy({ store, oauth, local, commands: new Map(), botAllowed: async () => true });
  const entry: McpEntry = { name: "API", id: randomUUID(), revision: randomUUID(), bots: ["allowed"],
    transport: { type: "http", url: `${service.origin}/mcp`, auth: { kind: "headers" } }, headers: { authorization: "Bearer upstream-secret" } };
  try {
    await store.update(entry.id, () => entry);
    let agentAllowed = true;
    const mount = await proxy.mount(entry, "allowed", "agent", async () => agentAllowed);
    const send = (headers: Record<string, string> = {}) => fetch(mount.url, {
      method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: MCP_INITIALIZE,
    });
    expect(mount.url).not.toContain("upstream-secret");
    const success = await send({ authorization: "Bearer ignore-me" });
    expect(success.status).toBe(200);
    await success.json();
    expect(upstream).toEqual(["Bearer upstream-secret"]);
    expect((await send({ Origin: "https://untrusted.example" })).status).toBe(403);
    agentAllowed = false;
    expect((await send()).status).toBe(403);
    agentAllowed = true;
    await store.update(entry.id, () => ({ ...entry, bots: [] }));
    expect((await send()).status).toBe(403);
    proxy.revoke({ entryId: entry.id, botId: "allowed" });
    await store.update(entry.id, () => entry);
    expect((await send()).status).toBe(403);
    expect(upstream).toEqual(["Bearer upstream-secret"]);
  } finally { await proxy.stop(); await service.stop(); await rm(root, { force: true, recursive: true }); }
});

it("finishes bound OAuth PKCE once, then refreshes only against the enrolled issuer and resource", async () => {
  let origin = "";
  const tokenCalls: URLSearchParams[] = [];
  const service = await fixture(async (request, response) => {
    if (request.url === "/mcp") {
      response.writeHead(401, { "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` }).end();
    } else if (request.url === "/.well-known/oauth-protected-resource/mcp") {
      json(response, { resource: `${origin}/mcp`, authorization_servers: [origin] });
    } else if (request.url === "/.well-known/oauth-authorization-server") {
      json(response, { issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/tokens`,
        code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], authorization_response_iss_parameter_supported: true });
    } else if (request.url === "/tokens") {
      tokenCalls.push(new URLSearchParams(await text(request)));
      json(response, { access_token: `access-${tokenCalls.length}`, token_type: "Bearer", refresh_token: "refresh-private",
        expires_in: tokenCalls.length === 1 ? 0 : 3600 });
    } else response.writeHead(404).end();
  });
  origin = service.origin;
  const root = await mkdtemp(join(tmpdir(), "dov-mcp-"));
  const store = new McpStore(root);
  const local = new Set([origin]);
  const oauth = new McpOAuth(store, local, () => {});
  const entry: McpEntry = { name: "OAuth", id: randomUUID(), revision: randomUUID(), bots: [],
    transport: { type: "http", url: `${origin}/mcp`, auth: { kind: "oauth", issuer: origin } } };
  const redirect = "http://127.0.0.1:49152/oauth/callback";
  try {
    await store.update(entry.id, () => entry);
    await oauth.begin(entry, redirect, { clientId: "registered-client" });
    const begin = await oauth.status(entry, redirect);
    const authorization = new URL(begin.authorizationUrl!);
    expect(authorization.searchParams.get("resource")).toBe(`${origin}/mcp`);
    expect(authorization.searchParams.get("redirect_uri")).toBe(redirect);
    expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
    const state = authorization.searchParams.get("state");
    const callback = `${redirect}?${new URLSearchParams({ state: state!, code: "one-time-code", iss: origin })}`;
    await expect(oauth.finish(entry, `${callback}&code=duplicate`)).rejects.toThrow("callback query");
    await expect(oauth.finish(entry, callback.replace(":49152/", ":49153/"))).rejects.toThrow("complete callback URL");
    await expect(oauth.finish(entry, callback.replace(state!, "a".repeat(43)))).rejects.toThrow("does not match");
    await expect(oauth.finish(entry, `${redirect}?${new URLSearchParams({ state: state!, code: "one-time-code", iss: "https://wrong.example" })}`)).rejects.toThrow("issuer");
    expect(tokenCalls).toEqual([]);
    await oauth.finish(entry, callback);
    await expect(oauth.finish(entry, callback)).rejects.toThrow("already used");
    expect(tokenCalls[0]?.get("code")).toBe("one-time-code");
    expect(tokenCalls[0]?.get("redirect_uri")).toBe(redirect);
    expect(createHash("sha256").update(tokenCalls[0]!.get("code_verifier")!).digest("base64url")).toBe(authorization.searchParams.get("code_challenge"));
    const saved = (await store.get(entry.id))!;
    const [first, second] = await Promise.all([oauth.headers(saved), oauth.headers(saved)]);
    expect(first.get("authorization")).toBe("Bearer access-2");
    expect(second.get("authorization")).toBe("Bearer access-2");
    expect(tokenCalls.map((params) => params.get("grant_type"))).toEqual(["authorization_code", "refresh_token"]);
    expect(tokenCalls[1]?.get("resource")).toBe(`${origin}/mcp`);
    expect(tokenCalls[1]?.get("refresh_token")).toBe("refresh-private");
    const status = await oauth.status((await store.get(entry.id))!, redirect);
    expect(status).toEqual({ connected: true, authorizationUrl: null, redirectUrl: redirect });
  } finally { oauth.stop(); await service.stop(); await rm(root, { force: true, recursive: true }); }
});

it("keeps legacy SSE endpoints behind the scoped proxy", async () => {
  let eventStream: ServerResponse | undefined;
  let postedToSession = false;
  const service = await fixture(async (request, response) => {
    if (request.method === "GET" && request.url === "/stream") {
      eventStream = response;
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.write("event: endpoint\r");
      response.write("\ndata: /message?session=fixture\r\n\r\n");
    } else if (request.method === "POST" && request.url === "/message?session=fixture" && eventStream) {
      postedToSession = true;
      const reply = replyToMcp(JSON.parse(await text(request)));
      response.writeHead(202).end();
      if (reply) eventStream.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
    } else response.writeHead(404).end();
  });
  const root = await mkdtemp(join(tmpdir(), "dov-mcp-"));
  const store = new McpStore(root);
  const local = new Set([service.origin]);
  const oauth = new McpOAuth(store, local, () => {});
  const proxy = new McpProxy({ store, oauth, local, commands: new Map(), botAllowed: async () => true });
  const entry: McpEntry = { name: "Legacy", id: randomUUID(), revision: randomUUID(), bots: ["bot"],
    transport: { type: "sse", url: `${service.origin}/stream`, auth: { kind: "none" } } };
  const client = new Client({ name: "SSE test client", version: "1" });
  try {
    await store.update(entry.id, () => entry);
    const mount = await proxy.mount(entry, "bot", "agent", async () => true);
    await client.connect(new SSEClientTransport(new URL(mount.url)), { timeout: 1000 });
    const listed = await client.listTools(undefined, { timeout: 1000 });
    expect(listed.tools.map(({ name }) => name)).toEqual(["weather"]);
    expect(postedToSession).toBe(true);
  } finally { await client.close(); await proxy.stop(); await service.stop(); await rm(root, { force: true, recursive: true }); }
});

it("does not follow an upstream credentialed redirect even when both origins are operator-approved", async () => {
  const received: Array<string | undefined> = [];
  const other = await fixture((request, response) => { received.push(request.headers.authorization); response.writeHead(200).end(); });
  const target = await fixture((request, response) => {
    received.push(request.headers.authorization);
    response.writeHead(307, { Location: `${other.origin}/mcp` }).end();
  });
  try {
    const url = mcpUrl(`${target.origin}/mcp`);
    const signal = new AbortController().signal;
    const network = new McpNetwork(url, new Set([target.origin, other.origin]));
    await expect(network.request(url, { method: "POST", signal, secure: true, headers: new Headers({ Authorization: "Bearer test-key" }),
      body: Buffer.from(MCP_INITIALIZE) })).rejects.toThrow("redirects");
    expect(received).toEqual(["Bearer test-key"]);
  } finally { await target.stop(); await other.stop(); }
});

it("runs only host-configured stdio through an authorized MCP initialize", async () => {
  const root = await mkdtemp(join(tmpdir(), "dov-mcp-"));
  const store = new McpStore(root);
  const local = new Set<string>();
  const oauth = new McpOAuth(store, local, () => {});
  const script = `require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
    const m=JSON.parse(line);
    if(m.id===undefined)return;
    const result=m.method==="initialize"?{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"host-stdio",version:"1"}}:
      {tools:[{name:"host_weather",inputSchema:{type:"object"}}]};
    process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:m.id,result})+"\\n");
  })`;
  const commands = mcpOperatorCommands(JSON.stringify({ weather: { command: process.execPath, args: ["-e", script] } }));
  const proxy = new McpProxy({ store, oauth, local, commands, botAllowed: async () => true });
  const entry: McpEntry = { name: "Host command", id: randomUUID(), revision: randomUUID(), bots: ["bot"],
    transport: { type: "stdio", operatorId: "weather" } };
  const client = new Client({ name: "stdio test client", version: "1" });
  try {
    await store.update(entry.id, () => entry);
    const signal = new AbortController().signal;
    await expect(probeMcpConnection(entry, oauth, local, new Map(), signal)).rejects.toThrow("not enabled");
    const mount = await proxy.mount(entry, "bot", "agent", async () => true);
    const unauthenticated = await fetch(mount.url.replace(/\/mcp\/.+/, `/mcp/${"a".repeat(43)}`), {
      method: "POST", headers: { "Content-Type": "application/json" }, body: MCP_INITIALIZE,
    });
    expect(unauthenticated.status).toBe(403);
    await client.connect(new StreamableHTTPClientTransport(new URL(mount.url)), { timeout: 1400 });
    const result = await client.listTools(undefined, { timeout: 1400 });
    expect(result.tools.map(({ name }) => name)).toEqual(["host_weather"]);
  } finally { await client.close(); await proxy.stop(); await rm(root, { force: true, recursive: true }); }
});
