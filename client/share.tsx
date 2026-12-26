import { useRpc } from "@getpaseo/plugin/client";
import { copyText } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { View } from "react-native";
import type { Bot, BotSettingsValues } from "../shared/bot";
import { botsShareExportRpc, botsShareImportRpc } from "../shared/rpc";
import { Button, Field, Muted, Row, Section, Text, type Colors } from "./ui";

export function BotSharePanel({
  bot,
  values,
  colors,
  saveBots,
  onImported,
}: {
  bot: Bot;
  values: BotSettingsValues;
  colors: Colors;
  saveBots(bots: Bot[], patch?: Partial<BotSettingsValues>): Promise<boolean>;
  onImported(botId: string): void;
}) {
  const exportRpc = useRpc(botsShareExportRpc);
  const importRpc = useRpc(botsShareImportRpc);
  const [includeMemory, setIncludeMemory] = useState(false);
  const [json, setJson] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"export" | "import" | null>(null);

  const exportBot = async () => {
    setBusy("export");
    setError(null);
    setNotice(null);
    try {
      const result = await exportRpc({ botId: bot.id, includeMemory });
      await copyText(result.json);
      setNotice(`Copied ${bot.name}.${includeMemory ? " Memory is included; review it before sharing." : " Memory was left out."}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  const importBot = async () => {
    setBusy("import");
    setError(null);
    setNotice(null);
    try {
      const result = await importRpc({ json });
      if (await saveBots([...values.bots, result.bot])) {
        setJson("");
        onImported(result.bot.id);
        setNotice(`Added ${result.bot.name}. Its PM scope is empty and routines are paused.`);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(null);
    }
  };

  return (
    <View style={{ gap: 14 }}>
      <Section title={`Export ${bot.name}`} colors={colors}>
        <Muted colors={colors}>
          paseo-bots compatible. Never includes PM scope, write policy, credentials, chats, tokens or cookies.
          Imported bots must choose a PM workspace again.
        </Muted>
        <Row>
          <Button
            label={includeMemory ? "Include memory: on" : "Include memory: off"}
            colors={colors}
            compact
            tone={includeMemory ? "primary" : "secondary"}
            onPress={() => setIncludeMemory((value) => !value)}
          />
          <Button label={busy === "export" ? "Copying…" : "Copy bot file"} colors={colors} compact disabled={busy !== null} onPress={() => void exportBot()} />
        </Row>
      </Section>
      <Section title="Import a bot" colors={colors}>
        <Muted colors={colors}>
          Paste a paseo-bots bot file. The import creates a new bot; it never overwrites this one and never trusts an
          exported PM scope or write policy.
        </Muted>
        <Field label="Bot file JSON" value={json} onChangeText={setJson} colors={colors} multiline minHeight={140} placeholder='{"format":"paseo-bots",…}' />
        <Row>
          <Button label={busy === "import" ? "Adding…" : "Add imported bot"} colors={colors} compact disabled={busy !== null || !json.trim()} onPress={() => void importBot()} />
        </Row>
      </Section>
      {notice ? <Text style={{ color: colors.statusSuccess }}>{notice}</Text> : null}
      {error ? <Text style={{ color: colors.statusDanger }}>{error}</Text> : null}
    </View>
  );
}
