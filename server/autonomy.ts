import { z } from "zod";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { AutonomousWork, WorkStep, autonomousStartRpc, autonomousChangeRpc } from "../shared/autonomy";
import { redactSecrets } from "../shared/activity";
import type { WorkScope } from "../shared/work-scope";
import type { Bot, Team } from "../shared/bot";
import type { Room, RoomJob, TeamRooms } from "./team-chat";
import type { DeliveryService } from "./delivery";
import { assignmentPrompt, parsePlan, parseResult, type StepDecision } from "./autonomy-plan";
import { collectToolEvidence } from "./autonomy-evidence";
import { AutonomousReview, producer } from "./autonomy-review";
import { advance, applyPlan, askSpecialist, invalidate, jobStep, record, waitForUser, withdraw } from "./autonomy-state";

type Start = z.infer<typeof autonomousStartRpc.input>;
type Change = z.infer<typeof autonomousChangeRpc.input>;
const terminal = (w: AutonomousWork) => w.status === "completed" || w.status === "cancelled";
const errorText = (error: unknown) => error instanceof z.ZodError
  ? "The assistant returned an invalid work response. Check the step and its evidence before retrying."
  : error instanceof Error ? redactSecrets(error.message).slice(0, 600) : "Check the original assignment and its evidence.";

function clean(text: string) {
  if (text !== redactSecrets(text)) throw new Error("Remove credentials before sharing work with the team.");
}

function findWork(room: Room, id: string) {
  const work = room.works.find(w => w.id === id);
  if (!work) throw new Error("This work is unavailable in the current project.");
  return work;
}

/** Room changes and ready jobs are committed together. Only TeamDispatch can launch a run. */
export class Autonomy {
  private readonly review: AutonomousReview;
  constructor(private readonly rooms: TeamRooms, delivery?: DeliveryService) {
    this.review = new AutonomousReview(rooms.access, delivery);
  }

  async list(scope: WorkScope, participant?: string) {
    const viewer = await this.rooms.actor(scope, participant, "read");
    const { works, version } = await this.rooms.snapshot(scope);
    return { works: works.sort((a,b) => b.updatedAt.localeCompare(a.updatedAt)), version,
      viewerId: viewer.memberId, viewerVersion: viewer.memberVersion };
  }

  start(input: Start) {
    const { scope, participant, clientRequestId, goal, taskRef, sourceRef, limits } = input;
    clean(goal);
    return this.rooms.transaction(scope, async room => {
      const author = await this.rooms.actor(scope, participant, "assign");
      const { lead } = await this.rooms.access.requireLive(scope);
      const intent: unknown[] = sourceRef ? [goal, taskRef, sourceRef] : [goal, taskRef];
      if (limits) intent.push(limits);
      const receipt = this.rooms.replay(room, "startWork", clientRequestId, intent, author.memberId);
      if (receipt.id) return { value: findWork(room, receipt.id) };
      if (room.works.some(w => w.id === clientRequestId)) throw new Error("This work ID is already in use.");
      const original = sourceRef ? await this.rooms.message(room, sourceRef) : null;
      if (original) {
        // A completed notification leaves no queued job. Only a discussion proves
        // that posting this message did not already ask a teammate to act.
        if (original.author.kind !== "host" || !original.discussionOnly || original.mentionRefs.length) {
          throw new Error("Only a discussion-only message can start work.");
        }
        if (original.task && original.task.id !== taskRef) throw new Error("Keep the task linked to the original message.");
        if (room.works.some(w => w.sourceRef === original.id) || room.collaborations.some(c => c.sourceRef === original.id) ||
            room.jobs.some(j => j.sources.includes(original.id))) {
          throw new Error("This message already has work or a collaboration.");
        }
      }
      if (taskRef && (this.rooms.taskBusy(room, taskRef) || room.jobs.some(j => j.taskRef === taskRef))) {
        throw new Error("This task already has a teammate handling it.");
      }
      const taskRevision = taskRef ? (await this.rooms.access.objective?.(scope, taskRef, 1))?.revision : undefined;
      const task = taskRef ? await this.rooms.access.task(scope, taskRef, taskRevision) : null;
      const source = original ?? await this.rooms.append(room, { author, clientRequestId, text: goal, replyTo: null, threadRef: null, mentionRefs: [], task });
      const at = original ? new Date().toISOString() : source.at;
      const work: AutonomousWork = { id: clientRequestId, version: 0, goal, task, taskRevision, ...(limits && { limits, spentUsd: 0 }), sourceRef: source.id, ownerRef: lead.id,
        requesterId: author.memberId, requesterVersion: author.memberVersion, ...(source.threadRef && { threadRef: source.threadRef }),
        createdAt: at, updatedAt: at, status: "planning", steps: [], events: [], updates: [], replan: true };
      record(work, "started", goal);
      room.works.push(work);
      advance(room, work);
      room.requests[receipt.key] = { hash: receipt.hash, id: work.id };
      return { value: work, changed: true };
    });
  }

  change({ scope, participant, id, version, action, clientRequestId }: Change) {
    return this.rooms.transaction(scope, async room => {
      const { lead } = await this.rooms.access.require(scope);
      const author = await this.rooms.actor(scope, participant, "assign");
      const work = findWork(room, id);
      if (work.requesterId !== author.memberId || work.requesterVersion !== author.memberVersion) {
        throw new Error("Only the original requester can change this work.");
      }
      const receipt = this.rooms.replay(room, "changeWork", clientRequestId, [id, version, action], author.memberId);
      if (receipt.id) return { value: work };
      if (work.version !== version || terminal(work)) throw new Error("This work changed. Refresh before trying again.");
      if (work.steps.some(s => s.status === "unknown") && action.kind !== "cancel") {
        throw new Error("Wait for the original execution receipt before changing this work.");
      }
      switch (action.kind) {
        case "pause":
          if (work.status !== "running" && work.status !== "planning") throw new Error("Only active work can be paused.");
          withdraw(room, work); work.status = "paused";
          record(work, "paused", "Paused");
          break;
        case "resume":
          if (work.status !== "paused") throw new Error("Only paused work can be resumed.");
          work.status = "running";
          record(work, "resumed", "Resumed");
          break;
        case "cancel":
          withdraw(room, work); work.status = "cancelled"; delete work.question;
          record(work, "cancelled", "Cancelled");
          break;
        case "adjust":
          clean(action.text);
          if (work.task && this.rooms.access.objective) {
            const current = await this.rooms.access.objective(scope, work.task.id, 1);
            if (work.taskRevision !== current.revision) {
              for (const s of work.steps) if (s.status === "completed") s.status = "waiting";
              work.taskRevision = current.revision;
              work.task.title = current.title;
            }
          }
          withdraw(room, work);
          work.updates.push(action.text);
          work.replan = true;
          work.ownerRef = lead.id;
          delete work.question;
          if (work.status !== "paused") work.status = "planning";
          record(work, "adjusted", action.text);
          break;
        case "retry": {
          const step = work.steps.find(s => s.id === action.stepId);
          if (work.status !== "attention" || step?.status !== "failed") throw new Error("Only a failed assignment can be retried.");
          const target = step.kind === "verify" && step.rejected ? producer(work, step) : step;
          record(work, "retry", target.title, target);
          invalidate(room, work, target, step.result ?? step.instruction);
          break;
        }
      }
      work.lastChangeRequestId = clientRequestId;
      advance(room, work);
      room.requests[receipt.key] = { hash: receipt.hash, id };
      return { value: work, changed: true };
    });
  }

  async prepare(room: Room, job: RoomJob, members: Bot[], busy: string[], team: Team) {
    const { work, step } = jobStep(room, job);
    const actor = members.find(b => b.id === step.botRef)!;
    const experience: Record<string, number> = Object.create(null);
    for (const w of room.works) for (const s of w.steps) {
      if (s.status === "completed" && s.kind !== "plan") experience[s.botRef] = (experience[s.botRef] ?? 0) + 1;
    }
    for (const c of room.collaborations) for (const e of c.events) {
      if (e.botRef && (e.kind === "contributed" || e.kind === "completed")) experience[e.botRef] = (experience[e.botRef] ?? 0) + 1;
    }
    let taskText: string | undefined;
    if (work.task && this.rooms.access.objective) {
      const objective = await this.rooms.access.objective(room.scope, work.task.id);
      if (work.taskRevision && work.taskRevision !== objective.revision)
        throw new Error("The PM task changed. Adjust the goal to review the new requirements.");
      work.taskRevision = objective.revision;
      work.task.title = objective.title;
      taskText = JSON.stringify(objective);
    }
    let reviewInstructions: string | undefined;
    if (step.kind === "verify") reviewInstructions = await this.review.instructions(room.scope, work, step, actor);
    if (step.kind === "implement" && step.deliveryId) await this.review.moveDelivery(room.scope, step, "rework");
    if (step.kind === "report") await this.checkCandidates(room.scope, work, members);
    return assignmentPrompt({ scope: room.scope, team, work, step, members, busy, experience, taskText, reviewInstructions });
  }

  offered(room: Room, job: RoomJob) {
    const { work, step } = jobStep(room, job);
    // Previous observations belong to the previous run, including when
    // this attempt fails before making its first tool call.
    step.evidence = [];
    step.status = "offered";
    step.startedAt = new Date().toISOString();
    step.attempts++;
    record(work, "offered", step.title, step);
  }

  /** An ambiguous creation is reconciled by run ID; never replace it with a fresh run. */
  phase(room: Room, job: RoomJob) {
    const { work, step } = jobStep(room, job);
    if (terminal(work)) return;
    if (job.phase === "unknown" && step.status !== "unknown") {
      waitForUser(room, work, step, "Waiting for the original execution receipt. Do not repeat the operation.", "unknown");
    } else if (job.phase === "running" && step.status !== "running") {
      const recovered = step.status === "unknown";
      if (!step.startedAt) this.offered(room, job);
      step.status = "running";
      record(work, recovered ? "resumed" : "running", step.title, step);
      advance(room, work);
    }
  }

  fail(room: Room, job: RoomJob, error: unknown, overloaded = false) {
    const { work, step } = jobStep(room, job);
    room.jobs.splice(room.jobs.indexOf(job), 1);
    if (terminal(work)) {
      step.status = "blocked";
      step.finishedAt = new Date().toISOString();
      return;
    }
    if (overloaded) this.retryRead(room, work, step, errorText(error));
    else waitForUser(room, work, step, errorText(error), "failed");
    advance(room, work);
  }

  async checkCandidates(scope: WorkScope, work: AutonomousWork, members: Bot[]) {
    // A later verified step may intentionally update a file produced by a
    // prerequisite. Only that dependency chain can supersede the earlier bytes.
    const authors = work.steps.filter(s => s.kind === "implement");
    const graph = new Map(work.steps.map(s => [s.id, s]));
    const depends = (step: WorkStep, id: string): boolean =>
      step.dependsOn.some(dep => dep === id || depends(graph.get(dep)!, id));
    for (const author of authors) {
      const checked = work.steps.find(s => s.kind === "verify" && s.dependsOn.includes(author.id));
      if (!checked || checked.status !== "completed" || checked.candidate !== author.candidate) {
        throw new Error("Independent verification of the current version is still required.");
      }
      const bot = members.find(b => b.id === author.botRef);
      const remaining = author.evidence.filter(e => (e.kind === "file" || e.kind === "document") &&
        !authors.some(later => later !== author && depends(later, checked.id) &&
          later.evidence.some(v => v.kind === e.kind && v.label === e.label && (v.kind === "document" || v.detail === e.detail))));
      if (!remaining.length) continue;
      if (!bot || !await this.review.current(scope, { ...author, evidence: remaining }, bot)) {
        throw new Error("A verified artifact changed. Replan and verify the current version before reporting completion.");
      }
    }
  }

  /** A report assignment has no write grant. Only the implementer can submit
   * a PM draft; show the lead's verified maintenance findings for review. */
  private async maintenance(scope: WorkScope, work: AutonomousWork) {
    if (!work.task || !work.taskRevision) return "";
    const paths = [...new Set(work.steps.filter(step => step.kind === "implement" && step.status === "completed")
      .flatMap(step => step.evidence.filter(item => item.kind === "file").map(item => item.label)))];
    if (!paths.length) return "";
    try {
      const notices = await this.rooms.access.inspectKnowledge(scope, work.task.id, work.taskRevision, paths);
      if (!notices.length) return "";
      return `\n\nKnowledge review / 知识复核 (${work.task.id})\n` +
        notices.map(note => `- ${redactSecrets(note)}`).join("\n") +
        "\nUse pm_knowledge_propose for authorized changes. / 请通过有权限的实施角色提交待审建议。";
    } catch {
      return "\n\nKnowledge review unavailable. Check the task revision and PM access. / 无法复核知识，请核对任务版本及权限。";
    }
  }

  private async publish(room: Room, work: AutonomousWork, lead: Bot, text: string) {
    work.report = text;
    work.status = "completed";
    delete work.question;
    await this.rooms.append(room, { author: { kind: "bot", botRef: lead.id, name: lead.name }, text, clientRequestId: null,
      replyTo: work.sourceRef, threadRef: work.threadRef ?? work.sourceRef, sourceRefs: [work.sourceRef], task: work.task, mentionRefs: [] });
  }

  private retryRead(room: Room, work: AutonomousWork, step: WorkStep, reason: string) {
    // Attempts include previous candidates and conversations with helpers.
    // Give this input one chance to supply missing evidence, never replay a write.
    if (step.kind === "implement" || step.retryUsed) {
      waitForUser(room, work, step, reason, "failed");
      return;
    }
    step.retryUsed = true;
    step.status = "waiting";
    step.result = reason;
    record(work, "retry", reason, step);
  }

  async finish(room: Room, job: RoomJob, members: Bot[], text: string, items: readonly AgentTimelineItem[]) {
    const { work, step } = jobStep(room, job);
    const bot = members.find(b => b.id === job.botRef)!;
    room.jobs.splice(room.jobs.indexOf(job), 1);
    step.finishedAt = new Date().toISOString();
    if (terminal(work)) { step.status = "blocked"; return; }
    step.evidence = collectToolEvidence(items);
    try {
      if (work.task && work.taskRevision && this.rooms.access.objective &&
          (await this.rooms.access.objective(room.scope, work.task.id)).revision !== work.taskRevision) {
        waitForUser(room, work, step, "The task has changed since this plan was made. Check the PM task and adjust the goal.");
      } else if (work.replan) {
        // A user correction waits for outstanding side effects, but never publishes an obsolete conclusion.
        if (step.kind === "implement" || step.kind === "research") await this.worker(room, work, step, bot, members, text, items);
        else { step.status = "waiting"; record(work, "adjusted", "Superseded by a later instruction.", step); }
      } else if (step.kind === "plan") {
        const decision = parsePlan(text, members);
        if (decision.kind === "question") waitForUser(room, work, step, decision.text);
        else if (decision.kind === "answer") {
          if (work.steps.some(s => s.kind === "implement")) throw new Error("An implementation requires an independent check. Return the revised plan.");
          step.status = "completed"; step.result = decision.text;
          record(work, "completed", decision.text, step);
          await this.publish(room, work, bot, decision.text);
        } else applyPlan(work, decision.steps, decision.summary);
      } else await this.worker(room, work, step, bot, members, text, items);
    } catch (error) {
      // Validation details guide one read-only correction, never a retry of a write.
      // Issue messages can contain arbitrary model-supplied keys. Keep them out of shared records.
      const reason = error instanceof z.ZodError && step.kind !== "implement" && !step.retryUsed
        ? `Correct the response fields: ${error.issues.slice(0, 4).map(i => `${i.path.join(".") || "object"} (${i.code})`).join("; ")}`
        : errorText(error);
      this.retryRead(room, work, step, reason);
    }
    advance(room, work);
  }

  private canReplan(work: AutonomousWork) {
    // One autonomous revision per unresolved obstacle. A user update or a new
    // completed assignment establishes new facts; a fresh plan alone does not.
    let progress = false, blockers = 0;
    for (let i = work.events.length - 1; i >= 0; i--) {
      const event = work.events[i]!;
      if (event.kind === "adjusted" && !event.stepId) break;
      if (event.kind === "completed") progress = true;
      if (event.kind === "blocked" && (!progress || ++blockers >= 2)) return false;
    }
    return true;
  }

  private async worker(room: Room, work: AutonomousWork, step: WorkStep, bot: Bot, members: Bot[], text: string, items: readonly AgentTimelineItem[]) {
    let reply: StepDecision | undefined;
    try { reply = parseResult(text); }
    catch (error) { if (step.kind !== "verify" || !step.deliveryId) throw error; }
    if (reply?.kind === "blocked") {
      const helper = members.find(m => m.id === reply.helperRef && m.id !== step.botRef);
      if (helper && step.kind !== "help" && step.kind !== "report" && !step.dependsOn.some(id => id.startsWith("_help_"))) {
        askSpecialist(work, step, helper.id, reply.text);
      } else if (step.kind !== "report" && !work.replan && this.canReplan(work)) {
        step.status = "blocked";
        step.result = reply.text;
        record(work, "blocked", reply.text, step);
        withdraw(room, work);
        work.replan = true;
      } else waitForUser(room, work, step, reply.text);
      return;
    }
    let result: string;
    if (step.kind === "verify") {
      const verdict = await this.review.verdict(room.scope, work, step, bot, reply, items);
      if (verdict.kind === "missing") { this.retryRead(room, work, step, verdict.text); return; }
      if (verdict.kind === "stale") { waitForUser(room, work, step, verdict.text); return; }
      if (verdict.kind === "failed") {
        const author = producer(work, step);
        if (author.attempts >= 3 || (work.limits &&
            work.events.filter(e => e.kind === "rework").length >= work.limits.maxReworks)) {
          step.rejected = true;
          waitForUser(room, work, step, verdict.text, "failed"); return;
        }
        record(work, "failed", verdict.text, step);
        invalidate(room, work, author, `Independent check failed. Repair this candidate in place; do not create another copy. ${verdict.text}`);
        record(work, "rework", verdict.text, author);
        return;
      }
      await this.review.moveDelivery(room.scope, step, "finishDocument");
      result = verdict.text;
    } else {
      if (reply?.kind !== "done") throw new Error("Return the assigned work result or a concrete blocker.");
      if (step.kind === "implement") await this.review.capture(room.scope, step, bot, reply);
      if (step.kind === "report") {
        await this.checkCandidates(room.scope, work, members);
        const review = await this.maintenance(room.scope, work);
        await this.publish(room, work, bot, reply.text + review);
      }
      result = reply.text;
    }
    step.status = "completed";
    step.result = result;
    record(work, "completed", result, step);
  }
}
