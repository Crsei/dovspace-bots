import { z } from "zod";
import { CandidateSchema, DeliveryPlanSchema, DeliveryProofSchema, DeliveryStageSchema, DeliveryEventSchema, DocumentCandidateSchema, MeasurementSchema, VerificationSchema, type DeliveryEvent, type DeliveryPlan } from "../shared/delivery";
import { WorkScopeSchema } from "../shared/work-scope";
import { sameDeliveryScope, type ProductionEvidence } from "./delivery-source";

const Instant = z.iso.datetime();
const Id = z.string().min(1).max(200);
const Measurement = MeasurementSchema;
const Outcome = z.enum(["passed", "failed"]);
const Finding = z.object({ evidenceRef: Id, measurement: Measurement, outcome: Outcome, at: Instant });
const Event = DeliveryEventSchema.omit({ actorName: true, evidence: true }).extend({ actorRef: Id.nullable(), evidenceRef: Id.nullable() }).strict();
export const AggregateSchema = z.object({
  format: z.literal(1), id: Id, scope: WorkScopeSchema, version: z.number().int().nonnegative(), plan: DeliveryPlanSchema,
  stage: DeliveryStageSchema, candidate: VerificationSchema.shape.candidate.nullable(), updatedAt: Instant, due: z.boolean(),
  tests: z.array(z.object({ id: Id, finding: Finding.nullable() })), staging: DeliveryProofSchema.nullable(),
  issues: z.array(z.object({ id: Id, title: z.string(), candidate: VerificationSchema.shape.candidate, testId: Id.nullable(), resolved: z.boolean(), evidenceRef: Id, at: Instant })),
  releases: z.array(z.object({ staging: DeliveryProofSchema, production: DeliveryProofSchema, check: DeliveryProofSchema,
    baselineRef: Id, baselineAt: Instant,
    approval: z.object({ candidate: CandidateSchema, recordRef: Id, approverId: Id, implementerId: Id, implementerRef: Id,
      approverName: z.string().min(1).max(240), role: z.literal("release-approver"), approvedAt: Instant }),
    notes: z.string(), rollback: z.string(), baseline: Measurement, reviewDueAt: Instant, review: Finding.nullable() })),
  events: z.array(Event), receipts: z.record(z.string(), z.string()),
}).strict();
export type Aggregate = z.infer<typeof AggregateSchema>;
export type Finding = z.infer<typeof Finding>;
export type Auth = { actor: DeliveryEvent["actor"]; ref: string | null };
export class GateError extends Error {}
export function gate(value: unknown, message: string): asserts value { if (!value) throw new GateError(message); }
export function appendEvent(a: Aggregate, who: Auth, kind: DeliveryEvent["kind"], at: string, opts?: {
  finding?: Finding; subject?: string; candidate?: string | null;
}) {
  a.updatedAt = at;
  a.events.push({ version: ++a.version, at, actor: who.actor, actorRef: who.ref, kind,
    proof: kind === "stage" ? a.staging : kind === "publish" ? a.releases.at(-1)!.production : null,
    candidate: opts?.candidate ?? a.candidate, subject: opts?.subject ?? null,
    evidenceRef: opts?.finding?.evidenceRef ?? null, measurement: opts?.finding?.measurement ?? null });
}
export function resetChecks(a: Aggregate) {
  for (const test of a.tests) test.finding = null;
  a.candidate = null;
  a.staging = null;
  a.due = false;
  a.stage = "implementation";
}
export function setPlan(a: Aggregate, plan: DeliveryPlan) {
  if (a.stage !== "draft") {
    gate(a.stage === "implementation" && plan.implementerRef === a.plan.implementerRef && plan.taskRef === a.plan.taskRef &&
      plan.kind === a.plan.kind && plan.requirement === a.plan.requirement && plan.goal === a.plan.goal && plan.conditions.length === a.plan.conditions.length &&
      plan.conditions.every((c,i) => a.plan.conditions[i]?.title === c.title), "Only reviewers may be reassigned after work begins.");
  }
  a.plan = plan;
  a.tests = plan.conditions.map((_, i) => ({ id: `check-${i+1}`, finding: null }));
}
export function startImplementation(a: Aggregate) {
  gate(a.stage === "draft" && a.plan.requirement && a.tests.length, "Set a requirement, goal and acceptance conditions before implementation.");
  a.stage = "implementation";
}
export function startAcceptance(a: Aggregate, candidate: string) {
  gate(a.stage === "implementation" && a.tests.length, "Complete implementation before acceptance.");
  gate((a.plan.kind === "document" ? DocumentCandidateSchema : CandidateSchema).safeParse(candidate).success,
    "Choose the correct candidate type for this delivery.");
  a.candidate = candidate;
  a.stage = "acceptance";
}
export function acceptFinding(a: Aggregate, candidate: string, testId: string, actor: Auth, finding: Finding) {
  gate(a.stage === "acceptance" && a.candidate === candidate, "Refresh the candidate before submitting evidence.");
  const regression = a.issues.find(x => x.id === testId && !x.resolved && x.testId === null);
  if (regression) {
    const original = a.releases.find(r => r.review?.at === regression.at && r.production.candidate === regression.candidate);
    gate(original && original.baseline.metric === finding.measurement.metric && original.baseline.unit === finding.measurement.unit &&
      actor.actor === "bot" && actor.ref !== a.plan.implementerRef && a.plan.conditions.some(c => c.reviewerRef === actor.ref),
      "An independent reviewer must recheck the original production metric.");
    regression.resolved = finding.outcome === "passed";
    appendEvent(a, actor, finding.outcome, finding.at, { subject: regression.title, finding });
    return;
  }
  const i = a.tests.findIndex(c => c.id === testId);
  const test = a.tests[i];
  gate(test && actor.actor === "bot" && actor.ref !== a.plan.implementerRef && actor.ref === a.plan.conditions[i]?.reviewerRef, "Only the assigned independent reviewer may verify this condition.");
  test.finding = finding;
  if (finding.outcome === "failed") {
    const existing = a.issues.find(x => x.candidate === candidate && x.testId === testId && !x.resolved);
    if (!existing) a.issues.push({ id: `issue-${a.version+1}`, title: a.plan.conditions[i]!.title, candidate, testId, resolved: false, evidenceRef: finding.evidenceRef, at: finding.at });
  } else {
    for (const issue of a.issues) if (issue.testId === testId) issue.resolved = true;
  }
  appendEvent(a, actor, finding.outcome, finding.at, { subject: a.plan.conditions[i]!.title, finding });
}
export function ready(a: Aggregate, action: "ready" | "finishDocument") {
  gate((a.plan.kind === "document") === (action === "finishDocument"), "Documents cannot be released to production.");
  gate(a.stage === "acceptance" && a.candidate && a.tests.length && a.tests.every(t => t.finding?.outcome === "passed") &&
    !a.issues.some(issue => !issue.resolved), "Independent evidence must pass every required condition and regression.");
  a.stage = action === "finishDocument" ? "complete" : "ready";
}
export function recordStaging(a: Aggregate, proof: z.infer<typeof DeliveryProofSchema>, recordRef: string, at: string) {
  gate(a.plan.kind !== "document" && a.stage === "ready" && proof.recordRef === recordRef && proof.candidate === a.candidate && Date.parse(proof.at) <= Date.parse(at), "Staging must verify this exact candidate.");
  a.staging = DeliveryProofSchema.parse(proof);
}
export function recordRelease(a: Aggregate, source: ProductionEvidence,
  action: { recordRef: string; notes: string; rollback: string; baseline: z.infer<typeof Measurement> }, at: string) {
  const { deployment, approval, check } = source;
  gate(a.plan.kind !== "document" && a.stage === "ready" && a.staging && sameDeliveryScope(a.scope, source.scope) && a.candidate === a.staging.candidate &&
    deployment.candidate === a.candidate && deployment.recordRef === action.recordRef && check.candidate === a.candidate &&
    source.checkedDeploymentRef === deployment.recordRef &&
    deployment.url !== a.staging.url && source.baseline.measurement.metric === action.baseline.metric &&
    source.baseline.measurement.unit === action.baseline.unit && source.baseline.measurement.value === action.baseline.value &&
    Date.parse(source.baseline.at) <= Date.parse(deployment.at) &&
    approval.candidate === a.candidate && approval.recordRef === deployment.recordRef && approval.role === "release-approver" &&
    approval.implementerRef === a.plan.implementerRef && !!approval.implementerId && !!approval.approverId && approval.implementerId !== approval.approverId &&
    Date.parse(a.staging.at) <= Date.parse(deployment.at) && Date.parse(approval.approvedAt) <= Date.parse(deployment.at) &&
    Date.parse(deployment.at) <= Date.parse(check.at) && Date.parse(check.at) <= Date.parse(at) &&
    !a.releases.some(r => r.production.recordRef === deployment.recordRef) && !!action.notes.trim() && !!action.rollback.trim(), "Waiting for valid independent production approval and rollout evidence.");
  a.releases.push(AggregateSchema.shape.releases.element.parse({ staging: a.staging, production: deployment, check, approval, notes: action.notes, rollback: action.rollback,
    baselineRef: source.baseline.evidenceTaskRef, baselineAt: source.baseline.at,
    baseline: action.baseline, reviewDueAt: new Date(Date.parse(check.at) + 24 * 60 * 60 * 1000).toISOString(), review: null }));
  a.stage = "observing";
}
export function reviewRelease(a: Aggregate, candidate: string, who: Auth, finding: Finding) {
  const release = a.releases.at(-1);
  gate(a.stage === "observing" && candidate === a.candidate && release && !release.review && release.production.candidate === candidate, "Refresh the production release before review.");
  gate(who.actor === "bot" && who.ref !== a.plan.implementerRef && a.plan.conditions.some(c => c.reviewerRef === who.ref), "Only an assigned independent reviewer may complete the observation.");
  gate(finding.measurement.metric === release.baseline.metric && finding.measurement.unit === release.baseline.unit,
    "Compare the same metric and unit as the baseline.");
  if (finding.outcome === "passed") {
    gate(!a.issues.some(x => !x.resolved), "Resolve required regressions before completion.");
    a.stage = "complete";
  } else {
    a.issues.push({ id: `issue-${a.version+1}`, title: release.baseline.metric, candidate, testId: null, resolved: false, evidenceRef: finding.evidenceRef, at: finding.at });
    resetChecks(a);
  }
  release.review = finding;
  a.due = false;
  appendEvent(a, who, finding.outcome === "passed" ? "reviewPassed" : "reviewFailed", finding.at, { finding, candidate });
}
export function markDue(a: Aggregate, at: string): boolean {
  const release = a.releases.at(-1);
  if (a.stage !== "observing" || !release || release.review || a.due || Date.parse(release.reviewDueAt) > Date.parse(at)) return false;
  a.due = true;
  appendEvent(a, { actor: "scheduler", ref: null }, "due", at);
  return true;
}
