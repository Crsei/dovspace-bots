import { getPaseoClient, useHosts, usePaseo, useRpc, useTranslation, type PluginHostSummary, type PluginPaseoApi } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { BOT_LABEL, automaticBotProvider, type Bot } from "../shared/bot";
import {
  activeExecutionWorkspace, AUTOMATIC_EXECUTION_AGENT, botsExecutionDirectoryRpc, executionChannel, ExecutionRouteError,
  matchesRemotePrivateLabels, onlineExecutionHost, REMOTE_EXECUTION_OFFLINE, REMOTE_PRIVATE_BOT_LABEL,
  REMOTE_WORKSPACE_REQUIRED, remotePrivateRequest, remotePrivateText, type ExecutionTarget, type RemotePrivateTarget,
} from "../shared/execution-target";
import { TEAM_ROOM_LABEL } from "../shared/team-chat";
import { localizePhrase, messages } from "./i18n";
import { Button, Field, Muted, Section, Text, type Colors } from "./ui";

// Only base SDK methods common to the installation API and an app-borrowed host API.
export type ExecutionApi = Pick<PluginPaseoApi, "workspaces" | "agents" | "providers" | "config">;
type InstallationHost = { id: string; label: string };
type Workspace = NonNullable<ReturnType<ReturnType<ExecutionApi["workspaces"]["ref"]>["current"]>>;
type WorkspacePage = Awaited<ReturnType<ExecutionApi["workspaces"]["list"]>>;

export interface BotExecution {
  owner: InstallationHost;
  channel: string;
  remote: RemotePrivateTarget | null;
  hostLabel: string;
  api: ExecutionApi | null;
  requireApi(): ExecutionApi;
}

export function useBotExecution(target: ExecutionTarget | undefined, owner: InstallationHost): BotExecution {
  const localApi = usePaseo();
  const hosts = useHosts();
  const remote = target?.mode === "remote-private" ? target : null;
  const hostId = remote?.hostId;
  const summary = hostId ? hosts.find((host) => host.serverId === hostId) : undefined;
  const channel = executionChannel(owner.id, target);
  const status = summary?.status;
  const api: ExecutionApi | null = useMemo(() => hostId
    ? onlineExecutionHost(owner.id, hostId, summary, getPaseoClient) : localApi,
  [hostId, localApi, owner.id, status]);
  const latest = useRef({ channel, summary });
  latest.current = { channel, summary };
  return {
    owner, channel, remote, api, hostLabel: remote ? summary?.label ?? remote.hostId : owner.label,
    requireApi() {
      const current = latest.current;
      if (current.channel !== channel) throw new ExecutionRouteError("This conversation is no longer selected.");
      if (!hostId) return localApi;
      const selected = onlineExecutionHost(owner.id, hostId, current.summary, getPaseoClient);
      if (!selected) throw new ExecutionRouteError(REMOTE_EXECUTION_OFFLINE);
      return selected;
    },
  };
}

export function isExecutionChat(labels: Record<string, string> | undefined, botId: string, remoteOwnerId: string | null): boolean {
  if (labels?.[TEAM_ROOM_LABEL]) return false;
  if (remoteOwnerId !== null) return !labels?.[BOT_LABEL] && matchesRemotePrivateLabels(labels, remoteOwnerId, botId);
  return labels?.[BOT_LABEL] === botId && !labels[REMOTE_PRIVATE_BOT_LABEL];
}

function remoteWorkspaceAvailable(workspace: Workspace): workspace is Workspace & { workspaceDirectory: string } {
  return activeExecutionWorkspace(workspace) && !/[/\\]plugin-data(?:[/\\]|$)/.test(workspace.workspaceDirectory);
}

export async function listExecutionWorkspaces(api: ExecutionApi, remote: boolean): Promise<Workspace[]> {
  const workspaces: Workspace[] = [];
  const visited = new Set<string>();
  let cursor: string | null = null;
  do {
    const result: WorkspacePage = await api.workspaces.list({ page: { limit: 100, ...(cursor ? { cursor } : {}) } });
    for (const entry of result.entries) {
      if (remote ? remoteWorkspaceAvailable(entry) : activeExecutionWorkspace(entry)) workspaces.push(entry);
    }
    cursor = result.pageInfo.nextCursor;
    if (cursor) {
      if (visited.has(cursor)) throw new Error(REMOTE_WORKSPACE_REQUIRED);
      visited.add(cursor);
    }
  } while (cursor);
  return workspaces;
}

export async function startRemotePrivateChat(execution: BotExecution, botId: string, text: string): Promise<string> {
  const target = execution.remote;
  if (!target) throw new ExecutionRouteError(REMOTE_WORKSPACE_REQUIRED);
  const prompt = remotePrivateText(text);
  if (prompt.length > 20_000) throw new ExecutionRouteError("Start a chat with 20,000 characters or fewer.");
  const api = execution.requireApi();
  const workspace = await api.workspaces.ref(target.workspaceId).refresh();
  if (!workspace || !remoteWorkspaceAvailable(workspace)) throw new ExecutionRouteError(REMOTE_WORKSPACE_REQUIRED);
  const agent = target.agent ?? AUTOMATIC_EXECUTION_AGENT;
  const { entries } = await api.providers.waitForReady({ cwd: workspace.workspaceDirectory, timeoutMs: 15_000 })
    .catch(() => execution.requireApi().providers.snapshot({ cwd: workspace.workspaceDirectory }));
  const provider = agent.provider || automaticBotProvider(entries);
  const entry = entries.find((candidate) => candidate.provider === provider && candidate.enabled && candidate.status === "ready");
  const models = (entry?.models ?? []).filter((model) => model.isSelectable !== false);
  const model = agent.model ? models.find(({ id }) => id === agent.model) : models.find((item) => item.isDefault) ?? models[0];
  if (!entry || !model) throw new ExecutionRouteError("Choose an available provider and model on the selected execution host.");
  const handle = execution.requireApi().workspaces.ref(target.workspaceId);
  const current = await handle.refresh();
  if (!current || !remoteWorkspaceAvailable(current) || current.workspaceDirectory !== workspace.workspaceDirectory) {
    throw new ExecutionRouteError(REMOTE_WORKSPACE_REQUIRED);
  }
  execution.requireApi();
  const created = await handle.agents.create(remotePrivateRequest(execution.owner.id, botId, { ...agent, provider: entry.provider }, model.id, prompt));
  return created.id;
}

export async function remotePrivateAgent(execution: BotExecution, botId: string, agentId: string) {
  const handle = execution.requireApi().agents.ref(agentId);
  const snapshot = await handle.refresh();
  if (!execution.remote || !snapshot?.agent || !isExecutionChat(snapshot.agent.labels, botId, execution.owner.id)) {
    throw new ExecutionRouteError("This private conversation is not available for this bot.");
  }
  execution.requireApi();
  return handle;
}

export function BotExecutionFields({ colors, bot, execution, onSave }: {
  colors: Colors;
  bot: Bot;
  execution: BotExecution;
  onSave(target: ExecutionTarget): Promise<boolean>;
}) {
  const { locale } = useTranslation(messages);
  const t = (phrase: string) => localizePhrase(phrase, locale);
  const hosts = useHosts();
  const localApi = usePaseo();
  const validate = useRpc(botsExecutionDirectoryRpc);
  const saved = bot.execution;
  const localDirectory = saved?.mode === "remote-private" ? saved.localDirectory : saved?.directory;
  const [mode, setMode] = useState<ExecutionTarget["mode"]>(saved?.mode ?? "local");
  const [directory, setDirectory] = useState(localDirectory ?? "");
  const [hostId, setHostId] = useState(saved?.mode === "remote-private" ? saved.hostId : "");
  const [workspaceId, setWorkspaceId] = useState(saved?.mode === "remote-private" ? saved.workspaceId : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [directoryResult, setDirectoryResult] = useState<{ api: ExecutionApi; entries: Workspace[] | null } | null>(null);
  const remote = mode === "remote-private";
  const remoteSummary = hosts.find((host) => host.serverId === hostId);
  const status = remoteSummary?.status;
  const api: ExecutionApi | null = useMemo(() => remote
    ? onlineExecutionHost(execution.owner.id, hostId, remoteSummary, getPaseoClient) : localApi,
  [remote, execution.owner.id, hostId, status, localApi]);
  const available = directoryResult?.api === api ? directoryResult.entries : undefined;
  const targetChanged = remote ? saved?.mode !== "remote-private" || saved.hostId !== hostId || saved.workspaceId !== workspaceId
    : saved?.mode === "remote-private" || directory !== (saved?.directory ?? "");

  useEffect(() => {
    if (!api) return;
    let active = true;
    void listExecutionWorkspaces(api, remote).then(
      (entries) => { if (active) setDirectoryResult({ api, entries }); },
      () => { if (active) setDirectoryResult({ api, entries: null }); },
    );
    return () => { active = false; };
  }, [api, remote]);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      if (remote) {
        if (!api) throw new Error(REMOTE_EXECUTION_OFFLINE);
        if (!available?.some((entry) => entry.id === workspaceId)) throw new Error(REMOTE_WORKSPACE_REQUIRED);
        const agent = saved?.mode === "remote-private" && saved.hostId === hostId ? saved.agent : undefined;
        await onSave({
          mode: "remote-private", hostId, workspaceId,
          ...(agent ? { agent } : {}), ...(localDirectory ? { localDirectory } : {}),
        });
      } else {
        const exact = directory ? (await validate({ directory })).directory : "";
        if (await onSave(exact ? { mode: "local", directory: exact } : { mode: "local" })) setDirectory(exact);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the execution target.");
    } finally {
      setBusy(false);
    }
  };

  const hostOptions = hosts.filter((host) => host.serverId !== execution.owner.id).map((host: PluginHostSummary) => ({
    label: host.status === "online" ? host.label : `${host.label} (${t("Not connected")})`, value: host.serverId,
  }));
  if (hostId && !hostOptions.some(({ value }) => value === hostId)) hostOptions.push({ label: `${hostId} (${t("Not connected")})`, value: hostId });
  const workspaceOptions = (available ?? []).map((entry) => ({
    label: `${entry.title ?? entry.name} · ${entry.workspaceDirectory}`, value: remote ? entry.id : entry.workspaceDirectory!,
  }));
  if (remote && workspaceId && !workspaceOptions.some(({ value }) => value === workspaceId)) {
    workspaceOptions.push({ label: t("Saved workspace (unavailable)"), value: workspaceId });
  }
  return <Section title="Where this bot runs" colors={colors}>
    <Muted colors={colors}>{remote
      ? "Remote hosts receive ordinary private chat messages only. PM, memory, bot instructions, MCP and Composio are not forwarded. Project work, handoffs and routines stay on the plugin host."
      : "Local execution uses the selected plugin host and keeps the bot’s project access. Use the app’s host picker to use a different installation."}</Muted>
    <SettingsCard>
      <SettingsSelect label={t("Execution mode")} value={mode} disabled={busy}
        options={[{ label: t("Plugin host (PM-enabled)"), value: "local" }, { label: t("Remote private chat"), value: "remote-private" }]}
        onValueChange={(value) => { setMode(value === "remote-private" ? value : "local"); setError(null); }} />
      {remote ? <SettingsSelect label={t("Execution host")} value={hostId} disabled={busy}
        options={[{ label: t("Choose a host"), value: "" }, ...hostOptions]}
        onValueChange={(id) => { if (id !== hostId) { setHostId(id); setWorkspaceId(""); setError(null); } }} /> : null}
      <SettingsSelect label={t("Paseo workspace")} value={remote ? workspaceId : workspaceOptions.some(({ value }) => value === directory) ? directory : ""}
        options={[{ label: t(remote ? "Choose a workspace" : "Bot’s default directory"), value: "" }, ...workspaceOptions]}
        disabled={busy || !available?.length}
        onValueChange={(value) => { if (remote) setWorkspaceId(value); else setDirectory(value); setError(null); }} />
    </SettingsCard>
    {!remote ? <Field colors={colors} label="Exact absolute working directory" value={directory} onChangeText={(value) => { setDirectory(value); setError(null); }}
      placeholder="Leave blank for the bot’s default directory" autoCapitalize="none" /> : null}
    {remote && hostId && !api ? <Muted colors={colors}>{REMOTE_EXECUTION_OFFLINE}</Muted> : null}
    {api && available === undefined ? <Muted colors={colors}>Loading workspaces…</Muted> : null}
    {available === null ? <Muted colors={colors}>Could not list workspaces from this host.</Muted> : null}
    {remote && available?.length === 0 ? <Muted colors={colors}>This host has no active workspaces for private chat.</Muted> : null}
    {error ? <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{error}</Text> : null}
    <Button colors={colors} label="Save execution target" compact disabled={busy || !targetChanged || (remote && !available?.some((entry) => entry.id === workspaceId))}
      onPress={() => void save()} />
  </Section>;
}
