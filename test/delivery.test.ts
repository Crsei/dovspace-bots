import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter, once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BotSchema, TeamSchema } from "../shared/bot";
import { deliveryDraft, reviewRequest, type DeliveryAction, type DeliveryDetail, type DeliveryPlan, type DeliveryProof } from "../shared/delivery";
import { TEAM_DISPATCH_LABEL, TEAM_ROOM_LABEL, teamSendRpc } from "../shared/team-chat";
import { TeamRooms } from "../server/team-chat";
import { RiskWatches } from "../server/risk-watch";
import { changeTeamFollowup, listTeamFollowup } from "../server/team-followup";
import { riskInboxRpc, riskWatchRpc, type WatchOptions } from "../shared/risk-watch";
import { type WorkScope, workKey } from "../shared/work-scope";
import { DeliveryService } from "../server/delivery";
import { DeliveryStore, hash } from "../server/delivery-store";
import { GithubStagingAuthority, type ProductionEvidence, type ReleaseAuthority } from "../server/delivery-source";
import { reviewSummary } from "../shared/delivery";
import { Relay } from "../server/relay";
import { connectionFor } from "./fake-pm";

const scope: WorkScope = {teamId:"team",workspaceId:"workspace",projectId:"project"};
const start = "2026-03-01T10:00:00.000Z";
const pm = {workspaceId:scope.workspaceId,projectIds:[scope.projectId],defaultProjectId:scope.projectId,snapshotAt:start};
const build = BotSchema.parse({id:"builder",name:"Builder",provider:"p",pm,createdAt:start,updatedAt:start});
const qa = BotSchema.parse({...build,id:"reviewer",name:"Quality"});
const team = TeamSchema.parse({id:scope.teamId,name:"Engineering",leadBotId:build.id,memberIds:[qa.id],createdAt:start,updatedAt:start});
const plan: DeliveryPlan = {taskRef:"export",goal:"Export by date",requirement:"Export only matching reports", implementerRef:build.id,conditions:[{title:"Range excludes older reports",reviewerRef:qa.id}]};
const sha = "3".repeat(40);
const baseline = {metric:"Missed rows",unit:"rows",value:0};
let root: string;
let service: DeliveryService;
let time: number;
let visible: Set<string>;
let documentRevision: string;
let members = [build,qa];
let production: ProductionEvidence;
let staging: DeliveryProof;
let enabled: boolean;
let nextRequest: number;
const authority: ReleaseAuthority = { availability:()=>({staging:true,production:enabled}), staging:async()=>staging,production:async()=>production };
const access = {
  async require(s:WorkScope) { if (workKey(s) !== workKey(scope)) throw new Error("denied"); return {team,lead:build,members,pm}; },
  async requireLive(s:WorkScope) {return this.require(s);},
  async knowledge() { throw new Error("Unexpected knowledge export while viewing a delivery."); },
  async inspectKnowledge() { throw new Error("Unexpected knowledge inspection while viewing a delivery."); },
  async task(s:WorkScope,id:string) { await this.require(s); if (!visible.has(id)) throw new Error("denied"); return {id,title:id === "export" ? "Export reports" : "QA report"}; },
  async tasks(s:WorkScope) {await this.require(s);return [...visible].map(id=>({id,title:"Project task"}));},
  async document(s:WorkScope,id:string) {
    await this.require(s);
    if (id !== "DOC-1") throw new Error("denied");
    return { id, title: "Report", revision: documentRevision };
  },
};
function open() {return new DeliveryService(access,authority,new DeliveryStore(root),()=>new Date(time));}
function change(d:DeliveryDetail,action:DeliveryAction,requestId=`host-${++nextRequest}`) {
  return service.change({scope,id:d.id,version:d.version,requestId,action});
}
async function acceptance() {
  const d = await service.create({scope,plan,requestId:"create"});
  return change(await change(d,{kind:"implement"}),{kind:"accept",candidate:sha});
}
function finding(d:DeliveryDetail,outcome:"passed"|"failed"="passed",requestId=`qa-${++nextRequest}`) {
  return {scope,id:d.id,version:d.version,requestId,candidate:sha,conditionId:d.conditions[0]!.id,evidenceTaskRef:"report",outcome,measurement:baseline};
}
const reviewer = async () => qa.id;
async function releaseReady() {
  const accepted = await acceptance();
  return change(await service.submit(finding(accepted),"verify",reviewer),{kind:"ready"});
}
function publish(d:DeliveryDetail) {return change(d,{kind:"publish",recordRef:"prod",notes:"Reports filter by date",rollback:"Restore previous release",baseline});}

beforeEach(async()=>{
  root=await mkdtemp(join(tmpdir(),"delivery-test-")); time=Date.parse(start); visible=new Set(["export","report"]);members=[build,qa];nextRequest=0;enabled=true;
  staging={candidate:sha,recordRef:"stage",title:"Staging report",at:start,url:"https://example.org/stage"};
  production={scope, deployment:{...staging,recordRef:"prod",title:"Production release",url:"https://example.org/prod"},
    check:{...staging,recordRef:"check",title:"Rollout checks",url:"https://example.org/check"},checkedDeploymentRef:"prod",
    baseline:{measurement:baseline,evidenceTaskRef:"report",at:start},
    approval:{candidate:sha,recordRef:"prod",approverId:"authorized-reviewer",implementerId:"author",implementerRef:build.id,approverName:"Release manager",role:"release-approver",approvedAt:start}};
  documentRevision = "a".repeat(64);
  service=open();
});
afterEach(async()=>{await service.stop();await rm(root,{recursive:true,force:true});vi.unstubAllGlobals();});

const options: WatchOptions = { interval: 15, botRef: null, staleEvidence: false, destination: "inbox" };

async function watchRoom() {
  const state = { online: true, revision: "a".repeat(64) };
  const rooms = new TeamRooms({
    ...access,
    async requireLive(s) {
      if (!state.online) throw new Error("Offline");
      return access.require(s);
    },
    async objective(s, id) {
      const { title } = await access.task(s, id);
      return { title, revision: state.revision, body: "Pinned export", nextBodyOffset: null };
    },
  }, join(root, "rooms"), service);
  await changeTeamFollowup(rooms, { scope, revision: 0, action: { kind: "track", tracking: ["blocked", "delivery"] } });
  const settle = async (kind: "answer" | "question") => {
    await rooms.autonomy.start({ scope, clientRequestId: "weekly", goal: "Export by date\n  across   timezones", taskRef: "export" });
    await rooms.transaction(scope, async room => {
      const job = room.jobs[0]!;
      await rooms.autonomy.prepare(room, job, members, [], team);
      rooms.autonomy.offered(room, job);
      job.phase = "running";
      rooms.autonomy.phase(room, job);
      await rooms.autonomy.finish(room, job, members, JSON.stringify({ kind, text: "Confirm timezone" }), []);
      return { value: undefined, changed: true };
    });
  };
  const latest = async () => (await rooms.snapshot(scope)).followup!.watch!;
  return { rooms, state, latest, settle };
}

describe("host risk watch", () => {
  it("recovers a room without jobs, skips missed intervals, and preserves acknowledgements until a new cause", async () => {
    const { rooms, latest, settle, state } = await watchRoom();
    await settle("question");
    expect((await rooms.snapshot(scope)).jobs).toEqual([]);
    const old = new RiskWatches(rooms, service, undefined, () => time);
    const configure = { scope, revision: 1, action: { kind: "configure", options: { ...options, staleEvidence: true } } } as const;
    expect(riskWatchRpc.input.safeParse({ ...configure, participant: "guest" }).success).toBe(false);
    await expect(old.change({ ...configure, action: { kind: "configure", options: { ...options, destination: "devices" } } })).rejects.toThrow(/Update/);
    expect((await listTeamFollowup(rooms, scope)).devicesAvailable).toBe(false);
    await old.change(configure);
    old.stop();
    time += 4 * 60 * 60_000;
    const watches = new RiskWatches(rooms, service, undefined, () => time);
    await watches.maintain();
    const first = riskInboxRpc.output.parse(await watches.inbox()).alerts[0]!;
    expect(first).toMatchObject({ scope, target: { kind: "work", workId: "weekly" }, reasons: ["blocked"],
      title: "Export by date across timezones" });
    expect(await latest()).toMatchObject({ nextAt: new Date(time + 900_000).toISOString(),
      receipts: [{ trigger: "scheduled", added: 1, notification: "inbox" }] });
    const summary = (await listTeamFollowup(rooms, scope)).watch!;
    expect(summary).not.toHaveProperty("active");
    expect(JSON.stringify(await latest())).not.toContain("Export by date");
    await watches.maintain();
    expect((await latest()).receipts).toHaveLength(1);
    const check = () => watches.change({ scope, revision: 2, action: { kind: "check" } });
    await check();
    expect((await watches.inbox()).alerts).toEqual([first]);
    expect(await watches.acknowledge(first)).toEqual({ acknowledged: true });
    await check();
    expect((await watches.inbox()).alerts).toEqual([]);
    state.revision = "b".repeat(64);
    await check();
    const replacement = (await watches.inbox()).alerts[0]!;
    expect(replacement.reasons).toEqual(["blocked", "stale"]);
    expect((await listTeamFollowup(rooms, scope)).risks).toMatchObject([{ workId: "weekly", reasons: ["blocked", "stale"] }]);
    expect(replacement.alertId).not.toBe(first.alertId);
    expect(await watches.acknowledge(first)).toEqual({ acknowledged: false });
    expect((await watches.inbox()).alerts).toEqual([replacement]);
    expect((await rooms.snapshot(scope)).jobs).toEqual([]);
    watches.stop();
  });

  it("fails closed on project, selected member or task loss and re-arms resolved evidence on completed work", async () => {
    const { rooms, state, latest, settle } = await watchRoom();
    await settle("answer");
    expect((await rooms.snapshot(scope)).works[0]!.status).toBe("completed");
    const watches = new RiskWatches(rooms, service, undefined, () => time);
    const configure = (revision: number, botRef: string) => watches.change({ scope, revision, action: {
      kind: "configure", options: { ...options, botRef, staleEvidence: true },
    } });
    await configure(1, build.id);
    state.revision = "b".repeat(64);
    const check = () => watches.change({ scope, revision: 2, action: { kind: "check" } });
    await check();
    const first = (await watches.inbox()).alerts[0]!;
    expect(first.reasons).toEqual(["stale"]);
    const risks = async () => (await listTeamFollowup(rooms, scope)).risks;
    expect(await risks()).toMatchObject([{ workId: "weekly", reasons: ["stale"] }]);
    visible.delete("export");
    expect(await risks()).toEqual([]);
    await check();
    expect((await latest()).receipts[0]).toMatchObject({ outcome: "unavailable", resolved: 0 });
    expect(await watches.inbox()).toEqual({ alerts: [], unavailable: true });
    await expect(watches.acknowledge(first)).rejects.toThrow();
    visible.add("export");
    members = [qa];
    expect(await risks()).toEqual([]);
    expect(await watches.inbox()).toEqual({ alerts: [], unavailable: true });
    await expect(configure(2, build.id)).rejects.toThrow();
    members = [build, qa];
    state.online = false;
    await expect(check()).rejects.toThrow(/access/);
    time += 900_000;
    await watches.maintain();
    expect((await latest()).receipts[0]).toMatchObject({ trigger: "scheduled", outcome: "unavailable", resolved: 0 });
    expect(await watches.inbox()).toEqual({ alerts: [], unavailable: true });
    state.online = true;
    await check();
    expect((await watches.inbox()).alerts).toEqual([first]);
    expect(await watches.acknowledge(first)).toEqual({ acknowledged: true });
    expect((await watches.inbox()).alerts).toEqual([]);
    expect(await risks()).toMatchObject([{ workId: "weekly", reasons: ["stale"] }]);
    state.revision = "a".repeat(64);
    await check();
    expect(await risks()).toEqual([]);
    expect((await latest()).receipts[0]).toMatchObject({ resolved: 1, active: 0 });
    state.revision = "c".repeat(64);
    await check();
    expect((await watches.inbox()).alerts[0]!.alertId).not.toBe(first.alertId);
    await configure(2, qa.id);
    expect((await watches.inbox()).alerts).toEqual([]);
    watches.stop();
  });

  it("does not lock the room across PM calls or commit a paused or stopped check", async () => {
    const { rooms, settle, latest } = await watchRoom();
    await settle("question");
    const send = vi.fn(async () => {});
    const watches = new RiskWatches(rooms, service, send, () => time);
    await watches.change({ scope, revision: 1, action: { kind: "configure", options: { ...options, destination: "devices" } } });
    const gate = new EventEmitter();
    const read = vi.spyOn(rooms.access, "task").mockImplementation(async (s, id) => {
      gate.emit("reading");
      await once(gate, "release");
      return access.task(s, id);
    });
    const tick = async () => {
      time += 900_000;
      const reading = once(gate, "reading");
      const finished = watches.maintain();
      await reading;
      return { finished };
    };
    const paused = await tick();
    await expect(watches.change({ scope, revision: 2, action: { kind: "check" } })).rejects.toThrow(/already running/);
    await watches.change({ scope, revision: 2, action: { kind: "pause" } });
    gate.emit("release");
    await paused.finished;
    expect((await latest()).receipts).toEqual([]);
    expect(send).not.toHaveBeenCalled();
    await watches.change({ scope, revision: 3, action: { kind: "resume" } });
    const active = await tick();
    await rooms.markRead(scope, 1);
    gate.emit("release");
    await active.finished;
    expect((await latest()).receipts).toMatchObject([{ added: 1, notification: "submitted" }]);
    const stopped = await tick();
    watches.stop();
    await stopped.finished;
    gate.emit("release");
    read.mockRestore();
    expect((await latest()).receipts).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("submits one generic notification after commit, never retries a lost receipt and detaches failed subscribers", async () => {
    const { rooms, settle, latest } = await watchRoom();
    await settle("question");
    const d = await acceptance();
    await service.submit(finding(d, "failed"), "verify", reviewer);
    const committed: number[] = [];
    const send = vi.fn(async () => {
      committed.push((await latest()).active.length);
      throw new Error("Callback lost");
    });
    const watches = new RiskWatches(rooms, service, send, () => time);
    await watches.change({ scope, revision: 1, action: { kind: "configure", options: { ...options, destination: "devices" } } });
    const disconnected = vi.fn(async () => { throw new Error("Disconnected"); });
    const closed = watches.subscribe(new AbortController().signal, disconnected);
    await watches.change({ scope, revision: 2, action: { kind: "check" } });
    await closed;
    expect(committed).toEqual([2]);
    expect(send.mock.calls).toEqual([[{ screenId: "risk-inbox", title: "Dovspace Bots", body: "团队风险有更新，请打开「待我处理」查看。" }]]);
    expect((await latest()).receipts[0]).toMatchObject({ added: 2, outcome: "checked", notification: "unavailable" });
    const original = (await watches.inbox()).alerts;
    expect(original).toContainEqual(expect.objectContaining({ target: { kind: "delivery", deliveryId: d.id, taskRef: "export" }, reasons: ["regression"] }));
    visible.delete("report");
    await watches.change({ scope, revision: 2, action: { kind: "check" } });
    expect((await latest()).receipts[0]).toMatchObject({ outcome: "unavailable", resolved: 0 });
    visible.add("report");
    expect(disconnected).toHaveBeenCalledTimes(1);
    watches.stop();
    const restarted = new RiskWatches(rooms, service, send, () => time);
    time += 900_000;
    await restarted.maintain();
    expect((await restarted.inbox()).alerts).toEqual(original);
    expect(send).toHaveBeenCalledTimes(1);
    const release = new AbortController(), push = vi.fn(async () => {});
    const listening = restarted.subscribe(release.signal, push);
    await restarted.acknowledge(original[0]!);
    expect(push).toHaveBeenCalledExactlyOnceWith();
    release.abort();
    await listening;
    await restarted.acknowledge(original[1]!);
    expect(push).toHaveBeenCalledTimes(1);
    restarted.stop();
  });

  it("keeps muted overdue reviews in the inbox, preserves pause on edits and stops when tracking is cleared", async () => {
    const { rooms, latest } = await watchRoom();
    const released = await publish(await change(await releaseReady(), { kind: "stage", recordRef: "stage" }));
    time += 86_400_000;
    await service.maintain();
    const send = vi.fn(async () => {});
    const watches = new RiskWatches(rooms, service, send, () => time);
    const configure = { kind: "configure", options: { ...options, botRef: qa.id, destination: "devices" } } as const;
    await watches.change({ scope, revision: 1, action: configure });
    await watches.change({ scope, revision: 2, action: { kind: "pause" } });
    await expect(watches.change({ scope, revision: 2, action: configure })).rejects.toThrow(/changed/);
    await watches.change({ scope, revision: 3, action: configure });
    expect(await latest()).toMatchObject({ paused: true, nextAt: null });
    await expect(watches.change({ scope, revision: 4, action: { kind: "check" } })).rejects.toThrow(/not running/);
    time += 900_000;
    await watches.maintain();
    expect((await latest()).receipts).toEqual([]);
    await watches.change({ scope, revision: 4, action: { kind: "resume" } });
    await watches.change({ scope, revision: 5, action: { kind: "mute", hours: 1 } });
    watches.stop();
    const reloaded = new RiskWatches(rooms, service, send, () => time);
    time += 900_000;
    await reloaded.maintain();
    expect((await reloaded.inbox()).alerts).toMatchObject([{ reasons: ["overdue"] }]);
    expect((await latest()).receipts[0]?.notification).toBe("muted");
    expect(send).not.toHaveBeenCalled();
    time += 3_600_000;
    await reloaded.maintain();
    expect(send).not.toHaveBeenCalled();
    const due = await service.get({ scope, id: released.id });
    await service.submit(finding(due, "failed"), "review", reviewer);
    await reloaded.change({ scope, revision: 6, action: { kind: "check" } });
    expect((await latest()).receipts[0]).toMatchObject({ trigger: "manual", notification: "submitted", added: 1 });
    expect((await reloaded.inbox()).alerts).toMatchObject([{ reasons: ["regression"] }]);
    for (let i = 0; i < 10; i++) {
      time += 900_000;
      await reloaded.maintain();
    }
    const { receipts } = await latest();
    expect(receipts).toHaveLength(10);
    expect(receipts[0]).toMatchObject({ at: new Date(time).toISOString(), added: 0 });
    expect(send).toHaveBeenCalledTimes(1);
    const hearing = reloaded.subscribe(new AbortController().signal, async () => {});
    await changeTeamFollowup(rooms, { scope, revision: 6, action: { kind: "track", tracking: [] } });
    time += 900_000;
    await reloaded.maintain();
    expect(await latest()).toBeUndefined();
    expect((await reloaded.inbox()).alerts).toEqual([]);
    reloaded.stop();
    await hearing;
  });
});

describe("scoped delivery gates",()=>{
  it("fills only untouched fields when the task arrives after editing", () => {
    const source = { goal:"PM goal", requirement:"PM requirement", conditions:["A","B"], truncated:false };
    expect(deliveryDraft("export",{goal:"My goal",requirement:"",implementerRef:build.id},source)).toEqual({
      taskRef:"export",goal:"My goal",requirement:"",implementerRef:build.id,
      conditions:[{title:"A",reviewerRef:""},{title:"B",reviewerRef:""}],
    });
    expect(deliveryDraft("export",{conditions:[]},source).conditions).toEqual([]);
    expect(deliveryDraft("export",{conditions:plan.conditions},source).conditions).toEqual(plan.conditions);
  });
  it("targets a single failed check in the task's team room and never treats a request or replay as evidence", async () => {
    const d = await acceptance(), id = d.conditions[0]!.id;
    const pending = reviewRequest(scope,d,id,"Verify");
    const failed = await service.submit(finding(d,"failed"),"verify",reviewer);
    const request = teamSendRpc.input.parse(reviewRequest(scope,failed,id,"Verify"));
    expect(request.clientRequestId).not.toBe(pending.clientRequestId);
    const rooms = new TeamRooms(access, join(root,"rooms"));
    await Promise.all([rooms.send(request),rooms.send(request)]);
    const reopened = new TeamRooms(access, join(root,"rooms"));
    await reopened.send(request);
    const page = await reopened.list({scope});
    expect(page.messages).toMatchObject([{mentionRefs:[qa.id],task:{id:plan.taskRef}}]);
    expect(page.notices).toMatchObject([{botRef:qa.id,state:"assigned"}]);
    const message = page.messages[0]!;
    expect(reviewSummary(message.clientRequestId, message.text)).toBe(`${failed.goal} · ${failed.conditions[0]!.title}\nVerify`);
    expect(reviewSummary("ordinary", message.text)).toBeNull();
    expect(reviewSummary(pending.clientRequestId, message.text)).toBeNull();
    const data = JSON.parse(page.messages[0]!.text.split("\n").at(-2)!);
    expect(data).toMatchObject({read_delivery:{scope,id:d.id},priorEvidenceTaskRef:"report",priorMeasurement:baseline,
      verify_delivery:{scope,id:d.id,version:failed.version,conditionId:id,candidate:sha}});
    expect((await service.get({scope,id:d.id})).conditions[0]?.outcome).toBe("failed");
    const checked = await service.submit({...finding(failed),...data.verify_delivery},"verify",reviewer);
    expect(() => reviewRequest(scope,checked,id,"Verify")).toThrow();
    expect(checked.issues[0]).toMatchObject({resolved:true,evidence:{id:"report"}});
  });
  it("pins real document revisions through review and completes without any release path", async () => {
    const draft = await service.create({scope, plan:{...plan,kind:"document"},requestId:"document"});
    const working = await change(draft,{kind:"implement"});
    await expect(change(working,{kind:"edit",plan})).rejects.toThrow(/reviewers/);
    await expect(change(working,{kind:"accept",candidate:sha})).rejects.toThrow(/candidate type/);
    await expect(change(working,{kind:"accept",candidate:`pm:DOC-2@${documentRevision}`})).rejects.toThrow("denied");
    const candidate = `pm:DOC-1@${documentRevision}`;
    const d = await change(working,{kind:"accept",candidate});
    expect(d.availability).toEqual({staging:false,production:false});
    expect((await service.list({scope,filter:"todo"})).items[0]).toMatchObject({missing:1,passed:0,failed:0});
    await expect(change(d,{kind:"finishDocument"})).rejects.toThrow(/evidence/);
    const result = {...finding(d),candidate};
    const inspection = {scope, id:d.id, version:d.version, candidate, nextBodyOffset:null};
    await expect(service.submit(result,"verify",async()=>build.id,inspection)).rejects.toThrow(/reviewer/);
    documentRevision = "b".repeat(64);
    await expect(service.submit(result,"verify",reviewer,inspection)).rejects.toThrow(/document changed/);
    const newCandidate = `pm:DOC-1@${documentRevision}`;
    const resubmitted = await change(await change(d,{kind:"rework"}),{kind:"accept",candidate:newCandidate});
    const nextFinding = {...finding(resubmitted),candidate:newCandidate};
    await expect(service.submit(nextFinding,"verify",reviewer,inspection)).rejects.toThrow(/read_delivery/);
    const checked = await service.submit(nextFinding,"verify",reviewer,{...inspection,version:resubmitted.version,candidate:newCandidate});
    expect((await service.submit(nextFinding,"verify",reviewer)).version).toBe(checked.version);
    await expect(change(checked,{kind:"ready"})).rejects.toThrow(/production/);
    documentRevision = "c".repeat(64);
    await expect(change(checked,{kind:"finishDocument"})).rejects.toThrow(/document changed/);
    documentRevision = "b".repeat(64);
    const done = await change(checked,{kind:"finishDocument"});
    expect(done).toMatchObject({stage:"complete",passed:1,missing:0,releases:[]});
    await expect(change(done,{kind:"stage",recordRef:"stage"})).rejects.toThrow();
    await expect(publish(done)).rejects.toThrow();
    expect((await service.history({scope,id:d.id})).items.filter(e=>e.kind==="accept").map(e=>e.candidate)).toEqual([newCandidate,candidate]);
  });
  it("keeps incomplete drafts; refuses an implementation without a requirement and at least one check",async()=>{
    const d=await service.create({scope,plan:{...plan,requirement:"",conditions:[]},requestId:"draft"});
    await expect(change(d,{kind:"implement"})).rejects.toThrow(/requirement/);
    expect((await service.get({scope,id:d.id})).stage).toBe("draft");
    await expect(service.create({scope,plan:{...plan,conditions:[{title:"Self review",reviewerRef:build.id}]},requestId:"self"})).rejects.toThrow(/reviewer/);
  });
  it("serializes simultaneous edits and replays lost acknowledgements across service restart",async()=>{
    const d=await service.create({scope,plan,requestId:"draft"});
    const results=await Promise.allSettled([change(d,{kind:"implement"},"a"),change(d,{kind:"edit",plan:{...plan,goal:"Different goal"}},"b")]);
    expect(results.map(r=>r.status)).toEqual(["fulfilled","rejected"]);
    await service.stop();service=open();
    const replay=await change(d,{kind:"implement"},"a"); expect(replay.version).toBe(2);
    await expect(change(d,{kind:"ready"},"a")).rejects.toThrow(/different change/);
    expect((await service.history({scope,id:d.id})).items.map(e=>e.kind)).toEqual(["implement","create"]);
  });
  it("refuses writer impersonation, wrong candidate, revoked PM evidence, and unscoped reads",async()=>{
    const d=await acceptance(); const input=finding(d);
    await expect(service.submit(input,"verify",async()=>build.id)).rejects.toThrow(/assigned/);
    await expect(service.submit({...input,candidate:"e".repeat(40)},"verify",reviewer)).rejects.toThrow(/candidate/);
    await expect(service.submit({...input,evidenceTaskRef:"outside"},"verify",reviewer)).rejects.toThrow("denied");
    await expect(service.get({scope:{...scope,projectId:"other"},id:d.id})).rejects.toThrow("denied");
    await service.submit(input,"verify",reviewer);visible.delete("report");
    await expect(service.get({scope,id:d.id})).rejects.toThrow("denied");
    await expect(service.history({scope,id:d.id})).rejects.toThrow("denied");
  });
  it("publishes evidence only from the matching live tagged chat and current assigned team member",async()=>{
    const d=await acceptance();let botId=build.id;
    const labels: Record<string, string> = {};
    const otherTeam = { ...team, id: "other-team" };
    const relay = new Relay({
      delivery:service,host:{bot:async()=>members.find(b=>b.id===qa.id),values:async()=>({teams:[otherTeam, team],bots:members}),chatOf:async()=>({botId,scope:pm,labels})},
      bridge:{connection:async()=>connectionFor("https://pm.example.test"),tools:async()=>({tools:[]})}, scheduler:()=>({}), handoffs:{}, proposals:{},
    } as unknown as ConstructorParameters<typeof Relay>[0]);
    try {
      const mount=await relay.mount(qa.id,"session",pm,"read");
      const body=JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"verify_delivery",arguments:{...finding(d),reviewerRef:qa.id}}});
      const rpc=(headers:Record<string,string>)=>fetch(mount.url,{method:"POST",body,headers:{"content-type":"application/json",...headers}});
      expect((await rpc({Authorization:"Bearer not-a-chat-credential"})).status).toBe(401);
      expect(await (await rpc(mount.headers)).json()).toMatchObject({result:{isError:true}});
      botId=qa.id;members=[build];expect((await rpc(mount.headers)).status).toBe(403);
      members=[build,qa];
      expect(await (await rpc(mount.headers)).json()).toMatchObject({result:{isError:true}});
      labels[TEAM_DISPATCH_LABEL]="session";
      labels[TEAM_ROOM_LABEL]=otherTeam.id;
      expect(await (await rpc(mount.headers)).json()).toMatchObject({result:{isError:true}});
      labels[TEAM_ROOM_LABEL]=team.id;
      const response=await (await rpc(mount.headers)).json() as {result:{content:{text:string}[]}};
      expect(JSON.parse(response.result.content[0]!.text).conditions[0]).toMatchObject({outcome:"passed",evidence:{title:"QA report"}});
    } finally { relay.stop(); }
  });
  it("only counts contiguous, untruncated pages of the pinned document received in the reviewer's own chat",async()=>{
    const draft=await service.create({scope,plan:{...plan,kind:"document"},requestId:"pages"});
    const candidate=`pm:DOC-1@${documentRevision}`;
    const d=await change(await change(draft,{kind:"implement"}),{kind:"accept",candidate});
    const address={scope,id:d.id};
    const result={...finding(d),candidate};
    const target={workspaceId:scope.workspaceId,projectId:scope.projectId};
    const page={id:"DOC-1",entity:"document",archived:false,projectId:scope.projectId,revision:documentRevision,
      body:"items",bodyOffset:0,nextBodyOffset:5 as number|null};
    const relay=new Relay({
      delivery:service,host:{bot:async()=>qa,values:async()=>({teams:[team],bots:members}),chatOf:async()=>({botId:qa.id,scope:pm,labels:{}})},
      bridge:{connection:async()=>connectionFor("https://pm.example.test"),tools:async()=>({tools:[
        {name:"pm_read",write:false,available:true,inputSchema:{type:"object"}},
      ]}),read:async()=>({target,record:{status:"succeeded",result:{items:[page]}}})},
      scheduler:()=>({}),handoffs:{},proposals:{},
    } as unknown as ConstructorParameters<typeof Relay>[0]);
    try {
      const connect=async(chatId:string)=>{
        const {url,headers}=await relay.mount(qa.id,chatId,pm,"read");
        return async(name:string,args:unknown)=>{
          const body=JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}});
          const response=await fetch(url,{method:"POST",headers:{"content-type":"application/json",...headers},body});
          const {result}=await response.json() as {result:{isError?:boolean;content:[{text:string}]}};
          return result.isError ? result.content[0].text : JSON.parse(result.content[0].text);
        };
      };
      const call=await connect("review"), other=await connect("other");
      const {nextDocumentRead}=await call("read_delivery",address);
      await other("read_delivery",address);
      expect(await call("verify_delivery",{...result,inspection:{nextBodyOffset:null}})).toMatch(/bodyOffset 0/);
      await call("pm_read",nextDocumentRead);
      const next=(await call("read_delivery",address)).nextDocumentRead;
      expect(next.arguments.bodyOffset).toBe(5);
      expect(await call("verify_delivery",result)).toMatch(/bodyOffset 5/);
      page.nextBodyOffset=null;
      page.bodyOffset=6;
      await call("pm_read",next);
      page.bodyOffset=5;
      page.revision="b".repeat(64);
      await call("pm_read",next);
      page.revision=documentRevision;
      page.body="X".repeat(13000);
      expect(await call("pm_read",next)).toMatch(/truncated/);
      expect(await call("verify_delivery",result)).toMatch(/bodyOffset 5/);
      page.body="last";
      await call("pm_read",next);
      expect(await other("verify_delivery",result)).toMatch(/bodyOffset 0/);
      expect((await service.get(address)).missing).toBe(1);
      expect(await call("verify_delivery",result)).toMatchObject({passed:1,missing:0});
    } finally { relay.stop(); }
  });
  it("deduplicates failed verification, preserves failed evidence on retest and paginates original events",async()=>{
    let d=await acceptance(); const input=finding(d,"failed","verdict");
    d=await service.submit(input,"verify",reviewer);await service.submit(input,"verify",reviewer);
    expect(d).toMatchObject({failed:1,missing:0,passed:0});
    d=await service.submit(finding(d,"failed"),"verify",reviewer); expect(d.issues).toHaveLength(1);
    await expect(change(d,{kind:"ready"})).rejects.toThrow(/regression/);
    d=await service.submit(finding(d),"verify",reviewer);expect(d.issues[0]).toMatchObject({resolved:true,evidence:{id:"report"}});
    expect(d).toMatchObject({failed:0,missing:0,passed:1});
    const first=await service.history({scope,id:d.id,limit:2});const second=await service.history({scope,id:d.id,limit:2,before:first.next!});
    expect(first.items.map(e=>e.kind)).toEqual(["passed","failed"]);expect(second.items.map(e=>e.kind)).toEqual(["failed","accept"]);
  });
  it("rejects wrong staging candidate, missing independent approval and wrong rollout check",async()=>{
    let d=await releaseReady();staging={...staging,candidate:"e".repeat(40)};
    await expect(change(d,{kind:"stage",recordRef:"stage"})).rejects.toThrow(/exact candidate/);
    staging={...staging,candidate:sha};d=await change(d,{kind:"stage",recordRef:"stage"});enabled=false;
    await expect(publish(d)).rejects.toThrow(/Waiting for valid/);enabled=true;
    production.approval.approverId=production.approval.implementerId;
    await expect(publish(d)).rejects.toThrow(/approval/);production.approval.approverId="reviewer";
    production.checkedDeploymentRef="different";await expect(publish(d)).rejects.toThrow(/rollout/);
    expect((await service.get({scope,id:d.id})).releases).toHaveLength(0);
  });
  it("recovers overdue observation once, rejects incomparable readback and preserves failed release through rework",async()=>{
    let d=await releaseReady();d=await publish(await change(d,{kind:"stage",recordRef:"stage"}));
    const release=d.releases[0]!; expect(release.reviewDueAt).toBe("2026-03-02T10:00:00.000Z");
    await service.stop();service=open();time+=24*60*60*1000;
    await service.maintain();await service.maintain();d=await service.get({scope,id:d.id});expect(d.due).toBe(true);
    expect((await service.list({scope,filter:"due"})).items.map(x=>x.id)).toEqual([d.id]);
    expect((await service.list({scope,filter:"todo"})).items).toEqual([]);
    await expect(service.submit({...finding(d),measurement:{...baseline,unit:"minutes"}},"review",reviewer)).rejects.toThrow(/metric and unit/);
    const readback=finding(d,"failed","readback");d=await service.submit(readback,"review",reviewer);await service.submit(readback,"review",reviewer);
    expect(d).toMatchObject({stage:"implementation",due:false,unresolved:1,releases:[{production:release.production,review:{outcome:"failed"}}]});
    const candidate="4".repeat(40);d=await change(d,{kind:"accept",candidate});d=await service.submit({...finding(d),candidate},"verify",reviewer);
    await expect(change(d,{kind:"ready"})).rejects.toThrow(/regression/);
    d=await service.submit({...finding(d),candidate,conditionId:d.issues[0]!.id},"verify",reviewer);d=await change(d,{kind:"ready"});
    expect(d.releases[0]!.review?.outcome).toBe("failed");
    const history=(await service.history({scope,id:d.id})).items;expect(history.filter(e=>e.kind==="due")).toHaveLength(1);
    expect(history.find(e=>e.kind==="stage")?.proof).toEqual(staging);
  });
  it("completes only a comparable independent successful readback",async()=>{
    const staged=await change(await releaseReady(),{kind:"stage",recordRef:"stage"});
    await expect(change(staged,{kind:"publish",recordRef:"prod",notes:"Changes",rollback:"",baseline})).rejects.toThrow();
    const d=await publish(staged); const input=finding(d);await expect(service.submit(input,"review",async()=>build.id)).rejects.toThrow(/independent/);
    const completed=await service.submit(input,"review",reviewer);expect(completed).toMatchObject({stage:"complete",releases:[{review:{measurement:baseline,outcome:"passed"}}]});
  });
  it("keeps committed work on failed notifications and closes a revoked subscription",async()=>{
    const ctx=new AbortController();
    const push=vi.fn(async()=>{throw new Error("disconnected");});
    await expect(service.subscribe({...scope,teamId:"outside"},ctx.signal,push)).rejects.toThrow("denied");
    const listening=service.subscribe(scope,ctx.signal,push);
    const draft=await service.create({scope,plan,requestId:"subscription"});
    await listening;
    expect(push).toHaveBeenCalledWith({scope,id:draft.id,version:1});
    expect((await service.get({scope,id:draft.id})).goal).toBe(plan.goal);
    await change(draft,{kind:"implement"});expect(push).toHaveBeenCalledTimes(1);
  });
  it("refuses unknown persisted formats without rewriting history",async()=>{
    const d=await service.create({scope,plan,requestId:"draft"});const file=join(root,hash(workKey(scope)),`${d.id}.json`);
    const future=JSON.stringify({...JSON.parse(await readFile(file,"utf8")),format:2});await writeFile(file,future);
    await expect(change(d,{kind:"implement"})).rejects.toThrow(/format/);expect(await readFile(file,"utf8")).toBe(future);
  });
});

describe("read-only staging authority",()=>{
  it("binds both deployment and latest successful status to the configured scope, environment and app",async()=>{
    const source=new GithubStagingAuthority(JSON.stringify([{scope,repository:"org/app",stagingEnvironment:"Preview",appId:19}]),"test-token");
    const deployment={id:42,sha,environment:"Preview",production_environment:false,performed_via_github_app:{id:19}};
    const report = "https://github.com/org/app/actions/runs/81";
    let run={id:81,head_sha:sha,status:"completed",conclusion:"success",run_attempt:2};
    let status={state:"success",environment:"Preview",created_at:start,log_url:`${report}/job/123`,performed_via_github_app:{id:19}};
    const network=vi.fn(async (url:string)=>Response.json(url.endsWith("?per_page=1") ? [status] : url.endsWith("/actions/runs/81") ? run : deployment));vi.stubGlobal("fetch",network);
    expect(await source.staging(scope,"42")).toEqual({candidate:sha,recordRef:"42",title:"Preview",url:`${report}/attempts/2`,at:start});
    run={...run,head_sha:"f".repeat(40)};await expect(source.staging(scope,"42")).rejects.toThrow(/could not be verified/);
    run={...run,head_sha:sha};
    status={...status,log_url:"https://example.org/raw-log?credential=redacted"};await expect(source.staging(scope,"42")).rejects.toThrow(/could not be verified/);
    status={...status,log_url:report};
    status={...status,performed_via_github_app:{id:91}};await expect(source.staging(scope,"42")).rejects.toThrow(/could not be verified/);
    await expect(source.staging({...scope,teamId:"outside"},"42")).rejects.toThrow(/unavailable/);
    expect(source.availability(scope).production).toBe(false);
  });
});
