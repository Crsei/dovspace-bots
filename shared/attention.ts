import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { foldText, redactSecrets } from "./activity";
import { HandoffApprovalRefSchema } from "./bot-permissions";
import { workRiskSchema } from "./team-followup";
import { WorkScopeSchema } from "./work-scope";

// References are navigation targets, never labels. Keep provider inputs, tool descriptions,
// handoff messages, prompts, raw errors and routine output in their original surfaces.
const origin = z.object({ botId: z.string(), agentId: z.string(), scope: WorkScopeSchema.nullable() });
const chat = origin.extend({
  title: z.string(), at: z.string(), questions: z.number().int().nonnegative(), permissions: z.number().int().nonnegative(),
});
export const attentionRpc = defineRpc({
  name: "bots.attention.list",
  input: z.object({}),
  output: z.object({
    chats: z.array(chat),
    handoffs: z.array(origin.extend({
      ...HandoffApprovalRefSchema.shape, targetBotId: z.string(), status: z.enum(["pending", "dispatching"]),
    })),
    confirmations: z.array(z.object({
      scope: WorkScopeSchema, recordId: z.string(), botId: z.string(), topic: z.string(), task: z.string(),
      risks: z.array(workRiskSchema).optional(),
    })),
    routines: z.array(z.object({
      botId: z.string(), routineId: z.string(), startedAt: z.string(), agentId: z.string().nullable(),
      status: z.enum(["failed", "partial", "unknown", "scope-stale", "skipped-busy", "skipped-missed"]),
    })),
    unavailable: z.array(z.enum(["chats", "handoffs", "teams", "routines"])),
  }),
});
export type AttentionSnapshot = z.infer<typeof attentionRpc.output>;
export type ChatRequest = z.infer<typeof chat>;

export function requestSummary(requests: readonly { kind: string }[], title: string) {
  let questions = 0;
  for (const request of requests) if (request.kind === "question") questions++;
  return { questions, permissions: requests.length - questions, title: foldText(redactSecrets(title), 120) };
}

/** The attention flag can clear on read. Inspect pending requests on labeled directory
 * entries instead, including background workspaces, without fetching any timelines. */
export async function* botDirectory<T>(labels: Record<string, string>, list: (options: {
  filter: { labels: Record<string, string>; includeBackground: boolean; includeArchived: boolean };
  includeBackground: boolean; page: { limit: number; cursor?: string };
}) => Promise<{ entries: { agent: T }[]; pageInfo: { nextCursor: string | null } }>) {
  const visited = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = await list({
      filter: { labels, includeBackground: true, includeArchived: false }, includeBackground: true,
      page: { limit: 100, ...(cursor ? { cursor } : {}) },
    });
    yield page.entries;
    cursor = page.pageInfo.nextCursor;
    if (cursor) {
      if (visited.has(cursor)) throw new Error("The host repeated a conversation page.");
      visited.add(cursor);
    }
  } while (cursor);
}
