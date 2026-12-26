import { lstatSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { z } from "zod";
import type { BotsConnectionStatus } from "../../shared/rpc";

/** The PM connection is daemon-owned. Credentials never travel to the app. */
export interface PmConnection {
  baseUrl: string;
  token: string | null;
  cookie: string | null;
  configured: boolean;
  credentialError: string | null;
  socketPath?: string;
}

export class PmHttpError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: string,
    readonly body: unknown = null,
  ) {
    super(message);
    this.name = "PmHttpError";
  }
}

export const PmActorSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
});
export type PmActor = z.infer<typeof PmActorSchema>;

export const PmWorkspaceSchema = z.object({
  id: z.string(),
  name: z.string(),
  capabilities: z.array(z.string()).default([]),
  projectIds: z.array(z.string()).nullable().default(null),
  /** Latest durable event cursor; used to recover from 410 without replaying old events. */
  cursor: z.string().default(""),
});
export type PmWorkspace = z.infer<typeof PmWorkspaceSchema>;

const ActorEnvelopeSchema = z.object({ actor: PmActorSchema });
const WorkspaceListEnvelopeSchema = z.object({ items: z.array(PmWorkspaceSchema) });
const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string().optional(),
    message: z.string().optional(),
  }),
});

function normalizeBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PmHttpError("PM base URL must be an absolute URL.", null, "pm_invalid_url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PmHttpError("PM base URL must use http or https.", null, "pm_invalid_url");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new PmHttpError("PM base URL must not contain credentials, query, or fragment.", null, "pm_invalid_url");
  }
  return url.href.replace(/\/$/, "");
}

function localSocket(baseUrl: string): string | undefined {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const url = new URL(baseUrl);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.pathname !== "/") return;
  const port = process.env.PM_BOOTS_LOCAL_API_PORT ?? (url.port === "3225" ? "4195" : "");
  if (!/^\d{1,5}$/.test(port)) return;
  // Paseo's local PM launcher clears TMPDIR. The daemon may use a per-checkout temp directory.
  const temp = tmpdir();
  const roots = temp === "/tmp" || url.port !== "3225" ? [temp] : [temp, "/tmp"];
  for (const root of roots) {
    const dir = join(root, `dovspace-pm-${uid}`);
    const directory = lstatSync(dir, { throwIfNoEntry: false });
    if (!directory?.isDirectory() || directory.uid !== uid || (directory.mode & 0o077) !== 0) continue;
    const socket = join(dir, `boots-${port}.sock`);
    const endpoint = lstatSync(socket, { throwIfNoEntry: false });
    if (endpoint?.isSocket() && endpoint.uid === uid) return socket;
  }
}

/**
 * Resolve the daemon-owned PM connection. A credential must be paired with an
 * explicit environment base URL so a host-scoped setting cannot redirect it.
 */
export function readConnection(settingsBaseUrl: string): PmConnection {
  return resolveConnection(settingsBaseUrl, process.env.PM_INTEGRATION_BASE_URL?.trim());
}

function resolveConnection(settingsBaseUrl: string, environmentBaseUrl: string | undefined): PmConnection {
  const token = process.env.PM_INTEGRATION_TOKEN?.trim() || null;
  const cookie = process.env.PM_INTEGRATION_COOKIE?.trim() || null;
  const hasCredentials = Boolean(token || cookie);
  const credentialError =
    hasCredentials && !environmentBaseUrl
      ? "PM_INTEGRATION_BASE_URL is required when PM_INTEGRATION_TOKEN or PM_INTEGRATION_COOKIE is set; settings cannot choose the credential target."
      : null;
  const baseUrl = normalizeBaseUrl(environmentBaseUrl || settingsBaseUrl);
  const socketPath = hasCredentials ? undefined : localSocket(baseUrl);
  return {
    baseUrl,
    token: credentialError ? null : token,
    cookie: credentialError ? null : cookie,
    configured: !!socketPath || (hasCredentials && !credentialError),
    credentialError,
    ...(socketPath ? { socketPath } : {}),
  };
}

/** Return only deployment diagnostics, never PM credentials, actor details or remote error text. */
export async function diagnosePmConnection(settingsBaseUrl: string): Promise<Omit<BotsConnectionStatus, "scheduler">> {
  const environmentBaseUrl = process.env.PM_INTEGRATION_BASE_URL?.trim();
  const source = environmentBaseUrl ? "daemon" : "plugin";
  let connection: PmConnection;
  try {
    connection = resolveConnection(settingsBaseUrl, environmentBaseUrl);
  } catch (error) {
    if (!(error instanceof PmHttpError) || error.code !== "pm_invalid_url") throw error;
    return { state: "invalid-url", origin: null, source, transport: null };
  }
  if (connection.credentialError) {
    return { state: "missing-url", origin: null, source: null, transport: null };
  }
  const origin = new URL(connection.baseUrl).origin;
  if (!connection.configured) return { state: "not-configured", origin, source, transport: null };

  const transport = connection.socketPath ? "local" : "remote";
  let state: BotsConnectionStatus["state"];
  try {
    await getActor(connection);
    state = "connected";
  } catch (error) {
    if (error instanceof z.ZodError || (error instanceof PmHttpError && error.status === 404)) {
      state = "invalid-response";
    } else if (error instanceof PmHttpError) {
      state = error.status === 401 || error.status === 403 ? "auth-failed" : "unavailable";
    } else {
      throw error;
    }
  }
  return { state, origin, source, transport };
}

export function pmHeaders(connection: PmConnection): Record<string, string> {
  const result: Record<string, string> = { Accept: "application/json" };
  if (connection.token) result.Authorization = `Bearer ${connection.token}`;
  if (connection.cookie) result.Cookie = connection.cookie;
  return result;
}

function errorFromBody(body: unknown, status: number): { code: string; message: string } {
  const parsed = ErrorEnvelopeSchema.safeParse(body);
  if (parsed.success) {
    return {
      code: parsed.data.error.code ?? "pm_request_failed",
      message: parsed.data.error.message ?? `PM request failed with HTTP ${status}.`,
    };
  }
  return { code: "pm_request_failed", message: `PM request failed with HTTP ${status}.` };
}

export function requireCredentials(connection: PmConnection): void {
  if (connection.credentialError) {
    throw new PmHttpError(connection.credentialError, null, "pm_configuration_error");
  }
  if (!connection.configured) {
    throw new PmHttpError(
      "PM is not connected. Start the local PM development stack, or configure a PM session for a remote server.",
      null,
      "pm_not_configured",
    );
  }
}

type PmRequest = { method?: string; body?: string; headers?: Record<string, string>; signal?: AbortSignal };
type PmResponse = Pick<Response, "status" | "ok" | "body" | "text">;

export async function pmFetch(connection: PmConnection, path: string, init: PmRequest): Promise<PmResponse> {
  requireCredentials(connection);
  const headers = {
    ...pmHeaders(connection),
    ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
    ...init.headers,
  };
  if (!connection.socketPath) return fetch(`${connection.baseUrl}${path}`, { ...init, headers, redirect: "error" });

  // The plugin's shared TypeScript target predates Promise.withResolvers.
  return new Promise<PmResponse>((resolve, reject) => {
    const outgoing = request({
      socketPath: connection.socketPath,
      path,
      method: init.method,
      headers,
      signal: init.signal,
    }, (incoming) => {
      const status = incoming.statusCode!;
      let body: PmResponse["body"];
      resolve({
        status,
        ok: status >= 200 && status < 300,
        get body() { return body ??= Readable.toWeb(incoming) as PmResponse["body"]; },
        text: () => text(incoming),
      });
    });
    outgoing.once("error", reject);
    outgoing.end(init.body);
  });
}

export async function requestJson(
  connection: PmConnection,
  path: string,
  init: PmRequest = {},
  timeoutMs = 10_000,
): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await pmFetch(connection, path, { ...init, signal: controller.signal });
    const text = await response.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = text;
      }
    }
    if (!response.ok) {
      const parsed = errorFromBody(body, response.status);
      throw new PmHttpError(parsed.message, response.status, parsed.code, body);
    }
    return body;
  } catch (error) {
    if (error instanceof PmHttpError) throw error;
    throw new PmHttpError(
      error instanceof Error ? error.message : String(error),
      null,
      "pm_network_error",
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function getActor(connection: PmConnection): Promise<PmActor> {
  requireCredentials(connection);
  const body = await requestJson(connection, "/api/v1/auth/me");
  return ActorEnvelopeSchema.parse(body).actor;
}

export async function listWorkspaces(connection: PmConnection): Promise<PmWorkspace[]> {
  requireCredentials(connection);
  const body = await requestJson(connection, "/api/v1/workspaces");
  return WorkspaceListEnvelopeSchema.parse(body).items;
}

export function toPmError(error: unknown): { code: string; message: string } {
  if (error instanceof PmHttpError) return { code: error.code, message: error.message };
  return {
    code: "pm_error",
    message: error instanceof Error ? error.message : String(error),
  };
}

/** Errors that mean the stored scope or credential is no longer usable. */
export function isScopeStale(error: unknown): boolean {
  return error instanceof PmHttpError && (error.status === 401 || error.status === 403 || error.status === 404);
}
