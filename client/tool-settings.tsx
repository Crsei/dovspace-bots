import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { View } from "react-native";
import { ComposioConnections } from "./composio";
import { McpConnections } from "./mcp-connections";

export function BotToolSettingsScreen({ theme }: PluginSurfaceProps) {
  return <View style={{ gap: 16 }}>
    <McpConnections colors={theme.colors} />
    <ComposioConnections colors={theme.colors} />
  </View>;
}
