import { useTranslation } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { BOT_LABEL } from "../shared/bot";
import { countChatUsage, type BotUsage } from "../shared/bot-usage";
import { REMOTE_EXECUTION_OFFLINE, remotePrivateLabels } from "../shared/execution-target";
import { isExecutionChat, type BotExecution, type ExecutionApi } from "./bot-execution";
import { localizePhrase, messages } from "./i18n";
import { Button, Card, Muted, Row, Section, Text, type Colors } from "./ui";

type AgentPage = Awaited<ReturnType<ExecutionApi["agents"]["list"]>>;

export function BotUsagePanel({ botId, colors, execution }: { botId: string; colors: Colors; execution: BotExecution }) {
  const { api, channel } = execution;
  const remoteOwnerId = execution.remote ? execution.owner.id : null;
  const { locale } = useTranslation(messages);
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{ api: ExecutionApi; channel: string; botId: string; refresh: number; usage: BotUsage | null }>();
  const usage = result?.api === api && result.channel === channel && result.botId === botId && result.refresh === refresh
    ? result.usage : undefined;

  useEffect(() => {
    if (!api) return;
    let active = true;
    const read = async () => {
      const next: BotUsage = { chats: 0, inputTokens: null, outputTokens: null, totalCostUsd: null };
      const labels = remoteOwnerId ? remotePrivateLabels(remoteOwnerId, botId) : { [BOT_LABEL]: botId };
      const visited = new Set<string>();
      let cursor: string | null = null;
      do {
        const page: AgentPage = await api.agents.list({
          filter: { labels, includeArchived: false, includeBackground: true },
          page: { limit: 100, ...(cursor ? { cursor } : {}) },
        });
        if (!active) return;
        for (const { agent } of page.entries) {
          if (isExecutionChat(agent.labels, botId, remoteOwnerId)) countChatUsage(next, agent.lastUsage);
        }
        cursor = page.pageInfo.nextCursor;
        if (cursor) {
          if (visited.has(cursor)) throw new Error("The host repeated a usage page.");
          visited.add(cursor);
        }
      } while (cursor);
      setResult({ api, channel, botId, refresh, usage: next });
    };
    void read().catch(() => { if (active) setResult({ api, channel, botId, refresh, usage: null }); });
    return () => { active = false; };
  }, [api, botId, channel, refresh, remoteOwnerId]);

  const number = new Intl.NumberFormat(locale);
  const dollars = new Intl.NumberFormat(locale, { style: "currency", currency: "USD", maximumFractionDigits: 6 });
  const unknown = localizePhrase("Not reported", locale);
  const metrics = usage ? [
    ["Chats", number.format(usage.chats)],
    ["Input tokens", usage.inputTokens === null ? unknown : number.format(usage.inputTokens)],
    ["Output tokens", usage.outputTokens === null ? unknown : number.format(usage.outputTokens)],
    ["Reported cost", usage.totalCostUsd === null ? unknown : usage.totalCostUsd > 0 && usage.totalCostUsd < 0.000001
      ? `< ${dollars.format(0.000001)}` : dollars.format(usage.totalCostUsd)],
  ] : [];

  return (
    <Section title="Usage" colors={colors}>
      <Muted colors={colors}>Latest reported turn in each non-archived conversation. These are not lifetime totals.</Muted>
      <Card colors={colors}>
        {!api ? <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>{REMOTE_EXECUTION_OFFLINE}</Text>
          : usage === undefined ? <Muted colors={colors}>Loading usage…</Muted>
          : usage === null ? <Text accessibilityRole="alert" style={{ color: colors.statusDanger }}>Could not load usage.</Text> : null}
        {metrics.map(([label, value]) => (
          <Row key={label} style={{ justifyContent: "space-between" }}>
            <Muted colors={colors}>{label}</Muted>
            <Text translate={false} style={{ color: colors.foreground }}>{value}</Text>
          </Row>
        ))}
        <Row><Button label="Refresh" colors={colors} compact tone="secondary" disabled={usage === undefined}
          onPress={() => setRefresh((value) => value + 1)} /></Row>
      </Card>
    </Section>
  );
}
