import type { McpTool, ToolCaller } from "./types";

const PROTOCOL_VERSION = "2025-06-18";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: { name?: unknown; arguments?: unknown; protocolVersion?: unknown };
}

export type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
};

function problem(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Answers one MCP JSON-RPC message; null for notifications. */
export async function answerMcp(
  message: JsonRpcRequest,
  tools: readonly McpTool[],
  caller: ToolCaller,
  checkAccess?: (tool: string, args: unknown) => Promise<void>,
): Promise<JsonRpcResponse | null> {
  const id = message.id ?? null;
  if (message.id === undefined || message.id === null) {
    if (message.method?.startsWith("notifications/")) return null;
  }
  const ok = (result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, text: string): JsonRpcResponse => ({
    jsonrpc: "2.0",
    id,
    error: { code, message: text },
  });

  switch (message.method) {
    case "initialize": {
      const requested =
        typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : PROTOCOL_VERSION;
      return ok({
        protocolVersion: requested,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "dovspace-bots", version: "0.1.0" },
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({
        tools: tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
      });
    case "tools/call": {
      const tool = tools.find((entry) => entry.name === message.params?.name);
      if (!tool) return fail(-32602, `Unknown tool ${String(message.params?.name)}`);
      let args: unknown = message.params?.arguments ?? {};
      if (tool.validate) {
        try {
          args = tool.validate(args);
        } catch (error) {
          return ok({ content: [{ type: "text", text: problem(error) }], isError: true });
        }
      }
      try {
        await checkAccess?.(tool.name, args);
        return ok({ content: [{ type: "text", text: await tool.run(args, caller) }] });
      } catch (error) {
        return ok({ content: [{ type: "text", text: problem(error) }], isError: true });
      }
    }
    default:
      return fail(-32601, `Method not found: ${String(message.method)}`);
  }
}
