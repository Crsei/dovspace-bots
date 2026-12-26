import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { botsConnectionStatusRpc, type BotsConnectionStatus } from "../shared/rpc";
import { Button, Card, Muted, Row, Section, Text, type Colors } from "./ui";

const STATUS_LABEL = {
  connected: "Project service connected",
  "not-configured": "Project service not configured",
  "missing-url": "PM credentials have no server address",
  "invalid-url": "PM server address is invalid",
  "auth-failed": "PM authentication failed",
  "invalid-response": "PM did not return a valid session",
  unavailable: "Project service unavailable. Saved conversations are still available.",
} satisfies Record<BotsConnectionStatus["state"], string>;

const STATUS_HINT: Partial<Record<BotsConnectionStatus["state"], string>> = {
  "missing-url": "Set PM_INTEGRATION_BASE_URL on the daemon. Credentials are never sent to the fallback address.",
  "invalid-url": "Use an HTTP or HTTPS base URL without credentials, a query, or a fragment.",
  "auth-failed": "Check that the daemon credential is current and accepted by this PM server.",
  "invalid-response": "Check that the address points to the PM API and not a sign-in page or proxy error page.",
  unavailable: "Check that PM is running and reachable from this Paseo host.",
};

export function PmConnectionSettings({ theme }: PluginSurfaceProps) {
  return <PmConnectionPanel colors={theme.colors} />;
}

export function PmConnectionPanel({ colors }: { colors: Colors }) {
  const probe = useRpc(botsConnectionStatusRpc);
  const [status, setStatus] = useState<BotsConnectionStatus | null>();
  const checking = status === undefined;

  useEffect(() => {
    if (!checking) return;
    let active = true;
    void probe({}).then(
      (result) => { if (active) setStatus(result); },
      () => { if (active) setStatus(null); },
    );
    return () => { active = false; };
  }, [checking, probe]);

  const hint = status && STATUS_HINT[status.state];
  return (
    <View style={{ gap: 16 }}>
      <Section title="Connection status" colors={colors}>
        <Card colors={colors}>
          {status ? (
            <>
              <Text accessibilityLiveRegion="polite" style={{ color: status.state === "connected" ? colors.statusSuccess : colors.statusWarning, fontWeight: "600" }}>
                {STATUS_LABEL[status.state]}
              </Text>
              {hint ? <Muted colors={colors}>{hint}</Muted> : null}
              {status.transport ? (
                <Muted colors={colors}>{status.transport === "local" ? "Local PM (same-user socket)" : "Remote PM (daemon credential)"}</Muted>
              ) : null}
              {status.origin ? (
                <View style={{ gap: 2 }}>
                  <Muted colors={colors}>{status.source === "daemon" ? "Server origin (daemon environment)" : "Server origin (plugin fallback)"}</Muted>
                  <Text selectable translate={false} style={{ color: colors.foreground }}>{status.origin}</Text>
                </View>
              ) : null}
              <Muted colors={colors}>{status.scheduler ? "Automatic tasks available" : "Automatic tasks paused"}</Muted>
            </>
          ) : null}
          {status === null ? (
            <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Check the host connection and try again.</Text>
          ) : null}
          <Row><Button label={checking ? "Checking PM…" : "Check connection"} colors={colors} compact disabled={checking} onPress={() => setStatus(undefined)} /></Row>
        </Card>
      </Section>
      <Section title="Configure on the Paseo host" colors={colors}>
        <Card colors={colors}>
          <Text style={{ color: colors.foreground }}>Local development</Text>
          <Muted colors={colors}>Run the PM development stack on the same machine and as the same OS user as the daemon. It is discovered automatically.</Muted>
          <Text style={{ color: colors.foreground }}>Remote PM</Text>
          <Muted colors={colors}>Set PM_INTEGRATION_BASE_URL and either PM_INTEGRATION_TOKEN or PM_INTEGRATION_COOKIE in the daemon service environment. Restart the daemon to apply environment changes, then check again here.</Muted>
          <Muted colors={colors}>Do not paste credentials into Paseo. This page cannot read or change them.</Muted>
        </Card>
      </Section>
    </View>
  );
}
