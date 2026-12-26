// Writes a conversation and a delivery draft. Use a fresh team on a dedicated local test host.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createHostClient } from '@getpaseo/client/node';
import { workTaskRpc, type WorkScope } from '../shared/work-scope';
import { teamClaimRpc, teamListRpc, teamReadRpc, teamRoomSubscription, teamSendRpc } from '../shared/team-chat';
import { deliveryCreateRpc, deliveryGetRpc, deliveryChangeRpc } from '../shared/delivery';

const [port,teamId,workspaceId,projectId,taskRef,ownerRef,reviewerRef] = process.argv.slice(2);
assert(port && /^\d+$/.test(port) && teamId && workspaceId && projectId && taskRef && ownerRef && reviewerRef && ownerRef !== reviewerRef,
  'Usage: npm run smoke:room -- PORT TEAM WORKSPACE PROJECT TASK OWNER REVIEWER (writes to a dedicated local test host)');
const plugin = process.env.PASEO_QA_PLUGIN ?? 'dovspace-bots-dev';
const scope:WorkScope = {teamId,workspaceId,projectId};
const client = () => createHostClient(`127.0.0.1:${port}`,{clientId:randomUUID(),reconnect:{enabled:false},connectTimeoutMs:5000});
const writer=client(); let reader=client();
const topic='周报导出增加时间范围';
try {
  await Promise.all([writer.connect(),reader.connect()]);
  const task=workTaskRpc.output.parse(await writer.invokePluginRpc(plugin,workTaskRpc.name,{scope,taskRef}));
  assert.equal(task.title,topic,'Run only against the dedicated PM acceptance task.');
  const page=async (input:{after?:number})=>teamListRpc.output.parse(await reader.invokePluginRpc(plugin,teamListRpc.name,{scope,...input}));
  const start=await page({});
  assert(!start.collaborations.some(c=>c.task.id===taskRef),'Use a fresh team: a saved claim already exists for this work item.');
  const subscription=reader.observePluginRpc(plugin,teamRoomSubscription.name,{scope});
  let notify!:()=>void; const notification=new Promise<void>(r=>{notify=r;});
  subscription.subscribe({snapshot:()=>{},update:message=>{if(message.type==='plugin.rpc.event' && teamRoomSubscription.event.parse(message.payload.event).version>start.version)notify();}});
  await subscription.ready;
  const send={scope,taskRef,clientRequestId:randomUUID(),text:`请负责人核对「${topic}」的需求，回复可验证的范围。如果未实施，请明确说明；不要宣称已上线。`};
  const post=async()=>teamSendRpc.output.parse(await writer.invokePluginRpc(plugin,teamSendRpc.name,send)).message;
  const first=await post(); assert.equal((await post()).id,first.id);
  await Promise.race([notification,new Promise((_,reject)=>setTimeout(()=>reject(new Error('Missing room notification')),6000).unref())]);
  await reader.close();
  const thread=teamSendRpc.output.parse(await writer.invokePluginRpc(plugin,teamSendRpc.name,{scope,clientRequestId:randomUUID(),text:'以 PM 原任务为准，验收时区分已验证与待确认事项。',replyTo:first.id,mentionRefs:[reviewerRef]})).message;
  reader=client(); await reader.connect();
  const caught=await page({after:start.latestSequence});
  assert.equal(caught.messages.filter(m=>m.id===first.id).length,1); assert(caught.messages.some(m=>m.id===thread.id && m.threadRef===first.id));
  assert.deepEqual(caught.messages.map(m=>m.sequence),caught.messages.map((_,i)=>start.latestSequence+i+1));
  const claim={scope,taskRef,sourceRef:first.id,topic,question:'时间范围的验收条件是否清晰？',ownerRef,memberRefs:[reviewerRef]};
  const claims=await Promise.allSettled([writer,reader].map(c=>c.invokePluginRpc(plugin,teamClaimRpc.name,{...claim,clientRequestId:randomUUID()})));
  assert.equal(claims.filter(r=>r.status==='fulfilled').length,1);
  await reader.invokePluginRpc(plugin,teamReadRpc.name,{scope,throughSequence:caught.throughSequence});
  await assert.rejects(reader.invokePluginRpc(plugin,teamListRpc.name,{scope:{...scope,projectId:'__outside_testing_scope__'}}));
  const create={scope,requestId:randomUUID(),plan:{taskRef,goal:topic,requirement:'让用户选择起止日期，只导出范围内的周报。',implementerRef:ownerRef,conditions:[{title:'导出结果只包含所选日期范围内的数据',reviewerRef}]}};
  const draft=deliveryCreateRpc.output.parse(await writer.invokePluginRpc(plugin,deliveryCreateRpc.name,create));
  assert.equal(draft.stage,'draft');
  assert.equal(deliveryCreateRpc.output.parse(await reader.invokePluginRpc(plugin,deliveryCreateRpc.name,create)).id,draft.id);
  await assert.rejects(reader.invokePluginRpc(plugin,deliveryChangeRpc.name,{scope,id:draft.id,version:draft.version,requestId:randomUUID(),action:{kind:'ready'}}));
  const actual=deliveryGetRpc.output.parse(await reader.invokePluginRpc(plugin,deliveryGetRpc.name,{scope,id:draft.id}));
  assert.equal(actual.stage,'draft'); assert.equal(actual.task.id,taskRef);
  console.log(JSON.stringify({task:task.title,retry:'one message',reconnect:'contiguous',concurrentClaim:'one owner',delivery:draft.id,productionAuthority:actual.availability.production}));
} finally { await Promise.allSettled([writer.close(),reader.close()]); }
