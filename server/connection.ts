import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createPaseoApi } from "@getpaseo/client";
import { createHostClient } from "@getpaseo/client/node";
import type { BotsHost } from "./host";

const execute = promisify(execFile);

// Directory plugins may start before any app and without a global Paseo CLI.
// Only use the loopback endpoint owned by this daemon home.
async function schedulerEndpoint(home: string, cli?: string) {
  if (!cli) {
    const pid = await readFile(join(home, "paseo.pid"), "utf8").catch(() => null);
    if (pid) {
      const { listen, serverId } = JSON.parse(pid);
      const expected = (await readFile(join(home, "server-id"), "utf8")).trim();
      if (
        typeof listen === "string" &&
        /^(?:127\.0\.0\.1|localhost|\[::1\]):[0-9]{1,5}$/.test(listen) &&
        expected &&
        expected === serverId
      )
        return { listen, serverId: expected };
    }
  }
  const command = cli || "paseo";
  const args = ["daemon", "status", "--json", "--home", home];
  const { stdout } = /\.(?:mjs|cjs|js)$/.test(command)
    ? await execute(process.execPath, [command, ...args], {
        timeout: 15_000,
        maxBuffer: 256 * 1024,
      })
    : await execute(command, args, { timeout: 15_000, maxBuffer: 256 * 1024 });
  const status = JSON.parse(stdout);
  if (!status.listen || status.connectedDaemon !== "reachable")
    throw new Error("The local Paseo daemon is not reachable.");
  return { listen: status.listen as string, serverId: status.serverId as string | undefined };
}

/**
 * Server-owned local Paseo connection for unattended routines. Hooks and RPCs
 * replace it with the plugin session when the app is open.
 *
 * This is the v1 directory-plugin path from PLAN.md section 6.5 option B. A
 * built-in build should switch to a supported server-side plugin connection.
 */
export function connectSchedulerHost(host: BotsHost): () => Promise<void> {
  if (process.env.DOVSPACE_BOTS_DISABLE_UNATTENDED === "1") return async () => {};
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let close: (() => Promise<void>) | null = null;
  let connecting: Promise<void> | null = null;

  const release = async () => {
    const current = close;
    close = null;
    await current?.();
  };

  const detach = host.onAttach(() => {
    if (host.hasPluginApi && timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  });

  const connect = async () => {
    if (stopped || host.hasPluginApi) return;
    try {
      const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
      const cli = process.env.PASEO_CLI?.trim();
      const status = await schedulerEndpoint(home, cli);
      if (stopped || host.hasPluginApi) return;
      const client = createHostClient(status.listen, {
        clientId: "dovspace-bots-scheduler",
        connectTimeoutMs: 10_000,
        reconnect: { enabled: true },
      });
      const api = createPaseoApi(client);
      close = async () => {
        await api.dispose();
        await client.close();
      };
      await client.connect();
      if (status.serverId && client.getLastServerInfoMessage()?.serverId !== status.serverId)
        throw new Error("Scheduler host ID mismatch.");
      if (stopped || host.hasPluginApi) {
        await release();
        return;
      }
      host.attach(api, true);
      console.log("dovspace-bots: unattended scheduler connected");
    } catch (error) {
      await release().catch(() => {});
      if (stopped || host.hasPluginApi) return;
      host.bootstrapError = `Unattended scheduler connection failed: ${error instanceof Error ? error.message : String(error)}`;
      console.error("dovspace-bots: unattended scheduler connection failed", error);
      timer = setTimeout(start, 30_000);
      timer.unref?.();
    }
  };

  const start = () => {
    connecting = connect();
  };
  timer = setTimeout(start, 1_000);
  timer.unref?.();

  return async () => {
    stopped = true;
    detach();
    clearTimeout(timer);
    await release().catch(() => {});
    await connecting;
  };
}
