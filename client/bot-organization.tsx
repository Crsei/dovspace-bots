import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { View } from "react-native";
import { privateCodeCopy } from "../shared/templates";
import type { Bot, BotSettingsValues } from "../shared/bot";
import { botsShareExportRpc, botsShareImportRpc } from "../shared/rpc";
import { localizePhrase, messages } from "./i18n";
import { botMoveTarget, DEFAULT_LIST_UI, finishBotDuplicate, swapBots, type Direction } from "./organization";
import { Button, Row, Text, type Colors } from "./ui";

export function BotOrganizationActions({ bot, values, colors, saveBots, onOpenBot }: {
  bot: Bot;
  values: BotSettingsValues;
  colors: Colors;
  saveBots(bots: Bot[], patch?: Partial<BotSettingsValues>): Promise<boolean>;
  onOpenBot(id: string): void;
}) {
  const { locale } = useTranslation(messages);
  const exportBot = useRpc(botsShareExportRpc);
  const importBot = useRpc(botsShareImportRpc);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ message: string; error?: boolean } | null>(null);
  const ui = values.ui ?? DEFAULT_LIST_UI;
  const manual = ui.botOrder === "manual";
  const up = manual ? botMoveTarget(values.bots, values.teams, bot, -1) : undefined;
  const down = manual ? botMoveTarget(values.bots, values.teams, bot, 1) : undefined;
  const run = async (operation: () => Promise<void>, error: string) => {
    setBusy(true);
    setFeedback(null);
    try {
      await operation();
    } catch {
      setFeedback({ message: error, error: true });
    } finally {
      setBusy(false);
    }
  };
  const move = (direction: Direction) => {
    const target = direction === -1 ? up : down;
    if (!target) return;
    void run(async () => {
      if (!await saveBots(swapBots(values.bots, bot, target))) throw new Error();
    }, "Could not update organization.");
  };

  return (
    <View style={{ gap: 4 }}>
      <Row>
        <Button colors={colors} tone="secondary" compact label="Copy assistant ID" disabled={busy} onPress={() => void run(async () => {
          await copyText(bot.id);
          setFeedback({ message: "Assistant ID copied" });
        }, "Could not copy assistant ID.")} />
        <Button colors={colors} tone="secondary" compact label="Duplicate assistant" disabled={busy} onPress={() => void run(async () => {
          const { json } = await exportBot({ botId: bot.id, includeMemory: false });
          const imported = await importBot({ json });
          if (values.bots.some((entry) => entry.id === imported.bot.id)) throw new Error();
          const duplicate = privateCodeCopy(bot, finishBotDuplicate(imported.bot, values.bots, localizePhrase("Copy", locale)));
          const assigned = new Set(bot.skillIds);
          for (const skill of values.library?.skills ?? []) {
            if (skill.enabled && assigned.has(skill.id) && !duplicate.skillIds.includes(skill.id)) duplicate.skillIds.push(skill.id);
          }
          if (!await saveBots([...values.bots, duplicate])) throw new Error();
          onOpenBot(duplicate.id);
        }, "Could not duplicate assistant.")} />
        <Button colors={colors} tone="secondary" compact label={manual ? "Assistant order: Manual" : "Assistant order: Name"} disabled={busy}
          onPress={() => void run(async () => {
            if (!await saveBots(values.bots, { ui: { ...ui, botOrder: manual ? "name" : "manual" } })) throw new Error();
          }, "Could not update organization.")} />
        <Button colors={colors} tone="secondary" compact label="Move assistant up" disabled={busy || !up} onPress={() => move(-1)} />
        <Button colors={colors} tone="secondary" compact label="Move assistant down" disabled={busy || !down} onPress={() => move(1)} />
      </Row>
      {feedback ? <Text style={{ color: feedback.error ? colors.statusDanger : colors.statusSuccess }}>{feedback.message}</Text> : null}
    </View>
  );
}
