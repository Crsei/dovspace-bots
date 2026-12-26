import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const ref = z.string().trim().min(1).max(200);
export const WorkScopeSchema = z.object({ teamId: ref, workspaceId: ref, projectId: ref });
export type WorkScope = z.infer<typeof WorkScopeSchema>;
export const workKey = (s: WorkScope) => JSON.stringify([s.teamId, s.workspaceId, s.projectId]);
const task = z.object({ id: ref, title: z.string() });
export const workProjectsRpc = defineRpc({name: "work.projects", input: z.object({teamId: ref}), output: z.object({projects:z.array(z.object({scope: WorkScopeSchema, name:z.string().nullable()}))})});
export const workTasksRpc = defineRpc({name:"work.tasks", input: WorkScopeSchema, output:z.object({tasks:z.array(task)})});
const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const workTaskRpc = defineRpc({
  name: "work.task", input: z.object({ scope: WorkScopeSchema, taskRef: ref }),
  output: task.extend({ url: z.string(), displayUrl: z.string(), revision }),
});
export type WorkTaskLink = z.infer<typeof workTaskRpc.output>;
export const workTaskPlanRpc = defineRpc({
  name: "work.task.plan", input: workTaskRpc.input.extend({ revision: revision.optional() }),
  output: z.object({ goal: z.string(), requirement: z.string(), conditions: z.array(z.string()), truncated: z.boolean() }),
});
export type WorkTaskPlan = z.infer<typeof workTaskPlanRpc.output>;

export const workDocumentsRpc = defineRpc({
  name: "work.documents", input: WorkScopeSchema,
  output: z.object({ documents: z.array(task.extend({ revision })) }),
});
export const workDocumentRpc = defineRpc({
  name: "work.document", input: z.object({ scope: WorkScopeSchema, documentRef: ref }),
  output: task.extend({ revision: z.string(), url: z.string() }),
});
export type WorkDocument = z.infer<typeof workDocumentRpc.output>;
export const workCandidatesRpc = defineRpc({
  name: "work.task.candidates", input: workTaskRpc.input.extend({ cursor: ref.optional() }),
  output: z.object({
    items: z.array(z.object({ sha: z.string(), source: z.string(), observedAt: z.string(), currentTask: z.boolean() })),
    next: z.string().nullable(),
  }),
});
