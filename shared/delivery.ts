import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { WorkScopeSchema, type WorkScope, type WorkTaskPlan } from "./work-scope";

const ref = z.string().trim().min(1).max(200);
const title = z.string().trim().min(1).max(240);
const text = z.string().trim().min(1).max(2000);
export const CandidateSchema = z.string().regex(/^[a-f0-9]{40}$|^[a-f0-9]{64}$/);
// PM revisions are not Git commits, even when both have 64 hexadecimal characters.
export const DocumentCandidateSchema = z.string().regex(/^pm:[A-Z][A-Z0-9]*-\d+@[a-f0-9]{64}$/);
export const documentCandidate = (doc: { id: string; revision: string }) => `pm:${doc.id}@${doc.revision}`;
export const documentId = (candidate: string) => candidate.slice(3, candidate.indexOf("@"));
const reviewCandidate = z.union([CandidateSchema, DocumentCandidateSchema]);
export const DeliveryPlanSchema = z.object({
  kind: z.enum(["code", "document"]).optional(),
  requirement: z.string().trim().max(2000), goal: title, taskRef: ref, implementerRef: ref,
  conditions: z.array(z.object({ title, reviewerRef: ref })).max(32),
});
export type DeliveryPlan = z.infer<typeof DeliveryPlanSchema>;

// PM supplies defaults only. A deliberately cleared field or deleted checklist stays cleared.
export function deliveryDraft(taskRef: string, edits: Partial<DeliveryPlan>, source?: WorkTaskPlan): DeliveryPlan {
  return {
    taskRef, kind: edits.kind, implementerRef: edits.implementerRef ?? "",
    goal: edits.goal ?? source?.goal ?? "", requirement: edits.requirement ?? source?.requirement ?? "",
    conditions: edits.conditions ?? source?.conditions.map(title => ({ title, reviewerRef: "" })) ?? [],
  };
}
export const DeliveryStageSchema = z.enum(["draft", "implementation", "acceptance", "ready", "observing", "complete"]);
export type DeliveryStage = z.infer<typeof DeliveryStageSchema>;
export const MeasurementSchema = z.object({
  metric: title.regex(/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .()%_-]*$/u),
  unit: z.string().trim().min(1).max(40).regex(/^[\p{L}\p{N}%°][\p{L}\p{M}\p{N}%° ._-]*(?:\/[\p{L}\p{N}]+)?$/u),
  value: z.number().finite(),
});
export const DeliveryActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("edit"), plan: DeliveryPlanSchema }), z.object({ kind: z.literal("implement") }),
  z.object({ kind: z.literal("accept"), candidate: reviewCandidate }), z.object({ kind: z.literal("ready") }),
  z.object({ kind: z.literal("finishDocument") }),
  z.object({ kind: z.literal("rework") }),
  z.object({ kind: z.literal("stage"), recordRef: ref }),
  z.object({ kind: z.literal("publish"), recordRef: ref, notes: text, rollback: text, baseline: MeasurementSchema }),
]);
export type DeliveryAction = z.infer<typeof DeliveryActionSchema>;
export const DeliveryAddressSchema = z.object({ scope: WorkScopeSchema, id: ref });
export const DeliveryWriteSchema = DeliveryAddressSchema.extend({ version: z.number().int().positive(), requestId: ref });
export const VerificationSchema = DeliveryWriteSchema.extend({ candidate: reviewCandidate, conditionId: ref,
  evidenceTaskRef: ref, outcome: z.enum(["passed", "failed"]), measurement: MeasurementSchema });
export const ReadbackSchema = DeliveryWriteSchema.extend({ candidate: CandidateSchema, evidenceTaskRef: ref,
  outcome: z.enum(["passed", "failed"]), measurement: MeasurementSchema });
const link = z.object({ id: ref, title: z.string() });
const reportUrl = z.url({ protocol: /^https$/ }).refine(value => {
  const u = new URL(value);
  return !u.username && !u.password && !u.search && !u.hash;
});
export const DeliveryProofSchema = z.object({ candidate: CandidateSchema, title, url: reportUrl, at: z.iso.datetime(), recordRef: ref });
export type DeliveryProof = z.infer<typeof DeliveryProofSchema>;
export const DeliveryIssueSchema = z.object({ id: ref, title, candidate: reviewCandidate, resolved: z.boolean(), evidence: link, at: z.iso.datetime() });
export const DeliveryReleaseSchema = z.object({ staging: DeliveryProofSchema, production: DeliveryProofSchema, check: DeliveryProofSchema, approvedAt: z.iso.datetime(),
  baselineEvidence: link, baselineAt: z.iso.datetime(),
  approverName: title, notes: text, rollback: text, baseline: MeasurementSchema, reviewDueAt: z.iso.datetime(),
  review: z.object({ outcome: z.enum(["passed", "failed"]), measurement: MeasurementSchema, evidence: link, at: z.iso.datetime() }).nullable() });
export const DeliverySummarySchema = z.object({ id: ref, version: z.number().int().positive(), goal: title,
  taskRef: ref, stage: DeliveryStageSchema, implementerName: z.string().nullable(), passed: z.number().int(),
  required: z.number().int(), failed: z.number().int(), missing: z.number().int(),
  unresolved: z.number().int(), due: z.boolean(), updatedAt: z.iso.datetime() });
export type DeliverySummary = z.infer<typeof DeliverySummarySchema>;
export const DeliveryDetailSchema = DeliverySummarySchema.extend({ plan: DeliveryPlanSchema, task: link,
  candidate: reviewCandidate.nullable(), conditions: z.array(z.object({ id: ref, title, reviewerRef: ref,
    reviewerName: z.string().nullable(), outcome: z.enum(["pending", "passed", "failed"]), evidence: link.nullable(), measurement: MeasurementSchema.nullable() })),
  issues: z.array(DeliveryIssueSchema), staging: DeliveryProofSchema.nullable(), releases: z.array(DeliveryReleaseSchema),
  reviewDueAt: z.iso.datetime().nullable(), availability: z.object({ staging: z.boolean(), production: z.boolean() }),
});
export type DeliveryDetail = z.infer<typeof DeliveryDetailSchema>;

/** Collapse only generated review context, never JSON that a teammate typed into an ordinary message. */
export function reviewSummary(requestId: string | null, text: string): string | null {
  if (!requestId?.startsWith("verify:") || !text.endsWith("\n```")) return null;
  const boundary = text.lastIndexOf("\n```json\n");
  return boundary > 0 && text.includes(`"requestId":${JSON.stringify(requestId)}`, boundary)
    ? text.slice(0, boundary) : null;
}

/** The team request is a prompt, not a verdict. Version and condition bind retries to one exact gap. */
export function reviewRequest(scope: WorkScope, d: DeliveryDetail, conditionId: string, instructions: string) {
  const condition = d.conditions.find(c => c.id === conditionId);
  if (d.stage !== "acceptance" || !d.candidate || !condition || condition.outcome === "passed" ||
    condition.reviewerRef === d.plan.implementerRef) throw new Error("Refresh the delivery before requesting verification.");
  const { id, version, candidate, taskRef } = d;
  const clientRequestId = `verify:${id}:${version}:${conditionId}`;
  const context = {
    read_delivery: { scope, id }, taskRef, reviewerRef: condition.reviewerRef, condition: condition.title,
    priorOutcome: condition.outcome, priorEvidenceTaskRef: condition.evidence?.id ?? null, priorMeasurement: condition.measurement,
    verify_delivery: { scope, id, version, candidate, conditionId, requestId: clientRequestId },
  };
  const text = [`${d.goal} · ${condition.title}`, instructions, "```json", JSON.stringify(context), "```"].join("\n");
  return { scope, taskRef, clientRequestId, mentionRefs: [condition.reviewerRef], text };
}
export const DeliveryEventSchema = z.object({ version: z.number().int().positive(), at: z.iso.datetime(),
  kind: z.enum(["create", "edit", "implement", "accept", "rework", "ready", "finishDocument", "stage", "publish", "passed", "failed", "due", "reviewPassed", "reviewFailed"]),
  actor: z.enum(["host", "bot", "scheduler"]), actorName: z.string().nullable(), candidate: reviewCandidate.nullable(),
  subject: z.string().nullable(), evidence: link.nullable(), measurement: MeasurementSchema.nullable(),
  proof: DeliveryProofSchema.nullable(),
});
export type DeliveryEvent = z.infer<typeof DeliveryEventSchema>;
const limit = z.number().int().min(1).max(100).optional();
export const deliveryListRpc = defineRpc({ name: "bots.delivery.list", input: z.object({ scope: WorkScopeSchema, after: ref.optional(), limit, taskRef: ref.optional(), filter: z.enum(["todo","due","risk"]).optional() }),
  output: z.object({ items: z.array(DeliverySummarySchema), next: z.string().nullable() }) });
export const deliveryGetRpc = defineRpc({ name: "bots.delivery.get", input: DeliveryAddressSchema, output: DeliveryDetailSchema });
export const deliveryHistoryRpc = defineRpc({ name: "bots.delivery.history", input: DeliveryAddressSchema.extend({ before: z.number().int().positive().optional(), limit }),
  output: z.object({ items: z.array(DeliveryEventSchema), next: z.number().int().nullable() }) });
export const deliveryCreateRpc = defineRpc({ name: "bots.delivery.create", input: z.object({ scope: WorkScopeSchema, requestId: ref, plan: DeliveryPlanSchema }), output: DeliveryDetailSchema });
export const deliveryChangeRpc = defineRpc({ name: "bots.delivery.change", input: DeliveryWriteSchema.extend({ action: DeliveryActionSchema }), output: DeliveryDetailSchema });
export const deliveryChanges = defineSubscription({ name: "bots.delivery.changes", input: z.object({ scope: WorkScopeSchema }), event: DeliveryAddressSchema.extend({ version: z.number().int().positive() }) });
