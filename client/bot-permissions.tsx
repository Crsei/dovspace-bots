import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { View } from "react-native";
import type { Bot } from "../shared/bot";
import {
  handoffApprovalDecideRpc, handoffApprovalGetRpc, handoffApprovalsListRpc, mcpPermissionId, preapprovableMcpTools, type HandoffApprovalView,
} from "../shared/bot-permissions";
import type { RpcInput } from "@getpaseo/plugin";
import type { WorkScope } from "../shared/work-scope";
import { Button, Card, Chip, Muted, Row, Section, Text, type Colors } from "./ui";

const contactPolicies = [["ask", "Ask each time"], ["allow", "Allow directly"], ["off", "Block"]] as const;

export function BotPermissions({ bot, colors, onSave }: {
  bot: Bot;
  colors: Colors;
  onSave(next: Bot): Promise<void>;
}) {
  const paseo = usePaseo();
  const [refresh, setRefresh] = useState(0);
  const [status, setStatus] = useState<{
    provider: string; endpoint: boolean; injection: boolean; providerEnabled: boolean; disabledTools: string[];
  } | null>(null);
  const [hostError, setHostError] = useState<"load" | "save" | null>(null);
  const [changingHost, setChangingHost] = useState(false);
  useEffect(() => {
    let active = true;
    setHostError(null);
    void paseo.config.get().then(({ config }) => {
      const policy = config.providers[bot.provider]?.paseoTools;
      if (active) setStatus({
        provider: bot.provider, endpoint: config.mcp.enabled !== false, injection: config.mcp.injectIntoAgents,
        providerEnabled: policy?.enabled !== false, disabledTools: policy?.disabledTools ?? [],
      });
    }, () => { if (active) { setStatus(null); setHostError("load"); } });
    return () => { active = false; };
  }, [paseo, bot.provider, refresh]);
  const changeHost = async (kind: "host" | "provider", enabled: boolean) => {
    setChangingHost(true);
    setHostError(null);
    try {
      await paseo.config.patch(kind === "host" ? { mcp: { injectIntoAgents: enabled } }
        : { providers: { [bot.provider]: { paseoTools: { enabled } } } });
      setStatus(null);
      setRefresh((n) => n + 1);
    } catch { setHostError("save"); }
    finally { setChangingHost(false); }
  };
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const save = async (next: Bot) => {
    setSaving(true);
    setSaveError(false);
    try { await onSave(next); }
    catch { setSaveError(true); }
    finally { setSaving(false); }
  };
  const host = status?.provider === bot.provider ? status : null;
  const grants = bot.alwaysAllow ?? [];
  const catalogue = preapprovableMcpTools.map(mcpPermissionId);
  const editable = bot.provider === "claude";
  const setGrant = (id: string, enabled: boolean) => save({ ...bot, alwaysAllow: enabled ? [...grants, id] : grants.filter((grant) => grant !== id) });
  return <View style={{ gap: 14 }}>
    <Section title="Bot delegation" colors={colors}>
      <Muted colors={colors}>Applies to Dovspace Bot handoffs only. Provider and PM permissions are separate.</Muted>
      <Row>{contactPolicies.map(([policy, label]) => <Chip key={policy} label={label} colors={colors}
        selected={bot.contactBots === policy} onPress={() => { if (!saving && bot.contactBots !== policy) void save({ ...bot, contactBots: policy }); }} />)}</Row>
    </Section>
    <Section title="Paseo tools" colors={colors}>
      {hostError === "load" && <Muted colors={colors}>Could not load Paseo tool settings</Muted>}
      {!host && !hostError && <Muted colors={colors}>Loading…</Muted>}
      {host && <>
        <Text style={{ color: colors.foreground, fontWeight: "600" }}>{host.endpoint && host.injection && host.providerEnabled ? "Available to agents" : "Unavailable to agents"}</Text>
        <Row><Muted colors={colors}>Host MCP endpoint</Muted><Muted colors={colors}>{host.endpoint ? "Enabled" : "Disabled"}</Muted></Row>
        <Row><Muted colors={colors}>Host agent injection</Muted><Muted colors={colors}>{host.injection ? "Enabled" : "Disabled"}</Muted></Row>
        <Row><Muted colors={colors}>Provider Paseo tools</Muted><Muted colors={colors}>{host.providerEnabled ? "Enabled" : "Disabled"}</Muted></Row>
        {host.disabledTools.length > 0 && <><Muted colors={colors}>Provider-disabled tools</Muted><Text translate={false} style={{ color: colors.foreground }}>{host.disabledTools.join(", ")}</Text></>}
        {!host.endpoint && <Muted colors={colors}>Enable the MCP endpoint in the host configuration first.</Muted>}
        <Muted colors={colors}>These changes affect other agents on this host, not just this bot.</Muted>
        <Row>
          <Button colors={colors} compact tone="secondary" disabled={changingHost || !host.endpoint}
            label={host.injection ? "Disable injection for this host" : "Enable injection for this host"}
            onPress={() => void changeHost("host", !host.injection)} />
          <Button colors={colors} compact tone="secondary" disabled={changingHost}
            label={host.providerEnabled ? "Disable for this provider on this host" : "Enable for this provider on this host"}
            onPress={() => void changeHost("provider", !host.providerEnabled)} />
        </Row>
      </>}
      {hostError === "save" && <Muted colors={colors}>Could not save permissions</Muted>}
    </Section>
    <Section title="Preapproved MCP tools" colors={colors}>
      <Muted colors={colors}>{editable ? "Claude only; these exact tools skip provider prompts, not PM or handoff approval."
        : "This provider does not expose a supported live MCP preapproval hook."}</Muted>
      {(editable ? [...new Set([...catalogue, ...grants])] : [...new Set(grants)]).map((id) => {
        const authorised = grants.includes(id);
        return <Row key={id}>
          <Text translate={false} style={{ color: colors.foreground, flexShrink: 1 }}>{id}</Text>
          <Button label={authorised ? "Revoke" : "Preapprove"} colors={colors} compact tone="secondary" disabled={saving}
            onPress={() => void setGrant(id, !authorised)} />
        </Row>;
      })}
      <Muted colors={colors}>Shell approval rules are managed by the provider; the Paseo plugin SDK does not expose rule management.</Muted>
    </Section>
    {saveError && <Muted colors={colors}>Could not save permissions</Muted>}
  </View>;
}

const approvalStatus = {
  pending: "Waiting for approval",
  rejected: "Handoff rejected",
  expired: "Handoff approval expired",
  dispatched: "Handoff dispatched",
  dispatching: "Dispatch unconfirmed; do not repeat this request.",
};

export function HandoffApprovalCard({ approvalId, colors }: { approvalId: string; colors: Colors }) {
  const get = useRpc(handoffApprovalGetRpc);
  const decide = useRpc(handoffApprovalDecideRpc);
  const [refresh, setRefresh] = useState(0);
  const [failed, setFailed] = useState(false);
  const [error, setError] = useState("");
  const [deciding, setDeciding] = useState(false);
  const [saved, setSaved] = useState<HandoffApprovalView | null>(null);
  const approval = saved?.approvalId === approvalId ? saved : null;
  useEffect(() => {
    let active = true;
    const load = () => void get({ approvalId }).then((value) => {
      if (active) { setSaved(value); setFailed(false); }
    }, () => { if (active) setFailed(true); });
    load();
    const timer = approval?.status === "pending" && !deciding ? setInterval(load, 10_000) : undefined;
    return () => { active = false; clearInterval(timer); };
  }, [get, approvalId, approval?.status, deciding, refresh]);
  const change = async (decision: "approve" | "reject") => {
    setDeciding(true);
    setError("");
    try { setSaved(await decide({ approvalId, decision })); }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { setDeciding(false); }
  };
  return <Card colors={colors}>
    <Text style={{ color: colors.foreground, fontWeight: "700" }}>Handoff approval</Text>
    {failed && <Muted colors={colors}>Could not load handoff approval</Muted>}
    {!approval && !failed && <Muted colors={colors}>Loading…</Muted>}
    {approval && <>
      <Muted colors={colors}>{approvalStatus[approval.status]}</Muted>
      <Row><Muted colors={colors}>From bot</Muted><Text translate={false} style={{ color: colors.foreground }}>{approval.requesterName}</Text></Row>
      <Row><Muted colors={colors}>To bot</Muted><Text translate={false} style={{ color: colors.foreground }}>{approval.targetName}</Text></Row>
      <Row><Muted colors={colors}>PM workspace</Muted><Text translate={false} style={{ color: colors.foreground }}>{approval.scope.workspaceId}</Text></Row>
      {approval.scope.projectIds.length > 0 && <Row><Muted colors={colors}>Projects</Muted><Text translate={false} style={{ color: colors.foreground }}>{approval.scope.projectIds.join(", ")}</Text></Row>}
      <Row><Muted colors={colors}>{approval.followUpChatId ? "Follow-up chat" : "New chat"}</Muted>
        {(approval.followUpChatId || approval.resultChatId) && <Text translate={false} style={{ color: colors.foreground }}>{approval.followUpChatId ?? approval.resultChatId}</Text>}</Row>
      <Row><Muted colors={colors}>Notify requesting chat</Muted><Muted colors={colors}>{approval.notify ? "Yes" : "No"}</Muted></Row>
      <Text translate={false} selectable style={{ color: colors.foreground }}>{approval.message}</Text>
      {approval.status === "pending" && !failed && <Row>
        <Button label="Approve handoff" colors={colors} compact disabled={deciding} onPress={() => void change("approve")} />
        <Button label="Reject handoff" colors={colors} compact tone="secondary" disabled={deciding} onPress={() => void change("reject")} />
      </Row>}
    </>}
    {error && <Text translate={false} style={{ color: colors.foreground }}>{error}</Text>}
    {(failed || approval?.status === "dispatching") && <Button label="Refresh approval" colors={colors} compact tone="secondary" onPress={() => setRefresh((n) => n + 1)} />}
  </Card>;
}

function SavedApprovals({ origin, colors, signal }: { origin: RpcInput<typeof handoffApprovalsListRpc>; colors: Colors; signal?: number }) {
  const list = useRpc(handoffApprovalsListRpc);
  const [approvals, setApprovals] = useState<Array<{ approvalId: string }>>([]);
  const [failed, setFailed] = useState(false);
  const agentId = "agentId" in origin ? origin.agentId : null;
  const scope = "scope" in origin ? origin.scope : null;
  useEffect(() => {
    let active = true, loading = false;
    const load = async () => {
      if (loading) return;
      loading = true;
      try {
        const result = await list(scope ? { scope } : { agentId: agentId! });
        if (active) { setApprovals(result.approvals); setFailed(false); }
      } catch {
        if (active) setFailed(true);
      } finally { loading = false; }
    };
    void load();
    const timer = setInterval(() => void load(), 5_000);
    return () => { active = false; clearInterval(timer); };
  }, [list, agentId, scope, signal]);
  if (failed) return <Muted colors={colors}>Could not load handoff approvals</Muted>;
  if (!approvals.length) return null;
  const cards = <Section title="A handoff is waiting for approval" colors={colors}>
    {approvals.map(({ approvalId }) => <HandoffApprovalCard key={approvalId} approvalId={approvalId} colors={colors} />)}
  </Section>;
  return scope ? <ScrollView style={{ flexGrow: 0, maxHeight: 320 }} contentContainerStyle={{ padding: 8 }}>{cards}</ScrollView> : cards;
}

export function SavedHandoffApprovals({ agentId, colors, signal }: { agentId: string; colors: Colors; signal?: number }) {
  return <SavedApprovals origin={{ agentId }} colors={colors} signal={signal} />;
}

export function SavedTeamHandoffApprovals({ scope, colors, signal }: { scope: WorkScope; colors: Colors; signal?: number }) {
  return <SavedApprovals origin={{ scope }} colors={colors} signal={signal} />;
}
