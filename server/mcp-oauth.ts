import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { buildDiscoveryUrls, discoverOAuthProtectedResourceMetadata, extractWWWAuthenticateParams } from "@modelcontextprotocol/sdk/client/auth.js";
import { z } from "zod";
import type { McpRemote } from "../shared/mcp-connections";
import { McpNetwork, McpNotice, mcpDeadline, mcpUrl } from "./mcp-network";
import { OAuthGrantSchema, type McpEntry, type McpStore, type OAuthGrant } from "./mcp-store";

const LOGIN_AGE = 8 * 60_000;
const TIMEOUT = 15_000;
const MAX_OAUTH_RESPONSE = 256 * 1024;
const Metadata = z.object({
  issuer: z.string(), authorization_endpoint: z.string(), token_endpoint: z.string(), registration_endpoint: z.string().optional(),
  code_challenge_methods_supported: z.array(z.string()).max(32), token_endpoint_auth_methods_supported: z.array(z.string()).max(32).optional(),
  authorization_response_iss_parameter_supported: z.boolean().optional(), scopes_supported: z.array(z.string()).max(128).optional(),
});
const Registration = z.object({ client_id: z.string().min(1).max(512), client_secret: z.string().min(1).max(2048).optional(),
  token_endpoint_auth_method: z.enum(["none", "client_secret_basic", "client_secret_post"]).optional(),
  redirect_uris: z.array(z.string()).optional(),
});
const TokenResponse = z.object({ access_token: OAuthGrantSchema.shape.accessToken, token_type: z.string(),
  refresh_token: OAuthGrantSchema.shape.refreshToken, expires_in: z.number().int().min(0).max(315360000).optional(), scope: z.string().max(4096).optional(),
});
type Client = Omit<OAuthGrant, "accessToken" | "refreshToken" | "expiresAt" | "scope">;
export interface McpLogin {
  state: string; verifier: string; redirectUrl: string; revision: string; expiresAt: number;
  issuer: string; requireIssuer: boolean; authorizationUrl: string; client: Client;
}
export const MCP_INITIALIZE = JSON.stringify({ jsonrpc: "2.0", method: "initialize", id: 1, params: {
  protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "dovspace-bots", version: "1" },
} });

export function oauthMcpTransport(entry: McpEntry): McpRemote & { auth: { kind: "oauth"; issuer: string } } {
  const { transport } = entry;
  if (transport.type === "stdio" || transport.auth.kind !== "oauth") throw new McpNotice("This MCP connection does not use OAuth.");
  return { ...transport, auth: transport.auth };
}

/** Reject malformed or cross-flow callback URLs before any code reaches a token endpoint. */
export function parseMcpCallback(callbackUrl: string, login: Pick<McpLogin, "state" | "redirectUrl" | "issuer" | "requireIssuer" | "expiresAt">, now = Date.now()): { code: string } | { denied: true } {
  if (now >= login.expiresAt || callbackUrl.length > 8192 || !callbackUrl.startsWith(`${login.redirectUrl}?`) || /%(?![a-f\d]{2})/i.test(callbackUrl)) {
    throw new McpNotice("Paste the complete callback URL for this sign-in before it expires.");
  }
  const parsed = mcpUrl(callbackUrl, true);
  const query = parsed.searchParams;
  const unique = new Set<string>();
  for (const [key] of query) {
    if (unique.has(key) || unique.size >= 16) throw new McpNotice("The OAuth callback query is invalid.");
    unique.add(key);
  }
  const state = query.get("state");
  if (!state || !/^[A-Za-z0-9_-]{43}$/.test(state) || state.length !== login.state.length || !timingSafeEqual(Buffer.from(state), Buffer.from(login.state))) {
    throw new McpNotice("The OAuth callback does not match this sign-in.");
  }
  const issuer = query.get("iss");
  if ((login.requireIssuer && issuer === null) || (issuer !== null && issuer !== login.issuer)) throw new McpNotice("The OAuth callback issuer does not match this sign-in.");
  const error = query.get("error");
  const code = query.get("code");
  if (error && code === null) return { denied: true };
  if (error !== null || !code || code.length > 4096 || /[^\x21-\x7e]/.test(code)) throw new McpNotice("The OAuth callback has no valid authorization code.");
  return { code };
}

/** In-memory, bounded, single-use login state; OAuth secrets are daemon-only. */
export class McpLoginBook {
  private readonly entries = new Map<string, McpLogin>();
  set(id: string, login: McpLogin) { this.entries.set(id, login); }
  delete(id: string) { this.entries.delete(id); }
  clear() { this.entries.clear(); }
  get(id: string) {
    const login = this.entries.get(id);
    if (login && login.expiresAt <= Date.now()) { this.entries.delete(id); return undefined; }
    return login;
  }
  idForCallback(url: URL) {
    const state = url.searchParams.get("state");
    if (state) for (const [id, login] of this.entries) if (login.state === state) return id;
    return undefined;
  }
  consume(id: string, revision: string, callbackUrl: string) {
    const login = this.get(id);
    if (!login || login.revision !== revision) throw new McpNotice("This OAuth sign-in expired or was already used.");
    const result = parseMcpCallback(callbackUrl, login);
    this.entries.delete(id);
    return { login, result };
  }
}

export class McpOAuth {
  private readonly logins = new McpLoginBook();
  private readonly interactive = new Map<string, AbortController>();
  private readonly refreshes = new Map<string, { controller: AbortController; grant: Promise<OAuthGrant> }>();
  private stopped = false;
  constructor(private readonly store: McpStore, private readonly local: ReadonlySet<string>, private readonly onDisconnect: (id: string) => void) {}

  cancel(id: string) { this.logins.delete(id); this.interactive.get(id)?.abort(); }
  invalidate(id: string) { this.cancel(id); this.refreshes.get(id)?.controller.abort(); this.onDisconnect(id); }
  stop() {
    this.stopped = true; this.logins.clear();
    for (const controller of this.interactive.values()) controller.abort();
    for (const { controller } of this.refreshes.values()) controller.abort();
  }

  async status(entry: McpEntry, redirectUrl: string) {
    const login = this.logins.get(entry.id);
    const grant = entry.grant;
    return { redirectUrl, authorizationUrl: login?.revision === entry.revision ? login.authorizationUrl : null,
      connected: !!grant && (grant.expiresAt === null || grant.expiresAt > Date.now() || !!grant.refreshToken) };
  }

  async begin(entry: McpEntry, redirectUrl: string, supplied: { clientId?: string; clientSecret?: string }) {
    this.cancel(entry.id);
    const controller = new AbortController();
    this.interactive.set(entry.id, controller);
    const deadline = mcpDeadline(TIMEOUT, controller.signal);
    try {
      const config = oauthMcpTransport(entry);
      const resource = mcpUrl(config.url);
      const issuer = mcpUrl(config.auth.issuer);
      const resourceNetwork = new McpNetwork(resource, this.local);
      const issuerNetwork = new McpNetwork(issuer, this.local);
      const challenge = await resourceNetwork.request(resource, {
        method: config.type === "sse" ? "GET" : "POST", signal: deadline.signal, secure: true,
        headers: new Headers({ Accept: config.type === "sse" ? "text/event-stream" : "application/json, text/event-stream", "Content-Type": "application/json" }),
        body: config.type === "http" ? Buffer.from(MCP_INITIALIZE) : undefined,
      });
      const challengeHeader = challenge.headers["www-authenticate"];
      challenge.destroy();
      const hints = extractWWWAuthenticateParams(new Response(null, { headers: challengeHeader ? { "WWW-Authenticate": challengeHeader } : {} }));
      const resourceMetadata = await discoverOAuthProtectedResourceMetadata(resource, { resourceMetadataUrl: hints.resourceMetadataUrl },
        resourceNetwork.fetch(deadline.signal, { secure: true, limit: MAX_OAUTH_RESPONSE }));
      if (mcpUrl(resourceMetadata.resource).href !== resource.href || !resourceMetadata.authorization_servers?.includes(config.auth.issuer)) {
        throw new McpNotice("Protected-resource metadata does not match the configured MCP endpoint and issuer.");
      }
      const fetch = issuerNetwork.fetch(deadline.signal, { secure: true, limit: MAX_OAUTH_RESPONSE });
      let metadata: z.infer<typeof Metadata> | undefined;
      for (const { url } of buildDiscoveryUrls(config.auth.issuer)) {
        const response = await fetch(url, { headers: { Accept: "application/json" } });
        if (response.status === 404) { await response.body?.cancel(); continue; }
        if (!response.ok) { await response.body?.cancel(); break; }
        const parsed = Metadata.safeParse(await response.json());
        if (parsed.success) metadata = parsed.data;
        break;
      }
      if (!metadata || metadata.issuer !== config.auth.issuer || !metadata.code_challenge_methods_supported.includes("S256")) {
        throw new McpNotice("OAuth requires matching issuer metadata and PKCE S256 support.");
      }
      const authorization = mcpUrl(metadata.authorization_endpoint);
      const tokenEndpoint = mcpUrl(metadata.token_endpoint);
      for (const url of [authorization, tokenEndpoint]) await issuerNetwork.target(url, deadline.signal, true);
      const scope = hints.scope ?? (resourceMetadata.scopes_supported ?? metadata.scopes_supported)?.slice(0, 40).join(" ");
      if (scope && (scope.length > 4096 || /[^\x21\x23-\x5b\x5d-\x7e ]/.test(scope))) throw new McpNotice("The OAuth server returned an invalid scope.");
      let clientId = supplied.clientId;
      let clientSecret = supplied.clientSecret;
      const methods = metadata.token_endpoint_auth_methods_supported ?? (clientSecret ? ["client_secret_basic"] : ["none"]);
      let clientAuth: Client["clientAuth"] = clientSecret ? methods.includes("client_secret_basic") ? "client_secret_basic" : "client_secret_post" : "none";
      if (clientSecret && !clientId) throw new McpNotice("Enter the client ID that owns this secret.");
      if (!clientId) {
        if (!metadata.registration_endpoint) throw new McpNotice("This OAuth issuer requires a registered client ID.");
        const registered = await fetch(mcpUrl(metadata.registration_endpoint), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
          client_name: "Dovspace Bots", redirect_uris: [redirectUrl], grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"], token_endpoint_auth_method: "none", application_type: "native", ...(scope ? { scope } : {}),
        }) });
        if (!registered.ok) { await registered.body?.cancel(); throw new McpNotice("OAuth registration failed. Register a client and enter its ID."); }
        const result = Registration.parse(await registered.json());
        if (result.redirect_uris && !result.redirect_uris.includes(redirectUrl)) throw new McpNotice("The OAuth client did not register the requested redirect URL.");
        clientId = result.client_id;
        clientSecret = result.client_secret;
        clientAuth = result.token_endpoint_auth_method ?? "none";
        if (!clientSecret && clientAuth !== "none") throw new McpNotice("The registered OAuth client is missing its client secret.");
      }
      if (!methods.includes(clientAuth)) throw new McpNotice("This OAuth issuer does not accept the supplied client authentication method.");
      const state = randomBytes(32).toString("base64url");
      const verifier = randomBytes(48).toString("base64url");
      authorization.search = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: redirectUrl,
        code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url"), state,
        resource: resourceMetadata.resource, ...(scope ? { scope } : {}),
      }).toString();
      const live = await this.store.get(entry.id);
      if (deadline.signal.aborted || this.stopped || live?.revision !== entry.revision) throw new McpNotice("This OAuth sign-in was canceled.");
      this.logins.set(entry.id, { state, verifier, redirectUrl, revision: entry.revision, expiresAt: Date.now() + LOGIN_AGE,
        issuer: config.auth.issuer, requireIssuer: metadata.authorization_response_iss_parameter_supported === true,
        authorizationUrl: authorization.href, client: { issuer: config.auth.issuer, resource: resourceMetadata.resource, tokenEndpoint: tokenEndpoint.href,
          clientId, clientAuth, ...(clientSecret && clientAuth !== "none" ? { clientSecret } : {}) },
      });
    } finally {
      deadline.close();
      if (this.interactive.get(entry.id) === controller) this.interactive.delete(entry.id);
    }
  }

  async callback(callbackUrl: string) {
    const id = this.logins.idForCallback(mcpUrl(callbackUrl, true));
    const entry = id ? await this.store.get(id) : undefined;
    if (!entry) throw new McpNotice("This OAuth sign-in expired or was already used.");
    await this.finish(entry, callbackUrl);
  }

  async finish(entry: McpEntry, callbackUrl: string) {
    const { login, result } = this.logins.consume(entry.id, entry.revision, callbackUrl);
    if ("denied" in result) throw new McpNotice("OAuth authorization was canceled or denied. Connect again.");
    const controller = new AbortController();
    this.interactive.set(entry.id, controller);
    try {
      const grant = await this.exchange(entry, login.client, { grant_type: "authorization_code", code: result.code,
        redirect_uri: login.redirectUrl, code_verifier: login.verifier }, controller.signal);
      await this.store.update(entry.id, (current) => {
        if (this.stopped || controller.signal.aborted || current?.revision !== entry.revision) throw new McpNotice("This OAuth sign-in was canceled.");
        return { ...current, revision: randomUUID(), grant };
      });
      this.refreshes.get(entry.id)?.controller.abort();
      this.onDisconnect(entry.id);
    } finally { if (this.interactive.get(entry.id) === controller) this.interactive.delete(entry.id); }
  }

  private async exchange(entry: McpEntry, client: Client, params: Record<string, string>, signal: AbortSignal): Promise<OAuthGrant> {
    const config = oauthMcpTransport(entry);
    if (config.auth.issuer !== client.issuer || mcpUrl(config.url).href !== mcpUrl(client.resource).href) throw new McpNotice("This OAuth grant no longer matches the connection.");
    const network = new McpNetwork(mcpUrl(client.issuer), this.local);
    const deadline = mcpDeadline(TIMEOUT, signal);
    try {
      const body = new URLSearchParams({ ...params, resource: client.resource });
      const headers = new Headers({ "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" });
      if (client.clientAuth === "client_secret_basic" && client.clientSecret) {
        const escape = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);
        headers.set("Authorization", `Basic ${Buffer.from(`${escape(client.clientId)}:${escape(client.clientSecret)}`).toString("base64")}`);
      } else {
        body.set("client_id", client.clientId);
        if (client.clientAuth === "client_secret_post" && client.clientSecret) body.set("client_secret", client.clientSecret);
      }
      const response = await network.fetch(deadline.signal, { secure: true, limit: MAX_OAUTH_RESPONSE })(
        mcpUrl(client.tokenEndpoint), { method: "POST", headers, body: body.toString() });
      if (!response.ok) { await response.body?.cancel(); throw new McpNotice("The OAuth issuer rejected the grant. Reconnect this MCP server."); }
      const result = TokenResponse.parse(await response.json());
      if (result.token_type.toLowerCase() !== "bearer") throw new McpNotice("This MCP connection requires a bearer access token.");
      return { ...client, accessToken: result.access_token, refreshToken: result.refresh_token ?? params.refresh_token, scope: result.scope,
        expiresAt: result.expires_in === undefined ? null : Date.now() + result.expires_in * 1000 };
    } finally { deadline.close(); }
  }

  /** A 401 invalidates only the rejected token. Never replay the provider's request. */
  async rejectAccess(entry: McpEntry, authorization: string | null) {
    if (!authorization) return;
    await this.store.update(entry.id, (fresh) => {
      if (!fresh?.grant || fresh.revision !== entry.revision || authorization !== `Bearer ${fresh.grant.accessToken}`) return fresh;
      return { ...fresh, grant: { ...fresh.grant, expiresAt: 0 } };
    });
  }

  async headers(entry: McpEntry): Promise<Headers> {
    if (entry.transport.type === "stdio") return new Headers();
    if (entry.transport.auth.kind === "none") return new Headers();
    if (entry.transport.auth.kind === "headers") {
      if (!entry.headers) throw new McpNotice("Set credentials before using this MCP connection.");
      return new Headers(entry.headers);
    }
    let grant = entry.grant;
    if (!grant) throw new McpNotice("Connect this MCP server with OAuth first.");
    if (grant.expiresAt !== null && grant.expiresAt <= Date.now() + 1000) {
      const latest = await this.store.get(entry.id);
      if (latest?.revision !== entry.revision || !latest.grant || this.stopped) throw new McpNotice("The MCP authorization changed.");
      grant = latest.grant;
      if (grant.expiresAt === null || grant.expiresAt > Date.now() + 1000) return new Headers({ Authorization: `Bearer ${grant.accessToken}` });
      if (!grant.refreshToken) throw new McpNotice("The MCP authorization expired. Connect again.");
      let current = this.refreshes.get(entry.id);
      if (!current) {
        const controller = new AbortController();
        const previousGrant = grant;
        const work = this.exchange(entry, previousGrant, { grant_type: "refresh_token", refresh_token: grant.refreshToken }, controller.signal).then(async (renewed) => {
          const updated = await this.store.update(entry.id, (fresh) => {
            if (this.stopped || controller.signal.aborted || fresh?.revision !== entry.revision || fresh.grant !== previousGrant) throw new McpNotice("The MCP authorization changed.");
            return { ...fresh, grant: renewed };
          });
          return updated!.grant!;
        }).finally(() => { if (this.refreshes.get(entry.id)?.controller === controller) this.refreshes.delete(entry.id); });
        current = { controller, grant: work };
        this.refreshes.set(entry.id, current);
      }
      grant = await current.grant;
    }
    return new Headers({ Authorization: `Bearer ${grant.accessToken}` });
  }
}
