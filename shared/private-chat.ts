import { z } from "zod";
import { RoutineSchema, type Routine } from "./bot";
import { NoteCardSchema, PmLinksCardSchema, ProposalReferenceSchema, type PmLinksCard } from "./cards";
import { askPrompt, HandoffCardSchema, HandoffStatusSchema } from "./handoff";
import { displayPrivatePrompt } from "./prompt";
import { RunStatusSchema, type RunStatus } from "./run";
import { SKILL_LEARNING_CARD_KIND, SkillLearningCardSchema, type SkillLearningCardData } from "./skill-library";

export const PrivateHandoffSchema = HandoffCardSchema.pick({ requesterAgentId: true, targetAgentId: true, targetName: true, request: true, createdAt: true }).extend({
  // Older saved replies predate the id. Navigation uses the authorized target's live bot label.
  targetBotId: HandoffCardSchema.shape.targetBotId.optional(),
  status: HandoffStatusSchema.pick({ state: true, reply: true }),
});
export type PrivateHandoff = z.infer<typeof PrivateHandoffSchema>;
const routineRun = z.object({ routineName: z.string(), startedAt: z.string(), status: RunStatusSchema });
const routineProposal = z.object({ routine: RoutineSchema });
const legacyReceipt = z.object({ proposalId: z.null(), status: z.enum(["succeeded", "failed", "unknown"]) });
export type ChatItem =
  | { type: "user_message" | "assistant_message"; text: string }
  | { type: "proposal"; id: string }
  | { type: "receipt"; status: "succeeded" | "unknown" }
  | { type: "handoff" }
  | { type: "links"; card: PmLinksCard }
  | { type: "note"; text: string }
  | { type: "routine"; routine: Routine }
  | { type: "skill-learning"; proposal: SkillLearningCardData }
  | { type: "run"; routineName: string; startedAt: string; status: RunStatus };

type Source = { type: string; text?: unknown; pluginId?: string; version?: number; kind?: string; data?: unknown };

/** Hide transport instructions only in a host-labelled handoff. Never infer an author or an action from text. */
export function privateUserText(text: string, delegated: boolean): string {
  const start = "[Message from ";
  if (delegated && text.startsWith(start)) {
    const end = text.indexOf(", another Dovspace bot on this Paseo,", start.length);
    if (end > start.length) {
      const header = askPrompt(text.slice(start.length, end), "");
      if (text.startsWith(header)) return text.slice(header.length);
    }
  }
  return displayPrivatePrompt(text);
}

/** Projection happens before merge, search, bookmarks and rendering. Tool text can never create an action. */
export function privateChatItem(item: Source, chatId: string, delegated = false): ChatItem | null {
  if (item.type === "user_message" || item.type === "assistant_message") return typeof item.text === "string"
    ? { type: item.type, text: item.type === "user_message" ? privateUserText(item.text, delegated) : item.text } : null;
  if (item.type !== "plugin" || item.pluginId !== "dovspace-bots") return null;
  if (item.kind === "pm-write-proposal" || item.kind === "pm-write-receipt") {
    if (item.version !== 1 && item.version !== 2) return null;
    const ref = ProposalReferenceSchema.safeParse(item.data);
    if (ref.success) return { type: "proposal", id: ref.data.proposalId };
    if (item.version === 1 && item.kind === "pm-write-receipt") {
      const receipt = legacyReceipt.safeParse(item.data);
      if (receipt.success) return { type: "receipt", status: receipt.data.status === "succeeded" ? "succeeded" : "unknown" };
    }
    return null;
  }
  if (item.version !== 1) return null;
  switch (item.kind) {
    case "bot-handoff": {
      const card = PrivateHandoffSchema.safeParse(item.data);
      return card.success && card.data.requesterAgentId === chatId ? { type: "handoff" } : null;
    }
    case "pm-links": {
      const card = PmLinksCardSchema.safeParse(item.data);
      return card.success ? { type: "links", card: card.data } : null;
    }
    case "routine-run": {
      const card = routineRun.safeParse(item.data);
      return card.success ? { type: "run", ...card.data } : null;
    }
    case "routine-proposal": {
      const card = routineProposal.safeParse(item.data);
      return card.success ? { type: "routine", routine: card.data.routine } : null;
    }
    case SKILL_LEARNING_CARD_KIND: {
      const proposal = SkillLearningCardSchema.safeParse(item.data);
      return proposal.success && proposal.data.agentId === chatId ? { type: "skill-learning", proposal: proposal.data } : null;
    }
    case "note": {
      const card = NoteCardSchema.safeParse(item.data);
      return card.success ? { type: "note", text: card.data.text } : null;
    }
    default: return null;
  }
}

export const permissionImpacts = {
  shell: "Run a command with this agent’s access. It may read, change or delete files or contact other services.",
  read: "Read file contents. Information from those files may be shared with the agent’s provider.",
  write: "Create or change files using this agent’s access. Existing content may be replaced.",
  search: "Search for information. Depending on the source, the search may read local data or contact an external service.",
  fetch: "Contact an external service. Request information may leave this host.",
  plan: "Continue with a plan. The agent may take further actions; this is not a PM change approval.",
  mode: "Change how this agent operates. Its access or approval requirements may change.",
  other: "The exact impact is not available here. This may use the agent’s access to files or connected services. Review the request in Paseo first, or deny it.",
} as const;
export function permissionImpact(kind: string, detail?: string): keyof typeof permissionImpacts {
  if (kind === "plan" || kind === "mode") return kind;
  if (kind !== "tool") return "other";
  switch (detail) {
    case "edit": case "write": return "write";
    case "shell": case "read": case "search": case "fetch": return detail;
    default: return "other";
  }
}
