import { describe, expect, it, vi } from 'vitest';
import { BotSchema, TeamSchema } from '../shared/bot';
import { WorkAccess } from '../server/work-scope';
import type { BotsHost } from '../server/host';
import type { PmBridge } from '../server/pm/bridge';

const scope = {teamId:'team',workspaceId:'ws',projectId:'p'};
const pm = {workspaceId:'ws',projectIds:['p'],defaultProjectId:'p',snapshotAt:''};
const task = {entity:'work_item',id:'a',projectId:'p',title:'Weekly report'};
function setup() {
  const bot=(id:string)=>BotSchema.parse({id,name:id,provider:'omp',pm,createdAt:'',updatedAt:''});
  const lead=bot('lead'), reviewer=bot('reviewer');
  const team=TeamSchema.parse({id:'team',name:'Reports',leadBotId:'lead',memberIds:['lead','reviewer'],createdAt:'',updatedAt:''});
  const values={bots:[lead,reviewer],teams:[team]};
  const read=vi.fn(async(): Promise<{record:{status:string;result:unknown}}> =>
    ({record:{status:'succeeded',result:{items:[task],nextCursor:null}}}));
  const connection = async () => ({ baseUrl: "https://pm.test" });
  return {lead,reviewer,read, access:new WorkAccess({values:async()=>values} as BotsHost,{read,connection} as unknown as PmBridge)};
}
describe('team PM boundaries',()=>{
  const result = (value: unknown) => ({record:{status:"succeeded",result:value}});
  const page = (row: unknown) => result({items:[row],nextCursor:null});
  const revision = "e".repeat(64);
  const target = {workspaceId:scope.workspaceId, projectId:scope.projectId, taskId:task.id, revision};
  const brief = {task:target,goals:[{text:"Export only matching rows"}],
    acceptanceCriteria:[{text:"- [x] Exclude older entries\n- [ ] Include the final day"}],truncation:{statements:false}};

  it("only links a live task in the selected project and rejects a different revision at dispatch or detail load", async () => {
    const { access, read } = setup();
    read.mockResolvedValue(page({ ...task, revision }));
    await expect(access.taskLink(scope, task.id)).resolves.toEqual({
      id: task.id, title: task.title, revision, url: "https://pm.test/pm/ws/projects/p/entities/a",
      displayUrl: "https://pm.test/pm/ws/projects/p/displays?view=display&focus=a",
    });
    read.mockResolvedValueOnce(page({ ...task, revision, projectId: "other" }));
    await expect(access.taskLink(scope, task.id)).rejects.toThrow();
    const moved = { ...page({ ...task, revision }).record, target: { workspaceId: "other", projectId: scope.projectId } };
    read.mockResolvedValueOnce({ record: moved });
    await expect(access.taskLink(scope, task.id)).rejects.toThrow();
    const previous = "a".repeat(64);
    await expect(access.task(scope, task.id, previous)).rejects.toThrow(/changed/);
    await expect(access.taskPlan(scope, task.id, previous)).rejects.toThrow();
    expect(read).not.toHaveBeenCalledWith(pm, "pm_task_brief", expect.anything(), scope.projectId);
  });
  it("uses the native task brief at the exact read revision and fetches the linked requirement in scope",async()=>{
    const {access,read}=setup();
    read.mockResolvedValueOnce(page({...task,revision,properties:[{field:"requirement",value:"REQ-1"}]}))
      .mockResolvedValueOnce(result({brief}))
      .mockResolvedValueOnce(page({...task,id:"REQ-1",entity:"requirement",title:"Time range",body:"Use local dates."}));
    expect(await access.taskPlan(scope,task.id)).toEqual({goal:"Export only matching rows",
      requirement:"Time range\nUse local dates.",conditions:["Exclude older entries","Include the final day"],truncated:false});
    expect(read).toHaveBeenNthCalledWith(2,pm,"pm_task_brief",expect.objectContaining({revision,taskId:task.id,projectId:scope.projectId}),scope.projectId);
  });
  it("will not merge a different task or stale PM revision, or expose a moved requirement",async()=>{
    const {access,read}=setup();
    for (const mismatch of [{taskId:"other"},{revision:"b".repeat(64)},{workspaceId:"other"},{projectId:"other"}]) {
      read.mockResolvedValueOnce(page({...task,revision})).mockResolvedValueOnce(result({brief:{...brief,task:{...target,...mismatch}}}));
      await expect(access.taskPlan(scope,task.id)).rejects.toThrow();
    }
    read.mockResolvedValueOnce(page({...task,revision,properties:[{field:"requirement",value:"REQ-1"}]}))
      .mockResolvedValueOnce(result({brief})).mockResolvedValueOnce(page({...task,entity:"requirement",id:"REQ-1",projectId:"other"}));
    await expect(access.taskPlan(scope,task.id)).rejects.toThrow();
    read.mockResolvedValueOnce(page({...task,revision,entity:"document",projectId:"other"}));
    await expect(access.document(scope,task.id)).rejects.toThrow();
  });
  it("keeps only authenticated pull request heads for the exact task, never task revisions, prose or cross-project snapshots",async()=>{
    const {access,read}=setup();
    const sha="a".repeat(40), run = {id:"run",status:"completed",summary:revision,configSnapshot:{projectId:"p",action:{
      kind:"template",arguments:{taskIds:[task.id],repository:{pullRequestNumber:7}},
    }}};
    const source = {id:"github:org/project!7",refId:"source",kind:"pull-request",projectId:"p",workspaceId:"ws",revision:sha};
    const pr = {id:source.id,sourceRefId:"source",taskId:task.id,headSha:sha,taskRevision:revision,observedAt:"2026-01-01T00:00:00.000Z"};
    const snapshot = {executionId:run.id,projectId:"p",workspaceId:"ws",sources:[source],
      pullRequests:[{...pr,taskId:"other",headSha:revision},{...pr,headSha:"f".repeat(40)},pr,pr]};
    const runs = result({kind:"automation_executions",executions:[run],nextCursor:"next"});
    read.mockResolvedValueOnce(page({...task,revision})).mockResolvedValueOnce(runs)
      .mockResolvedValueOnce(result({kind:"automation_snapshot",snapshot}));
    expect(await access.candidates({scope,taskRef:task.id})).toEqual({items:[{
      sha,observedAt:pr.observedAt,source:source.id,currentTask:true,
    }],next:"next"});
    read.mockResolvedValueOnce(page({...task,revision})).mockResolvedValueOnce(runs)
      .mockResolvedValueOnce(result({kind:"automation_snapshot",snapshot:{...snapshot,workspaceId:"other"}}));
    await expect(access.candidates({scope,taskRef:task.id})).rejects.toThrow();
  });
  it('excludes moved members; no PM request for archived leads or inaccessible scopes',async()=>{
    const {lead,reviewer,access,read}=setup(); reviewer.pm.projectIds=['other'];
    expect((await access.require(scope)).members.map(b=>b.id)).toEqual(['lead']);
    await expect(access.tasks({...scope,workspaceId:'other'})).rejects.toThrow();
    lead.archived=true; await expect(access.task(scope,'a')).rejects.toThrow(); expect(read).not.toHaveBeenCalled();
  });
  it('does not expose an object from another project, type, or a stale read after revocation',async()=>{
    const {access,read,lead}=setup();
    for(const row of [{...task,projectId:'foreign'}, {...task,entity:'document'}, {...task,id:'other'},{...task,archived:true}]) {
      read.mockResolvedValueOnce({record:{status:'succeeded',result:{items:[row],nextCursor:null}}});
      await expect(access.task(scope,'a')).rejects.toThrow();
    }
    await expect(access.task(scope,'a')).resolves.toEqual({id:'a',title:'Weekly report'});
    read.mockImplementationOnce(async()=>{lead.archived=true;return {record:{status:'succeeded',result:{items:[task],nextCursor:null}}};});
    await expect(access.task(scope,'a')).rejects.toThrow();
  });
  it('filters paged results and refuses repeated pagination cursors',async()=>{
    const {access,read}=setup();
    read.mockResolvedValueOnce({record:{status:'succeeded',result:{items:[{...task,projectId:'foreign'}],nextCursor:'after'}}});
    expect(await access.tasks(scope)).toEqual([{id:'a',title:'Weekly report'}]);
    read.mockResolvedValue({record:{status:'succeeded',result:{items:[],nextCursor:'loop'}}});
    await expect(access.tasks(scope)).rejects.toThrow('too large');
  });
});
