import type { PluginHandlerContext, PluginSettings } from "@getpaseo/plugin/server";
import { BOT_LABEL, ROUTINE_LABEL, type Bot, type BotSettingsValues, type botSettings } from "../shared/bot";
import { PM_SCOPE_METADATA, PmScopeSchema, type PmScope } from "../shared/pm";

export type PaseoApi = PluginHandlerContext["paseo"];

type Listener = (paseo: PaseoApi) => void;

export interface ChatIdentity {
  botId: string;
  title: string | null;
  routineId: string | null;
  labels: Record<string, string>;
  scope: PmScope | null;
}

/** Settings plus the plugin's Paseo API, which only arrives inside RPCs and hooks. */
export class BotsHost {
  private api: PaseoApi | null = null;
  private borrowed = false;
  private readonly listeners = new Set<Listener>();
  private readonly chatBots = new Map<string, string | null>();
  bootstrapError: string | null = null;

  constructor(readonly settings: PluginSettings<typeof botSettings.schema>) {}

  attach(paseo: PaseoApi, fallback = false): void {
    if (fallback && this.borrowed) return;
    this.borrowed ||= !fallback;
    this.bootstrapError = null;
    if (this.api === paseo) return;
    this.api = paseo;
    for (const listener of this.listeners) listener(paseo);
  }

  onAttach(listener: Listener): () => void {
    this.listeners.add(listener);
    if (this.api) listener(this.api);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get hasPluginApi(): boolean {
    return this.borrowed;
  }

  get paseo(): PaseoApi | null {
    return this.api;
  }

  requirePaseo(): PaseoApi {
    if (!this.api) throw new Error(this.bootstrapError ?? "Paseo is still connecting. Try again shortly.");
    return this.api;
  }

  async values(): Promise<BotSettingsValues | null> {
    const state = await this.settings.read();
    return state.status === "ready" ? state.values : null;
  }

  async bots(): Promise<Bot[]> {
    return (await this.values())?.bots ?? [];
  }

  async bot(botId: string): Promise<Bot | null> {
    return (await this.bots()).find((bot) => bot.id === botId) ?? null;
  }

  /** The bot, labels, title and PM scope stored on an agent at creation. */
  async chatOf(agentId: string): Promise<ChatIdentity | null> {
    if (this.chatBots.get(agentId) === null) return null;
    const snapshot = await this.paseo?.agents.ref(agentId).refresh().catch(() => null);
    if (!snapshot) return null;
    const labels = (snapshot.agent.labels ?? {}) as Record<string, string>;
    const botId = labels[BOT_LABEL] ?? null;
    if (this.chatBots.size > 500) this.chatBots.clear();
    this.chatBots.set(agentId, botId);
    if (!botId) return null;
    const metadata = (snapshot.agent.metadata ?? {}) as Record<string, unknown>;
    const scope = PmScopeSchema.safeParse(metadata[PM_SCOPE_METADATA]);
    return {
      botId,
      title: snapshot.agent.title ?? null,
      routineId: labels[ROUTINE_LABEL] ?? null,
      labels,
      scope: scope.success ? scope.data : null,
    };
  }

  async botIdOf(agentId: string): Promise<string | null> {
    const known = this.chatBots.get(agentId);
    return known !== undefined ? known : ((await this.chatOf(agentId))?.botId ?? null);
  }

  /** The scope a chat may use: its creation snapshot, else the bot's current scope. */
  async scopeForChat(agentId: string, bot: Bot): Promise<PmScope> {
    return (await this.chatOf(agentId))?.scope ?? bot.pm;
  }
}
