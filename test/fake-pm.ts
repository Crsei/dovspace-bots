import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";

export interface FakePmCall {
  path: string;
  body: Record<string, unknown> | null;
}

export interface FakePm {
  baseUrl: string;
  calls: FakePmCall[];
  decisions?: unknown[];
  callHandler: (body: Record<string, unknown>, call: FakePmCall) => { status: number; body: unknown };
  resultHandler: (body: Record<string, unknown>, call: FakePmCall) => { status: number; body: unknown };
  close(): Promise<void>;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

export async function startFakePm(socketPath?: string): Promise<FakePm> {
  const calls: FakePmCall[] = [];
  const fake = {
    calls,
    callHandler: (body: Record<string, unknown>) => ({
      status: 200,
      body: {
        operationId: body.operationId ?? randomUUID(),
        name: body.name ?? "pm_query",
        status: "succeeded",
        result: { items: [] },
        error: null,
      },
    }),
    resultHandler: (body: Record<string, unknown>) => ({
      status: 200,
      body: {
        operationId: body.operationId,
        name: body.name,
        status: "succeeded",
        result: { reconciled: true },
        error: null,
      },
    }),
  } as unknown as FakePm;

  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = (request.url ?? "").split("?")[0] ?? "";
      if (request.method === "GET" && url === "/api/v1/workspaces/ws-1/projects/PRJ-1/tasks/TASK-1/product-decisions") {
        json(response, 200, { workspaceId: "ws-1", projectId: "PRJ-1", taskId: "TASK-1", decisions: fake.decisions ?? [] });
        return;
      }
      if (request.method === "GET" && url === "/api/v1/auth/me") {
        json(response, 200, { actor: { id: "actor-1", name: "Test Actor", email: "actor@example.test" } });
        return;
      }
      if (request.method === "GET" && url === "/api/v1/workspaces") {
        json(response, 200, {
          items: [
            {
              id: "ws-1",
              name: "Workspace One",
              capabilities: ["domain.read", "planning.edit"],
              projectIds: null,
            },
            ...(socketPath ? [{ id: "ws-2", name: "Workspace Two", capabilities: ["domain.read"], projectIds: null }] : []),
          ],
        });
        return;
      }
      if (request.method === "GET" && (url === "/api/v1/workspaces/ws-1/agent-tools" ||
        (socketPath && ["/api/v1/agent-tools", "/api/v1/workspaces/ws-2/agent-tools"].includes(url)))) {
        json(response, 200, {
          tools: [
            {
              name: "pm_query",
              description: "Search PM",
              write: false,
              capabilities: ["domain.read"],
              available: true,
              inputSchema: { type: "object", properties: { query: { type: "string" } } },
            },
            {
              name: "pm_update_task",
              description: "Update a task",
              write: true,
              capabilities: ["domain.read", "planning.edit"],
              available: true,
              inputSchema: { type: "object" },
            },
            {
              name: "pm_delete_task",
              description: "Delete a task",
              write: true,
              capabilities: ["domain.read", "planning.lifecycle"],
              available: false,
              denyReason: "The identity cannot delete tasks.",
            },
          ],
        });
        return;
      }
      if (request.method === "POST" && /^\/api\/v1\/workspaces\/[^/]+\/agent-tools\/(call|result)$/.test(url)) {
        const body = JSON.parse(await readBody(request)) as Record<string, unknown>;
        const call = { path: url, body };
        calls.push(call);
        const result =
          url.endsWith("/result") ? fake.resultHandler(body, call) : fake.callHandler(body, call);
        json(response, result.status, result.body);
        return;
      }
      json(response, 404, { error: { code: "not_found", message: `No fake PM route for ${url}` } });
    })();
  });
  await new Promise<void>((resolve) => {
    if (socketPath) server.listen(socketPath, resolve);
    else server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  fake.baseUrl = typeof address === "object" && address ? `http://127.0.0.1:${address.port}` : "http://127.0.0.1:3225";
  fake.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return fake;
}

export function connectionFor(baseUrl: string) {
  return {
    baseUrl,
    token: "test-token",
    cookie: null,
    configured: true,
    credentialError: null,
  };
}
