import { z } from "zod";
import type { Bot } from "../shared/bot";
import { scopeAllows, type PmWriteProposal } from "../shared/pm";
import { proposalObjectRef, toProductProposal } from "../shared/product-proposal";
import { listWorkspaces } from "./pm/connection";
import type { PmBridge } from "./pm/bridge";

const items = z.object({items:z.array(z.object({id:z.string(),title:z.string(),projectId:z.string().nullable()}))});
/** Resolve presentation names once per distinct target in this response, never from caller-supplied labels. */
export async function proposalViews(rows:PmWriteProposal[],bots:Bot[],bridge:PmBridge) {
  if (!rows.length) return [];
  const connection = await bridge.connection().catch(() => null);
  const scopes = connection ? await listWorkspaces(connection).catch(()=>[]) : [];
  const projects = new Map<string, Promise<Map<string,string>>>();
  const objects = new Map<string,Promise<string|undefined>>();
  return Promise.all(rows.map(async row=>{
    const bot=bots.find(b=>b.id===row.botId), labels:{botName?:string;projectName?:string;workspaceName?:string;objectName?:string}={};
    if(bot)labels.botName=bot.name;
    const ws=scopes.find(w=>w.id===row.target.workspaceId);
    if (bot && !bot.archived && ws && (connection?.socketPath || scopeAllows(bot.pm,row.target)) && row.target.projectId && (!ws.projectIds || ws.projectIds.includes(row.target.projectId))) {
      labels.workspaceName=ws.name;
      if (!projects.has(ws.id)) projects.set(ws.id,bridge.projects(ws).then(ps=>new Map(ps.map(p=>[p.id,p.name]))).catch(()=>new Map()));
      const project=(await projects.get(ws.id))?.get(row.target.projectId);
      if(project)labels.projectName=project;
      const ref=proposalObjectRef(row);
      if(ref) {
        const key=JSON.stringify([ws.id,row.target.projectId,ref]);
        const scope = connection?.socketPath ? { ...bot.pm, allWorkspaces: true as const } : bot.pm;
        if(!objects.has(key)) objects.set(key,bridge.read(scope,'pm_read',{id:ref,bodyOffset:0,bodyLimit:1},row.target.projectId,undefined,ws.id).then(({record})=>record.status==='succeeded'?items.safeParse(record.result).data?.items.find(i=>i.id===ref&&i.projectId===row.target.projectId)?.title:undefined).catch(()=>undefined));
        const name=await objects.get(key); if(name)labels.objectName=name;
      }
    }
    return toProductProposal(row,labels);
  }));
}
