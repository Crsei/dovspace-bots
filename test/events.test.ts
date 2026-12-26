import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Bot, Routine } from "../shared/bot";
import { EventCursorStore, PmEventWatcher, SseDecoder, parseSseFrame } from "../server/pm/events";
import { matchesPmEvent } from "../shared/events";
import type { BotsHost } from "../server/host";
import type { PmBridge } from "../server/pm/bridge";

const previousHome = process.env.PASEO_HOME;
let home = "";
let server: Server;
let baseUrl = "";
let requests: string[] = [];
let runs: unknown[] = [];
let response: (url: string, res: import("node:http").ServerResponse) => void;

function bot(): Bot {
  const now = new Date().toISOString();
  const routine: Routine = {
    id: "rt-events",
    name: "Event triage",
    prompt: "Read the changed task and summarize it.",
    enabled: true,
    schedule: {
      kind: "pm-event",
      eventTypes: ["TaskUpdated"],
      aggregateKinds: ["task"],
      projectIds: ["PRJ-1"],
      debounceMs: 0,
    },
    pmOutput: { kind: "none" },
    resultsChatId: null,
    createdAt: now,
  };
  return {
    id: "bot-1",
    name: "PM Bot",
    title: "",
    description: "",
    avatar: { seed: "bot", style: "pixel", palette: null, shape: "circle", imageUrl: null },
    provider: "claude",
    model: null,
    modeId: null,
    thinkingOptionId: null,
    soul: "",
    pm: { workspaceId: "ws-1", projectIds: ["PRJ-1"], defaultProjectId: "PRJ-1", snapshotAt: now },
    writeMode: "propose",
    skillIds: [],
    contactBots: "ask",
    routines: [routine],
    playbooks: [],
    pinned: false,
    archived: false,
    createdAt: now,
    updatedAt: now,
  };
}

function eventFrame(id = "1"): string {
  return [
    `id: ${id}`,
    "event: change",
    `data: ${JSON.stringify({ eventId: "evt-1", eventType: "TaskUpdated", workspaceId: "ws-1", projectId: "PRJ-1", aggregateId: "TASK-1", aggregateKind: "task", aggregateVersion: 2, occurredAt: new Date().toISOString() })}`,
    "",
    `id: ${id}`,
    "event: checkpoint",
    `data: ${JSON.stringify({ cursor: id })}`,
    "",
    "",
  ].join("\n");
}

async function until(check: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("timed out");
}

function watcher(): PmEventWatcher {
  const values = { bots: [bot()], teams: [], presets: [], bookmarks: [], pmBaseUrl: baseUrl } as never;
  const host = {
    settings: { subscribe: () => () => {} },
    values: async () => values,
  } as unknown as BotsHost;
  const bridge = {
    connection: async () => ({ baseUrl, token: "t", cookie: null, configured: true, credentialError: null }),
  } as unknown as PmBridge;
  return new PmEventWatcher({
    host,
    bridge,
    readValues: async () => values,
    runEvent: async (entryBot, routine, event) => {
      runs.push({ bot: (entryBot as Bot).id, routine: (routine as Routine).id, event });
    },
  });
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "dovspace-bots-events-"));
  process.env.PASEO_HOME = home;
  requests = [];
  runs = [];
  server = createServer((request, responseObj) => {
    const url = request.url ?? "";
    requests.push(url);
    if (url === "/api/v1/workspaces") {
      responseObj.writeHead(200, { "content-type": "application/json" });
      responseObj.end(JSON.stringify({ items: [{ id: "ws-1", name: "One", capabilities: [], projectIds: null, cursor: "100" }] }));
      return;
    }
    response(url, responseObj);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
  if (previousHome === undefined) delete process.env.PASEO_HOME;
  else process.env.PASEO_HOME = previousHome;
  await rm(home, { recursive: true, force: true });
});

describe("PM event parsing", () => {
  it("parses SSE frames, comments and multi-line data", () => {
    const decoder = new SseDecoder();
    const frames = decoder.push(": connected\n\nid: 7\nevent: change\ndata: {\"a\":\ndata: 1}\n\n");
    expect(frames[0]).toMatchObject({ id: "7", event: "change", data: '{"a":\n1}' });
    expect(parseSseFrame(": heartbeat")).toBeNull();
  });

  it("filters event type, aggregate kind, project and workspace", () => {
    const routine = bot().routines[0]!;
    if (routine.schedule.kind !== "pm-event") throw new Error("fixture");
    const event = {
      eventId: "e",
      eventType: "TaskUpdated",
      workspaceId: "ws-1",
      projectId: "PRJ-1",
      aggregateId: "TASK-1",
      aggregateKind: "task",
      aggregateVersion: 1,
      occurredAt: "2026-11-29T00:00:00.000Z",
    };
    expect(matchesPmEvent(routine.schedule, event, bot().pm)).toBe(true);
    expect(matchesPmEvent(routine.schedule, { ...event, eventType: "Other" }, bot().pm)).toBe(false);
    expect(matchesPmEvent(routine.schedule, { ...event, projectId: "PRJ-9" }, bot().pm)).toBe(false);
    expect(matchesPmEvent(routine.schedule, { ...event, workspaceId: "ws-2" }, bot().pm)).toBe(false);
  });

  it("persists cursors atomically after the debounce", async () => {
    const store = new EventCursorStore(join(home, "pm-events.json"));
    store.set("ws-1", "12");
    await store.flush();
    await expect(store.read("ws-1")).resolves.toBe("12");
  });
});

describe("PM event watcher", () => {
  it("runs once per event and advances the checkpoint", async () => {
    response = (url, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (!url.includes("after=1")) res.end(eventFrame());
      else res.end(": heartbeat\n\n");
    };
    const watch = watcher();
    watch.start();
    await until(() => runs.length === 1);
    expect(runs).toHaveLength(1);
    await until(() => requests.some((url) => url.includes("after=1")));
    expect(watch.status().connections["ws-1"]?.cursor).toBe("1");
    await watch.stop();
  });

  it("recovers from 410 by reading the latest workspace cursor", async () => {
    response = (url, res) => {
      if (url.includes("after=0")) {
        res.writeHead(410, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "cursor_expired", message: "expired" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(url.includes("after=100") ? eventFrame("101") : ": heartbeat\n\n");
    };
    const watch = watcher();
    watch.start();
    await until(() => runs.length === 1);
    expect(requests).toContain("/api/v1/workspaces");
    expect(requests.some((url) => url.includes("after=100"))).toBe(true);
    await watch.stop();
  });

  it("stops on authorization failure and marks the workspace stale", async () => {
    response = (_url, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "unauthenticated", message: "no" } }));
    };
    const watch = watcher();
    watch.start();
    await until(() => watch.status().connections["ws-1"]?.status === "stale");
    expect(runs).toHaveLength(0);
    await watch.stop();
  });
});
