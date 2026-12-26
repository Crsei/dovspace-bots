import { z } from "zod";
import { newRoutineId, routineById, type Routine, type RoutineSchedule } from "../../shared/bot";
import { ROUTINE_PROPOSAL_CARD, RoutineProposalCardSchema } from "../../shared/cards";
import { describeSchedule, scheduleFrom, ScheduleInput } from "../../shared/routines";
import { appendCard } from "../timeline";
import { defineTool, type NativeTool } from "./types";

const BotInput = z.object({ botId: z.string().trim().min(1).optional() });
const RunInput = z.object({
  botId: z.string().trim().min(1).optional(),
  routineId: z.string().trim().min(1),
  requestKey: z.string().trim().min(1).max(300).optional().describe("Unique per user request, so a retry does not start twice."),
});
const CancelInput = z.object({
  botId: z.string().trim().min(1).optional(),
  routineId: z.string().trim().min(1),
  runId: z.string().trim().min(1),
});
const ProposeInput = z.object({
  name: z.string().trim().min(1).max(120),
  prompt: z.string().trim().min(1).max(20_000),
  schedule: ScheduleInput,
});

function scheduleSummary(schedule: RoutineSchedule): string {
  return describeSchedule(schedule);
}

export const routineTools: NativeTool[] = [
  defineTool({
    name: "list_routines",
    description: "List this bot's routines, their schedules and recent run status.",
    input: BotInput,
    async run(args, caller) {
      const bot = caller.bot;
      if (args.botId && args.botId !== bot.id) throw new Error("You can only list this bot's routines.");
      const status = await caller.scheduler.status();
      if (bot.routines.length === 0) return `${bot.name} has no routines.`;
      return bot.routines
        .map((routine) => {
          const runs = status.routines[routine.id]?.runs ?? [];
          const last = runs.at(-1);
          return `- ${routine.id}: ${routine.name} · ${routine.enabled ? "enabled" : "paused"} · ${scheduleSummary(routine.schedule)}${last ? ` · last ${last.status} at ${last.startedAt}` : ""}`;
        })
        .join("\n");
    },
  }),
  defineTool({
    name: "run_routine",
    description: "Run one of this bot's routines now. The run continues in a new bot chat and is recorded.",
    input: RunInput,
    available: (caller) => caller.bot.routines.length > 0,
    async run(args, caller) {
      const bot = caller.bot;
      if (args.botId && args.botId !== bot.id) throw new Error("You can only start this bot's own routines.");
      const routine = routineById(bot, args.routineId);
      if (!routine) return "Routine not found.";
      const { run } = await caller.scheduler.runNow(bot.id, routine.id, args.requestKey);
      return `Run ${run.id} is ${run.status}.${run.agentId ? ` Chat: ${run.agentId}.` : ""}${run.error ? ` ${run.error}` : ""}`;
    },
  }),
  defineTool({
    name: "cancel_routine_run",
    description: "Stop one running routine run. History and the chat stay available.",
    input: CancelInput,
    async run(args, caller) {
      const bot = caller.bot;
      if (args.botId && args.botId !== bot.id) throw new Error("You can only cancel this bot's own routines.");
      const result = await caller.scheduler.cancelRun(bot.id, args.routineId, args.runId);
      return `Run ${result.run.id} is ${result.run.status}.${result.sessionReopened ? " Its chat was reopened." : ""}`;
    },
  }),
  defineTool({
    name: "propose_routine",
    description:
      "Propose a new routine on this bot. Shows a card the user can add; it does not run until saved and scheduled.",
    input: ProposeInput,
    async run(args, caller) {
      const schedule = scheduleFrom(args.schedule, new Date());
      const routine: Routine = {
        id: newRoutineId(),
        name: args.name,
        prompt: args.prompt,
        enabled: true,
        schedule,
        pmOutput: { kind: "none" },
        resultsChatId: null,
        createdAt: new Date().toISOString(),
      };
      await appendCard(caller.paseo, caller.agentId, {
        ...ROUTINE_PROPOSAL_CARD,
        data: RoutineProposalCardSchema.parse({
          botId: caller.bot.id,
          routine,
          summary: `${routine.name} · ${scheduleSummary(schedule)}`,
        }),
      });
      return `Routine proposal shown for "${routine.name}" (${scheduleSummary(schedule)}). The user must add it.`;
    },
  }),
];
