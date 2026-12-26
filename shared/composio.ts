import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const ComposioAccountId = z.string().max(128).regex(/^(?:ca|coup)_[A-Za-z0-9_-]+$/);
export const ComposioToolkit = z.string().max(80).regex(/^[a-z][a-z0-9_-]*$/);
export const ComposioToolSlug = z.string().max(160).regex(/^[A-Z][A-Z0-9_]*$/);
const BotId = z.string().min(1).max(128);

const Account = z.object({
  id: ComposioAccountId,
  toolkit: ComposioToolkit,
  status: z.enum(["active", "pending", "unavailable"]),
});
const Tool = z.object({ slug: ComposioToolSlug, label: z.string().max(160) });
export const ComposioGrant = z.object({ accountId: ComposioAccountId, toolkit: ComposioToolkit, tool: ComposioToolSlug });
export type ComposioGrant = z.infer<typeof ComposioGrant>;
export type ComposioAccount = z.infer<typeof Account>;

export const composioAccountsRpc = defineRpc({
  name: "composio.accounts", input: z.object({}),
  output: z.object({ configured: z.boolean(), accounts: z.array(Account) }),
});
export const composioConnectRpc = defineRpc({
  name: "composio.connect", input: z.strictObject({ toolkit: ComposioToolkit }),
  output: z.object({ url: z.url(), accountId: ComposioAccountId }),
});
export const composioDisconnectRpc = defineRpc({
  name: "composio.disconnect", input: z.strictObject({ accountId: ComposioAccountId }),
  output: z.object({ ok: z.literal(true) }),
});
export const composioToolsRpc = defineRpc({
  name: "composio.tools", input: z.strictObject({ accountId: ComposioAccountId }),
  output: z.object({ tools: z.array(Tool) }),
});
export const composioGrantsRpc = defineRpc({
  name: "composio.grants", input: z.strictObject({ botId: BotId }),
  output: z.object({ grants: z.array(ComposioGrant) }),
});
export const composioSetGrantRpc = defineRpc({
  name: "composio.set-grant", input: z.strictObject({ botId: BotId, accountId: ComposioAccountId, tool: ComposioToolSlug, enabled: z.boolean() }),
  output: z.object({ grants: z.array(ComposioGrant) }),
});
