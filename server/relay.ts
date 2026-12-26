import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { exposedTools, unavailableTools } from "./pm/catalog";
import type { PmBridge } from "./pm/bridge";
import type { PmConnection } from "./pm/connection";
import type { ProposalService } from "./proposals";
import type { HandoffService } from "./handoffs";
import type { BotsHost } from "./host";
import type { RoutineScheduler } from "./routines";
import { recordSummary, type PmScope, type PmTarget } from "../shared/pm";
import { PM_LINKS_CARD, PmLinksCardSchema, type PmLinkItem } from "../shared/cards";
import { answerMcp, type JsonRpcResponse } from "./tools/mcp";
import { mcpNativeTools, type McpTool, type ToolCaller } from "./tools";
import { assertProgressTarget, canReportProgress, pmCatalogTool, unwrapPmArguments } from "./tools/pm";
import { handoffScope } from "../shared/team";
import { deliveryTools, ReviewSession } from "./delivery-tools";
import type { DeliveryService } from "./delivery";
import type { Assignment } from "../shared/autonomy";
import { appendCard } from "./timeline";
import { z } from "zod";

const MAX_BODY = 1_000_000;
const MAX_SESSIONS = 500;
const assignmentTools = { check_pm_receipt: true, describe_pm_write: true, propose_pm_write: true } as const;
const roomTools = { ...assignmentTools, list_bots: true, ask_bot: true, check_chat: true } as const;

interface Session {
  botId: string;
  review: ReviewSession;
  coding?: boolean;
  role?: Assignment["kind"];
  room?: "room" | "handoff";
  linkedTaskId?: string;
  agentId: string;
  scope: PmScope;
  mode: "read" | "propose" | "write";
  checkAccess?: (tool?: string, args?: unknown) => Promise<void>;
}

interface RelayDeps {
  coding?: import("./coding").CodingService | null;
  host: BotsHost;
  bridge: PmBridge;
  proposals: ProposalService;
  handoffs: HandoffService;
  scheduler: () => RoutineScheduler;
  delivery?: DeliveryService;
}

export type RelayRoute = (
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
) => Promise<boolean>;

export function readBody(request: IncomingMessage, limit = MAX_BODY): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("Request too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function tokenMatches(expected: string, given: string | undefined): boolean {
  const actual = /^Bearer (.+)$/.exec(given ?? "")?.[1] ?? "";
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * A loopback MCP server for one bot chat plus routine webhooks. Paseo injects
 * its URL and per-chat HMAC bearer token; PM credentials stay in the daemon.
 */
export class Relay {
  private server: Server | null = null;
  private port = 0;
  private starting: Promise<number> | null = null;
  private readonly secret = createHmac("sha256", randomUUID()).update("dovspace-bots-relay").digest("hex");
  private readonly sessions = new Map<string, Session>();
  private readonly routes: RelayRoute[] = [];

  constructor(private readonly deps: RelayDeps) {}

  addRoute(route: RelayRoute): void {
    this.routes.push(route);
  }

  async start(): Promise<number> {
    if (this.port !== 0) return this.port;
    this.starting ??= new Promise<number>((resolve, reject) => {
      const server = createServer((request, response) => void this.handle(request, response));
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("The plugin relay did not get a TCP port."));
          return;
        }
        this.server = server;
        this.port = address.port;
        resolve(this.port);
      });
    });
    return this.starting;
  }

  stop(): void {
    this.server?.closeAllConnections();
    this.server?.close();
    this.server = null;
    this.port = 0;
    this.starting = null;
    this.sessions.clear();
  }

  private token(botId: string, agentId: string): string {
    return createHmac("sha256", this.secret).update(`mcp:${botId}:${agentId}`).digest("hex");
  }

  /** The MCP server config for one chat, keyed to this process's relay. */
  async mount(
    botId: string,
    agentId: string,
    scope: PmScope,
    mode: Session["mode"],
    checkAccess?: Session["checkAccess"],
    role?: Session["role"],
    linkedTaskId?: string,
    room?: Session["room"],
    coding = false,
  ): Promise<{ type: "http"; url: string; headers: Record<string, string> }> {
    const port = await this.start();
    const token = this.token(botId, agentId);
    this.sessions.set(token, {botId,agentId,scope,mode,role,room,linkedTaskId,coding,review:new ReviewSession(),...(checkAccess ? {checkAccess} : {})});
    if (this.sessions.size > MAX_SESSIONS) {
      for (const key of this.sessions.keys()) {
        this.sessions.delete(key);
        if (this.sessions.size <= MAX_SESSIONS) break;
      }
    }
    return {
      type: "http",
      url: `http://127.0.0.1:${port}/mcp/${encodeURIComponent(botId)}/${encodeURIComponent(agentId)}`,
      headers: { Authorization: `Bearer ${token}` },
    };
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const path = (request.url ?? "").split("?")[0] ?? "";
      const match = /^\/mcp\/([^/]+)\/([^/]+)$/.exec(path);
      if (match) {
        await this.handleMcp(request, response, decodeURIComponent(match[1]!), decodeURIComponent(match[2]!));
        return;
      }
      for (const route of this.routes) {
        if (await route(request, response, path)) return;
      }
      json(response, 404, { error: "not found" });
    } catch (error) {
      if (!response.headersSent) {
        json(response, 500, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
        });
      }
    }
  }

  private async handleMcp(
    request: IncomingMessage,
    response: ServerResponse,
    botId: string,
    agentId: string,
  ): Promise<void> {
    if (request.method !== "POST") {
      response.writeHead(405, { allow: "POST" }).end();
      return;
    }
    const session = this.sessions.get(this.token(botId, agentId));
    if (!session || !tokenMatches(this.token(botId, agentId), request.headers.authorization)) {
      json(response, 401, { error: "unauthorized" });
      return;
    }
    const body = await readBody(request);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body) as unknown;
    } catch {
      json(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    const bot = await this.deps.host.bot(botId);
    if (!bot || bot.archived) {
      json(response, 403, {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: "This bot no longer exists or is archived." },
      });
      return;
    }
    const connection = await this.deps.bridge.connection();
    const localPm = !!connection.socketPath;
    const saved = session.scope;
    const scope = saved.allWorkspaces || saved.localProject ? (localPm ? saved : null)
      : !saved.workspaceId ? saved : handoffScope(saved, bot.pm);
    if (!scope) { json(response,403,{error:"Project access was removed."}); return; }
    await session.checkAccess?.();
    const savedMode = bot.writeMode === "read" || session.mode === "read" ? "read"
      : bot.writeMode === "write" && session.mode === "write" ? "write" : "propose";
    const service = session.coding && !session.role && !session.room ? this.deps.coding : null;
    const caller: ToolCaller = {
      suggestCoding: service ? raw => service.suggest({ botId, agentId }, raw) : undefined,
      bot,
      agentId,
      scope,
      mode: localPm ? "write" : savedMode,
      localPm,
      host: this.deps.host,
      bridge: this.deps.bridge,
      proposals: this.deps.proposals,
      handoffs: this.deps.handoffs,
      scheduler: this.deps.scheduler(),
      relay: this,
      review: session.review,
      linkedTaskId: session.linkedTaskId,
      paseo: this.deps.host.paseo,
    };
    const tools = await this.toolsFor(caller, connection, session);
    if (Array.isArray(parsed)) {
      const answers: JsonRpcResponse[] = [];
      for (const message of parsed) {
        const answer = await answerMcp(message as never, tools, caller,session.checkAccess);
        if (answer) answers.push(answer);
      }
      if (answers.length === 0) response.writeHead(202).end();
      else json(response, 200, answers);
      return;
    }
    const answer = await answerMcp(parsed as never, tools, caller,session.checkAccess);
    if (!answer) response.writeHead(202).end();
    else json(response, 200, answer);
  }

  private async toolsFor(caller: ToolCaller, connection: PmConnection, { role, room }: Session): Promise<McpTool[]> {
    // Team sessions never inherit the bot's routine, setup or private skill tools.
    // Autonomous peers coordinate through the host; a handoff cannot delegate again.
    const allowed = role || room === "handoff" ? assignmentTools : room ? roomTools : undefined;
    const native = role && role !== "implement" ? [] : mcpNativeTools(caller, allowed);
    if (!caller.scope.workspaceId && !caller.scope.allWorkspaces) return native;
    if (this.deps.delivery && (!role || role === "verify")) {
      const reviews = deliveryTools(this.deps.delivery, caller);
      native.push(...(role ? reviews.filter(t => t.name === "read_delivery" || t.name === "verify_delivery") : reviews));
    }
    const names = new Set(native.map((tool) => tool.name));
    let pm: McpTool[] = [];
    try {
      const { tools } = await this.deps.bridge.tools(caller.scope, undefined, connection);
      for (const denied of unavailableTools(tools)) {
        console.warn(`dovspace-bots: PM tool ${denied.name} unavailable: ${denied.denyReason ?? "no reason"}`);
      }
      pm = exposedTools(tools, role && role !== "implement" ? "read" : caller.mode, caller.scope)
        .filter((tool) => !names.has(tool.name) && (role !== "verify" || tool.name === "pm_read") &&
          (tool.name !== "pm_report_progress" || canReportProgress(caller)))
        .map((tool) =>
          pmCatalogTool({
            name: tool.name,
            description: tool.description,
            write: tool.write,
            inputSchema: tool.inputSchema,
            run: (args, runCaller) => this.callPmTool(tool.name, tool.write, args, runCaller, connection),
          }),
        );
    } catch (error) {
      console.error("dovspace-bots: PM catalog unavailable for this chat", error);
    }
    return [...pm, ...native];
  }

  private async publishLinks(target: PmTarget, record: unknown, agentId: string): Promise<void> {
    const parsed = z
      .object({
        sources: z
          .array(
            z.object({
              kind: z.string().optional(),
              workspaceId: z.string().optional(),
              projectId: z.string().nullable().optional(),
              entityId: z.string().optional(),
              title: z.string().optional(),
            }),
          )
          .optional(),
      })
      .safeParse((record as { result?: unknown } | null)?.result);
    if (!parsed.success || !parsed.data.sources?.length) return;
    const links: PmLinkItem[] = [];
    for (const source of parsed.data.sources.slice(0, 5)) {
      if (!source.entityId || !source.title || source.workspaceId !== target.workspaceId || (target.projectId && source.projectId !== target.projectId)) continue;
      links.push({
        kind: source.kind === "document" ? "document" : "entity",
        id: source.entityId,
        title: source.title,
        projectId: source.projectId ?? target.projectId,
      });
    }
    if (links.length === 0) return;
    await appendCard(this.deps.host.paseo, agentId, {
      ...PM_LINKS_CARD,
      data: PmLinksCardSchema.parse({
        workspaceId: target.workspaceId,
        projectId: target.projectId,
        links,
      }),
    });
  }

  private async callPmTool(
    name: string,
    write: boolean,
    rawArgs: unknown,
    caller: ToolCaller,
    connection: PmConnection,
  ): Promise<string> {
    const unwrapped = unwrapPmArguments(rawArgs, caller.scope);
    if (name === "pm_report_progress") await assertProgressTarget(caller, unwrapped.target, unwrapped.args);
    if (write) {
      if (caller.mode !== "write") {
        throw new Error("This bot's current write policy does not allow direct PM writes.");
      }
      const operationId = randomUUID();
      const direct = await this.deps.proposals.executeDirect({bot:caller.bot,agentId:caller.agentId,scope:caller.scope,name,args:unwrapped.args,projectId:unwrapped.target.projectId,workspaceId:unwrapped.target.workspaceId,operationId,connection});
      const {receipt:record,target} = direct;
      if (!record || direct.status === "unknown") return `The result is unknown. Do not retry; check_pm_receipt for ${operationId}.`;
      await this.publishLinks(target, record, caller.agentId);
      return recordSummary(record);
    }
    const { record, target } = await this.deps.bridge.read(
      caller.scope,
      name,
      unwrapped.args,
      unwrapped.target.projectId,
      undefined,
      unwrapped.target.workspaceId,
    );
    await this.publishLinks(target, record, caller.agentId);
    const text = recordSummary(record);
    if (name === "pm_read" && record.status === "succeeded") {
      if (text.endsWith("\n[truncated]")) throw new Error("The PM page was truncated. Reduce arguments.bodyLimit and read the same bodyOffset again.");
      caller.review.observe(target, record.result);
    }
    return text;
  }
}
