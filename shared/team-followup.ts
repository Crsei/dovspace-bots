import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { WorkScopeSchema } from "./work-scope";
import { riskWatchState, riskWatchSummary } from "./risk-watch";

export const LESSON_LIMIT = 8;
export const LESSON_LENGTH = 280;
const workId = z.string().trim().min(1).max(200);
const version = z.number().int().positive();
const revision = z.number().int().nonnegative();
const text = z.string().trim().min(1).max(LESSON_LENGTH);
const source = z.object({ workId, version });
const lesson = source.extend({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/), text, confirmedAt: z.iso.datetime() });
export const workRiskSchema = z.enum(["unknown", "failed", "blocked", "quiet"]);
export type WorkRisk = z.infer<typeof workRiskSchema>;
export const watchConditions = [...workRiskSchema.options, "delivery"] as const;
const tracking = z.array(z.enum(watchConditions)).max(watchConditions.length);

// Only an explicit host confirmation creates a lesson. Withdrawal removes its text.
// The room owns the scope; never look up lessons by bot or workspace alone.
export const teamFollowupSchema = z.object({
  revision, tracking, lessons: z.array(lesson).max(LESSON_LIMIT), watch: riskWatchState.optional(),
});
const summary = source.extend({ goal: z.string() });
// Operator-only RPCs must reject a member ticket rather than stripping it and assuming the host.
export const teamFollowupRpc = defineRpc({
  name: "bots.team.followup.list", input: z.strictObject({ scope: WorkScopeSchema }),
  output: z.object({
    revision, tracking, watch: riskWatchSummary.optional(), devicesAvailable: z.boolean(),
    risks: z.array(summary.extend({ reasons: z.array(workRiskSchema.or(z.literal("stale"))), updatedAt: z.string() })),
    lessons: z.array(source.extend({ goal: z.string().nullable(), text: text.nullable(), confirmedAt: z.iso.datetime() })),
    candidates: z.array(summary),
  }),
});
export type TeamFollowupSnapshot = z.infer<typeof teamFollowupRpc.output>;
export const changeTeamFollowupRpc = defineRpc({
  name: "bots.team.followup.change",
  input: z.strictObject({ scope: WorkScopeSchema, revision, action: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("track"), tracking }),
    source.extend({ kind: z.literal("confirm"), text }),
    source.extend({ kind: z.literal("withdraw") }),
  ]) }),
  output: z.object({ revision }),
});
export type TeamFollowupChange = z.infer<typeof changeTeamFollowupRpc.input>;
