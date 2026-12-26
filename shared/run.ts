import { z } from "zod";

export const RunStatusSchema = z.enum([
  "running",
  "succeeded",
  "failed",
  "partial",
  "skipped-busy",
  "skipped-missed",
  "canceled",
  "scope-stale",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RunTriggerSchema = z.enum(["schedule", "manual", "webhook", "pm-event", "github"]);

export const PmOperationSchema = z.object({
  operationId: z.string(),
  name: z.string(),
  status: z.string(),
  proposalId: z.string().nullable().default(null),
});
export type PmOperation = z.infer<typeof PmOperationSchema>;

export const RunSchema = z.object({
  id: z.string(),
  routineId: z.string(),
  botId: z.string(),
  trigger: RunTriggerSchema,
  status: RunStatusSchema,
  scheduledFor: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  agentId: z.string().nullable().default(null),
  output: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  pmOperations: z.array(PmOperationSchema).default([]),
});
export type Run = z.infer<typeof RunSchema>;

export const CodeScanSchema = z.object({
  at:z.iso.datetime(), matches:z.number().optional(), problem:z.string().optional(),
  changes:z.object({ added:z.number(),deleted:z.number(),files:z.number() }).optional(),
});
export const RoutineRecordSchema = z.object({
  lastRunAt: z.string().nullable().default(null),
  runs: z.array(RunSchema).default([]),
  /** Keys of manual starts already served, so a retried tool call cannot start twice. */
  manualRequests: z.record(z.string(), z.string()).default({}),
});
export type RoutineRecord = z.infer<typeof RoutineRecordSchema>;

export const ROUTINE_KEEP_RUNS = 30;
