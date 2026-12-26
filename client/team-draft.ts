import { z } from "zod";
import { workKey, type WorkScope } from "../shared/work-scope";

export function teamDraftKey(hostId: string, scope: WorkScope, memberId?: string) {
  return JSON.stringify(["team", hostId, workKey(scope), ...(memberId ? [memberId] : [])]);
}

const ref = z.string().min(1).max(200);
const draftSchema = z.object({ text: z.string().max(8000), mentions: z.array(ref).max(12),
  reply: z.object({ id: ref, root: ref, preview: z.string().max(160), botRef: ref.optional() }).nullable(),
  discussionOnly: z.boolean().optional(), expectedRecipients: z.array(ref).max(12).optional(),
  task: z.object({ id: ref, title: z.string() }).nullable(), request: ref.nullable() });
export type TeamDraft = z.infer<typeof draftSchema>;
export const emptyTeamDraft: TeamDraft = { text: "", mentions: [], reply: null, task: null, request: null };
const prefix = "team-draft:1\n";

/** The device draft slot is keyed by host + scope. An unconfirmed send keeps its immutable request key. */
export function readTeamDraft(value: string): TeamDraft {
  if (!value) return emptyTeamDraft;
  if (value.startsWith(prefix)) {
    try { return draftSchema.parse(JSON.parse(value.slice(prefix.length))); } catch { return emptyTeamDraft; }
  }
  return { ...emptyTeamDraft, text: value.slice(0, 8000) };
}
export function writeTeamDraft(draft: TeamDraft): string {
  return draft.text || draft.reply || draft.task || draft.mentions.length || draft.request || draft.discussionOnly ? prefix + JSON.stringify(draft) : "";
}
export function requestKey() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}
export function draftRequest(d: TeamDraft & { request: string }) {
  return { text: d.text.trim(), clientRequestId: d.request, mentionRefs: d.mentions,
    ...(d.discussionOnly && { discussionOnly: true }), ...(d.expectedRecipients && { expectedRecipients: d.expectedRecipients }),
    ...(d.reply ? { replyTo: d.reply.id } : {}), ...(d.task ? { taskRef: d.task.id } : {}) };
}
