import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const SKILL_MAX_BYTES = 48 * 1024;
const SHARED_SKILL_ID = /^shared:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const SharedSkillIdSchema = z.string().regex(SHARED_SKILL_ID);
export function isSharedSkillId(id: string): boolean {
  return SHARED_SKILL_ID.test(id);
}

const versionSha = z.string().regex(/^[0-9a-f]{64}$/);
const gitSha = z.string().regex(/^[0-9a-f]{40}$/);
const revision = z.uuid();
const skillName = z.string().trim().min(1).max(120).regex(/^[^\x00-\x1f\x7f]+$/);
const skillDescription = z.string().trim().min(1).max(500).regex(/^[^\x00-\x1f\x7f]+$/);
export const SkillDraftSchema = z.object({
  name: skillName,
  description: skillDescription,
  // Validate without trimming: the review must include the exact UTF-8 content.
  content: z.string().min(1).max(SKILL_MAX_BYTES),
});
export type SkillDraft = z.infer<typeof SkillDraftSchema>;

export const GitHubSkillInputSchema = z.object({
  repo: z.string().trim().min(1).max(1024),
  path: z.string().trim().max(400).optional(),
  ref: z.string().trim().max(200).optional(),
});

export const SKILL_LEARNING_CARD_KIND = "bot-skill-learning";
export const SkillLearningCardSchema = z.object({
  proposalId: SharedSkillIdSchema,
  botId: z.string().regex(/^[A-Za-z0-9_-]+$/),
  agentId: z.string().min(1).max(300),
});
export type SkillLearningCardData = z.infer<typeof SkillLearningCardSchema>;

export const SkillSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("manual") }),
  z.object({ kind: z.literal("github"), repo: z.string(), path: z.string(), ref: z.string().nullable(), commit: gitSha, blob: gitSha }),
  z.object({ kind: z.literal("learned"), botId: SkillLearningCardSchema.shape.botId, agentId: SkillLearningCardSchema.shape.agentId }),
]);

export const SkillEntrySchema = SkillDraftSchema.extend({
  id: SharedSkillIdSchema,
  source: SkillSourceSchema,
  sha: versionSha,
  reviewedSha: versionSha.nullable(),
  enabled: z.boolean(),
  revision,
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SkillEntry = z.infer<typeof SkillEntrySchema>;
const SkillSummarySchema = SkillEntrySchema.omit({ content: true });
export type SkillSummary = z.infer<typeof SkillSummarySchema>;

const skillIdentity = z.object({ id: SharedSkillIdSchema, revision });
export const skillLibraryListRpc = defineRpc({ name: "skills.list", input: z.object({}), output: z.array(SkillSummarySchema) });
export const skillLibraryReadRpc = defineRpc({ name: "skills.read", input: skillIdentity.pick({ id: true }), output: SkillEntrySchema.nullable() });
export const skillLibraryManageRpc = defineRpc({
  name: "skills.manage",
  input: z.discriminatedUnion("action", [
    z.object({ action: z.literal("create"), draft: SkillDraftSchema }),
    z.object({ action: z.literal("import"), source: GitHubSkillInputSchema }),
    skillIdentity.extend({ action: z.literal("edit"), draft: SkillDraftSchema }),
    skillIdentity.extend({ action: z.literal("refresh") }),
    skillIdentity.extend({ action: z.literal("enable"), sha: versionSha }),
    skillIdentity.extend({ action: z.literal("disable") }),
    skillIdentity.extend({ action: z.literal("delete") }),
  ]),
  output: SkillEntrySchema.nullable(),
});

const learningRequest = z.object({ proposal: SkillLearningCardSchema });
export const skillLearningRpc = defineRpc({
  name: "skills.learning",
  input: z.discriminatedUnion("action", [
    learningRequest.extend({ action: z.literal("read") }),
    learningRequest.extend({ action: z.literal("save"), sha: versionSha }),
    learningRequest.extend({ action: z.literal("discard") }),
  ]),
  output: z.discriminatedUnion("status", [
    z.object({ status: z.literal("pending"), draft: SkillDraftSchema, sha: versionSha }),
    z.object({ status: z.literal("saved") }),
    z.object({ status: z.literal("missing") }),
  ]),
});
