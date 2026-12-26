import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { WorkScopeSchema } from "./work-scope";

export const AUTONOMY_ROLE = "dovspace.autonomy-role";
export const AUTONOMY_INPUT = "dovspace.autonomy-input";

const ref = z.string().trim().min(1).max(200);
const goal = z.string().trim().min(1).max(4000);
const version = z.number().int().positive();
const participant = z.string().min(1).max(128).optional();
export const WorkKindSchema = z.enum(["plan", "research", "implement", "verify", "help", "report"]);
export const AssignmentSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/), kind: WorkKindSchema,
  title: z.string().trim().min(1).max(240), botRef: ref, reason: z.string().trim().min(1).max(500),
  instruction: goal, output: z.string().trim().min(1).max(1000), dependsOn: z.array(ref).max(24),
});
export type Assignment = z.infer<typeof AssignmentSchema>;
export const WorkEvidenceSchema = z.object({
  kind: z.enum(["file", "document", "command", "source"]), label: z.string(), revision: z.string().optional(),
  detail: z.string().optional(),
});
export type WorkEvidence = z.infer<typeof WorkEvidenceSchema>;
export const StepSchema = AssignmentSchema.extend({
  status: z.enum(["waiting", "queued", "offered", "running", "completed", "failed", "blocked", "unknown"]),
  runId: ref.optional(), attempts: z.number().int().nonnegative(), result: z.string().optional(),
  evidence: z.array(WorkEvidenceSchema), startedAt: z.string().optional(), finishedAt: z.string().optional(),
  deliveryId: ref.optional(), candidate: z.string().optional(), rejected: z.boolean().optional(),
  retryUsed: z.boolean().optional(),
});
export type WorkStep = z.infer<typeof StepSchema>;
export const WorkEventSchema = z.object({
  at: z.string(), kind: z.enum(["started", "planned", "offered", "running", "completed", "failed", "blocked", "help", "rework", "retry", "adjusted", "paused", "resumed", "cancelled", "unknown"]),
  text: z.string(), stepId: ref.optional(), title: z.string().optional(), botRef: ref.optional(), runId: ref.optional(),
  evidence: z.array(WorkEvidenceSchema).optional(),
});
export const WorkLimits = z.strictObject({
  maxRuns: z.number().int().min(1).max(64), maxMinutes: z.number().int().min(1).max(1440),
  maxCostUsd: z.number().positive().max(1000), maxReworks: z.number().int().min(0).max(2),
});
export const AutonomousWorkSchema = z.object({
  id: ref, version, goal, sourceRef: ref, ownerRef: ref, task: z.object({ id: ref, title: z.string() }).nullable(),
  status: z.enum(["planning", "running", "paused", "attention", "completed", "cancelled"]),
  createdAt: z.string(), updatedAt: z.string(), steps: z.array(StepSchema), events: z.array(WorkEventSchema),
  updates: z.array(goal), summary: z.string().optional(), question: z.string().optional(), report: z.string().optional(),
  limits: WorkLimits.optional(), spentUsd: z.number().nonnegative().optional(), costUnknown: z.boolean().optional(),
  replan: z.boolean(), taskRevision: z.string().optional(),
  threadRef: ref.optional(), requesterId: z.uuid().optional(), requesterVersion: version.optional(), lastChangeRequestId: ref.optional(),
});
export type AutonomousWork = z.infer<typeof AutonomousWorkSchema>;
export const autonomousListRpc = defineRpc({ name: "bots.team.autonomy.list", input: z.object({ scope: WorkScopeSchema, participant }),
  output: z.object({ works: z.array(AutonomousWorkSchema), version: z.number().int().nonnegative(),
    viewerId: z.uuid().optional(), viewerVersion: version.optional() }) });
export const autonomousStartRpc = defineRpc({ name: "bots.team.autonomy.start", input: z.object({
  scope: WorkScopeSchema, participant, clientRequestId: ref, goal, taskRef: ref.optional(), sourceRef: ref.optional(), limits: WorkLimits.optional(),
}), output: AutonomousWorkSchema });
export const autonomousChangeRpc = defineRpc({ name: "bots.team.autonomy.change", input: z.object({
  scope: WorkScopeSchema, participant, id: ref, version, clientRequestId: ref,
  action: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("pause") }), z.object({ kind: z.literal("resume") }),
    z.object({ kind: z.literal("cancel") }), z.object({ kind: z.literal("adjust"), text: goal }),
    z.object({ kind: z.literal("retry"), stepId: ref }),
  ]),
}), output: AutonomousWorkSchema });
