import { chmod, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginSessionOpenRequest, AgentToolContext, PluginServerContext } from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BOT_LABEL, BotSchema } from "../shared/bot";
import { TEAM_ROOM_LABEL } from "../shared/team-chat";
import { ComposioPolicy, registerComposio, composioAgentMetadata } from "../server/composio";
import { readComposioKey } from "../server/composio-api";
import { verifyBotAgent } from "../server/composio-identity";

const first = "ca_first";
const second = "coup_second";
const tool = "GMAIL_LIST_EMAILS";
const otherTool = "GMAIL_SEND_EMAIL";
const principal = "installation-test";
const fakeKey = "ak_fixture-project-secret";
const botId = "assistant";
const agentId = "agent-1";
const workspaceId = "workspace-1";

type Rpc = (input: Record<string, unknown>) => Promise<unknown>;
type OpenHook = (event: { request: PluginSessionOpenRequest }) => Promise<PluginSessionOpenRequest | undefined>;

async function fixture(root: string) {
  const metadata = await composioAgentMetadata(agentId, workspaceId, botId);
  const accounts = new Map([[first, "ACTIVE"], [second, "ACTIVE"]]);
  const deletes: string[] = [];
  const calls: unknown[] = [];
  const sessions: unknown[] = [];
  let key: string | null = fakeKey;
  let unavailable = false;
  let beforeSession: (() => Promise<void>) | undefined;
  const api = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://backend.composio.dev");
    expect(new Headers(init?.headers).get("x-api-key")).toBe(fakeKey);
    expect(init?.redirect).toBe("error");
    const path = url.pathname.slice("/api/v3.1".length);
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    if (path === "/connected_accounts") {
      expect(url.searchParams.get("user_ids")).toBe(principal);
      const target = url.searchParams.get("connected_account_ids");
      return Response.json({ items: [...accounts, ["ca_foreign", "ACTIVE"]].filter(([id]) => !target || id === target).map(([id, status]) => ({
        id, status, user_id: id === "ca_foreign" ? "another-installation" : principal, toolkit: { slug: "gmail" },
        is_disabled: false, auth_config: { auth_scheme: "OAUTH2", is_disabled: false }, state: { access_token: "fixture-linked-secret" },
      })) });
    }
    if (init?.method === "DELETE" && path.startsWith("/connected_accounts/")) {
      expect(url.searchParams.get("revoke_on_delete")).toBe("true");
      const id = path.split("/")[2]!;
      deletes.push(id);
      accounts.delete(id);
      return Response.json({ success: true });
    }
    if (path === "/tools") {
      expect(url.searchParams.get("toolkit_slug")).toBe("gmail");
      return Response.json({ items: [
        [tool, "gmail"], [otherTool, "gmail"], ["GMAIL_PROXY_REQUEST", "gmail"], ["GMAIL_FOREIGN_TOOL", "linear"],
      ].map(([slug, toolkit]) => ({ slug, toolkit: { slug: toolkit }, description: "Mail operation", no_auth: false,
        is_deprecated: false, tags: [], input_parameters: { type: "object", properties: { subject: { type: "string" } } } })) });
    }
    if (path === "/tool_router/session") {
      sessions.push(body);
      await beforeSession?.();
      return Response.json({ session_id: "sess_1", mcp: { headers: { "x-api-key": fakeKey } } });
    }
    if (path === "/tool_router/session/sess_1/link") return Response.json({ redirect_url: "https://connect.composio.dev/link/abc", connected_account_id: second, link_token: "fixture-link-token" });
    if (path === "/tool_router/session/sess_1/execute") {
      calls.push(body);
      if (unavailable) return Response.json({ error: { message: fakeKey } }, { status: 401 });
      return Response.json({ result_type: "completed", error: null, data: { emails: ["subject"], refresh_token: "fixture-linked-secret" } });
    }
    throw new Error(`Unexpected vendor request: ${path}`);
  });
  const handlers = new Map<string, Rpc>();
  let openHook!: OpenHook;
  const server = {
    handle: (contract: { name: string }, handler: Rpc) => { handlers.set(contract.name, handler); },
    addHook: (name: string, hook: OpenHook) => { if (name === "agent.open.before") openHook = hook; return () => {}; },
  } as unknown as PluginServerContext;
  const bot = BotSchema.parse({ id: botId, provider: "test", name: "Assistant", createdAt: "", updatedAt: "" });
  const dispose = registerComposio(server, { bot: async (id) => id === botId ? bot : null }, {
    key: async () => key, userId: async () => principal, policy: new ComposioPolicy(root), send: api, verify: verifyBotAgent,
  });
  const labels = { [BOT_LABEL]: botId };
  const request: PluginSessionOpenRequest = { agentId, workspaceId, purpose: "interactive", reason: "create", labels, metadata,
    provider: "test", cwd: root, title: null, background: false, tools: [], env: {}, mcpServers: {} };
  const context = { agent: { id: agentId, workspaceId, metadata }, signal: new AbortController().signal,
    paseo: { agents: { ref: () => ({ refresh: async () => ({ agent: { labels, metadata } }) }) } },
  } as unknown as AgentToolContext;
  return { connect: () => handlers.get("composio.connect")!({ toolkit: "gmail" }), list: () => handlers.get("composio.accounts")!({}),
    grant: (accountId: string, slug: string, enabled = true) => handlers.get("composio.set-grant")!({ botId, accountId, tool: slug, enabled }),
    disconnect: (accountId: string) => handlers.get("composio.disconnect")!({ accountId }),
    hook: (changes: Partial<PluginSessionOpenRequest> = {}) => openHook({ request: { ...request, ...changes } }), context, accounts, sessions, calls, deletes, dispose,
    loseKey: () => { key = null; }, failExecution: () => { unavailable = true; },
    pauseSession: (pause: () => Promise<void>) => { beforeSession = pause; },
  };
}

describe("Composio exact account and tool permissions", () => {
  let home: string;
  beforeEach(async () => {
    const parent = await realpath(process.platform === "win32" ? tmpdir() : "/tmp");
    home = await mkdtemp(join(parent, "dovspace-composio-"));
    vi.stubEnv("PASEO_HOME", home);
  });
  afterEach(async () => { vi.unstubAllEnvs(); await rm(home, { recursive: true, force: true }); });

  it("lists independent same-toolkit accounts without credential data and only returns the hosted sign-in link", async () => {
    const f = await fixture(home);
    expect(await f.list()).toEqual({ configured: true, accounts: [
      { id: first, toolkit: "gmail", status: "active" }, { id: second, toolkit: "gmail", status: "active" },
    ] });
    expect(await f.connect()).toEqual({ url: "https://connect.composio.dev/link/abc", accountId: second });
    expect(f.sessions[0]).toMatchObject({ multi_account: { enable: true, require_explicit_selection: true }, workbench: { enable: false }, proxy_execute: { enable: false }, instant: false });
    await expect(f.disconnect("ca_foreign")).rejects.toThrow(/not available/);
    expect(f.deletes).toEqual([]);
  });

  it("never crosses an account, toolkit, agent or tool and rechecks revocation on an already attached tool", async () => {
    const f = await fixture(home);
    await expect(f.grant(first, "GMAIL_PROXY_REQUEST")).rejects.toThrow(/does not have access/);
    await expect(f.grant(second, "GMAIL_FOREIGN_TOOL")).rejects.toThrow(/does not have access/);
    await f.grant(first, tool);
    await f.grant(second, otherTool);
    expect(await f.hook({ labels: { [BOT_LABEL]: botId, [TEAM_ROOM_LABEL]: "room" } })).toBeUndefined();
    expect(await f.hook({ agentId: "other-agent" })).toBeUndefined();
    expect(await f.hook({ workspaceId: "other-workspace" })).toBeUndefined();
    const attached = (await f.hook())!.tools;
    expect(attached.map((entry) => entry.title)).toEqual([`${tool} (${first})`, `${otherTool} (${second})`]);
    const input = { arguments: { subject: "subject" } };
    expect(await attached[0]!.execute({ arguments: { connected_account_id: second } }, f.context)).toMatchObject({ isError: true });
    expect(await attached[0]!.execute(input, { ...f.context, agent: { ...f.context.agent, id: "other-agent" } })).toMatchObject({ isError: true });
    expect(await attached[0]!.execute(input, f.context)).toEqual({ text: '{"emails":["subject"],"refresh_token":"[redacted]"}' });
    expect(f.sessions[0]).toMatchObject({ connected_accounts: { gmail: [first] }, tools: { gmail: { enable: [tool] } } });
    expect(f.calls).toEqual([{ tool_slug: tool, account: first, ...input }]);
    await f.disconnect(first);
    expect(f.deletes).toEqual([first]);
    expect(await attached[0]!.execute(input, f.context)).toMatchObject({ isError: true });
    f.accounts.set(second, "EXPIRED");
    expect(await attached[1]!.execute(input, f.context)).toMatchObject({ isError: true });
    expect(await f.hook()).toBeUndefined();
    expect(f.calls).toHaveLength(1);
  });

  it("sanitizes provider failures and stops using a mounted tool when the daemon key or grant is removed", async () => {
    const f = await fixture(home);
    await f.grant(first, tool);
    const mounted = (await f.hook())!.tools[0]!;
    f.failExecution();
    const call = () => mounted.execute({ arguments: {} }, f.context);
    const error = await call();
    expect(error.isError).toBe(true);
    expect(error.text).not.toContain(fakeKey);
    await f.grant(first, tool, false);
    expect((await call()).isError).toBe(true);
    await f.grant(first, tool);
    f.loseKey();
    expect((await call()).isError).toBe(true);
    expect(f.calls).toHaveLength(1);
    f.dispose();
  });

  it("does not dispatch a remote action if its grant is removed during session creation", async () => {
    const f = await fixture(home);
    await f.grant(first, tool);
    const mounted = (await f.hook())!.tools[0]!;
    let enter!: () => void;
    let resume!: () => void;
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const release = new Promise<void>((resolve) => { resume = resolve; });
    f.pauseSession(async () => {
      enter();
      await release;
    });
    const invocation = mounted.execute({ arguments: {} }, f.context);
    await entered;
    try { await f.grant(first, tool, false); } finally { resume(); }
    expect(await invocation).toMatchObject({ isError: true });
    expect(f.calls).toEqual([]);
  });

  it("reads a private key file but rejects broad permissions and symlink paths", async () => {
    const file = join(home, "project-key");
    await writeFile(file, fakeKey, { mode: 0o600 });
    vi.stubEnv("DOVSPACE_BOTS_COMPOSIO_API_KEY_FILE", file);
    expect(await readComposioKey()).toBe(fakeKey);
    await chmod(file, 0o644);
    await expect(readComposioKey()).rejects.toThrow("Composio could not read the private project key file.");
    await chmod(file, 0o600);
    await chmod(home, 0o770);
    await expect(readComposioKey()).rejects.toThrow("Composio could not read the private project key file.");
    await chmod(home, 0o700);
    const link = join(home, "link");
    await symlink(file, link);
    vi.stubEnv("DOVSPACE_BOTS_COMPOSIO_API_KEY_FILE", link);
    await expect(readComposioKey()).rejects.toThrow("Composio could not read the private project key file.");
  });
});
