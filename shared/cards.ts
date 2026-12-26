import { z } from "zod";

/** Plugin timeline cards the server appends and the client renders. */
export const PM_PROPOSAL_CARD = { kind: "pm-write-proposal", version: 2 } as const;
export const PM_RECEIPT_CARD = { kind: "pm-write-receipt", version: 2 } as const;
export const ROUTINE_RUN_CARD = { kind: "routine-run", version: 1 } as const;
export const NOTE_CARD = { kind: "note", version: 1 } as const;
export const ROUTINE_PROPOSAL_CARD = { kind: "routine-proposal", version: 1 } as const;
export const PM_LINKS_CARD = { kind: "pm-links", version: 1 } as const;

/** Both cards refer to the same durable approval record. V1's extra fields are never forwarded. */
export const ProposalReferenceSchema = z.object({ proposalId: z.string().min(1) });

export const RoutineRunCardSchema = z.object({
  routineId: z.string(),
  routineName: z.string(),
  runId: z.string(),
  trigger: z.string(),
  status: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  agentId: z.string().nullable(),
  output: z.string().nullable(),
  error: z.string().nullable(),
});
export type RoutineRunCard = z.infer<typeof RoutineRunCardSchema>;

export const NoteCardSchema = z.object({
  text: z.string().max(4000),
});

export const RoutineProposalCardSchema = z.object({
  botId: z.string(),
  routine: z.unknown(),
  summary: z.string(),
});

export const PmLinkItemSchema = z.object({
  kind: z.enum(["workspace", "project", "entity", "document"]),
  id: z.string(),
  title: z.string().default(""),
  /** The item's project, which can differ from the query target in workspace scope. */
  projectId: z.string().nullable().default(null),
});
export type PmLinkItem = z.infer<typeof PmLinkItemSchema>;

export const PmLinksCardSchema = z.object({
  workspaceId: z.string(),
  projectId: z.string().nullable().default(null),
  links: z.array(PmLinkItemSchema).max(8),
});
export type PmLinksCard = z.infer<typeof PmLinksCardSchema>;

/** Tools that delete or change lifecycle need a second confirmation in the UI. */
export function proposalRisk(toolName: string): "write" | "destructive" {
  return /(?:^|_)(delete|archive|restore|transition|remove)_|^pm_apply_migration$/.test(toolName)
    ? "destructive"
    : "write";
}
