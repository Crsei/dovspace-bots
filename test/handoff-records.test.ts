import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { BOT_LABEL, BotSchema } from "../shared/bot";
import { ASKED_IN_LABEL } from "../shared/handoff";
import { PM_SCOPE_METADATA } from "../shared/pm";
import { HandoffService } from "../server/handoffs";
import type { StartChatInput } from "../server/chat";
import type { BotsHost, PaseoApi } from "../server/host";

it("reopens the same labeled handoff after a lost create acknowledgement, even without timeline cards, and hides revoked targets", async () => {
  const home = await mkdtemp(join(tmpdir(), "dovspace-handoff-"));
  vi.stubEnv("PASEO_HOME",home);
  try {
    const pm = {workspaceId:"workspace",projectIds:["report"],defaultProjectId:"report",snapshotAt:""};
    const [caller,target] = ["lead","qa"].map(id=>BotSchema.parse({id,name:id,pm,provider:"test",contactBots:"allow",createdAt:"",updatedAt:""}));
    type Agent = {id:string; labels:Record<string,string>;metadata:Record<string,unknown>;status:string;createdAt:string;title:string};
    const agents = new Map<string,Agent>([["original",{id:"original",labels:{[BOT_LABEL]:caller!.id},metadata:{[PM_SCOPE_METADATA]:pm},status:"idle",createdAt:"now",title:"Weekly report"}]]);
    const timeline = vi.fn(async()=>({entries:[{item:{type:"user_message",text:"Check dates"}},{item:{type:"assistant_message",text:"The dates match."}}]}));
    const paseo = { agents: {
      ref:(id:string)=>({ refresh:async()=>agents.has(id)?{agent:agents.get(id)}:null, setMetadata:async(patch:Record<string,unknown>)=>{Object.assign(agents.get(id)!.metadata,patch);},
        timeline:{refetch:timeline,append:async()=>{ throw new Error("subscriber gone"); }} }),
      list:async({filter}:{filter:{labels:Record<string,string>}})=>({entries:[...agents.values()].filter(a=>Object.entries(filter.labels).every(([k,v])=>a.labels[k]===v)).map(agent=>({agent})),pageInfo:{hasMore:false}}),
    } } as unknown as PaseoApi;
    const host = {paseo,requirePaseo:()=>paseo,values:async()=>({bots:[caller,target],teams:[]}),bot:async(id:string)=>[caller,target].find(b=>b?.id===id)??null,
      chatOf:async(id:string)=>{const a=agents.get(id);return a ? {botId:a.labels[BOT_LABEL],labels:a.labels,scope:pm} : null;}} as unknown as BotsHost;
    const create = vi.fn(async (i:StartChatInput):Promise<{agentId:string;workspaceId:string}>=>{
      await i.beforeCreate!(); agents.set(i.agentId!, {id:i.agentId!,labels:{[BOT_LABEL]:i.bot.id,...i.labels},metadata:{...i.metadata,[PM_SCOPE_METADATA]:i.scope},status:"idle",createdAt:"now",title:"Check dates"});
      throw new Error("lost acknowledgement");
    });
    const input={caller:{bot:caller!,agentId:"original",scope:pm},target:target!,message:"Check dates",wait:false,notify:false};
    await expect(new HandoffService(host,undefined,create).start(input)).rejects.toThrow(/acknowledgement/);
    const recovered=new HandoffService(host,undefined,create);
    const result=await recovered.start(input);
    if (!("chatId" in result)) throw new Error(result.text);
    expect(create).toHaveBeenCalledTimes(1); expect(result.status.reply).toBe("The dates match.");
    await recovered.afterTurn(paseo,result.chatId); timeline.mockClear();
    // Neither the stored presentation record nor a bot name can redirect navigation.
    const reply = agents.get(result.chatId)!.metadata["dovspace.handoff-reply"] as Record<string, unknown>;
    reply.targetBotId = "different-bot";
    expect(await recovered.privateRecords(caller!.id,"original")).toEqual([{ requesterAgentId:"original",targetAgentId:result.chatId,targetBotId:target!.id,targetName:"qa",createdAt:"now",request:"Check dates",status:{state:"finished",reply:"The dates match."}}]);
    expect(timeline).not.toHaveBeenCalled();
    agents.get(result.chatId)!.labels[ASKED_IN_LABEL]="other";
    await expect(recovered.status("original",result.chatId)).rejects.toThrow();
    agents.get(result.chatId)!.labels[ASKED_IN_LABEL]="original";
    timeline.mockResolvedValueOnce({entries:[
      {item:{type:"user_message",text:"Verify the updated document"}},
      {item:{type:"assistant_message",text:"I will check the document."}},
      {item:{type:"tool_call",text:"Document unavailable"}},
    ]});
    expect((await recovered.status("original",result.chatId))?.reply).toBe("");
    target!.archived=true; expect(await recovered.privateRecords(caller!.id,"original")).toEqual([]);
  } finally { vi.unstubAllEnvs(); await rm(home,{recursive:true,force:true}); }
});
