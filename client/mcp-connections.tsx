import { openExternalUrl, useRpc } from "@getpaseo/plugin/client";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { useCallback, useEffect, useRef, useState } from "react";
import { mcpConnectionsAssignRpc, mcpConnectionsListRpc, mcpConnectionsOAuthRpc, mcpConnectionsRemoveRpc, mcpConnectionsSaveRpc,
  mcpConnectionsTestRpc, McpConnectionDraftSchema, McpHeadersSchema, type McpConnectionDraft, type McpConnectionView } from "../shared/mcp-connections";
import { Button, Card, Chip, Field, Muted, Pre, Row, Section, Text, type Colors } from "./ui";

type List = RpcOutput<typeof mcpConnectionsListRpc>;
type OAuth = RpcOutput<typeof mcpConnectionsOAuthRpc>;
type Save = RpcInput<typeof mcpConnectionsSaveRpc>;
type Test = RpcOutput<typeof mcpConnectionsTestRpc>;
type Kind = McpConnectionDraft["transport"]["type"];
type Auth = "none" | "headers" | "oauth";
const transportNames: Record<Kind, string> = { http: "Streamable HTTP", sse: "Legacy SSE", stdio: "Host command (stdio)" };
const authNames: Record<Auth, string> = { none: "No authentication", headers: "API-key headers", oauth: "OAuth" };
const statusNames: Record<McpConnectionView["status"], string> = { ready: "Ready", "credentials-needed": "Credentials needed", "operator-disabled": "Disabled by daemon operator" };

function useConnections(botId?: string) {
  const list = useRpc(mcpConnectionsListRpc);
  const [data, setData] = useState<List | null>(null);
  const [error, setError] = useState("");
  const generation = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++generation.current;
    setError("");
    try {
      const data = await list(botId ? { botId } : {});
      if (generation.current === request) setData(data);
    } catch (error) {
      if (generation.current === request) setError(error instanceof Error ? error.message : "MCP request failed.");
    }
  }, [botId, list]);
  useEffect(() => { setData(null); void refresh(); return () => { generation.current++; }; }, [refresh]);
  return { data, error, refresh };
}

function useMcpAction() {
  const lock = useRef(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  return { error, busy, async run(action: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError("");
    try { await action(); }
    catch (error) { setError(error instanceof Error ? error.message : "MCP request failed."); }
    finally { lock.current = false; setBusy(false); }
  } };
}

function McpError({ error, colors }: { error: string; colors: Colors }) {
  return error ? <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{error}</Text> : null;
}

function ConnectionSummary({ entry, colors }: { entry: McpConnectionView; colors: Colors }) {
  return <>
    <Text translate={false} style={{ color: colors.foreground, fontWeight: "700" }}>{entry.name}</Text>
    <Muted colors={colors}>{transportNames[entry.transport.type]} · {statusNames[entry.status]}</Muted>
  </>;
}

function ConnectionForm({ entry, commands, colors, saving, onCancel, onSave }: {
  entry?: McpConnectionView; commands: string[]; colors: Colors; saving: boolean; onCancel: () => void; onSave: (input: Save) => void;
}) {
  const transport = entry?.transport;
  const remote = transport?.type !== "stdio" ? transport : undefined;
  const [name, setName] = useState(entry?.name ?? "");
  const [kind, setKind] = useState<Kind>(transport?.type ?? "http");
  const [url, setUrl] = useState(remote?.url ?? "");
  const [auth, setAuth] = useState<Auth>(remote?.auth.kind ?? "none");
  const [issuer, setIssuer] = useState(remote?.auth.kind === "oauth" ? remote.auth.issuer : "");
  const [operatorId, setOperatorId] = useState(transport?.type === "stdio" ? transport.operatorId : commands[0] ?? "");
  const [pairs, setPairs] = useState([{ key: 0, name: "", value: "" }]);
  const nextHeader = useRef(1);
  const [error, setError] = useState("");
  const changePair = (key: number, field: "name" | "value", text: string) => setPairs((items) => items.map((item) => item.key === key ? { ...item, [field]: text } : item));
  const submit = () => {
    const draft = McpConnectionDraftSchema.safeParse({ name, transport: kind === "stdio" ? { type: kind, operatorId } : { type: kind, url,
      auth: auth === "oauth" ? { kind: auth, issuer } : { kind: auth } } });
    if (!draft.success) { setError("Enter a name and the required MCP connection fields."); return; }
    const provided = pairs.filter((pair) => pair.name.trim() || pair.value);
    const headers = kind !== "stdio" && auth === "headers" && provided.length > 0
      ? McpHeadersSchema.safeParse(Object.fromEntries(provided.map(({ name, value }) => [name.trim().toLowerCase(), value]))) : null;
    if (headers && (!headers.success || Object.keys(headers.data).length !== provided.length)) {
      setError("Enter unique authorization or API-key header names and values."); return;
    }
    setError("");
    onSave({ id: entry?.id, draft: draft.data, ...(headers?.success ? { headers: headers.data } : {}) });
  };
  return <Card colors={colors}>
    <Field label="Connection name" colors={colors} value={name} onChangeText={setName} />
    <Row>{(["http", "sse", ...(commands.length || kind === "stdio" ? ["stdio"] : [])] as Kind[]).map((option) =>
      <Chip key={option} label={transportNames[option]} selected={option === kind} colors={colors} onPress={() => setKind(option)} />)}</Row>
    {kind === "stdio" ? <>
      <Muted colors={colors}>Only commands configured by the daemon operator are available. Listing connections never runs a command.</Muted>
      <Row>{commands.map((option) => <Chip key={option} label={option} selected={option === operatorId} colors={colors} onPress={() => setOperatorId(option)} />)}</Row>
    </> : <>
      <Field label="MCP endpoint URL" placeholder="https://example.com/mcp" colors={colors} value={url} onChangeText={setUrl} autoCapitalize="none" />
      {kind === "sse" ? <Muted colors={colors}>Legacy SSE is mounted for Claude bots. Use Streamable HTTP with other providers.</Muted> : null}
      <Row>{(["none", "headers", "oauth"] as Auth[]).map((option) => <Chip key={option} label={authNames[option]} selected={option === auth} colors={colors} onPress={() => setAuth(option)} />)}</Row>
      {auth === "oauth" ? <Field label="OAuth issuer URL" colors={colors} value={issuer} onChangeText={setIssuer} autoCapitalize="none" /> : null}
      {auth === "headers" ? <>
        {remote?.auth.kind === "headers" ? <Muted colors={colors}>Leave headers blank to keep existing credentials for an unchanged endpoint. New headers replace the previous set.</Muted> : null}
        {pairs.map((pair) => <Card key={pair.key} colors={colors}>
          <Field label="Header name" placeholder="authorization" colors={colors} value={pair.name} onChangeText={(text) => changePair(pair.key, "name", text)} autoCapitalize="none" />
          <Field label="Header value" colors={colors} value={pair.value} onChangeText={(text) => changePair(pair.key, "value", text)} autoCapitalize="none" secure />
          {pairs.length > 1 ? <Button label="Remove header" colors={colors} tone="secondary" compact disabled={saving} onPress={() => setPairs((items) => items.filter((item) => item.key !== pair.key))} /> : null}
        </Card>)}
        <Button label="Add header" colors={colors} tone="secondary" compact disabled={saving || pairs.length >= 8} onPress={() => {
          const key = nextHeader.current++;
          setPairs((items) => [...items, { key, name: "", value: "" }]);
        }} />
      </> : null}
    </>}
    <McpError error={error} colors={colors} />
    <Row><Button label="Save connection" colors={colors} compact disabled={saving} onPress={submit} />
      <Button label="Cancel" colors={colors} compact tone="secondary" disabled={saving} onPress={onCancel} /></Row>
  </Card>;
}

async function openAuthorization(url: string) {
  // The daemon additionally verifies the exact configured issuer and network policy.
  if (!/^https:\/\//.test(url) && !/^http:\/\/(?:127\.0\.0\.1|\[::1\])(?::\d{1,5})?\//.test(url)) throw new Error("The OAuth browser URL was refused.");
  await openExternalUrl(url);
}

function ConnectionOAuth({ entry, colors, refresh }: { entry: McpConnectionView; colors: Colors; refresh: () => Promise<void> }) {
  const oauth = useRpc(mcpConnectionsOAuthRpc);
  const action = useMcpAction();
  const [state, setState] = useState<OAuth | null>(null);
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [callback, setCallback] = useState("");
  const [manual, setManual] = useState(false);
  const [initialError, setInitialError] = useState("");
  const { id } = entry;
  useEffect(() => {
    let active = true;
    void oauth({ id, action: "status" }).then((result) => { if (active) setState(result); }, (error: unknown) => {
      if (active) setInitialError(error instanceof Error ? error.message : "MCP request failed.");
    });
    return () => { active = false; };
  }, [id, oauth]);
  const invoke = (args: RpcInput<typeof mcpConnectionsOAuthRpc>, open = false) => void action.run(async () => {
    const next = await oauth(args);
    setInitialError(""); setState(next); setSecret(""); setCallback("");
    await refresh();
    if (open && next.authorizationUrl) await openAuthorization(next.authorizationUrl);
  });
  const connected = state?.connected ?? entry.status === "ready";
  return <Section title="OAuth authorization" colors={colors}>
    <Muted colors={colors}>{connected ? "Connected" : "Not connected"}</Muted>
    <McpError error={action.error || initialError} colors={colors} />
    <Row><Button label="Refresh OAuth status" colors={colors} compact tone="secondary" disabled={action.busy} onPress={() => invoke({ id, action: "status" })} />
      {!state?.authorizationUrl ? <Button colors={colors} label={connected ? "Reconnect with OAuth" : "Connect with OAuth"} compact disabled={action.busy} onPress={() =>
        invoke({ id, action: "begin", ...(manual && clientId.trim() ? { clientId: clientId.trim() } : {}), ...(manual && secret ? { clientSecret: secret } : {}) }, true)} /> : null}
      {connected ? <Button label="Disconnect OAuth" colors={colors} compact tone="danger" disabled={action.busy} onPress={() => invoke({ id, action: "disconnect" })} /> : null}</Row>
    {!state?.authorizationUrl ? <>
      <Button label={manual ? "Use dynamic registration" : "Use a registered OAuth client"} colors={colors} compact tone="secondary" disabled={action.busy} onPress={() => {
        setManual(!manual); setSecret("");
      }} />
      {manual ? <>
        {state ? <><Muted colors={colors}>Register this exact redirect URL with the OAuth issuer:</Muted><Pre colors={colors} text={state.redirectUrl} /></> : null}
        <Field label="OAuth client ID" colors={colors} value={clientId} onChangeText={setClientId} autoCapitalize="none" />
        <Field label="OAuth client secret (optional)" colors={colors} value={secret} onChangeText={setSecret} autoCapitalize="none" secure />
      </> : null}
    </> : <>
      <Row><Button label="Open authorization in browser" colors={colors} compact disabled={action.busy} onPress={() => void action.run(() => openAuthorization(state.authorizationUrl!))} />
        <Button label="Cancel sign-in" colors={colors} compact tone="secondary" disabled={action.busy} onPress={() => invoke({ id, action: "cancel" })} /></Row>
      <Muted colors={colors}>If the browser cannot reach the daemon callback, paste the complete URL from its address bar. Otherwise return here and refresh the OAuth status.</Muted>
      <Field label="Complete OAuth callback URL" colors={colors} value={callback} onChangeText={setCallback} autoCapitalize="none" secure />
      <Button label="Finish OAuth sign-in" colors={colors} compact disabled={action.busy || !callback.trim()} onPress={() => invoke({ id, action: "finish", callbackUrl: callback.trim() })} />
    </>}
  </Section>;
}

export function McpConnections({ colors }: { colors: Colors }) {
  const { data, error, refresh } = useConnections();
  const save = useRpc(mcpConnectionsSaveRpc);
  const remove = useRpc(mcpConnectionsRemoveRpc);
  const test = useRpc(mcpConnectionsTestRpc);
  const action = useMcpAction();
  const [selected, setSelected] = useState<string | null>(null);
  const [editor, setEditor] = useState<"new" | "edit" | null>(null);
  const [confirmation, setConfirmation] = useState(false);
  const [result, setResult] = useState<Test | null>(null);
  const entry = data?.items.find(({ id }) => id === selected);
  return <Section title="MCP connections" colors={colors}>
    <Muted colors={colors}>Connections and credentials stay on this daemon. Assign a connection to each bot that should use it.</Muted>
    <McpError error={error || action.error} colors={colors} />
    <Row><Button label="New MCP connection" colors={colors} compact disabled={action.busy} onPress={() => { setSelected(null); setEditor("new"); setConfirmation(false); setResult(null); }} />
      <Button label="Refresh" colors={colors} compact tone="secondary" disabled={action.busy} onPress={() => void refresh()} /></Row>
    {editor ? <ConnectionForm key={editor === "new" ? "new" : entry?.id} entry={editor === "edit" ? entry : undefined} commands={data?.stdio ?? []} colors={colors} saving={action.busy}
      onCancel={() => setEditor(null)} onSave={(input) => void action.run(async () => {
        const saved = await save(input);
        setSelected(saved.id); setEditor(null); setResult(null); await refresh();
      })} /> : null}
    {!data && !error ? <Muted colors={colors}>Loading connections…</Muted> : null}
    {data?.items.length === 0 && !editor ? <Muted colors={colors}>No MCP connections yet.</Muted> : null}
    {!editor ? data?.items.map((item) => <Card colors={colors} key={item.id}>
      <ConnectionSummary entry={item} colors={colors} />
      {item.id === entry?.id ? <>
        <Pre colors={colors} text={item.transport.type === "stdio" ? item.transport.operatorId : item.transport.url} />
        <Row><Button label="Edit connection" colors={colors} compact disabled={action.busy} onPress={() => { setEditor("edit"); setConfirmation(false); }} />
          <Button label="Test connection" colors={colors} compact tone="secondary" disabled={action.busy || item.status !== "ready"} onPress={() => void action.run(async () => {
            setResult(null); setResult(await test({ id: item.id }));
          })} />
          <Button label="Remove connection" colors={colors} compact tone="danger" disabled={action.busy} onPress={() => setConfirmation(true)} />
          <Button label="Close details" colors={colors} compact tone="secondary" disabled={action.busy} onPress={() => { setSelected(null); setConfirmation(false); setResult(null); }} /></Row>
        {confirmation ? <>
          <Muted colors={colors}>Removing this connection revokes it for every assigned bot.</Muted>
          <Row><Button label="Confirm removal" colors={colors} compact tone="danger" disabled={action.busy} onPress={() => void action.run(async () => {
            await remove({ id: item.id }); setSelected(null); setConfirmation(false); await refresh();
          })} />
            <Button label="Cancel" colors={colors} compact tone="secondary" disabled={action.busy} onPress={() => setConfirmation(false)} /></Row>
        </> : null}
        {result ? <>
          <Muted colors={colors}>{result.tools.length ? "MCP tools from the test" : "Connection succeeded. No tools were advertised."}</Muted>
          {result.tools.length ? <Pre colors={colors} text={result.tools.join("\n")} /> : null}
          {result.more ? <Muted colors={colors}>More tools were available than this test displays.</Muted> : null}
        </> : null}
        {item.transport.type !== "stdio" && item.transport.auth.kind === "oauth" ? <ConnectionOAuth entry={item} colors={colors} refresh={refresh} /> : null}
      </> : <Button label="Connection details" colors={colors} compact tone="secondary" disabled={action.busy} onPress={() => {
        setSelected(item.id); setConfirmation(false); setResult(null);
      }} />}
    </Card>) : null}
  </Section>;
}

export function BotMcpConnections({ botId, colors }: { botId: string; colors: Colors }) {
  const { data, error, refresh } = useConnections(botId);
  const assign = useRpc(mcpConnectionsAssignRpc);
  const action = useMcpAction();
  return <Section title="MCP tools for this bot" colors={colors}>
    <Muted colors={colors}>Assigned tools are added on the next bot chat open. Removing an assignment revokes it immediately.</Muted>
    <McpError error={error || action.error} colors={colors} />
    {!data && !error ? <Muted colors={colors}>Loading connections…</Muted> : null}
    {data?.items.length === 0 ? <Muted colors={colors}>Add a connection in MCP connections first.</Muted> : null}
    {data?.items.map((entry) => <Card colors={colors} key={entry.id}>
      <ConnectionSummary entry={entry} colors={colors} />
      <Button label={entry.assigned ? "Remove assignment" : "Assign to bot"} colors={colors} compact tone={entry.assigned ? "danger" : "secondary"}
        disabled={action.busy || (!entry.assigned && entry.status === "operator-disabled")}
        onPress={() => void action.run(async () => { await assign({ id: entry.id, botId, assigned: !entry.assigned }); await refresh(); })} />
    </Card>)}
  </Section>;
}
