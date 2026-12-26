import { once } from "node:events";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { diagnosePmConnection } from "../server/pm/connection";
import { startFakePm } from "./fake-pm";

const fallback = "https://fallback.example.test";

beforeEach(() => {
  for (const key of ["PM_INTEGRATION_BASE_URL", "PM_INTEGRATION_TOKEN", "PM_INTEGRATION_COOKIE", "PM_BOOTS_LOCAL_API_PORT"]) {
    vi.stubEnv(key, undefined);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("PM connection diagnostics", () => {
  it("does not probe the fallback with a credential or expose it", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("PM_INTEGRATION_COOKIE", "private-session");
    expect(await diagnosePmConnection(fallback)).toEqual({
      state: "missing-url", origin: null, source: null, transport: null,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("distinguishes absent configuration and reports no raw invalid URL", async () => {
    expect(await diagnosePmConnection(fallback)).toEqual({
      state: "not-configured", origin: fallback, source: "plugin", transport: null,
    });
    vi.stubEnv("PM_INTEGRATION_BASE_URL", "https://alice:private@example.test?session=private");
    expect(await diagnosePmConnection(fallback)).toEqual({
      state: "invalid-url", origin: null, source: "daemon", transport: null,
    });
  });

  it("recognizes the same-user local socket without remote credentials", async () => {
    const uid = process.getuid?.();
    if (uid === undefined) return;
    const root = await mkdtemp(join(tmpdir(), "pm-status-"));
    try {
      vi.stubEnv("TMPDIR", root);
      vi.stubEnv("PM_BOOTS_LOCAL_API_PORT", "4195");
      const directory = join(root, `dovspace-pm-${uid}`);
      await mkdir(directory, { mode: 0o700 });
      const fake = await startFakePm(join(directory, "boots-4195.sock"));
      try {
        expect(await diagnosePmConnection(fake.baseUrl)).toEqual({
          state: "connected", origin: fake.baseUrl, source: "plugin", transport: "local",
        });
      } finally {
        await fake.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("distinguishes a remote session, auth rejection, unexpected response, and network error", async () => {
    const server = createServer((request, response) => {
      if (request.url !== "/pm/api/v1/auth/me") {
        response.writeHead(200).end("<html>Wrong endpoint</html>");
      } else if (request.headers.authorization !== "Bearer current") {
        response.writeHead(401).end('{"error":{"message":"private server detail"}}');
      } else {
        response.writeHead(200).end('{"actor":{"id":"id","name":"Private actor","email":"private@example.test"}}');
      }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address() as { port: number };
    const origin = `http://127.0.0.1:${address.port}`;
    try {
      vi.stubEnv("PM_INTEGRATION_BASE_URL", `${origin}/pm`);
      vi.stubEnv("PM_INTEGRATION_TOKEN", "expired");
      const expected = { origin, source: "daemon", transport: "remote" };
      expect(await diagnosePmConnection(fallback)).toEqual({ state: "auth-failed", ...expected });
      vi.stubEnv("PM_INTEGRATION_TOKEN", "current");
      expect(await diagnosePmConnection(fallback)).toEqual({ state: "connected", ...expected });
      vi.stubEnv("PM_INTEGRATION_BASE_URL", `${origin}/not-pm`);
      expect(await diagnosePmConnection(fallback)).toEqual({ state: "invalid-response", ...expected });
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("private network detail")));
      expect(await diagnosePmConnection(fallback)).toEqual({ state: "unavailable", ...expected });
    } finally {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    }
  });
});
