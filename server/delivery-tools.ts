import { z } from "zod";
import { DeliveryAddressSchema, documentCandidate, documentId, ReadbackSchema, VerificationSchema } from "../shared/delivery";
import { scopeAllows, type PmTarget } from "../shared/pm";
import { teamOf } from "../shared/team";
import { teamRunScope } from "../shared/team-chat";
import { ASKED_BY_LABEL } from "../shared/handoff";
import { workKey, type WorkScope } from "../shared/work-scope";
import type { DeliveryService, DocumentInspection } from "./delivery";
import { GateError, gate } from "./delivery-state";
import { inputSchemaOf, type McpTool, type ToolCaller } from "./tools";

const documentPage = z.object({ items: z.tuple([z.object({
  id: z.string(), entity: z.literal("document"), archived: z.literal(false), projectId: z.string(),
  revision: z.string(), body: z.string(), bodyOffset: z.number().int().nonnegative(), nextBodyOffset: z.number().int().positive().nullable(),
})]) });

// One in-progress inspection per chat. Retain only the cursor, never the body.
export class ReviewSession {
  inspection?: DocumentInspection;

  begin(scope: WorkScope, id: string, version: number, candidate: string) {
    const previous = this.inspection;
    if (!previous || previous.id !== id || previous.version !== version || previous.candidate !== candidate || workKey(previous.scope) !== workKey(scope)) {
      this.inspection = { scope, id, version, candidate, nextBodyOffset: 0 };
    }
    const bodyOffset = this.inspection!.nextBodyOffset;
    return bodyOffset === null ? null : {
      target: { workspaceId: scope.workspaceId, projectId: scope.projectId },
      arguments: { id: documentId(candidate), bodyOffset, bodyLimit: 4000 },
    };
  }

  observe(target: PmTarget, result: unknown) {
    const current = this.inspection;
    if (!current || current.nextBodyOffset === null || target.workspaceId !== current.scope.workspaceId || target.projectId !== current.scope.projectId) return;
    const parsed = documentPage.safeParse(result);
    if (!parsed.success) return;
    const page = parsed.data.items[0];
    if (documentCandidate(page) !== current.candidate || page.bodyOffset !== current.nextBodyOffset ||
        (page.nextBodyOffset !== null && page.nextBodyOffset <= page.bodyOffset)) return;
    this.inspection = { ...current, nextBodyOffset: page.nextBodyOffset };
  }
}

async function reviewScope(caller: ToolCaller, projectId: string | null) {
  const [chat, values] = await Promise.all([caller.host.chatOf(caller.agentId), caller.host.values()]);
  const bot = values?.bots.find(b => b.id === caller.bot.id && !b.archived);
  const room = chat && teamRunScope(chat.labels, chat.scope);
  const team = values && teamOf(caller.bot.id, values.teams, room?.teamId);
  gate(team && projectId && caller.scope.workspaceId && (room || !chat?.labels[ASKED_BY_LABEL]),
    "Select a team project this chat can access.");
  const scope: WorkScope = { teamId: team.id, workspaceId: caller.scope.workspaceId, projectId };
  gate(chat?.botId === caller.bot.id && chat.scope && bot && scopeAllows(chat.scope, scope) &&
    scopeAllows(caller.scope, scope) && scopeAllows(bot.pm, scope), "This chat cannot review deliveries in this project.");
  return scope;
}

async function identity(caller: ToolCaller, scope: WorkScope) {
  const current = await reviewScope(caller, scope.projectId);
  gate(workKey(current) === workKey(scope), "This chat cannot review deliveries in this project.");
  return caller.bot.id;
}
function reviewerTool<T extends z.ZodType>(name: string, description: string, schema: T,
  action: (input:z.output<T>,caller:ToolCaller)=>Promise<unknown>): McpTool {
  return {name,description,inputSchema:inputSchemaOf(schema),async run(args,caller) {
    const input = schema.safeParse(args);
    if (!input.success) throw new GateError("Check the project, candidate and evidence fields and try again.");
    try { return JSON.stringify(await action(input.data,caller)); }
    catch (e) { if (e instanceof GateError) throw e; throw new Error("Delivery evidence is unavailable. Refresh project access before reviewing."); }
  }};
}

/** Only Relay.toolsFor may expose these tools, after its per-chat HMAC check. No host or model-supplied actor ID. */
export function deliveryTools(service: DeliveryService, caller: ToolCaller): McpTool[] {
  if (caller.bot.archived || !caller.scope.projectIds.length) return [];
  return [
    reviewerTool("list_deliveries", "List real deliveries in this chat's team and PM project. Omit projectId to use the current project. Use the returned scope and id with read_delivery.",
      z.object({projectId:z.string().optional(),after:z.string().max(200).optional()}),async ({projectId,after},c) => {
        const scope = await reviewScope(c, projectId ?? c.scope.defaultProjectId);
        return {scope,...await service.list({scope,after})};
      }),
    reviewerTool("read_delivery", "Read the candidate, version, assignments and evidence. For documents, pass nextDocumentRead directly to pm_read, then advance bodyOffset using nextBodyOffset until null.", DeliveryAddressSchema,async (input,c) => {
      await identity(c,input.scope);
      const d = await service.get(input);
      if (!d.candidate?.startsWith("pm:")) return d;
      return { ...d, nextDocumentRead: c.review.begin(input.scope, d.id, d.version, d.candidate) };
    }),
    reviewerTool("verify_delivery", "Submit your own independent check of the exact candidate from read_delivery. For pm:DOC-ID@revision, inspect the document with pm_read and match its revision. Supply the delivery version, assigned conditionId (or production regression issue id), measurement and an accessible PM evidence task. Reuse requestId on response loss. Do not infer success from a title or chat.", VerificationSchema,
      (input,c) => service.submit(input,"verify",()=>identity(c,input.scope),c.review.inspection)),
    reviewerTool("review_delivery", "Record an independent post-release readback comparing the original baseline metric and unit, with an accessible PM evidence task. Never approve a production deployment here.", ReadbackSchema,
      (input,c) => service.submit(input,"review",()=>identity(c,input.scope))),
  ];
}
