import type { PluginClientContext, PluginSidebarItemProps, PluginScreenProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { messages } from "./client/i18n";
import { BotsScreen } from "./client/screen";
import { useRiskInbox } from "./client/risk-inbox";
import { IconButton } from "./client/ui";
import { BotWorkspacePanel } from "./client/workspace-panel";
import { PmConnectionSettings } from "./client/pm-connection";
import { BotSpeechSettingsScreen } from "./client/speech";
import { BotToolSettingsScreen } from "./client/tool-settings";
import { HandoffApprovalCard } from "./client/bot-permissions";
import { SkillLearningCard } from "./client/skill-library";
import { HANDOFF_APPROVAL_CARD, HandoffApprovalRefSchema } from "./shared/bot-permissions";
import { SKILL_LEARNING_CARD_KIND, SkillLearningCardSchema } from "./shared/skill-library";

function ReminderShortcut({ openScreen, theme, layout }: PluginSidebarItemProps) {
  const inbox = useRiskInbox();
  if (!inbox.snapshot?.alerts.length) return null;
  return <IconButton label="Unread risk reminders" icon="BellDot" active compact={layout.compact}
    colors={theme.colors} onPress={() => openScreen({ screenId: "risk-inbox" })} />;
}


function BotsSidebarItem(props: PluginSidebarItemProps) {
  const { currentScreen, openScreen } = props;
  const active = currentScreen?.screenId === "bots" || currentScreen?.screenId === "risk-inbox";
  return (
    <SidebarRow
      icon="Bot"
      active={active}
      trailing={!active && <ReminderShortcut {...props} />}
      onPress={() => openScreen({ screenId: "bots" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const screen = (id: string, openReminders = false) => ({
    id, title: messages.message("app.title"), inlineHeader: true,
    Component: (props: PluginScreenProps) => <BotsScreen {...props} openReminders={openReminders}
      onConnections={() => client.openSettings("tool-connections")} />,
  });
  const cleanups = [
    client.addScreen(screen("bots")),
    client.addScreen(screen("risk-inbox", true)),
    client.addSettingsScreen({
      id: "pm-connection",
      title: messages.message("settings.pmConnection"),
      icon: "Plug",
      Component: PmConnectionSettings,
    }),
    client.addSettingsScreen({
      id: "tool-connections",
      title: messages.message("settings.integrations"),
      icon: "PlugZap",
      Component: BotToolSettingsScreen,
    }),
    client.addSettingsScreen({
      id: "voice",
      title: messages.message("settings.voice"),
      icon: "Volume2",
      Component: BotSpeechSettingsScreen,
    }),
    client.addSidebarHeaderItem({
      id: "bots",
      title: messages.message("nav.bots"),
      Component: BotsSidebarItem,
    }),
    client.addWorkspacePanel({
      id: "bots-workspace",
      title: "Bot PM",
      icon: "Bot",
      locations: ["workspace"],
      Component: BotWorkspacePanel,
    }),
    client.addTimelineRenderer({
      ...HANDOFF_APPROVAL_CARD,
      schema: HandoffApprovalRefSchema,
      Component: ({ item, theme }) => <HandoffApprovalCard approvalId={item.data.approvalId} colors={theme.colors} />,
    }),
    client.addTimelineRenderer({
      kind: SKILL_LEARNING_CARD_KIND,
      version: 1,
      schema: SkillLearningCardSchema,
      Component: ({ item, theme }) => <SkillLearningCard proposal={item.data} colors={theme.colors} />,
    }),
    client.addCommandCenterItem({
      id: "open-dovspace-bots",
      title: messages.message("command.open"),
      icon: "Bot",
      keywords: ["bot", "pm", "project", "routine"],
      context: "global",
      onSelect({ openScreen }) {
        openScreen({ screenId: "bots" });
      },
    }),
    client.addSlashCommand({
      name: "pm",
      description: messages.message("command.pm"),
      argumentHint: "task",
      context: "workspace",
      onSubmit({ args, openScreen }) {
        openScreen({ screenId: "bots", params: { pmQuery: args.trim() } });
      },
    }),
    client.addSlashCommand({
      name: "learn",
      description: messages.message("command.learn"),
      argumentHint: "fact | skill <focus>",
      context: "workspace",
      onSubmit({ args, openScreen }) {
        openScreen({ screenId: "bots", params: { learn: args.trim() } });
      },
    }),
  ];
  return () => {
    for (let index = cleanups.length - 1; index >= 0; index -= 1) cleanups[index]!();
  };
}
