import type { z, ZodType } from "zod";
import type { Bot } from "../../shared/bot";
import type { PmScope, PmWriteMode } from "../../shared/pm";
import type { PmBridge } from "../pm/bridge";
import type { ProposalService } from "../proposals";
import type { HandoffService } from "../handoffs";
import type { BotsHost } from "../host";
import type { RoutineScheduler } from "../routines";
import type { Relay } from "../relay";
import type { ReviewSession } from "../delivery-tools";
import type { PaseoApi } from "../timeline";

export interface ToolCaller {
  suggestCoding?: (decision: unknown) => Promise<string>;
  bot: Bot;
  agentId: string;
  linkedTaskId?: string;
  scope: PmScope;
  mode: PmWriteMode;
  localPm: boolean;
  host: BotsHost;
  bridge: PmBridge;
  proposals: ProposalService;
  handoffs: HandoffService;
  scheduler: RoutineScheduler;
  relay: Relay;
  review: ReviewSession;
  paseo: PaseoApi | null;
}

export interface NativeTool<Schema extends ZodType = ZodType> {
  name: string;
  description: string;
  input: Schema;
  available?(caller: ToolCaller): boolean;
  run(args: z.output<Schema>, caller: ToolCaller): Promise<string>;
}

export function defineTool<Schema extends ZodType>(tool: NativeTool<Schema>): NativeTool {
  return tool as unknown as NativeTool;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** Zod tools validate here; raw PM tools pass the object through. */
  validate?(args: unknown): unknown;
  run(args: unknown, caller: ToolCaller): Promise<string>;
}
