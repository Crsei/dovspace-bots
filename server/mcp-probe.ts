import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { mcpDeadline, McpNetwork, McpNotice, mcpUntilAborted, mcpUrl } from "./mcp-network";
import type { McpOAuth } from "./mcp-oauth";
import { mcpStdioClient } from "./mcp-proxy";
import type { McpEntry, McpOperatorCommand } from "./mcp-store";

export async function probeMcpConnection(entry: McpEntry, oauth: McpOAuth, local: ReadonlySet<string>,
  commands: ReadonlyMap<string, McpOperatorCommand>, signal: AbortSignal): Promise<{ tools: string[]; more: boolean }> {
  const deadline = mcpDeadline(8000, signal);
  const client = new Client({ name: "dovspace-bots-probe", version: "1" });
  try {
    const config = entry.transport;
    const transport = await (async () => {
      if (config.type === "stdio") {
        const command = commands.get(config.operatorId);
        if (!command) throw new McpNotice("This MCP command is not enabled on the daemon.");
        return mcpStdioClient(command);
      }
      const root = mcpUrl(config.url);
      const headers = await mcpUntilAborted(oauth.headers(entry), deadline.signal);
      const fetchMcp = new McpNetwork(root, local).fetch(deadline.signal, { headers, secure: config.auth.kind !== "none" });
      return config.type === "sse" ? new SSEClientTransport(root, { fetch: fetchMcp }) : new StreamableHTTPClientTransport(root, { fetch: fetchMcp });
    })();
    if (deadline.signal.aborted) throw new McpNotice("The MCP connection test was canceled.");
    // Legacy SSE waits for an endpoint frame before initialize and may otherwise wait for the whole stream.
    const stop = () => { void transport.close().catch(() => {}); };
    deadline.signal.addEventListener("abort", stop, { once: true });
    try {
      await mcpUntilAborted(client.connect(transport, { timeout: 6500, signal: deadline.signal }), deadline.signal);
      const tools: string[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;
      for (let page = 0; page < 4; page++) {
        const result = await client.listTools(cursor ? { cursor } : undefined, { timeout: 6500, signal: deadline.signal });
        for (const tool of result.tools) {
          const name = tool.name.slice(0, 200).replace(/[\u0000-\u001f\u007f]/g, "");
          if (!name || seen.has(name)) continue;
          if (tools.length === 200) return { tools, more: true };
          tools.push(name); seen.add(name);
        }
        cursor = result.nextCursor;
        if (!cursor) return { tools, more: false };
      }
      return { tools, more: true };
    } finally {
      deadline.signal.removeEventListener("abort", stop);
      await client.close();
    }
  } catch (error) {
    if (error instanceof McpNotice) throw error;
    throw new McpNotice("MCP initialize or tools/list failed. Check the URL, transport, and credentials.");
  } finally { deadline.close(); }
}
