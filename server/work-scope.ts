import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { teamBots } from "../shared/team";
import { scopeAllows } from "../shared/pm";
import { pmEntityUrl, pmTaskDisplayUrl } from "../shared/pm-links";
import { CandidateSchema } from "../shared/delivery";
import {
  workCandidatesRpc, workDocumentRpc, workDocumentsRpc, workProjectsRpc, workTaskPlanRpc,
  workTaskRpc, workTasksRpc, type WorkScope, type WorkTaskPlan,
} from "../shared/work-scope";
import type { BotsHost } from "./host";
import type { Bot } from "../shared/bot";
import { taskKnowledge, type KnowledgeTask } from "./pm/knowledge";
import type { PmBridge } from "./pm/bridge";
import { listWorkspaces } from "./pm/connection";

const item = z.object({
  id: z.string(), title: z.string(), projectId: z.string().nullable(), entity: z.string(),
  archived: z.boolean().optional(), revision: z.string().optional(),
  body: z.string().optional(), nextBodyOffset: z.number().nullable().optional(),
  fields: z.object({ goal: z.string().nullable().optional() }).optional(),
  properties: z.array(z.object({ field: z.string(), value: z.unknown() })).optional(),
});
const itemsPage = z.object({ items: z.array(item), nextCursor: z.string().nullable() });
const statements = z.array(z.object({ text: z.string() }));
const taskBrief = z.object({ brief: z.object({
  task: z.object({ workspaceId: z.string(), projectId: z.string(), taskId: z.string(), revision: z.string() }),
  goals: statements, acceptanceCriteria: statements, truncation: z.object({ statements: z.boolean() }),
}) });
const executionPage = z.object({
  kind: z.literal("automation_executions"), nextCursor: z.string().nullable(),
  executions: z.array(z.object({ id: z.string(), status: z.string(), configSnapshot: z.object({
    projectId: z.string(), action: z.object({ kind: z.string(), arguments: z.unknown().optional() }),
  }) })),
});
const prArguments = z.object({ taskIds: z.tuple([z.string()]), repository: z.object({ pullRequestNumber: z.number().positive() }) });
const executionSnapshot = z.object({ kind: z.literal("automation_snapshot"), snapshot: z.object({
  executionId: z.string(), projectId: z.string(), workspaceId: z.string(),
  sources: z.array(z.object({ kind: z.string(), refId: z.string(), id: z.string(), revision: z.string(), projectId: z.string(), workspaceId: z.string() })),
  pullRequests: z.array(z.object({ id: z.string(), sourceRefId: z.string(), taskId: z.string(), taskRevision: z.string(), headSha: z.string(), observedAt: z.string() })),
}) });
const unavailable = () => new Error("This team or project is no longer accessible.");
const taskLabel = ({id,title}:{id:string;title:string}) => title.trim() === id ? "" : title.trim();

export class WorkAccess {
  constructor(private host: BotsHost, private bridge: PmBridge) {}

  private async roster(teamId: string) {
    const values = await this.host.values();
    const team = values?.teams.find(t => t.id === teamId);
    if (!team || !values) throw unavailable();
    const {lead, members} = teamBots(team, values.bots);
    if (!lead || !lead.pm.workspaceId) throw unavailable();
    return {team, lead, members: [lead, ...members]};
  }

  /** Local history belongs to this trusted host. Revoked team/lead scopes fail even offline. */
  async require(scope: WorkScope) {
    const {team, lead, members} = await this.roster(scope.teamId);
    if (!scopeAllows(lead.pm, scope)) throw unavailable();
    return {team, lead, members:members.filter(b => scopeAllows(b.pm, scope)), pm:{workspaceId:scope.workspaceId,projectIds:[scope.projectId],defaultProjectId:scope.projectId,snapshotAt:lead.pm.snapshotAt}};
  }

  private async read(scope: WorkScope, name: string, args: Record<string, unknown>) {
    const {pm} = await this.require(scope);
    const {record} = await this.bridge.read(pm, name, args, scope.projectId);
    if (record.status !== "succeeded" || (record.target &&
        (record.target.workspaceId !== scope.workspaceId || record.target.projectId !== scope.projectId))) throw unavailable();
    await this.require(scope);
    return record.result;
  }

  async requireLive(scope: WorkScope) {
    itemsPage.parse(await this.read(scope, 'pm_query', {entity:'work_item',projectId:scope.projectId,query:null,after:null,limit:1}));
    return this.require(scope);
  }

  async projects(teamId: string) {
    const {lead} = await this.roster(teamId);
    const workspaceId = lead.pm.workspaceId!;
    let names = new Map<string,string>();
    try {
      const ws = (await listWorkspaces(await this.bridge.connection())).find(w => w.id === workspaceId);
      if (ws) names = new Map((await this.bridge.projects(ws)).filter(p => p.name && p.name !== p.id).map(p=>[p.id,p.name]));
    } catch { /* PM offline: allow reopening locally authorized history, never authorize PM actions here. */ }
    return lead.pm.projectIds.map(projectId => ({scope:{teamId,workspaceId,projectId},name:names.get(projectId) ?? null}));
  }

  private async entities(scope: WorkScope, entity: "work_item" | "document") {
    const rows: z.infer<typeof item>[] = [];
    let after: string|null = null;
    const seen = new Set<string>();
    do {
      const page = itemsPage.parse(await this.read(scope,'pm_query',{entity,projectId:scope.projectId,query:null,after,limit:20}));
      for (const row of page.items) if (!row.archived && row.entity === entity && row.projectId === scope.projectId) rows.push(row);
      after = page.nextCursor;
      if (after && (seen.has(after) || seen.size >= 100)) throw new Error('This project list is too large to load.');
      if (after) seen.add(after);
    } while (after);
    return rows;
  }

  async tasks(scope: WorkScope) {
    return (await this.entities(scope, "work_item")).map(row => ({ id: row.id, title: taskLabel(row) }));
  }

  private async entity(scope: WorkScope, id: string, entity: "work_item" | "requirement" | "document", bodyLimit = 1) {
    const { items } = itemsPage.parse(await this.read(scope, "pm_read", { id, bodyOffset: 0, bodyLimit }));
    const row = items.find(i => !i.archived && i.id === id && i.entity === entity && i.projectId === scope.projectId);
    if (!row) throw unavailable();
    return row;
  }

  async task(scope: WorkScope, taskRef: string, expectedRevision?: string) {
    const task = await this.entity(scope, taskRef, "work_item");
    if (expectedRevision && task.revision !== expectedRevision) throw new Error("The PM task changed before dispatch.");
    return {id:task.id,title:taskLabel(task)};
  }

  async taskLink(scope: WorkScope, taskRef: string) {
    const task = await this.entity(scope, taskRef, "work_item");
    if (!task.revision) throw unavailable();
    const { baseUrl } = await this.bridge.connection();
    await this.require(scope);
    return {
      id: task.id, title: taskLabel(task), revision: task.revision,
      url: pmEntityUrl(baseUrl, scope.workspaceId, scope.projectId, task.id),
      displayUrl: pmTaskDisplayUrl(baseUrl, scope.workspaceId, scope.projectId, task.id),
    };
  }

  async knowledge(scope: WorkScope, bot: Bot, input: Omit<KnowledgeTask, "revision"> & { revision?: string }) {
    const { members, pm } = await this.require(scope);
    const current = members.find(member => member.id === bot.id);
    if (!current || current.updatedAt !== bot.updatedAt) throw unavailable();
    const revision = input.revision ?? (await this.entity(scope, input.taskId, "work_item")).revision;
    if (!revision) throw unavailable();
    const text = await taskKnowledge(this.bridge, pm, current, { ...input, revision });
    return { text, revision };
  }

  async inspectKnowledge(scope: WorkScope, taskId: string, revision: string, paths: string[]) {
    if ((await this.entity(scope, taskId, "work_item")).revision !== revision) throw unavailable();
    const result = await this.read(scope, "pm_knowledge_inspect", { projectId: scope.projectId, taskId, paths });
    const { knowledgeBase } = z.object({
      kind: z.literal("project_knowledge"), knowledgeBase: z.object({ notices: z.array(z.string()) }),
    }).parse(result);
    return knowledgeBase.notices;
  }

  async objective(scope: WorkScope, id: string, bodyLimit = 6000) {
    const row = await this.entity(scope, id, "work_item", bodyLimit);
    if (!row.revision) throw unavailable();
    return { revision: row.revision, title: taskLabel(row), body: row.body ?? "", nextBodyOffset: row.nextBodyOffset };
  }

  async document(scope: WorkScope, documentRef: string) {
    const doc = await this.entity(scope, documentRef, "document");
    if (!doc.revision) throw unavailable();
    return { id: doc.id, title: taskLabel(doc), revision: doc.revision };
  }

  async taskPlan(scope: WorkScope, taskRef: string, revision?: string): Promise<WorkTaskPlan> {
    const task = await this.entity(scope, taskRef, "work_item", 2000);
    if (!task.revision || (revision && revision !== task.revision)) throw unavailable();
    // PM parses headings and checklists, excluding hidden comments, examples and quoted headings.
    const { brief } = taskBrief.parse(await this.read(scope, "pm_task_brief", {
      projectId: scope.projectId, taskId: taskRef, revision: task.revision, stage: "review", bodyOffset: 0, bodyLimit: 1,
    }));
    const target = brief.task;
    if (target.workspaceId !== scope.workspaceId || target.projectId !== scope.projectId ||
      target.taskId !== taskRef || target.revision !== task.revision) throw unavailable();
    const requirementRef = task.properties?.find(p => p.field === "requirement")?.value;
    const requirement = typeof requirementRef === "string" && requirementRef
      ? await this.entity(scope, requirementRef, "requirement", 2000) : task;
    const content = requirement === task ? task.body?.trim() ?? ""
      : [taskLabel(requirement), requirement.body?.trim()].filter(Boolean).join("\n");
    const goal = task.fields?.goal?.trim() || brief.goals.map(g => g.text.trim()).join(" · ") || taskLabel(task);
    // A single PM statement can contain an entire Markdown list. Checkmarks never count as evidence.
    const conditions = brief.acceptanceCriteria.flatMap(c => c.text.trim().split(/\r?\n(?=\s*(?:[*+-]|\d+[.)])\s+)/))
      .map(line => line.trim().replace(/^(?:[*+-]|\d+[.)])\s+/, "").replace(/^\[[ xX]\]\s*/, "").trim()).filter(Boolean);
    const truncated = brief.truncation.statements || requirement.nextBodyOffset != null ||
      content.length > 2000 || goal.length > 240 || conditions.length > 32 || conditions.some(c => c.length > 240);
    return { goal: goal.slice(0, 240), requirement: content.slice(0, 2000),
      conditions: conditions.slice(0, 32).map(c => c.slice(0, 240)), truncated };
  }

  async candidates({ scope, taskRef, cursor }: z.infer<typeof workCandidatesRpc.input>) {
    const task = await this.entity(scope, taskRef, "work_item");
    const { projectId, workspaceId } = scope;
    const page = executionPage.parse(await this.read(scope, "pm_automation_executions", { projectId, ...(cursor ? { cursor } : {}) }));
    const items: z.infer<typeof workCandidatesRpc.output>["items"] = [];
    const seen = new Set<string>();
    for (const run of page.executions) {
      const { action } = run.configSnapshot;
      if (run.configSnapshot.projectId !== projectId || run.status !== "completed" || action.kind !== "template" ||
        prArguments.safeParse(action.arguments).data?.taskIds[0] !== taskRef) continue;
      const { snapshot } = executionSnapshot.parse(await this.read(scope, "pm_automation_snapshot", { projectId, executionId: run.id }));
      if (snapshot.executionId !== run.id || snapshot.projectId !== projectId || snapshot.workspaceId !== workspaceId) throw unavailable();
      for (const pr of snapshot.pullRequests) {
        const sha = pr.headSha.toLowerCase();
        if (pr.taskId !== taskRef || seen.has(sha) || !CandidateSchema.safeParse(sha).success) continue;
        // Only the authenticated forge source attests the SHA. Never mine task text or summaries for hashes.
        const source = snapshot.sources.find(s => s.kind === "pull-request" && s.refId === pr.sourceRefId && s.id === pr.id &&
          s.workspaceId === workspaceId && s.projectId === projectId && s.revision.toLowerCase() === sha);
        if (!source) continue;
        seen.add(sha);
        items.push({ sha, source: source.id, observedAt: pr.observedAt, currentTask: pr.taskRevision === task.revision });
      }
    }
    return { items, next: page.nextCursor };
  }

  register(server:PluginServerContext) {
    server.handle(workProjectsRpc, async ({teamId}) => ({projects:await this.projects(teamId)}));
    server.handle(workTasksRpc, async scope => ({tasks:await this.tasks(scope)}));
    server.handle(workTaskPlanRpc, ({ scope, taskRef, revision }) => this.taskPlan(scope, taskRef, revision));
    server.handle(workCandidatesRpc, input => this.candidates(input));
    server.handle(workDocumentsRpc, async scope => ({
      documents: (await this.entities(scope, "document")).map(doc => ({ id: doc.id, title: taskLabel(doc), revision: doc.revision! })),
    }));
    server.handle(workDocumentRpc, async ({ scope, documentRef }) => ({
      ...await this.document(scope, documentRef),
      url: pmEntityUrl((await this.bridge.connection()).baseUrl, scope.workspaceId, scope.projectId, documentRef),
    }));
    server.handle(workTaskRpc, ({ scope, taskRef }) => this.taskLink(scope, taskRef));
  }
}
