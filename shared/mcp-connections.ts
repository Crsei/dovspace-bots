import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { BOT_ID } from "./bot";

const Id = z.string().uuid();
const BotId = z.string().max(160).regex(BOT_ID);
const Endpoint = z.string().trim().min(1).max(2048);
const OperatorId = z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/);
export const McpConnectionDraftSchema = z.object({
  name: z.string().trim().min(1).max(80),
  transport: z.discriminatedUnion("type", [
    z.object({ type: z.enum(["http", "sse"]), url: Endpoint, auth: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("none") }),
      z.object({ kind: z.literal("headers") }),
      z.object({ kind: z.literal("oauth"), issuer: Endpoint }),
    ]) }),
    z.object({ type: z.literal("stdio"), operatorId: OperatorId }),
  ]),
});
export type McpConnectionDraft = z.infer<typeof McpConnectionDraftSchema>;
export type McpRemote = Exclude<McpConnectionDraft["transport"], { type: "stdio" }>;
export const McpHeadersSchema = z.record(z.string().regex(/^(?:authorization|api-key|x-[a-z0-9-]{1,60})$/),
  z.string().min(1).max(4096).regex(/^[\x20-\x7e]+$/)).superRefine((headers, ctx) => {
  const names = Object.keys(headers);
  if (names.length < 1 || names.length > 8 || names.some((name) => /^x-(?:forwarded|http-method|original|rewrite|real-ip)/.test(name))) {
    ctx.addIssue({ code: "custom", message: "Use 1–8 authorization or API-key headers." });
  }
});

const Connection = McpConnectionDraftSchema.extend({
  id: Id,
  status: z.enum(["ready", "credentials-needed", "operator-disabled"]),
  assigned: z.boolean(),
});
export type McpConnectionView = z.infer<typeof Connection>;

export const mcpConnectionsListRpc = defineRpc({ name: "mcp-connections.list", input: z.object({ botId: BotId.optional() }), output: z.object({
  items: z.array(Connection), stdio: z.array(OperatorId),
}) });
export const mcpConnectionsSaveRpc = defineRpc({ name: "mcp-connections.save", input: z.object({
  id: Id.optional(), draft: McpConnectionDraftSchema, headers: McpHeadersSchema.optional(),
}), output: Connection });
export const mcpConnectionsRemoveRpc = defineRpc({ name: "mcp-connections.remove", input: z.object({ id: Id }), output: z.object({}) });
export const mcpConnectionsAssignRpc = defineRpc({ name: "mcp-connections.assign", input: z.object({
  id: Id, botId: BotId, assigned: z.boolean(),
}), output: Connection });
export const mcpConnectionsTestRpc = defineRpc({ name: "mcp-connections.test", input: z.object({ id: Id }), output: z.object({
  tools: z.array(z.string().max(200)).max(200), more: z.boolean(),
}) });
export const mcpConnectionsOAuthRpc = defineRpc({ name: "mcp-connections.oauth", input: z.discriminatedUnion("action", [
  z.object({ action: z.enum(["status", "disconnect", "cancel"]), id: Id }),
  z.object({ action: z.literal("begin"), id: Id, clientId: z.string().trim().min(1).max(512).optional(),
    clientSecret: z.string().min(1).max(2048).optional() }),
  z.object({ action: z.literal("finish"), id: Id, callbackUrl: z.string().trim().min(1).max(8192) }),
]), output: z.object({ redirectUrl: z.string(), authorizationUrl: z.string().nullable(), connected: z.boolean() }) });
