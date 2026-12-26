import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import { ReviewSession } from "./delivery-tools";
import { createHash } from "node:crypto";
import type { AutonomousWork, WorkStep } from "../shared/autonomy";
import type { Bot } from "../shared/bot";
import { documentCandidate, documentId, reviewRequest, type DeliveryDetail } from "../shared/delivery";
import type { WorkScope } from "../shared/work-scope";
import type { TeamRooms } from "./team-chat";
import type { DeliveryService } from "./delivery";
import type { StepDecision } from "./autonomy-plan";
import { captureFiles, commandPassed, verifyFiles } from "./autonomy-evidence";

export function producer(work: AutonomousWork, check: WorkStep) {
  const author = work.steps.find(s => s.kind === "implement" && check.dependsOn.includes(s.id));
  if (!author || author.botRef === check.botRef || !author.candidate) throw new Error("No independent, versioned candidate to check.");
  return author;
}

// Without a linked PM task there is no Delivery record. Inspect the actual tool results
// for this turn instead; titles, search excerpts and the bot's own claims are not receipts.
function sawDocument(items: readonly AgentTimelineItem[], scope: WorkScope, step: WorkStep) {
  const session = new ReviewSession();
  session.begin(scope, step.runId!, step.attempts, step.candidate!);
  for (const item of items) {
    if (item.type !== "tool_call" || item.status !== "completed" || item.error || !/(?:^|[_.:/-])pm_read$/.test(item.name) || item.detail.type !== "unknown") continue;
    let body: unknown = item.detail.output;
    if (typeof body === "string") {
      try { body = JSON.parse(body); } catch { continue; }
    }
    session.observe(scope, body);
    if (session.inspection?.nextBodyOffset === null) return true;
  }
  return false;
}

type Verdict = { kind: "passed" | "failed" | "missing" | "stale"; text: string };

export class AutonomousReview {
  constructor(private readonly access: TeamRooms["access"], private readonly delivery?: DeliveryService) {}

  async capture(scope: WorkScope, step: WorkStep, bot: Bot, result: Extract<StepDecision, { kind: "done" }>) {
    const previous = step.candidate;
    if (result.files) {
      const evidence = await captureFiles(bot, result.files);
      // This is a local content fingerprint, never a Git candidate or deployment record.
      const version = evidence.map(e => [e.label, e.revision]).sort(([a], [b]) => a!.localeCompare(b!));
      step.candidate = `files:${createHash("sha256").update(JSON.stringify(version)).digest("hex")}`;
      step.evidence = [...evidence, ...step.evidence];
    } else if (result.documentId && this.access.document) {
      const doc = await this.access.document(scope, result.documentId);
      step.candidate = documentCandidate(doc);
      step.evidence = [{ kind: "document", label: doc.id, revision: doc.revision, detail: doc.title }, ...step.evidence];
    } else throw new Error("The implementation needs actual file paths or a PM document ID. Check the original run before retrying.");
    if (previous === step.candidate) throw new Error("The rejected version has not changed. Inspect the counterexample before continuing.");
  }

  async current(scope: WorkScope, author: WorkStep, bot: Bot): Promise<boolean> {
    if (author.candidate?.startsWith("files:")) return verifyFiles(bot, author.evidence);
    if (!author.candidate?.startsWith("pm:") || !this.access.document) return false;
    const doc = await this.access.document(scope, documentId(author.candidate));
    return documentCandidate(doc) === author.candidate;
  }

  async instructions(scope: WorkScope, work: AutonomousWork, check: WorkStep, bot: Bot) {
    const author = producer(work, check);
    if (!await this.current(scope, author, bot)) throw new Error("The candidate changed or is not available in the reviewer's workspace. Check the workspaces and replan.");
    check.candidate = author.candidate;
    if (!work.task || !author.candidate!.startsWith("pm:")) return;
    const service = this.delivery;
    if (!service) throw new Error("Delivery evidence is unavailable.");
    // Stable keys cover a crash between a delivery transaction and the room commit.
    const run = check.runId!;
    let d = author.deliveryId ? await service.get({ scope, id: author.deliveryId }) : await service.create({
      scope, requestId: `autonomy:${run}`, plan: {
        kind: "document", goal: work.goal.slice(0, 240), taskRef: work.task.id,
        requirement: author.instruction.slice(0, 2000), implementerRef: author.botRef,
        conditions: [{ title: check.output.slice(0, 240), reviewerRef: check.botRef }],
      },
    });
    if (d.stage === "draft") d = await service.change({ scope, id: d.id, version: d.version,
      requestId: `implement:${run}`, action: { kind: "implement" } });
    if (d.stage === "implementation") d = await service.change({ scope, id: d.id, version: d.version,
      requestId: `accept:${run}`, action: { kind: "accept", candidate: author.candidate! } });
    author.deliveryId = check.deliveryId = d.id;
    const condition = d.conditions[0]!;
    if (d.candidate !== author.candidate || condition.reviewerRef !== check.botRef || d.stage !== "acceptance") {
      throw new Error("The delivery has changed. Check the selected document and reviewer.");
    }
    return reviewRequest(scope, d, condition.id,
      `First call read_delivery, then pass its exact nextDocumentRead object to pm_read. Read every page. Verify all criteria together. Submit a measurement {metric,unit,value} and evidenceTaskRef ${work.task.id} with verify_delivery. Use its recorded outcome. Do not submit when evidence is missing.`).text;
  }

  async verdict(scope: WorkScope, work: AutonomousWork, step: WorkStep, bot: Bot, result: StepDecision | undefined, items: readonly AgentTimelineItem[]): Promise<Verdict> {
    const author = producer(work, step);
    if (step.candidate !== author.candidate || !await this.current(scope, author, bot)) {
      return { kind: "stale", text: "The candidate changed during review. The previous result is no longer valid." };
    }
    if (step.deliveryId && this.delivery) {
      const d = await this.delivery.get({ scope, id: step.deliveryId });
      const condition = d.conditions[0]!;
      if (d.candidate !== author.candidate || condition.reviewerRef !== bot.id || !condition.measurement || condition.outcome === "pending") {
        return { kind: "missing", text: "No matching verify_delivery receipt. Inspect the missing evidence and submit the assigned check." };
      }
      const { metric, value, unit } = condition.measurement;
      const measurement = `${metric}: ${value} ${unit}`;
      step.evidence.push({ kind: "document", label: documentId(d.candidate!), revision: d.candidate!.split("@")[1], detail: measurement });
      if (condition.outcome === "passed" && result?.kind === "failed") return { kind: "stale", text: `Conflicting evidence: ${measurement}. ${result.text}` };
      return { kind: condition.outcome, text: `${measurement}\n${result?.text ?? condition.title}` };
    }
    if (!result || (result.kind !== "passed" && result.kind !== "failed")) {
      return { kind: "missing", text: result?.text ?? "No independent test result was recorded." };
    }
    if (author.candidate!.startsWith("files:")) {
      const commands = step.evidence.filter(e => e.kind === "command");
      if (!commands.length || (result.kind === "passed" && !commands.every(commandPassed))) {
        return { kind: "missing", text: `Run the independent check via a native shell command with visible output. A chat reply is not evidence. ${result.text}` };
      }
    } else if (!sawDocument(items, scope, step)) {
      return { kind: "missing", text: "Read the pinned PM document with pm_read from bodyOffset 0 to the last page." };
    }
    else step.evidence.push(...author.evidence.filter(item => item.kind === "document"));
    return { kind: result.kind, text: result.text };
  }

  async moveDelivery(scope: WorkScope, step: WorkStep, action: "rework" | "finishDocument") {
    if (!step.deliveryId || !this.delivery) return;
    const d: DeliveryDetail = await this.delivery.get({ scope, id: step.deliveryId });
    if ((action === "finishDocument" && d.stage === "complete") || (action === "rework" && d.stage === "implementation")) return;
    if (d.candidate !== step.candidate) throw new Error("The reviewed candidate has changed.");
    await this.delivery.change({ scope, id: d.id, version: d.version, requestId: `${action}:${step.runId}`, action: { kind: action } });
  }
}
