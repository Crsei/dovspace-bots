import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { ComposioToolkit, composioAccountsRpc, composioConnectRpc, composioDisconnectRpc, composioGrantsRpc, composioSetGrantRpc, composioToolsRpc, type ComposioAccount, type ComposioGrant } from "../shared/composio";
import { Button, Card, Field, Text, type Colors } from "./ui";

const failure = "Composio could not complete the request. Check the host setup and try again.";
const statusLabels = { active: "Connected", pending: "Waiting for sign-in", unavailable: "Unavailable" } as const;

export function ComposioConnections({ colors }: { colors: Colors }) {
  const list = useRpc(composioAccountsRpc);
  const connect = useRpc(composioConnectRpc);
  const disconnect = useRpc(composioDisconnectRpc);
  const [data, setData] = useState<{ configured: boolean; accounts: ComposioAccount[] }>();
  const [toolkit, setToolkit] = useState("");
  const [link, setLink] = useState<{ url: string; accountId: string }>();
  const [confirm, setConfirm] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    setError(false);
    void list({}).then((result) => { if (current) setData(result); }, () => { if (current) setError(true); });
    return () => { current = false; };
  }, [list, revision]);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(false);
    try { await action(); } catch { setError(true); } finally { setBusy(false); }
  };
  const parsed = ComposioToolkit.safeParse(toolkit.trim().toLowerCase());
  return <Card colors={colors}>
    <Text style={{ color: colors.foreground, fontWeight: "700" }}>Composio connections</Text>
    <Text style={{ color: colors.foregroundMuted }}>Connect accounts here, then grant individual tools in each bot’s settings.</Text>
    {data?.configured === false ? <Text style={{ color: colors.foregroundMuted }}>Composio is not configured on this host.</Text> : null}
    {!data && !error ? <Text style={{ color: colors.foregroundMuted }}>Loading Composio accounts…</Text> : null}
    {data?.configured && <>
      <Field label="Toolkit slug" placeholder="e.g. gmail" value={toolkit} onChangeText={setToolkit} colors={colors} autoCapitalize="none" />
      <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
        <Button label="Create sign-in link" colors={colors} disabled={busy || !parsed.success} onPress={() => {
          if (!parsed.success) return;
          void run(async () => { setLink(await connect({ toolkit: parsed.data })); setRevision((value) => value + 1); });
        }} />
        {link && <Button label="Open Composio sign-in" colors={colors} tone="secondary" disabled={busy} onPress={() => {
          void run(async () => { await openExternalUrl(link.url); });
        }} />}
      </View>
      {link && <Text style={{ color: colors.foregroundMuted }}>After signing in, refresh the account list.</Text>}
      {data.accounts.length === 0 && <Text style={{ color: colors.foregroundMuted }}>No connected accounts.</Text>}
      {data.accounts.map((account) => <Card key={account.id} colors={colors}>
        <Text translate={false} selectable style={{ color: colors.foreground }}>{account.toolkit} · {account.id}</Text>
        <Text style={{ color: colors.foregroundMuted }}>{statusLabels[account.status]}</Text>
        {confirm === account.id ? <>
          <Text style={{ color: colors.foregroundMuted }}>This removes the account from every bot and requests revocation at the provider.</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            <Button label="Cancel" colors={colors} tone="secondary" disabled={busy} onPress={() => setConfirm(undefined)} />
            <Button label="Revoke and delete" colors={colors} tone="danger" disabled={busy} onPress={() => {
              void run(async () => {
                await disconnect({ accountId: account.id });
                if (link?.accountId === account.id) setLink(undefined);
                setConfirm(undefined);
                setRevision((value) => value + 1);
              });
            }} />
          </View>
        </> : <Button label="Disconnect account" colors={colors} tone="secondary" disabled={busy} onPress={() => setConfirm(account.id)} />}
      </Card>)}
    </>}
    <Button label="Refresh accounts" colors={colors} tone="secondary" disabled={busy} onPress={() => setRevision((value) => value + 1)} />
    {error && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{failure}</Text>}
  </Card>;
}

export function BotComposioAccess({ botId, colors }: { botId: string; colors: Colors }) {
  return <BotGrants key={botId} botId={botId} colors={colors} />;
}

function BotGrants({ botId, colors }: { botId: string; colors: Colors }) {
  const list = useRpc(composioAccountsRpc);
  const readGrants = useRpc(composioGrantsRpc);
  const readTools = useRpc(composioToolsRpc);
  const setGrant = useRpc(composioSetGrantRpc);
  const [data, setData] = useState<{ configured: boolean; accounts: ComposioAccount[] }>();
  const [grants, setGrants] = useState<ComposioGrant[]>();
  const [selected, setSelected] = useState<string>();
  const [tools, setTools] = useState<{ accountId: string; slugs: string[] }>();
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const accountId = data?.accounts.find((account) => account.id === selected && account.status === "active")?.id;

  useEffect(() => {
    let current = true;
    setError(false);
    void list({}).then((accounts) => { if (current) setData(accounts); }, () => { if (current) setError(true); });
    void readGrants({ botId }).then((result) => { if (current) setGrants(result.grants); }, () => { if (current) setError(true); });
    return () => { current = false; };
  }, [list, readGrants, botId, revision]);
  useEffect(() => {
    if (!accountId) return;
    let current = true;
    void readTools({ accountId }).then((result) => {
      if (current) setTools({ accountId, slugs: result.tools.map((tool) => tool.slug) });
    }, () => { if (current) { setTools(undefined); setError(true); } });
    return () => { current = false; };
  }, [readTools, accountId, revision]);

  const update = async (id: string, tool: string, enabled: boolean) => {
    setBusy(true);
    setError(false);
    try { setGrants((await setGrant({ botId, accountId: id, tool, enabled })).grants); }
    catch { setError(true); } finally { setBusy(false); }
  };
  const active = data?.accounts.filter((account) => account.status === "active") ?? [];
  const catalog = accountId && tools?.accountId === accountId ? tools.slugs : undefined;
  return <Card colors={colors}>
    <Text style={{ color: colors.foreground, fontWeight: "700" }}>Composio tool access</Text>
    <Text style={{ color: colors.foregroundMuted }}>Choose an exact account and tool. New grants take effect the next time the agent opens; removing access blocks subsequent calls immediately.</Text>
    {data?.configured === false && <Text style={{ color: colors.foregroundMuted }}>Composio is not configured on this host.</Text>}
    {data?.configured && active.length === 0 && <Text style={{ color: colors.foregroundMuted }}>No active Composio accounts. Connect an account in plugin settings.</Text>}
    {active.map((account) => <Button key={account.id} colors={colors} tone={account.id === accountId ? "primary" : "secondary"}
      label={`${account.toolkit} · ${account.id}`} disabled={busy} onPress={() => { setSelected(account.id); setSearch(""); setError(false); }} />)}
    {accountId && !catalog && !error && <Text style={{ color: colors.foregroundMuted }}>Loading Composio tools…</Text>}
    {accountId && catalog && grants && <>
      <Field label="Filter tools" value={search} onChangeText={setSearch} colors={colors} autoCapitalize="none" />
      {catalog.filter((slug) => slug.includes(search.trim().toUpperCase())).map((slug) => {
        const granted = grants.some((grant) => grant.accountId === accountId && grant.tool === slug);
        return <View key={slug} style={{ gap: 4 }}>
          <Text translate={false} style={{ color: colors.foreground }}>{slug}</Text>
          <Button label={granted ? "Remove tool grant" : "Grant tool"} colors={colors} tone={granted ? "secondary" : "primary"} disabled={busy} onPress={() => { void update(accountId, slug, !granted); }} />
        </View>;
      })}
    </>}
    {!!grants?.length && <>
      <Text style={{ color: colors.foreground, fontWeight: "700" }}>Current Composio grants</Text>
      {grants.map((grant) => <View key={`${grant.accountId}:${grant.tool}`} style={{ gap: 4 }}>
        <Text translate={false} style={{ color: colors.foreground }}>{grant.tool} · {grant.accountId}</Text>
        <Button label="Remove tool grant" colors={colors} tone="secondary" disabled={busy} onPress={() => { void update(grant.accountId, grant.tool, false); }} />
      </View>)}
    </>}
    <Button label="Refresh Composio access" colors={colors} tone="secondary" disabled={busy} onPress={() => { setTools(undefined); setRevision((value) => value + 1); }} />
    {error && <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{failure}</Text>}
  </Card>;
}
