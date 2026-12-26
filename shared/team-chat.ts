import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import type { PmScope } from "./pm";
import { WorkScopeSchema, type WorkScope } from "./work-scope";

export const TEAM_ROOM_LABEL = "dovspace.team-room";
export const TEAM_DISPATCH_LABEL = "dovspace.team-dispatch";

/** Only the server's labels and creation-time PM metadata qualify a team session. */
export function teamRunScope(labels: Record<string, string>, pm: PmScope | null): WorkScope | null {
  if (!(TEAM_ROOM_LABEL in labels) && !(TEAM_DISPATCH_LABEL in labels)) return null;
  if (!labels[TEAM_DISPATCH_LABEL] || !pm?.workspaceId || pm.projectIds.length !== 1) {
    throw new Error("This conversation's project cannot be verified.");
  }
  return WorkScopeSchema.parse({ teamId: labels[TEAM_ROOM_LABEL], workspaceId: pm.workspaceId, projectId: pm.projectIds[0] });
}

const ref = z.string().min(1).max(200);
const refs = z.array(ref).max(12);
const seq = z.number().int().nonnegative().safe();
const RoomActorSchema = z.object({ kind: z.enum(["host", "bot"]), name: z.string().nullable(), botRef: ref.nullable(),
  memberId: z.uuid().optional(), memberVersion: z.number().int().positive().optional() });
const participant = z.string().min(1).max(128).optional();
const topic = z.object({ root: ref, title: z.string().trim().min(1).max(120) });
export type RoomTopic = z.infer<typeof topic>;
const TaskSchema = z.object({ id: ref, title: z.string() });
export const TeamMessageSchema = z.object({
  id: ref, sequence: seq, clientRequestId: ref.nullable(), author: RoomActorSchema, at: z.string(),
  text: z.string(), replyTo: ref.nullable(), threadRef: ref.nullable(), mentionRefs: refs, task: TaskSchema.nullable(),
  discussionOnly: z.literal(true).optional(), sourceRefs: z.array(ref).min(1).max(32).optional(),
});
export type TeamMessage = z.infer<typeof TeamMessageSchema>;
export const CollaborationSchema = z.object({
  id: ref, sourceRef: ref, threadRef: ref.optional(), task: TaskSchema, topic: z.string(), question: z.string(), ownerRef: ref,
  memberRefs: refs, status: z.enum(["assigned", "working", "confirmation", "completed"]),
  at: z.string(), updatedAt: z.string(), conclusion: z.string().nullable(), author: RoomActorSchema,
  events: z.array(z.object({ kind: z.enum(["assigned", "working", "contributed", "confirmation", "completed"]),
    at: z.string(), botRef: ref.nullable(), messageRef: ref.nullable() })),
});
export type Collaboration = z.infer<typeof CollaborationSchema>;
export const teamListRpc = defineRpc({
  name: "bots.team.room.list", input: z.object({ scope: WorkScopeSchema, participant, before: seq.optional(), after: seq.optional(),
    threadRef: ref.optional(), messageRef: ref.optional(), limit: z.number().int().min(1).max(100).optional() }),
  output: z.object({ messages: z.array(TeamMessageSchema), collaborations: z.array(CollaborationSchema),
    topics: z.array(topic).optional(),
    notices: z.array(z.object({ sourceRef: ref, botRef: ref, state: z.enum(["assigned", "offered", "working", "unknown", "confirmation"]) })),
    version: seq, latestSequence: seq, throughSequence: seq, readThrough: seq, hasMore: z.boolean() }),
});
export type TeamPage = z.infer<typeof teamListRpc.output>;
export const teamSendRpc = defineRpc({
  name: "bots.team.room.send", input: z.object({ scope: WorkScopeSchema, participant, clientRequestId: ref, text: z.string().trim().min(1).max(8000),
    discussionOnly: z.boolean().optional(), expectedRecipients: refs.optional(),
    replyTo: ref.optional(), mentionRefs: refs.optional(), taskRef: ref.optional() }), output: z.object({ message: TeamMessageSchema }),
});
export const teamClaimRpc = defineRpc({
  name: "bots.team.room.claim", input: z.object({ scope: WorkScopeSchema, participant, sourceRef: ref, taskRef: ref,
    topic: z.string().trim().min(1).max(500), question: z.string().trim().min(1).max(2000), ownerRef: ref, memberRefs: refs.optional(), clientRequestId: ref }),
  output: z.object({ collaboration: CollaborationSchema }),
});
export const teamTopicRpc = defineRpc({
  name: "bots.team.room.topic", input: z.object({ scope: WorkScopeSchema, participant, sourceRef: ref, title: topic.shape.title, clientRequestId: ref }),
  output: topic,
});
export const teamReadRpc = defineRpc({ name: "bots.team.room.read", input: z.object({ scope: WorkScopeSchema, participant, throughSequence: seq }), output: z.object({ readThrough: seq }) });
export const teamRoomSubscription = defineSubscription({ name: "bots.team.room.changed", input: z.object({ scope: WorkScopeSchema, participant }), event: z.object({ scope: WorkScopeSchema, version: seq }) });
