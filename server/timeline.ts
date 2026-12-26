import { randomUUID } from "node:crypto";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";

export type PaseoApi = PluginHandlerContext["paseo"];

export interface PluginCard {
  kind: string;
  version: number;
  data: unknown;
}

/** Append one plugin card to a chat; a missing chat is reported, not thrown to the caller. */
export async function appendCard(
  paseo: PaseoApi | null,
  agentId: string,
  card: PluginCard,
): Promise<boolean> {
  if (!paseo) return false;
  try {
    await paseo.agents.ref(agentId).timeline.append({
      type: "plugin",
      id: randomUUID(),
      kind: card.kind,
      version: card.version,
      data: card.data as never,
    });
    return true;
  } catch (error) {
    console.error("dovspace-bots: couldn't append a timeline card", error);
    return false;
  }
}
