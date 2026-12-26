import { lookup } from "node:dns/promises";
import { request as http, type IncomingMessage, type RequestOptions } from "node:http";
import { request as https } from "node:https";
import { BlockList, isIP } from "node:net";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";

// React Native's ambient Response constructor omits the stream bodies Node accepts.
const NodeResponse = Response as unknown as new (body: ReadableStream<Uint8Array> | null, init: { status: number; headers: Headers }) => Response;

export const MAX_MCP_REQUEST = 2 * 1024 * 1024;
const MAX_MCP_RESPONSE = 8 * 1024 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "::1"]);
const private4 = new BlockList();
for (const [base, bits] of [["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],["169.254.0.0",16],
  ["172.16.0.0",12],["192.0.0.0",24],["192.0.2.0",24],["192.88.99.0",24],["192.168.0.0",16],
  ["198.18.0.0",15],["198.51.100.0",24],["203.0.113.0",24],["224.0.0.0",3]] as const) private4.addSubnet(base,bits,"ipv4");
const public6 = new BlockList(); public6.addSubnet("2000::",3,"ipv6");
const private6 = new BlockList();
for (const [base, bits] of [["2001::",23],["2001:db8::",32],["2002::",16],["3fff::",20]] as const) private6.addSubnet(base,bits,"ipv6");

export function publicMcpAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !private4.check(address,"ipv4");
  return family === 6 && public6.check(address,"ipv6") && !private6.check(address,"ipv6");
}

export class McpNotice extends Error {}
const hostName = (url: URL) => url.hostname.replace(/^\[|\]$/g, "");
export function mcpUrl(value: string | URL, query = false): URL {
  const text = String(value);
  if (/\s|[\\#]/.test(text) || (!query && text.includes("?"))) throw new McpNotice("MCP URLs cannot contain a query, fragment, or whitespace.");
  let url: URL;
  try { url = new URL(text); } catch { throw new McpNotice("Enter a valid HTTP or HTTPS URL."); }
  if (!/^https?:\/\//i.test(text) || url.username || url.password || !["http:","https:"].includes(url.protocol)) {
    throw new McpNotice("Enter a valid HTTP or HTTPS URL without credentials.");
  }
  return url;
}

export function localMcpOrigins(value: string | undefined): Set<string> {
  const entries = new Set<string>();
  for (const entry of (value ?? "").split(",").filter(Boolean)) {
    const url = mcpUrl(entry.trim());
    if (!LOOPBACK.has(hostName(url)) || url.pathname !== "/") throw new McpNotice("Local MCP origins must be numeric loopback origins.");
    entries.add(url.origin);
  }
  return entries;
}

type Address = { address: string; family: number };
type Resolve = (hostname: string) => Promise<Address[]>;
const resolve: Resolve = (hostname) => lookup(hostname, { all: true });
const aborted = () => new McpNotice("MCP request was canceled or timed out.");

export function mcpUntilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((accept, reject) => {
    const cancel = () => reject(aborted());
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    void work.then(accept, reject).finally(() => signal.removeEventListener("abort", cancel));
  });
}

export class McpNetwork {
  private readonly addresses = new Map<string, Promise<Address>>();
  constructor(readonly endpoint: URL, private readonly local: ReadonlySet<string>, private readonly dns: Resolve = resolve) {}

  async target(input: string | URL, signal: AbortSignal, secure = false): Promise<{ url: URL; address: Address }> {
    const url = mcpUrl(input, true);
    const name = hostName(url);
    const local = LOOPBACK.has(name) && this.local.has(url.origin);
    if (url.origin !== this.endpoint.origin || (!local && secure && url.protocol !== "https:")) {
      throw new McpNotice("MCP requests cannot leave the configured origin; credentials require HTTPS.");
    }
    let resolving = this.addresses.get(name);
    if (!resolving) {
      resolving = (async () => {
        const family = isIP(name);
        const addresses = family ? [{ address: name, family }] : await this.dns(name);
        if (!addresses.length || addresses.some((entry) => entry.family !== isIP(entry.address) || !(publicMcpAddress(entry.address) || (local && entry.address === name)))) {
          throw new McpNotice("MCP addresses must be public or explicitly configured numeric loopback origins.");
        }
        return addresses.find((entry) => entry.family === 4) ?? addresses[0]!;
      })();
      this.addresses.set(name, resolving);
    }
    return { url, address: await mcpUntilAborted(resolving, signal) };
  }

  async request(input: string | URL, options: {
    method: string; headers?: Headers; body?: Buffer; signal: AbortSignal; secure?: boolean;
  }): Promise<IncomingMessage> {
    const { url, address } = await this.target(input, options.signal, options.secure);
    if (options.signal.aborted) throw aborted();
    if (options.body && options.body.length > MAX_MCP_REQUEST) throw new McpNotice("MCP request is too large.");
    const headers: Record<string, string> = { "accept-encoding": "identity" };
    options.headers?.forEach((value, key) => {
      if (/^(?:host|connection|transfer-encoding|content-length|cookie|accept-encoding|proxy-.*)$/.test(key)) return;
      headers[key] = value;
    });
    if (options.body) headers["content-length"] = String(options.body.length);
    const pin: RequestOptions["lookup"] = (_name, opts, callback) => {
      if (opts.all) callback(null, [address]);
      else callback(null, address.address, address.family);
    };
    return new Promise((accept, reject) => {
      const outgoing = (url.protocol === "https:" ? https : http)(url, {
        method: options.method, headers, lookup: pin, agent: false, maxHeaderSize: 16 * 1024,
        signal: options.signal,
      }, (response) => {
        const status = response.statusCode ?? 502;
        const encoding = response.headers["content-encoding"];
        if ((status >= 300 && status < 400) || (encoding && encoding !== "identity")) {
          response.destroy(); reject(new McpNotice("MCP redirects and compressed responses are refused."));
        } else accept(response);
      });
      outgoing.on("error", reject);
      outgoing.end(options.body);
    });
  }

  /** SDK adapter. Fetch never follows redirects and all body reads remain bounded. */
  fetch(signal: AbortSignal, options: { secure?: boolean; headers?: Headers; limit?: number } = {}): FetchLike {
    return async (input, init) => {
      const headers = new Headers(init?.headers);
      options.headers?.forEach((value, name) => headers.set(name, value));
      const payload = init?.body;
      const bytes = payload == null ? undefined : typeof payload === "string" || payload instanceof URLSearchParams ? Buffer.from(String(payload)) : null;
      if (bytes === null) throw new McpNotice("Unsupported MCP request body.");
      const response = await this.request(input, { method: init?.method ?? "GET", headers, body: bytes, signal, secure: options.secure });
      const status = response.statusCode ?? 502;
      const responseHeaders = new Headers();
      for (let i = 0; i < response.rawHeaders.length; i += 2) responseHeaders.append(response.rawHeaders[i]!, response.rawHeaders[i + 1]!);
      const iterator = boundedMcpBody(response, options.limit)[Symbol.asyncIterator]();
      const stream = status === 204 || status === 205 || init?.method === "HEAD" ? null : new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await iterator.next();
            if (chunk.done) controller.close();
            else controller.enqueue(chunk.value);
          } catch (error) { controller.error(error); }
        },
        cancel() { response.destroy(); },
      });
      if (!stream) response.destroy();
      const result = new NodeResponse(stream, { status, headers: responseHeaders });
      Object.defineProperty(result, "url", { value: String(input) });
      return result;
    };
  }
}

export async function* boundedMcpBody(message: IncomingMessage, limit = MAX_MCP_RESPONSE): AsyncGenerator<Buffer> {
  try {
    if (Number(message.headers["content-length"]) > limit) throw new McpNotice("MCP response is too large.");
    let size = 0;
    for await (const chunk of message) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > limit) throw new McpNotice("MCP response is too large.");
      yield bytes;
    }
  } finally { message.destroy(); }
}

export function mcpDeadline(ms: number, signal?: AbortSignal) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, ms); timer.unref();
  return { signal: controller.signal, cancel, close: () => {
    clearTimeout(timer); signal?.removeEventListener("abort", cancel); cancel();
  } };
}
