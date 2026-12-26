import { CODE_CHAT_LABEL } from "../shared/code-profile";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { defineAgentTool, type AgentToolContext, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { BOT_LABEL, TEXT_CHAT_LABEL } from "../shared/bot";
import { TEAM_ROOM_LABEL } from "../shared/team-chat";
import { ComposioGrant, composioAccountsRpc, composioConnectRpc, composioDisconnectRpc, composioGrantsRpc, composioSetGrantRpc, composioToolsRpc } from "../shared/composio";
import { pluginDataPath } from "./bot-home";
import { ensureRealDirectory, readJsonFile, writeJsonFile } from "./files";
import { ComposioApi, readComposioKey } from "./composio-api";
import { composioUserId, verifyBotAgent } from "./composio-identity";
import type { BotsHost } from "./host";

export { composioAgentMetadata } from "./composio-identity";

const MAX_GRANTS_PER_BOT = 32;
const denied = "This bot does not have access to this Composio account and tool.";
const noKey = "Composio is not configured on this host.";
const SavedGrants = z.array(ComposioGrant.extend({ botId: z.string().min(1).max(128) }));
type SavedGrants = z.infer<typeof SavedGrants>;
const Args = z.strictObject({ arguments: z.record(z.string(), z.json()).describe("Arguments of this specific Composio tool") });
const overrides = { account: true, accountid: true, connectedaccountid: true, userid: true, entityid: true, toolslug: true, customauthparams: true, customconnectiondata: true };

/** Daemon-local policy, never in a bot workspace, export, model argument or provider environment. */
export class ComposioPolicy {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(private readonly root = pluginDataPath()) {}

  async read(): Promise<SavedGrants> {
    const directory = join(this.root, "composio");
    await ensureRealDirectory(this.root, directory);
    try { return SavedGrants.parse(await readJsonFile(join(directory, "grants.json"), [])); }
    catch { throw new Error("Composio grants could not be read."); }
  }

  async write(grants: SavedGrants): Promise<void> {
    await writeJsonFile(join(this.root, "composio", "grants.json"), grants);
  }

  ordered<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation);
    this.tail = result.catch(() => {});
    return result;
  }
}

export function hasComposioGrant(grants: SavedGrants, botId: string, selected: ComposioGrant): boolean {
  return grants.some((grant) => grant.botId === botId && grant.accountId === selected.accountId && grant.toolkit === selected.toolkit && grant.tool === selected.tool);
}

interface Dependencies {
  key: () => Promise<string | null>;
  userId: () => Promise<string>;
  verify: typeof verifyBotAgent;
  send?: typeof fetch;
  policy: ComposioPolicy;
}

export function registerComposio(server: PluginServerContext, host: Pick<BotsHost, "bot">, deps: Dependencies = {
  key: readComposioKey, userId: composioUserId, verify: verifyBotAgent, policy: new ComposioPolicy(),
}): () => void {
  const { policy } = deps;
  let attached = true;
  async function openApi(key?: string | null) {
    const value = key === undefined ? await deps.key() : key;
    if (!value) throw new Error(noKey);
    return new ComposioApi(value, await deps.userId(), deps.send);
  }
  server.handle(composioAccountsRpc, async () => {
      const key = await deps.key();
      return { configured: !!key, accounts: key ? await (await openApi(key)).accounts() : [] };
  });
  server.handle(composioConnectRpc, async ({ toolkit }) => (await openApi()).connect(toolkit));
  server.handle(composioDisconnectRpc, ({ accountId }) => policy.ordered(async () => {
      const api = await openApi();
      if (!(await api.accounts(accountId)).length) throw new Error("That Composio account is not available on this host.");
      const grants = await policy.read();
      const next = grants.filter((grant) => grant.accountId !== accountId);
      if (next.length !== grants.length) await policy.write(next);
      await api.disconnect(accountId);
      return { ok: true as const };
  }));
  server.handle(composioToolsRpc, async ({ accountId }) => {
      const api = await openApi();
      const account = (await api.accounts(accountId))[0];
      if (account?.status !== "active") return { tools: [] };
      return { tools: (await api.tools(account.toolkit)).map(({ slug }) => ({ slug, label: slug })) };
  });
  server.handle(composioGrantsRpc, async ({ botId }) => ({ grants: (await policy.read()).filter((grant) => grant.botId === botId) }));
  server.handle(composioSetGrantRpc, ({ botId, accountId, tool, enabled }) => policy.ordered(async () => {
      const grants = await policy.read();
      const next = grants.filter((grant) => !(grant.botId === botId && grant.accountId === accountId && grant.tool === tool));
      if (enabled) {
        const bot = await host.bot(botId);
        if (!bot || bot.archived) throw new Error("This bot is no longer available.");
        const api = await openApi();
        const account = (await api.accounts(accountId))[0];
        if (account?.status !== "active" || !(await api.tools(account.toolkit)).some((item) => item.slug === tool)) throw new Error(denied);
        if (next.filter((grant) => grant.botId === botId).length >= MAX_GRANTS_PER_BOT) throw new Error("This bot has reached its Composio tool limit.");
        next.push({ botId, accountId, toolkit: account.toolkit, tool });
      }
      await policy.write(next);
      return { grants: next.filter((grant) => grant.botId === botId) };
  }));
  const removeHook = server.addHook("agent.open.before", async ({ request }) => {
      const botId = request.labels[BOT_LABEL];
      if (!botId || request.purpose === "history" || request.reason === "import" || TEAM_ROOM_LABEL in request.labels || request.labels[TEXT_CHAT_LABEL] || request.labels[CODE_CHAT_LABEL]) return;
      const budget = new AbortController();
      const timeout = setTimeout(() => budget.abort(), 10_000);
      try {
        if (!(await deps.verify(request.agentId, request.workspaceId, botId, request.metadata))) return;
        const bot = await host.bot(botId);
        const grants = (await policy.read()).filter((grant) => grant.botId === botId);
        if (!bot || bot.archived || !grants.length) return;
        const key = await deps.key();
        if (!key) return;
        const api = await openApi(key);
        const accounts = await api.accounts(undefined, budget.signal);
        const toolkits = [...new Set(grants.map((grant) => grant.toolkit))];
        const catalogs = new Map(await Promise.all(toolkits.map(async (toolkit) => [toolkit,
          await api.tools(toolkit, budget.signal).catch(() => []),
        ] as const)));
        const tools = [];
        const seen = new Set<string>();
        for (const grant of grants) {
          if (!accounts.some((account) => account.id === grant.accountId && account.toolkit === grant.toolkit && account.status === "active")) continue;
          const tool = catalogs.get(grant.toolkit)?.find((candidate) => candidate.slug === grant.tool);
          if (!tool) continue;
          const digest = createHash("sha256").update(JSON.stringify([grant.accountId, grant.toolkit, grant.tool])).digest("hex").slice(0, 16);
          const name = `composio_${grant.tool.toLowerCase().slice(0, 38)}_${digest}`;
          if (seen.has(name)) continue;
          seen.add(name);
          const fields = JSON.stringify(tool.parameters).split(key).join("[redacted]").slice(0, 4000);
          const title = `${grant.tool} (${grant.accountId})`;
          tools.push(defineAgentTool({ name, title, description: `${title}. ${tool.description}\nArguments schema: ${fields}`,
            input: Args,
            async execute({ arguments: args }, context) {
              try {
                if (context.agent.id !== request.agentId || context.agent.workspaceId !== request.workspaceId ||
                    Object.keys(args).some((field) => Object.hasOwn(overrides, field.toLowerCase().replace(/[^a-z]/g, "")))) throw new Error(denied);
                return { text: await run(botId, grant, args, context) };
              } catch { return { isError: true, text: "Composio did not run the tool or return a successful result. Check this bot's grant and connected account." }; }
            },
          }));
        }
        if (tools.length) return { ...request, tools: [...request.tools, ...tools] };
      } catch { /* A misconfigured or unavailable Composio account does not prevent a bot opening. */ }
      finally { clearTimeout(timeout); }
  });

  async function run(botId: string, grant: ComposioGrant, args: Record<string, unknown>, { agent, paseo, signal }: AgentToolContext): Promise<string> {
    const key = await deps.key();
    if (!attached || !key || !hasComposioGrant(await policy.read(), botId, grant)) throw new Error(denied);
    const api = await openApi(key);
    const [accounts, catalog, snapshot] = await Promise.all([
      api.accounts(grant.accountId, signal), api.tools(grant.toolkit, signal), paseo.agents.ref(agent.id).refresh(),
    ]);
    if (!accounts.some((account) => account.id === grant.accountId && account.toolkit === grant.toolkit && account.status === "active") ||
        !catalog.some((tool) => tool.slug === grant.tool) || !snapshot || snapshot.agent.archivedAt || snapshot.agent.labels[BOT_LABEL] !== botId ||
        !(await deps.verify(agent.id, agent.workspaceId, botId, snapshot.agent.metadata ?? {}))) throw new Error(denied);
    const session = await api.scopedSession(grant, signal);
    // Serialize authorization and dispatch with grant updates, without waiting for the remote action under the lock.
    const execution = await policy.ordered(async () => {
      const bot = await host.bot(botId);
      if (!attached || !bot || bot.archived || signal.aborted || await deps.key() !== key ||
          !hasComposioGrant(await policy.read(), botId, grant)) throw new Error(denied);
      return { result: api.run(session, grant, args, signal) };
    });
    return execution.result;
  }

  return () => {
    attached = false;
    removeHook();
  };
}
