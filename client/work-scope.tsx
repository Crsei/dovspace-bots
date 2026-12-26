import { openExternalUrl, useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { View } from "react-native";
import { workKey, workTaskPlanRpc, workTaskRpc, workTasksRpc, type WorkScope, type WorkTaskLink, type WorkTaskPlan } from "../shared/work-scope";
import { messages } from "./i18n";
import { Button, Card, Muted, Row, Text, type Colors } from "./ui";

export function useWorkTasks(scope: WorkScope) {
  const list=useRpc(workTasksRpc), key=workKey(scope);
  const [rev,refresh]=useState(0);
  const [page,set]=useState<{key:string;rev:number;tasks:{id:string;title:string}[];error:boolean}|null>(null);
  useEffect(()=>{let live=true;void list(scope).then(r=>{if(live)set({key,rev,tasks:r.tasks,error:false});},()=>{if(live)set({key,rev,tasks:[],error:true});});return ()=>{live=false;};},[key,rev,list]);
  return {tasks:page?.key===key?page.tasks:[],loading:page?.key!==key||page.rev!==rev,error:page?.key===key&&page.error,refresh:()=>refresh(v=>v+1)};
}

export function useWorkTaskPlan(scope: WorkScope, taskRef: string, revision?: string) {
  const read = useRpc(workTaskPlanRpc), key = JSON.stringify([workKey(scope), taskRef, revision]);
  const [rev, refresh] = useState(0);
  const [result, set] = useState<{ key: string; rev: number; data?: WorkTaskPlan }>();
  useEffect(() => {
    if (!taskRef) return;
    let live = true;
    void read({ scope, taskRef, revision }).then(data => { if (live) set({ key, rev, data }); },
      () => { if (live) set({ key, rev }); });
    return () => { live = false; };
  }, [key, rev, read]);
  const current = result?.key === key && result.rev === rev ? result : undefined;
  return { data: current?.data, isError: !!current && !current.data, refetch: () => refresh(v => v + 1) };
}

export function WorkTaskDetail({scope,taskRef,colors,onBack}:{scope:WorkScope;taskRef:string;colors:Colors;onBack():void}) {
  const zh = useTranslation(messages).locale.toLowerCase().startsWith("zh");
  const get = useRpc(workTaskRpc);
  const [failure, fail] = useState(""), [rev, refresh] = useState(0);
  const key = JSON.stringify([workKey(scope), taskRef, rev]);
  const [link, set] = useState<{ key: string; task: WorkTaskLink }>();
  const task = link?.key === key ? link.task : undefined;
  const plan = useWorkTaskPlan(scope, task?.id ?? "", task?.revision);
  useEffect(() => {
    let live = true;
    void get({ scope, taskRef }).then(task => { if (live) set({ key, task }); }, () => { if (live) fail(key); });
    return () => { live = false; };
  }, [key, get]);
  const open = (url: string) => {
    fail("");
    void openExternalUrl(url).catch(() => fail(key));
  };
  return <Card colors={colors}>
    <Text style={{color:colors.foreground,fontWeight:'600'}}>Linked PM task</Text>
    {task ? <><Text translate={!task.title} style={{color:colors.foreground}}>{task.title || "PM task"}</Text>
      <Text translate={false} selectable style={{ color: colors.foregroundMuted, fontSize: 12 }}>
        {task.id} · {zh ? "任务版本" : "Task revision"} {task.revision.slice(0, 12)}
      </Text>
      <Row>
        <Button colors={colors} label="Open task in PM" onPress={() => open(task.url)} />
        <Button colors={colors} tone="secondary" label={zh ? "查看任务成果（Display）" : "View task results (Display)"} onPress={() => open(task.displayUrl)} />
      </Row>
      {plan.isError ? <><Muted colors={colors}>Could not load the PM requirements.</Muted>
        <Button colors={colors} label="Refresh" tone="secondary" onPress={() => { plan.refetch(); refresh(v => v + 1); }} /></> : plan.data ? <>
        {plan.data.goal && plan.data.goal !== task.title ? <><Muted colors={colors}>Delivery goal</Muted>
          <Text translate={false} selectable style={{ color: colors.foreground }}>{plan.data.goal}</Text></> : null}
        {plan.data.requirement ? <><Muted colors={colors}>Requirement</Muted>
          <Text translate={false} selectable style={{ color: colors.foreground }}>{plan.data.requirement}</Text></> : null}
        {plan.data.conditions.length ? <Muted colors={colors}>Acceptance conditions</Muted> : null}
        {plan.data.conditions.map((condition, i) => <Text key={i} translate={false} selectable style={{ color: colors.foreground }}>{i + 1}. {condition}</Text>)}
        {plan.data.truncated ? <Muted colors={colors}>Some PM text exceeds the plan limits. Review the full task in PM.</Muted> : null}
      </> : <Muted colors={colors}>Loading…</Muted>}</>:null}
    {failure===key?<View><Muted colors={colors}>Task unavailable. Check project access and try again.</Muted><Button colors={colors} tone="secondary" label="Refresh" onPress={()=>refresh(v=>v+1)}/></View>:!task?<Muted colors={colors}>Loading…</Muted>:null}
    <Button colors={colors} tone="secondary" label="Back" onPress={onBack}/>
  </Card>;
}
