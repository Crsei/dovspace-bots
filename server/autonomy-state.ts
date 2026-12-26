import { randomUUID } from "node:crypto";
import type { Assignment, AutonomousWork, WorkStep } from "../shared/autonomy";
import type { Room, RoomJob } from "./team-chat";

const now = () => new Date().toISOString();
type WorkEvent = AutonomousWork["events"][number];
export function record(work: AutonomousWork, kind: WorkEvent["kind"], text: string, step?: WorkStep) {
  work.version++;
  work.updatedAt = now();
  work.events.push({ kind, at: work.updatedAt, text, ...(step && {
    stepId: step.id, title: step.title, botRef: step.botRef, runId: step.runId,
    evidence: step.evidence.length && (kind === "completed" || kind === "failed" || (kind === "retry" && step.status === "waiting")) ? step.evidence : undefined,
  }) });
}

function pending(assignment: Assignment): WorkStep {
  return { ...assignment, status: "waiting", attempts: 0, evidence: [] };
}

export function ownerStep(work: AutonomousWork, kind: "plan" | "report"): WorkStep {
  const plan = kind === "plan";
  return pending({ id: `_${kind}`, kind, title: plan ? "Plan work" : "Final report", botRef: work.ownerRef,
    reason: "Team lead", instruction: work.goal, output: plan ? "Plan or clarification" : "Final answer in the user's requested format",
    dependsOn: plan ? [] : work.steps.filter(s => !s.id.startsWith("_")).map(s => s.id) });
}

export function jobStep(room: Room, job: RoomJob) {
  const work = room.works.find(w => w.id === job.workId);
  const step = work?.steps.find(s => s.runId === job.id && s.botRef === job.botRef);
  if (!work || !step) throw new Error("Assignment no longer belongs to this work.");
  return { work, step };
}

// Never discard an offered job: even creation timeouts may have performed writes.
export function withdraw(room: Room, work: AutonomousWork) {
  room.jobs = room.jobs.filter(job => {
    if (job.workId !== work.id || job.phase !== "queued") return true;
    const { step } = jobStep(room, job);
    step.status = "waiting";
    delete step.runId;
    return false;
  });
}

export function waitForUser(room: Room, work: AutonomousWork, step: WorkStep, text: string, status: "blocked" | "failed" | "unknown" = "blocked") {
  step.result = text;
  step.status = status;
  if (status !== "unknown") step.finishedAt = now();
  work.question = text;
  if (work.status !== "paused") work.status = "attention";
  record(work, status, text, step);
  withdraw(room, work);
}

export function invalidate(room: Room, work: AutonomousWork, root: WorkStep, reason: string) {
  const affected = new Set([root.id]);
  for (let changed = true; changed;) {
    changed = false;
    for (const step of work.steps) if (!affected.has(step.id) && step.dependsOn.some(id => affected.has(id))) {
      affected.add(step.id); changed = true;
    }
  }
  withdraw(room, work);
  for (const step of work.steps) {
    if (!affected.has(step.id)) continue;
    step.status = "waiting";
    delete step.runId;
    delete step.finishedAt;
    delete step.startedAt;
    delete step.rejected;
    delete step.retryUsed;
    if (step !== root) {
      step.evidence = [];
      delete step.result;
      if (step.kind === "verify") delete step.candidate;
    }
  }
  root.result = reason;
}

function unchanged(a: Assignment, b: Assignment) {
  return a.botRef === b.botRef && a.kind === b.kind && a.instruction === b.instruction && a.output === b.output &&
    JSON.stringify(a.dependsOn.filter(id => !id.startsWith("_help_"))) === JSON.stringify(b.dependsOn);
}

export function applyPlan(work: AutonomousWork, assignments: Assignment[], summary: string) {
  // Keep a completed result only if its own definition AND all of its inputs survived.
  const keep = new Set<string>();
  for (let changed = true; changed;) {
    changed = false;
    for (const next of assignments) {
      if (keep.has(next.id) || !next.dependsOn.every(id => keep.has(id))) continue;
      const old = work.steps.find(s => s.id === next.id);
      if (old?.status === "completed" && unchanged(old, next)) { keep.add(next.id); changed = true; }
    }
  }
  const next = assignments.map(a => {
    const old = work.steps.find(s => s.id === a.id);
    if (!keep.has(a.id) || !old) return pending(a);
    return { ...old, ...a };
  });
  // Reviewer or criteria changes need a new review, never an old delivery receipt.
  for (const s of next) if (s.kind === "verify" && !keep.has(s.id)) {
    const author = next.find(w => w.kind === "implement" && s.dependsOn.includes(w.id));
    if (author) delete author.deliveryId;
  }
  const planner = work.steps.find(s => s.kind === "plan");
  work.steps = next;
  work.summary = summary;
  record(work, "planned", summary, planner);
}

export function askSpecialist(work: AutonomousWork, step: WorkStep, helperRef: string, question: string) {
  const id = `_help_${randomUUID()}`;
  work.steps.push(pending({ id, title: question.slice(0, 240), kind: "help", botRef: helperRef,
    instruction: question.slice(0, 4000), output: "Answer the specific question with its source or identify the missing fact.",
    reason: `Requested by ${step.botRef}`, dependsOn: [] }));
  step.dependsOn.push(id);
  step.status = "waiting";
  step.result = question;
  record(work, "help", question, step);
}

export function advance(room: Room, work: AutonomousWork) {
  if (work.status === "cancelled" || work.status === "completed" || work.status === "paused") return;
  const active = room.jobs.some(j => j.workId === work.id);
  if (work.replan) {
    if (active) return;
    work.steps = work.steps.filter(s => s.kind !== "plan" && s.kind !== "report");
    work.steps.unshift(ownerStep(work, "plan"));
    work.replan = false;
  }
  const planner = work.steps.find(s => s.kind === "plan");
  const halted = work.steps.find(s => s.status === "unknown") ??
    work.steps.find(s => (!planner || planner === s) && (s.status === "blocked" || s.status === "failed"));
  if (halted) {
    work.status = "attention";
    work.question = halted.result;
    withdraw(room, work);
    return;
  }
  delete work.question;
  work.status = planner ? "planning" : "running";
  if (!planner && !active && work.steps.every(s => s.status === "completed") && !work.steps.some(s => s.kind === "report")) {
    work.steps.push(ownerStep(work, "report"));
  }
  const done = new Set(work.steps.filter(s => s.status === "completed").map(s => s.id));
  for (const step of work.steps) {
    if (step.status !== "waiting" || (planner && step !== planner) || step.dependsOn.some(id => !done.has(id))) continue;
    // A budgeted work must settle each run before reserving another one.
    if (work.limits && room.jobs.some(job => job.workId === work.id)) break;
    if (room.jobs.length >= 96) {
      waitForUser(room, work, step, "The team queue is full. Retry when another assignment finishes.", "failed");
      return;
    }
    step.runId = randomUUID();
    step.status = "queued";
    delete step.startedAt;
    delete step.finishedAt;
    room.jobs.push({ id: step.runId, workId: work.id, botRef: step.botRef, taskRef: work.task?.id,
      requesterId: work.requesterId, requesterVersion: work.requesterVersion,
      sources: [work.sourceRef], roots: [work.threadRef ?? work.sourceRef], collaborationId: null, defaultLead: false, changes: [],
      overflow: false, unavailable: false, phase: "queued", baseSequence: 0, stale: false, reassessed: false });
  }
}

// The provider reports cost at the end of a run. A limit gates the next
// assignment and cannot cap an already running provider request.
export function checkWorkLimits(work: AutonomousWork) {
  const limits = work.limits;
  if (!limits) return;
  if (work.costUnknown) throw new Error("The provider did not report the previous cost. No further assignments will start.");
  if ((work.spentUsd ?? 0) >= limits.maxCostUsd) throw new Error("This work reached its cost limit.");
  if (work.events.filter(e => e.kind === "offered").length >= limits.maxRuns) throw new Error("This work reached its assignment limit.");
  if (!(Date.now() < Date.parse(work.createdAt) + limits.maxMinutes * 60_000)) throw new Error("This work reached its time limit.");
}
