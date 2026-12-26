import { feedbackQuote } from "../client/feedback-quote";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotSchema, BOT_LABEL, TeamSchema } from "../shared/bot";
import { PM_SCOPE_METADATA } from "../shared/pm";
import { TEAM_DISPATCH_LABEL, TEAM_ROOM_LABEL } from "../shared/team-chat";
import type { WorkScope } from "../shared/work-scope";
import { assertTeamContext, roomKey, TeamRooms } from "../server/team-chat";
import { roomConfirmations } from "../server/attention";
import { TEAM_CONTEXT_METADATA, TeamDispatch } from "../server/team-dispatch";
import { DeliveryService } from "../server/delivery";
import { DeliveryStore } from "../server/delivery-store";
import type { Assignment } from "../shared/autonomy";
import type { StartChatInput } from "../server/chat";
import type { BotsHost } from "../server/host";

const scope = { teamId: "team", workspaceId: "ws", projectId: "project" };
const pm = { workspaceId: "ws", projectIds: ["project"], defaultProjectId: "project", snapshotAt: "" };
const bots = ["lead", "qa", "design"].map(id => BotSchema.parse({ id, name: id, pm, provider: "local", createdAt: "", updatedAt: "" }));
const team = TeamSchema.parse({ id: "team", name: "Team", leadBotId: "lead", memberIds: ["qa", "design"], createdAt: "", updatedAt: "" });
const folders: string[] = [];
afterEach(async () => { await Promise.all(folders.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "dovspace-test-room-")); folders.push(directory);
  const config = { lead:bots[0]!, members: bots, online: true, authorized: true, loseReceipt: false };
  const authorize = async (s: WorkScope) => {
    if (roomKey(s) !== roomKey(scope) || !config.authorized) throw new Error("Access unavailable");
    return { team, lead: config.lead, members: config.members, pm };
  };
  const access = { require: authorize, requireLive: async (s: WorkScope) => { if (!config.online) throw new Error("offline"); return authorize(s); },
    objective: async (s: WorkScope, id: string) => {
      await authorize(s);
      if (id !== "task" || !config.online) throw new Error("Task unavailable");
      return { revision: "a".repeat(64), title: "Weekly report", body: "Verify the exported range.", nextBodyOffset: null };
    },
    inspectKnowledge: vi.fn(async (s: WorkScope, _task: string, _revision: string, paths: string[]) => {
      await authorize(s);
      return paths.map(file => `${file}: No knowledge coverage`);
    }),
    knowledge: vi.fn(async (s: WorkScope, bot: typeof bots[number], input: { taskId: string; stage: string }) => {
      await authorize(s);
      return { text: `Reading plan for ${input.taskId}: ${bot.name}/${input.stage}`, revision: "a".repeat(64) };
    }),
    task: async (s: WorkScope, ref: string) => { await authorize(s); if (ref !== "task" || !config.online) throw new Error("Task unavailable"); return { id: ref, title: "Weekly report" }; } };
  const rooms = new TeamRooms(access, directory);
  type Run = { id: string; status: string; labels: Record<string,string>; metadata: Record<string,unknown>; attentionReason: string | null; reply: string };
  const runs = new Map<string, Run>();
  const steer = vi.fn(async () => {});
  const stop = vi.fn(async (id:string) => {
    const run = runs.get(id)!;
    Object.assign(run, { status:"idle", activeTurn:null });
    run.metadata["dovspace.team-turn-outcome"] = "canceled";
  });
  const timelines = new Map<string, unknown[]>();
  const api = { agents: {
    list: async ({filter}: {filter: {labels: Record<string,string>}}) => ({ entries: [...runs.values()].filter(a => Object.entries(filter.labels).every(([k,v]) => a.labels[k] === v)).map(agent => ({agent})), pageInfo: { hasMore:false } }),
    ref: (id: string) => ({
      send: steer, reload: () => stop(id),
      setMetadata: async (patch:Record<string,unknown>) => Object.assign(runs.get(id)!.metadata,patch),
      timeline: { refetch: async () => ({agent:runs.get(id), entries:timelines.get(id) ?? [{item:{type:"user_message",text:"request"}}, {item:{type:"reasoning",text:"do not publish"}}, {item:{type:"tool_call",name:"read",callId:"tool",status:"completed",error:null,detail:{type:"unknown",output:"do not publish"}}}, {item:{type:"assistant_message",text:runs.get(id)!.reply}}]}) },
    }),
  } };
  const host = { requirePaseo: () => api } as unknown as BotsHost;
  const created: StartChatInput[] = [];
  const create = async (input: StartChatInput) => {
    await input.beforeCreate!(); created.push(input);
    runs.set(input.agentId!, {id:input.agentId!, status:"running", labels:{[BOT_LABEL]:input.bot.id,...input.labels}, metadata:{[PM_SCOPE_METADATA]:input.scope,...input.metadata}, attentionReason:null, reply:""});
    if (config.loseReceipt) throw new Error("connection lost after acceptance");
    return { agentId: input.agentId!, workspaceId: "paseo-workspace" };
  };
  const dispatch = new TeamDispatch(rooms, host, create);
  const send = (key: string, text: string, targets?: string[], replyTo?: string) => rooms.send({ scope, clientRequestId:key, text, mentionRefs:targets, replyTo });
  const claim = (id:string, sourceRef:string, ownerRef:string, memberRefs?:string[]) => rooms.claim({scope, clientRequestId:id, sourceRef, ownerRef, memberRefs, taskRef:"task", topic:"Range", question:"Which dates?"});
  const finish = (n: number, reply: string) => { Object.assign(runs.get(created[n]!.agentId!)!, { status:"idle", attentionReason:"finished", reply }); };
  return {directory, config, access, rooms, runs, host, created, create, dispatch, send, claim, finish, timelines, steer, stop};
}

const implement: Assignment = { id: "filter", kind: "implement", botRef: "design", title: "Date filter",
  reason: "Exporter author", instruction: "Filter dates", output: "Include the end date", dependsOn: [] };
const verify: Assignment = { ...implement, id: "check", kind: "verify", botRef: "qa", reason: "Independent tester", dependsOn: ["filter"] };
const research: Assignment = { ...implement, id: "cases", kind: "research", botRef: "qa", title: "Select dates", instruction: "Find boundary dates" };
const plan = (...steps: Assignment[]) => ({ kind: "plan", summary: "Date boundaries", steps });
const start = { scope, goal: "Export reports by date", clientRequestId: "goal" };
async function autonomous() {
  const f = await fixture();
  f.config.members = bots.map(b => ({ ...b, execution: { mode: "local", directory: f.directory } }));
  const state = async () => (await f.rooms.autonomy.list(scope)).works[0]!;
  const respond = async (n: number, result: unknown, command?: { output: string; exitCode: number }) => {
    const text = JSON.stringify(result);
    if (command) f.timelines.set(f.created[n]!.agentId!, [
      { item: { type: "tool_call", callId: "test", name: "bash", status: "completed", error: null,
        detail: { type: "shell", command: "node check.js", ...command } } }, { item: { type: "assistant_message", text } },
    ]);
    f.finish(n, text);
    await f.dispatch.step();
    await f.dispatch.step();
    return state();
  };
  return { ...f, respond, state };
}

describe("autonomous team work", () => {
  it.each(["rejected", "ambiguous", "mismatch", "prompt"] as const)("offers a safe retry only for a confirmed pre-start failure: %s", async reason => {
    const f = await autonomous();
    const dispatcher = new TeamDispatch(f.rooms, f.host, async input => {
      await input.beforeCreate!();
      input.onCreation!({ kind: "agent", agentId: reason === "mismatch" ? "other" : input.agentId!, workspaceId: "ws",
        idempotencyKey: "launch", revision: 1, phase: "failed", failedStage: reason === "prompt" ? "prompt" : "agent",
        outcomeUnknown: reason === "ambiguous", error: "private provider message" });
      throw new Error("provider unavailable");
    });
    await f.rooms.autonomy.start(start);
    await dispatcher.step();
    const work = await f.state();
    expect(work.status).toBe("attention");
    expect(work.question).not.toContain("private provider message");
    const retry = { scope, id: work.id, version: work.version, clientRequestId: "retry", action: { kind: "retry" as const, stepId: work.steps[0]!.id } };
    if (reason !== "rejected") {
      expect(work.steps[0]?.status).toBe("unknown");
      await expect(f.rooms.autonomy.change(retry)).rejects.toThrow(/receipt/);
      return;
    }
    expect(work.steps[0]?.status).toBe("failed");
    await f.rooms.autonomy.change(retry);
    await f.dispatch.step();
    expect(f.created.map(run => run.bot.id)).toEqual(["lead"]);
    expect((await f.respond(0, { kind: "answer", text: "Recovered" })).status).toBe("completed");
  });

  it("converts one silent discussion to work and reconciles the original answer without answering a new question", async () => {
    const f = await autonomous();
    const { message } = await f.rooms.send({ scope, text: "Which date range?", clientRequestId: "topic", discussionOnly: true });
    const request = { ...start, sourceRef: message.id };
    const original = await f.rooms.autonomy.start(request);
    expect(await f.rooms.autonomy.start(request)).toEqual(original);
    expect((await f.rooms.list({ scope })).messages).toEqual([message]);
    await expect(f.rooms.autonomy.start({ ...request, clientRequestId: "again" })).rejects.toThrow(/already/);
    await expect(f.claim("second", message.id, "qa")).rejects.toThrow(/already/);
    await expect(f.rooms.autonomy.start({ ...request, clientRequestId: "bad", sourceRef: "unrelated.1" })).rejects.toThrow(/conversation/);
    await f.dispatch.step();
    const question = await f.respond(0, { kind: "question", text: "Timezone?" });
    const answer = { scope, id: original.id, version: question.version, clientRequestId: "answer", action: { kind: "adjust" as const, text: "UTC" } };
    await f.rooms.autonomy.change(answer);
    await f.dispatch.step();
    const later = await f.respond(1, { kind: "question", text: "Weekend?" });
    expect((await f.rooms.autonomy.change(answer)).question).toBe("Weekend?");
    await expect(f.rooms.autonomy.change({ ...answer, clientRequestId: "late" })).rejects.toThrow(/changed/);
    expect(await f.state()).toMatchObject({ version: later.version, updates: ["UTC"] });
  });

  it("does not reinterpret dispatches, assigned discussions or a different project task as a new goal", async () => {
    const f = await autonomous();
    const sent = await f.send("normal", "Check the export");
    await f.dispatch.step(); f.finish(0, "Checked"); await f.dispatch.step();
    await expect(f.rooms.autonomy.start({ ...start, sourceRef: sent.message.id })).rejects.toThrow(/discussion/);
    const { message } = await f.rooms.send({ scope, text: "Weekdays", taskRef: "task", clientRequestId: "draft", discussionOnly: true });
    await expect(f.rooms.autonomy.start({ ...start, sourceRef: message.id })).rejects.toThrow(/linked/);
    await f.claim("claim", message.id, "qa");
    await expect(f.rooms.autonomy.start({ ...start, sourceRef: message.id, taskRef: "task" })).rejects.toThrow(/already/);
  });

  it("recovers an ambiguous offer by its run ID and never duplicates a start or publishes internal JSON", async () => {
    const f = await autonomous();
    f.config.loseReceipt = true;
    const [work, same] = await Promise.all([f.rooms.autonomy.start(start), f.rooms.autonomy.start(start)]);
    expect(work.sourceRef).toBe(same.sourceRef);
    await expect(f.rooms.autonomy.start({ ...start, goal: "Other" })).rejects.toThrow(/different/);
    await f.dispatch.step();
    const uncertain = await f.state();
    expect(uncertain.status).toBe("attention");
    await expect(f.rooms.autonomy.change({ scope, id: work.id, version: uncertain.version, action: { kind: "adjust", text: "more" }, clientRequestId: "changed" })).rejects.toThrow(/receipt/);
    const room = new TeamRooms(f.access, f.directory);
    const dispatcher = new TeamDispatch(room, f.host, f.create);
    await dispatcher.step();
    f.finish(0, JSON.stringify({ kind: "answer", text: "Sunday is included." }));
    await dispatcher.step();
    expect(f.created).toHaveLength(1);
    expect((await room.list({ scope })).messages.map(m => m.text)).toEqual([start.goal, "Sunday is included."]);
    expect(await room.autonomy.start(start)).toMatchObject({ status: "completed", report: "Sunday is included." });
    expect(await roomConfirmations(room, scope)).toEqual([]);
  });

  it("retries a confirmed provider overload once on a read but does not replay a write", async () => {
    for (const write of [false, true]) {
      const f = await autonomous();
      await f.rooms.autonomy.start(start);
      await f.dispatch.step();
      if (write) await f.respond(0, plan(implement, verify));
      const overload = async () => {
        const run = f.runs.get(f.created.at(-1)!.agentId!)!;
        Object.assign(run, { status: "error", lastError: "server_error: The inference service is overloaded. Please try again later." });
        await f.dispatch.step();
        await f.dispatch.step();
      };
      await overload();
      if (!write) {
        expect((await f.state()).status).toBe("planning");
        expect(f.created[1]!.agentId).not.toBe(f.created[0]!.agentId);
        await overload();
      }
      expect(await f.state()).toMatchObject({ status: "attention", question: expect.stringMatching(/overloaded/) });
      expect(f.created.filter(c => c.bot.id === "design")).toHaveLength(write ? 1 : 0);
    }
  });

  it("automatically repairs a rejected file, retests new bytes and keeps each independent finding", async () => {
    const f = await autonomous();
    const work = await f.rooms.autonomy.start({ ...start, taskRef: "task" });
    await expect(f.claim("claim", work.sourceRef, "design")).rejects.toThrow(/handling/);
    await f.dispatch.step();
    await f.respond(0, plan(implement, verify));
    const changed = { kind: "done", text: "Filter added", files: ["export.js"] };
    const path = join(f.directory, "export.js");
    await writeFile(path, "a < b");
    const first = await f.respond(1, changed);
    expect(first.steps[1]).toMatchObject({ status: "running", candidate: first.steps[0]!.candidate });
    expect(f.created.slice(0, 3).map(run => run.knowledge)).toEqual([
      "Reading plan for task: lead/analysis", "Reading plan for task: design/development", "Reading plan for task: qa/review",
    ]);
    expect(f.access.knowledge.mock.calls.at(-1)?.[2]).toMatchObject({ paths: ["export.js"] });
    await f.respond(2, { kind: "failed", text: "Expected 2 rows, got 1" }, { output: "1 row", exitCode: 1 });
    expect(f.created[3]?.prompt).toContain("Expected 2 rows");
    await writeFile(path, "a <= b");
    const second = await f.respond(3, changed);
    expect(second.steps[0]!.candidate).not.toBe(first.steps[0]!.candidate);
    await f.respond(4, { kind: "passed", text: "2 rows; also verified an extra March export" }, { output: "2 rows", exitCode: 0 });
    const report = f.created[5]!.prompt;
    expect(report).toContain("2 rows");
    expect(report).toContain("export.js");
    expect(report).not.toContain("extra March export");
    expect(report).not.toContain("Expected 2 rows, got 1");
    const final = await f.respond(5, { kind: "done", text: "The range now includes both days." });
    expect(final.steps[1]?.result).toContain("extra March export");
    expect(f.access.inspectKnowledge).toHaveBeenCalledExactlyOnceWith(scope, "task", "a".repeat(64), ["export.js"]);
    expect(final.report).toContain("export.js: No knowledge coverage");
    expect(f.created.map(c => c.bot.id)).toEqual(["lead", "design", "qa", "design", "qa", "lead"]);
    expect(final.status).toBe("completed");
    expect(final.events.find(e => e.kind === "failed")?.evidence?.[0]?.detail).toMatch(/exit 1/);
    expect(final.steps[1]!.evidence[0]?.detail).toMatch(/exit 0/);
    expect((await f.rooms.list({ scope })).messages.at(-1)?.text).toBe(final.report);
  });

  it("keeps proposed cases out of the final test evidence without losing separate research findings", async () => {
    const f = await autonomous();
    await f.rooms.autonomy.start(start);
    await f.dispatch.step();
    await f.respond(0, plan(research, { ...implement, dependsOn: [research.id] }, verify,
      { ...research, id: "limits", title: "Find limitations", dependsOn: [verify.id] }));
    await f.respond(1, { kind: "done", text: "Propose a June 30 case" });
    await writeFile(join(f.directory, "export.js"), "a <= b");
    await f.respond(2, { kind: "done", text: "Fixed", files: ["export.js"] });
    await f.respond(3, { kind: "passed", text: "OK" }, { output: "Feb 29 passed", exitCode: 0 });
    await f.respond(4, { kind: "done", text: "Local calendar only" });
    const report = f.created[5]!.prompt;
    expect(report).not.toContain("June 30");
    expect(report).toContain("Feb 29 passed");
    expect(report).toContain("Local calendar only");
  });

  it("requests missing evidence separately for each candidate without repeating the implementation", async () => {
    const f = await autonomous();
    await f.rooms.autonomy.start(start);
    await f.dispatch.step();
    await f.respond(0, plan(implement, verify));
    const file = join(f.directory, "export.js");
    const change = { kind: "done", text: "Updated export", files: ["export.js"] };
    const missing = { kind: "missing", text: "The test runner printed no rows." };
    await writeFile(file, "a < b");
    await f.respond(1, change);
    await f.respond(2, missing);
    const rejected = await f.respond(3, { kind: "failed", text: "Missing last day" }, { output: "1 row", exitCode: 1 });
    expect(rejected.steps[1]!.candidate).toBeUndefined();
    await writeFile(file, "a <= b");
    const repaired = await f.respond(4, change);
    const retry = await f.respond(5, missing);
    expect(retry.steps[1]).toMatchObject({ status: "running", botRef: "qa", candidate: repaired.steps[0]!.candidate });
    const checked = await f.respond(6, { kind: "passed", text: "Both days" }, { output: "2 rows", exitCode: 0 });
    expect(checked.steps[1]!.status).toBe("completed");
    expect(checked.steps[0]!.attempts).toBe(2);
    expect(checked.steps[1]!.attempts).toBe(4);
  });

  it("keeps a partial receipt on the original run if the next review fails before running tools", async () => {
    const f = await autonomous();
    await f.rooms.autonomy.start(start);
    await f.dispatch.step();
    await f.respond(0, plan(implement, verify));
    await writeFile(join(f.directory, "export.js"), "a <= b");
    await f.respond(1, { kind: "done", text: "Added filter", files: ["export.js"] });
    await f.respond(2, { kind: "missing", text: "Only one case checked" }, { output: "Sunday included", exitCode: 0 });
    const second = f.created[3]!.agentId!;
    Object.assign(f.runs.get(second)!, { status: "error", lastError: "Provider unavailable" });
    await f.dispatch.step();
    const work = await f.state();
    expect(work.events.find(e => e.kind === "retry")).toMatchObject({
      runId: f.created[2]!.agentId, evidence: [expect.objectContaining({ detail: expect.stringContaining("Sunday included") })],
    });
    const failure = work.events.find(e => e.kind === "failed")!;
    expect(failure.runId).toBe(second);
    expect(failure.evidence).toBeUndefined();
    expect(work.steps[1]!.evidence).toEqual([]);
  });

  it("stops on missing independent evidence, rejects stale updates and routes the exact work to Needs you", async () => {
    const f = await autonomous();
    const work = await f.rooms.autonomy.start(start);
    await f.dispatch.step();
    await f.respond(0, plan(implement, verify));
    await writeFile(join(f.directory, "file"), "one");
    await f.respond(1, { kind: "done", text: "Made file", files: ["file"] });
    const claim = { kind: "passed", text: "It works" };
    await f.respond(2, claim);
    const result = await f.respond(3, claim, { output: "FAIL missing endpoint", exitCode: 1 });
    expect(result.status).toBe("attention");
    expect(result.report).toBeUndefined();
    expect((await roomConfirmations(f.rooms, scope))[0]?.recordId).toBe(`autonomy:${work.id}`);
    await expect(f.rooms.autonomy.change({ scope, id: work.id, version: work.version, action: { kind: "pause" }, clientRequestId: "late" })).rejects.toThrow(/changed/);
    await f.rooms.autonomy.change({ scope, id: work.id, version: result.version, action: { kind: "cancel" }, clientRequestId: "end" });
    expect(await roomConfirmations(f.rooms, scope)).toEqual([]);
  });

  it("runs independent investigations in parallel, gets help and preserves an unaffected result after a paused adjustment", async () => {
    const f = await autonomous();
    await f.rooms.autonomy.start(start);
    await f.dispatch.step();
    const timezone: Assignment = { ...research, id: "zone", botRef: "design", instruction: "Determine timezone" };
    await f.respond(0, plan(research, timezone));
    expect(f.created.map(c => c.bot.id)).toEqual(["lead", "qa", "design"]);
    await f.respond(1, { kind: "done", text: "Saturday and Sunday" });
    await f.respond(2, { kind: "blocked", text: "Which timezone?", helperRef: "qa" });
    expect(f.created[3]?.prompt).toContain("Which timezone?");
    const running = await f.respond(3, { kind: "done", text: "Shanghai" });
    expect(f.created[4]?.prompt).toContain("Shanghai");
    const change = { scope, id: running.id, version: running.version, clientRequestId: "pause", action: { kind: "pause" as const } };
    await f.rooms.autonomy.change(change);
    const paused = await f.respond(4, { kind: "done", text: "China Standard Time" });
    expect(paused.status).toBe("paused");
    expect(f.created).toHaveLength(5);
    const adjusted = await f.rooms.autonomy.change({ ...change, version: paused.version, clientRequestId: "adjust", action: { kind: "adjust", text: "Use Paris" } });
    expect((await f.rooms.autonomy.change(change)).status).toBe("paused");
    await f.rooms.autonomy.change({ ...change, version: adjusted.version, clientRequestId: "go", action: { kind: "resume" } });
    await f.dispatch.step();
    expect(f.created[5]?.prompt).toContain("Use Paris");
    await f.respond(5, plan(research, { ...timezone, instruction: "Paris timezone" }));
    await f.respond(6, { kind: "done", text: "Europe/Paris" });
    expect(f.created[7]?.prompt).toContain("Saturday and Sunday");
    expect(f.created.slice(5).map(c => c.bot.id)).toEqual(["lead", "design", "lead"]);
  });

  it("rejects echoed execution state, asks once for a corrected plan and keeps model keys out of the room", async () => {
    const f = await autonomous();
    await f.rooms.autonomy.start(start);
    await f.dispatch.step();
    const invalid = { ...plan(research), steps: [{ ...research, status: "completed", "private-extra-field": true }] };
    await f.respond(0, invalid);
    const stopped = await f.respond(1, invalid);
    expect(stopped).toMatchObject({ status: "attention", question: expect.stringContaining("invalid work response") });
    expect(stopped.steps.map(step => [step.kind, step.status])).toEqual([["plan", "failed"]]);
    expect(JSON.stringify(stopped)).not.toContain("private-extra-field");
    await f.rooms.autonomy.change({ scope, id: stopped.id, version: stopped.version, clientRequestId: "repair",
      action: { kind: "retry", stepId: stopped.steps[0]!.id } });
    await f.dispatch.step();
    const corrected = await f.respond(2, plan(research));
    expect(corrected.steps[0]).toMatchObject({ kind: "research", status: "running", botRef: "qa" });
  });

  it("sends a blocker back to the lead once and asks for a decision rather than looping", async () => {
    const f = await autonomous();
    await f.rooms.autonomy.start(start);
    await f.dispatch.step();
    await f.respond(0, plan(research));
    await f.respond(1, { kind: "blocked", text: "No calendar" });
    expect(f.created[2]?.bot.id).toBe("lead");
    expect(f.created[2]?.prompt).toContain("No calendar");
    await f.respond(2, plan({ ...research, botRef: "design" }));
    const halted = await f.respond(3, { kind: "blocked", text: "Select a calendar." });
    expect(halted).toMatchObject({ status: "attention", question: "Select a calendar." });
    expect(f.created).toHaveLength(4);
  });

  it("allows an explicitly dependent verified step to replace only the files it rechecked", async () => {
    const f = await autonomous();
    await f.rooms.autonomy.start(start);
    await f.dispatch.step();
    await f.respond(0, plan(implement, verify, { ...implement, id: "rounding", dependsOn: ["check"] }, { ...verify, id: "final", dependsOn: ["rounding"] }));
    const checked = { kind: "passed", text: "Range correct" };
    const cmd = { output: "12 dates", exitCode: 0 };
    await writeFile(join(f.directory, "report"), "first");
    await writeFile(join(f.directory, "helper"), "kept");
    await f.respond(1, { kind: "done", text: "Range", files: ["report", "helper"] });
    await f.respond(2, checked, cmd);
    await writeFile(join(f.directory, "report"), "second");
    await f.respond(3, { kind: "done", text: "Rounding", files: ["report"] });
    const ready = await f.respond(4, checked, cmd);
    expect(ready.steps.at(-1)).toMatchObject({ kind: "report", status: "running" });
    await writeFile(join(f.directory, "helper"), "unreviewed");
    await f.respond(5, { kind: "done", text: "Ready" });
    expect(await f.state()).toMatchObject({ status: "attention", question: expect.stringMatching(/changed/) });
  });

  it("will not accept an unchanged repair or a silently modified artifact", async () => {
    for (const drift of [true, false]) {
      const f = await autonomous();
      await f.rooms.autonomy.start(start);
      await f.dispatch.step();
      await f.respond(0, plan(implement, verify));
      const path = join(f.directory, "file");
      await writeFile(path, "v1");
      const result = { kind: "done", text: "Added", files: ["file"] };
      await f.respond(1, result);
      if (drift) await writeFile(path, "v2");
      const next = await f.respond(2, { kind: drift ? "passed" : "failed", text: "end date" }, { output: "Saturday", exitCode: 0 });
      const blocked = drift ? next : await f.respond(3, result);
      expect(blocked.status).toBe("attention");
      expect(blocked.report).toBeUndefined();
      expect(blocked.question).toMatch(/changed/);
    }
  });

  it("binds a linked document to real delivery receipts through rework and recovery without a second delivery", async () => {
    const f = await fixture();
    let revision = "a".repeat(64);
    const access = { ...f.access, tasks: async () => [{ id: "task", title: "Weekly" }],
      document: async () => ({ id: "DOC-1", title: "Rules", revision }) };
    const service = new DeliveryService(access, undefined, new DeliveryStore(join(f.directory, "deliveries")));
    const room = new TeamRooms(access, f.directory, service);
    const dispatch = new TeamDispatch(room, f.host, f.create);
    const settle = async (n: number, result: unknown) => {
      f.finish(n, JSON.stringify(result)); await dispatch.step(); await dispatch.step();
      return (await room.autonomy.list(scope)).works[0]!;
    };
    await room.autonomy.start({ ...start, taskRef: "task" });
    await dispatch.step();
    await settle(0, plan(implement, verify));
    const done = { kind: "done", documentId: "DOC-1", text: "Document ready" };
    const initial = await settle(1, done);
    const id = initial.steps[1]!.deliveryId!;
    const receipt = async (outcome: "passed" | "failed") => {
      const d = await service.get({ scope, id });
      const candidate = `pm:DOC-1@${revision}`;
      expect(d.candidate).toBe(candidate);
      const input = { scope, id, candidate, version: d.version, conditionId: d.conditions[0]!.id,
        evidenceTaskRef: "task", outcome, requestId: outcome, measurement: { metric: "days", unit: "days", value: outcome === "failed" ? 10 : 5 } };
      const run = f.created.at(-1)!.agentId!;
      await expect(assertTeamContext(scope, run, f.directory, "verify_delivery", { ...input, id: "different" })).rejects.toThrow(/own candidate/);
      await assertTeamContext(scope, run, f.directory, "verify_delivery", input);
      await service.submit(input, "verify", async () => "qa", { scope, id, version: d.version, candidate, nextBodyOffset: null });
    };
    await receipt("failed");
    await settle(2, { kind: "failed", text: "Deadline exceeded." });
    expect((await service.get({ scope, id })).stage).toBe("implementation");
    revision = "b".repeat(64);
    await settle(3, done);
    await receipt("passed");
    await settle(4, { kind: "passed", text: "5 days" });
    expect((await settle(5, { kind: "done", text: "Verified." })).status).toBe("completed");
    expect((await service.get({ scope, id }))).toMatchObject({ stage: "complete", unresolved: 0, passed: 1 });
    expect((await service.list({ scope })).items).toHaveLength(1);
  });
});

describe("durable team rooms", () => {
  it("separates PM members, their receipts and read marks, and never falls back to host on denial", async () => {
    const f = await fixture();
    const first = "0196c319-8b1d-7000-8000-000000000001", second = "0196c319-8b1d-7000-8000-000000000002";
    const identify = async (_: WorkScope, ticket: string) => {
      if (ticket !== "first" && ticket !== "second") throw new Error("Revoked");
      return { id: ticket === "first" ? first : second, name: "Casey", version: 1, assign: ticket === "first", discuss: true };
    };
    const rooms = new TeamRooms(f.access, f.directory, undefined, identify);
    const note = { scope, clientRequestId: "common", discussionOnly: true, text: "Compare dates" };
    const a = await rooms.send({ ...note, participant: "first" });
    const b = await rooms.send({ ...note, participant: "second" });
    expect(a.message.author.memberId).toBe(first);
    expect(b.message.author.memberId).toBe(second);
    expect(b.message.sequence).toBe(2);
    await rooms.markRead(scope, 2, "first");
    expect((await rooms.list({ scope, participant: "first" })).readThrough).toBe(2);
    expect((await rooms.list({ scope, participant: "second" })).readThrough).toBe(0);
    expect((await rooms.list({ scope })).readThrough).toBe(0);
    await expect(rooms.send({ ...note, participant: "second", discussionOnly: false })).rejects.toThrow(/membership/);
    await expect(rooms.list({ scope, participant: "invalid" })).rejects.toThrow(/Revoked/);
    const work = await rooms.autonomy.start({ ...start, sourceRef: a.message.id, participant: "first" });
    await expect(rooms.autonomy.change({ scope, id: work.id, version: work.version, clientRequestId: "other", action: { kind: "pause" } })).rejects.toThrow(/original requester/);
    const reopened = new TeamRooms(f.access, f.directory, undefined, identify);
    await new TeamDispatch(reopened, f.host, f.create).step();
    expect(f.created).toEqual([]);
    expect((await reopened.list({ scope, participant: "first" })).readThrough).toBe(2);
  });

  it("retains a named topic across reload and ignores silent corrections during dispatch", async () => {
    const f = await fixture();
    const { message } = await f.send("original", "Check last week");
    await f.dispatch.step();
    const input = { scope, clientRequestId: "silent", replyTo: message.id, discussionOnly: true, text: "@qa only a note" };
    const note = await f.rooms.send(input);
    await f.rooms.send(input);
    await expect(f.rooms.send({ ...input, discussionOnly: false })).rejects.toThrow(/different/);
    const pin = { scope, sourceRef: note.message.id, title: "Date range", clientRequestId: "pin" };
    await f.rooms.topic(pin);
    const reopened = new TeamRooms(f.access, f.directory);
    expect(await reopened.topic(pin)).toEqual({ root: message.id, title: "Date range" });
    expect((await reopened.list({ scope })).topics).toEqual([{ root: message.id, title: "Date range" }]);
    await assertTeamContext(scope, f.created[0]!.agentId!, f.directory);
    f.finish(0,"Original result"); await f.dispatch.step(); await f.dispatch.step();
    expect(f.created).toHaveLength(1);
    expect((await reopened.list({ scope, threadRef: message.id })).messages.map(m => m.text)).toEqual(["Check last week", "@qa only a note", "Original result"]);
  });

  it("loses a send response, reloads and deduplicates the host request before new writes", async () => {
    const f = await fixture();
    const [first,same] = await Promise.all([f.send("key","hello"), f.send("key","hello")]);
    const reopened = new TeamRooms(f.access, f.directory);
    expect(await reopened.send({scope, clientRequestId:"key", text:"hello"})).toEqual(first);
    expect(same.message.id).toBe(first.message.id);
    await expect(f.send("key","changed")).rejects.toThrow(/different/);
    const {message:second} = await f.send("reply","Agreed",["qa"],first.message.id);
    expect((await reopened.list({scope})).messages.map(m=>m.id)).toEqual([first.message.id, second.id]);
    expect((await reopened.list({scope, threadRef:second.id})).messages.map(m=>m.sequence)).toEqual([1,2]);
    expect(await reopened.list({scope, messageRef:first.message.id})).toMatchObject({messages:[first.message], throughSequence:0, hasMore:false});
    await expect(f.send("other","bad",[],"other-room.1")).rejects.toThrow(/not in this conversation/);
  });
  it("catches up across a sealed segment without gaps, duplicates or advancing the shared read mark", async () => {
    const f = await fixture();
    for (let n=0; n<66; n++) await f.send(`k${n}`,String(n),[bots[n%3]!.id]);
    const page = await f.rooms.list({scope,after:61,limit:3});
    expect(page).toMatchObject({throughSequence:64,latestSequence:66,hasMore:true,readThrough:0});
    const tail = await f.rooms.list({scope,after:page.throughSequence,limit:3});
    expect([...page.messages,...tail.messages].map(m=>m.sequence)).toEqual([62,63,64,65,66]);
    expect((await f.rooms.list({scope,before:65,limit:2})).messages.map(m=>m.sequence)).toEqual([63,64]);
    await f.rooms.markRead(scope,64); expect(await f.rooms.markRead(scope,2)).toEqual({readThrough:64});
    await expect(f.rooms.markRead(scope,67)).rejects.toThrow();
    expect(f.created).toEqual([]);
  });
  it("keeps saved messages after notification failure; rejects inaccessible scopes and archived targets", async () => {
    const f = await fixture();
    const controller = new AbortController();
    const push = vi.fn(async (version: number) => { if(version) throw new Error("disconnected"); });
    const sub = f.rooms.subscribe(scope, controller.signal, push);
    const failure = expect(sub).rejects.toThrow(/Reconnect/);
    await vi.waitFor(()=>expect(push).toHaveBeenCalledWith(0));
    await f.send("one","saved"); await failure;
    expect((await f.rooms.list({scope,after:0})).messages[0]?.text).toBe("saved");
    f.config.members = [bots[0]!];
    await expect(f.send("two","x",["qa"])).rejects.toThrow(/access/);
    await expect(f.rooms.send({scope,clientRequestId:"link",text:"Open the report",taskRef:"outside-project"})).rejects.toThrow(/Task unavailable/);
    const wrong = {...scope,projectId:"outside"};
    await expect(f.rooms.list({scope:wrong})).rejects.toThrow();
    await expect(f.rooms.subscribe(wrong, controller.signal,push)).rejects.toThrow();
    expect((await f.rooms.list({scope})).latestSequence).toBe(1);
  });
  it("stops a subscription on abort or permission loss, without undoing an already saved change", async () => {
    const f=await fixture(), abort=new AbortController(), updates:number[]=[];
    const first=f.rooms.subscribe(scope,abort.signal,async v=>{updates.push(v);});
    await vi.waitFor(()=>expect(updates).toEqual([0])); abort.abort(); await first;
    await f.send("one","Still saved"); expect(updates).toEqual([0]);
    const seen:number[]=[];
    const second=f.rooms.subscribe(scope,new AbortController().signal,async v=>{seen.push(v);});
    const revoked=expect(second).rejects.toThrow(/access/);
    await vi.waitFor(()=>expect(seen).toEqual([1]));
    // The sender was authorized, but membership changed before the saved version was broadcast.
    vi.spyOn(f.access,"require").mockImplementationOnce(async()=>{f.config.authorized=false; return {team,lead:bots[0]!,members:bots,pm};});
    await f.send("two","Final commit"); await revoked; expect(seen).toEqual([1]);
    f.config.authorized=true; expect((await f.rooms.list({scope})).latestSequence).toBe(2);
  });
  it("refuses unknown file versions without replacing history", async () => {
    const f = await fixture(); const path=join(f.directory,`${roomKey(scope)}.json`);
    const future=JSON.stringify({format:8,scope,important:"history"}); await writeFile(path,future);
    await expect(f.send("new","hello")).rejects.toThrow(/format/);
    expect(await readFile(path,"utf8")).toBe(future);
  });
});

describe("team dispatch and claims", () => {
  it("routes a direct reply to its bot before the lead and refuses a removed recipient", async () => {
    const f = await fixture();
    await f.send("one", "Research", ["qa"]); await f.dispatch.step();
    f.finish(0,"Finding"); await f.dispatch.step();
    const parent = (await f.rooms.list({ scope })).messages.at(-1)!;
    await f.send("again","Follow up",[],parent.id);
    await f.send("override","Different bot",["design"],parent.id);
    expect((await f.rooms.list({ scope })).notices.map(n => n.botRef)).toEqual(["qa","design"]);
    f.config.members = [bots[0]!];
    await expect(f.send("removed","Not the lead",[],parent.id)).rejects.toThrow(/access/);
    expect((await f.rooms.list({scope})).latestSequence).toBe(4);
  });

  it("wakes only opted-in participants for new topics, and refuses a changed preview", async () => {
    const f = await fixture();
    const scoped = { ...team, seats: [{ botId: "design", duty: "Product", active: true }] };
    const access = { ...f.access, require: async (s: WorkScope) => ({ ...await f.access.require(s), team: scoped }) };
    const rooms = new TeamRooms(access, f.directory);
    const request = { scope, clientRequestId: "ask", text: "A new topic" };
    await expect(rooms.send({ ...request, expectedRecipients: ["lead"] })).rejects.toThrow(/recipients changed/);
    const root = await rooms.send({ ...request, expectedRecipients: ["lead", "design"] });
    await rooms.send({ ...request, clientRequestId: "silent", discussionOnly: true, mentionRefs: ["qa"] });
    await rooms.send({ ...request, clientRequestId: "direct", replyTo: root.message.id, mentionRefs: ["qa"] });
    expect((await rooms.list({scope})).notices.map(n => n.botRef)).toEqual(["lead","design","qa"]);
    await f.dispatch.step();
    expect(f.created.map(x => x.bot.id)).not.toContain("design");
  });

  it("binds the exact scoped task to Workbench without exposing unrelated notes", async () => {
    const f = await fixture();
    await f.rooms.send({scope, discussionOnly: true, clientRequestId: "private", text: "Not part of the brief"});
    await f.rooms.send({scope, taskRef: "task", clientRequestId: "bound", text: "Review this"});
    await f.dispatch.step();
    expect(f.created[0]!.labels).toMatchObject({ "dovspace-bots.project": "project", "dovspace-bots.task": "task",
      "dovspace-bots.task-revision": "a".repeat(64), role: "lead" });
    expect(f.created[0]!.prompt).not.toContain("Not part of the brief");
  });

  it("keeps unrelated instructions for one task out of a named topic, even before the first offer", async () => {
    const f = await fixture();
    const input = { scope, taskRef: "task" };
    const { message } = await f.rooms.send({ ...input, clientRequestId: "first", text: "Check calendar boundaries" });
    await f.rooms.topic({ scope, sourceRef: message.id, title: "Calendar", clientRequestId: "pin" });
    await f.rooms.send({ ...input, clientRequestId: "second", text: "Replace the color palette" });
    await f.dispatch.step();
    expect(f.created[0]!.prompt).toContain("Check calendar boundaries");
    expect(f.created[0]!.prompt).not.toContain("Replace the color palette");
    f.finish(0, "Dates checked");
    await f.dispatch.step(); // Record the answer before reusing the same assistant.
    await f.dispatch.step();
    expect(f.created[1]!.prompt).toContain("Replace the color palette");
    expect(f.created[1]!.prompt).not.toContain("Dates checked");
    expect((await f.rooms.list({ scope, threadRef: message.id })).messages.map(m => m.text))
      .toEqual(["Check calendar boundaries", "Dates checked"]);
  });

  it("tracks a claim on a reply under the original topic, not every message for that PM task", async () => {
    const f = await fixture();
    const input = { scope, taskRef: "task", discussionOnly: true };
    const root = await f.rooms.send({ ...input, clientRequestId: "first", text: "Dates" });
    const reply = await f.rooms.send({ ...input, replyTo: root.message.id, clientRequestId: "note", text: "Include weekends" });
    const { collaboration } = await f.claim("owner", reply.message.id, "qa");
    expect(collaboration).toMatchObject({ sourceRef: reply.message.id, threadRef: root.message.id });
    await f.dispatch.step();
    await f.rooms.send({ scope, clientRequestId: "colors", taskRef: "task", text: "Check the palette" });
    await assertTeamContext(scope, f.created[0]!.agentId!, f.directory);
    f.finish(0, "Checked the date range");
    await f.dispatch.step();
    expect((await f.rooms.list({ scope })).collaborations[0]?.conclusion).toBe("Checked the date range");
  });

  it("holds the original job on a knowledge blocker without creating or repeatedly offering a run", async () => {
    const f = await fixture();
    f.access.knowledge.mockRejectedValueOnce(new Error("Unresolved required reading"));
    await f.rooms.send({ scope, clientRequestId: "blocked-guide", text: "Verify", taskRef: "task", mentionRefs: ["qa"] });
    await f.dispatch.step();
    await f.dispatch.step();
    expect(f.created).toEqual([]);
    expect(f.access.knowledge).toHaveBeenCalledTimes(1);
    expect((await f.rooms.snapshot(scope)).jobs[0]?.phase).toBe("confirmation");
  });

  it("waits for both parallel contributors without reopening peers or duplicating the original notification", async () => {
    const f = await fixture();
    const {message} = await f.send("start","Design the export");
    await f.claim("assign",message.id,"lead",["qa","design"]);
    await f.dispatch.step();
    expect(f.created.map(x=>x.bot.id).sort()).toEqual(["design","qa"]);
    f.finish(0,"First finding");
    await f.dispatch.step();
    await assertTeamContext(scope,f.created[1]!.agentId!,f.directory);
    expect(f.created.some(x=>x.bot.id==="lead")).toBe(false);
    f.finish(1,"Second finding");
    await f.dispatch.step();
    expect(f.created[2]!.prompt).toContain("First finding");
    expect(f.created[2]!.prompt).toContain("Second finding");
    f.finish(2,"Combined verdict");
    await f.dispatch.step();
    const page = await f.rooms.list({scope});
    expect(page.notices).toEqual([]);
    expect(page.collaborations[0]).toMatchObject({status:"completed",conclusion:"Combined verdict"});
    expect(page.messages.map(m=>m.text)).toEqual(["Design the export","First finding","Second finding","Combined verdict"]);
  });
  it("keeps separate checks for one reviewer independent of ordinary chat", async () => {
    const f = await fixture();
    await f.send("first","Answer the current question",["qa"]);
    await f.dispatch.step();
    for (const key of ["first","second"]) {
      await f.rooms.send({scope, clientRequestId:`verify:${key}`,text:`Verify ${key}`,mentionRefs:["qa"],taskRef:"task"});
    }
    await assertTeamContext(scope,f.created[0]!.agentId!,f.directory);
    for (const [index,answer] of ["An answer","One check","Another check"].entries()) {
      f.finish(index,answer); await f.dispatch.step(); await f.dispatch.step();
    }
    const page=await f.rooms.list({scope});
    expect(page.messages.slice(-3).map(m=>m.replyTo)).toEqual(page.messages.slice(0,3).map(m=>m.id));
    expect(page.notices).toEqual([]);
  });
  it("steers repeated reads once across recovery and stops a persistent loop without publishing progress", async () => {
    const f = await fixture();
    await f.send("start","Inspect the report"); await f.dispatch.step();
    const id=f.created[0]!.agentId!, run=f.runs.get(id)!;
    Object.assign(run,{activeTurn:{turnId:"turn"}});
    const reads=(start:number,content:string)=>Array.from({length:4},(_,i)=>[
      {item:{type:"tool_call",callId:String(i+start),name:"read",status:"completed",detail:{type:"read",filePath:"report",content}}},
      {item:{type:"reasoning"}},
    ]).flat();
    f.timelines.set(id,reads(1,"unchanged"));
    await f.dispatch.step();
    expect(f.steer).toHaveBeenCalledTimes(1);
    const reopened=new TeamDispatch(new TeamRooms(f.access,f.directory),f.host,f.create);
    await reopened.step();
    expect(f.stop).not.toHaveBeenCalled();
    f.timelines.set(id,reads(5,"unchanged"));
    await reopened.step(); await reopened.step();
    expect(f.steer).toHaveBeenCalledTimes(1);
    expect(f.stop).toHaveBeenCalledTimes(1);
    const page=await f.rooms.list({scope});
    expect(page.messages.map(m=>m.text)).toEqual(["Inspect the report"]);
    expect(page.notices).toMatchObject([{state:"confirmation"}]);
  });
  it("leaves progressing reads and human questions alone, and does not publish pre-tool commentary", async () => {
    const f=await fixture(); await f.send("one","Check status"); await f.dispatch.step();
    const id=f.created[0]!.agentId!, run=f.runs.get(id)!;
    Object.assign(run,{activeTurn:{turnId:"turn"}});
    const reads = Array.from({length:5},(_,i)=>({item:{type:"tool_call",name:"read",callId:String(i),status:"completed",detail:{type:"read",filePath:"report",content:String(i)}}}));
    f.timelines.set(id,reads); await f.dispatch.step();
    Object.assign(run,{pendingPermissions:[{kind:"question"}]});
    for (const r of reads) r.item.detail.content="unchanged";
    await f.dispatch.step();
    expect(f.steer).not.toHaveBeenCalled();
    Object.assign(run,{activeTurn:null,pendingPermissions:[]});
    f.timelines.set(id,[{item:{type:"assistant_message",text:"Checking now"}},reads[0]]);
    f.finish(0,""); await f.dispatch.step();
    const page=await f.rooms.list({scope});
    expect(page.messages.map(m=>m.text)).toEqual(["Check status"]);
    expect(page.notices).toMatchObject([{state:"confirmation"}]);
  });
  it("dispatches coalesced requests only to their real targets, then publishes one public answer per run", async () => {
    const f = await fixture(); const a = await f.send("a","ask lead");
    const b = await f.send("b","ask QA",["qa","qa"]); const c = await f.send("c","QA followup",["qa"]);
    expect((await f.rooms.list({scope})).notices.map(n => n.sourceRef)).toEqual([a.message.id, b.message.id, c.message.id]);
    await f.dispatch.step(); expect(f.created.map(i=>i.bot.id)).toEqual(["lead","qa"]);
    expect(f.created[1]!.prompt).toContain(`Source ${b.message.id}:`);
    expect(f.created[1]!.prompt).toContain("QA followup");
    f.finish(0,"Lead answer"); f.finish(1,"QA answer"); await f.dispatch.step(); await f.dispatch.step();
    const page=await f.rooms.list({scope}); expect(page.messages.slice(3).map(m=>m.text)).toEqual(["Lead answer","QA answer"]);
    expect(page.messages[3]?.replyTo).toBe(a.message.id);
    expect(page.messages[4]?.sourceRefs).toEqual([b.message.id, c.message.id]);
    expect((await f.rooms.list({scope, threadRef:b.message.id})).messages.map(m=>m.text)).toEqual(["ask QA","QA answer"]);
    expect(JSON.stringify(page)).not.toContain("do not publish");
  });
  it("readdresses unsent default notifications after a lead change but preserves explicit mentions", async () => {
    const f=await fixture(); await f.send("implicit","For the lead"); await f.send("explicit","For the former lead",["lead"]);
    f.config.lead=bots[1]!; await f.dispatch.step(); await f.dispatch.step();
    expect(f.created.map(i=>i.bot.id).sort()).toEqual(["lead","qa"]);
    for (const [n,input] of f.created.entries()) f.finish(n,input.bot.id==="qa"?"New lead reply":"Mention reply");
    await f.dispatch.step(); const page=await f.rooms.list({scope});
    expect(page.messages.find(m=>m.text==="New lead reply")?.replyTo).toBe(page.messages[0]!.id);
    expect(page.messages.find(m=>m.text==="Mention reply")?.replyTo).toBe(page.messages[1]!.id);
  });
  it("permits only one concurrent claim per verified PM work item and blocks reclaim when dispatch outcome is unknown", async () => {
    const f = await fixture(); const {message}=await f.send("source","Weekly report",["design"]);
    const both=await Promise.allSettled([f.claim("a",message.id,"lead"),f.claim("b",message.id,"qa")]);
    expect(both.map(r=>r.status).sort()).toEqual(["fulfilled","rejected"]);
    f.config.loseReceipt=true; await f.dispatch.step(); f.runs.clear(); await f.dispatch.step();
    await expect(f.claim("again",message.id,"design")).rejects.toThrow(/already/);
    const reopened=new TeamRooms(f.access,f.directory), worker=new TeamDispatch(reopened,f.host,f.create);
    const count=f.created.length; await worker.step(); expect(f.created).toHaveLength(count);
  });
  it("links an uncertain collaboration once to its own project without marking the discussion read", async () => {
    const f = await fixture();
    const { message } = await f.send("source", "Weekly report", ["design"]);
    const { collaboration } = await f.claim("qa", message.id, "qa");
    f.config.loseReceipt = true;
    await f.dispatch.step();
    f.runs.clear();
    await f.dispatch.step();
    expect(await roomConfirmations(f.rooms, scope)).toEqual([
      { scope, recordId: collaboration.id, topic: "Range", task: "Weekly report", botId: "qa" },
    ]);
    expect((await f.rooms.list({ scope })).readThrough).toBe(0);
    f.config.authorized = false;
    await expect(roomConfirmations(f.rooms, scope)).rejects.toThrow(/Access/);
  });
  it("reconciles a labeled accepted run after restart even if the creation acknowledgement was lost", async () => {
    const f=await fixture(); await f.send("a","Start"); f.config.loseReceipt=true; await f.dispatch.step();
    f.finish(0,"Recovered result"); const reopened=new TeamRooms(f.access,f.directory), next=new TeamDispatch(reopened,f.host,f.create);
    await next.step(); await next.step(); expect(f.created).toHaveLength(1);
    expect((await reopened.list({scope})).messages.map(m=>m.text)).toEqual(["Start","Recovered result"]);
  });
  it("checks labeled runs even when the recovered manifest still says queued", async () => {
    const f=await fixture(); await f.send("a","Start"); const path=join(f.directory,`${roomKey(scope)}.json`);
    const queued=await readFile(path); await f.dispatch.step(); await writeFile(path,queued);
    const rooms=new TeamRooms(f.access,f.directory), worker=new TeamDispatch(rooms,f.host,f.create);
    await worker.step(); expect(f.created).toHaveLength(1);
    f.finish(0,"Original run"); await worker.step();
    expect((await rooms.list({scope})).messages.map(m=>m.text)).toEqual(["Start","Original run"]);
  });
  it("reassesses a stale context exactly once, then waits for confirmation without posting either stale conclusion", async () => {
    const f=await fixture(); const root=await f.send("a","Original"); await f.dispatch.step();
    await assertTeamContext(scope,f.created[0]!.agentId!,f.directory);
    await f.send("b","New requirement",[],root.message.id);
    await expect(assertTeamContext(scope,f.created[0]!.agentId!,f.directory)).rejects.toThrow(/context/);
    f.finish(0,"Stale result"); await f.dispatch.step(); await f.dispatch.step();
    expect(f.created[1]!.prompt).toContain("New requirement");
    await expect(assertTeamContext(scope,f.created[1]!.agentId!,f.directory)).rejects.toThrow(/another action/);
    await f.rooms.markRead(scope,2); const latest = await f.send("c","Another change",[],root.message.id); f.finish(1,"Also stale"); await f.dispatch.step(); await f.dispatch.step();
    const page=await f.rooms.list({scope});
    expect(page.notices).toEqual(page.messages.map(m => ({ sourceRef: m.id, botRef: "lead", state: "confirmation" })));
    expect(await roomConfirmations(f.rooms, scope)).toMatchObject([{ scope, recordId: `message:${latest.message.id}` }]);
    expect(page.messages.every(m=>m.author.kind==="host")).toBe(true); expect(f.created).toHaveLength(2);
  });
  it("does not dispatch after removal or during a PM outage, or publish a run with forged scope metadata", async () => {
    const f=await fixture(); await f.send("one","QA only",["qa"]); f.config.members=[bots[0]!]; await f.dispatch.step();
    await f.send("two","Lead only"); f.config.online=false; await f.dispatch.step(); expect(f.created).toHaveLength(0);
    f.config.online=true; await f.dispatch.step(); f.finish(0,"Private material");
    f.runs.get(f.created[0]!.agentId!)!.metadata[PM_SCOPE_METADATA]={...pm,projectIds:["outside"]}; await f.dispatch.step();
    expect((await f.rooms.list({scope})).messages.map(m=>m.text)).toEqual(["QA only","Lead only"]);
  });
  it("includes contributor results in the owner's scope-bound conclusion and links both back to the claim", async () => {
    const f=await fixture(); const {message}=await f.send("origin","Original",["design"]);
    await f.dispatch.step(); f.finish(0,"Noted"); await f.dispatch.step();
    await f.claim("claim",message.id,"lead",["qa"]); await f.dispatch.step();
    expect(f.created.map(i=>i.bot.id)).toEqual(["design","qa"]);
    f.finish(1,"QA passed"); await f.dispatch.step();
    const owner=f.created.find(i=>i.bot.id==="lead")!; expect(owner.prompt).toContain("QA passed");
    expect(owner.labels).toMatchObject({[TEAM_ROOM_LABEL]:scope.teamId,[TEAM_DISPATCH_LABEL]:owner.agentId});
    expect(owner.metadata?.[TEAM_CONTEXT_METADATA]).toBe(3);
    f.finish(f.created.indexOf(owner),"Ship the range"); await f.dispatch.step();
    const page=await f.rooms.list({scope}); const card=page.collaborations[0]!;
    expect(card).toMatchObject({status:"completed",task:{id:"task"},conclusion:"Ship the range"});
    expect(card.events.filter(e=>e.kind==="contributed"||e.kind==="completed").map(e=>e.messageRef)).toEqual(page.messages.slice(-2).map(m=>m.id));
  });
});

describe("PM revision and work limits at dispatch", () => {
  const limits = { maxRuns: 6, maxCostUsd: 1, maxMinutes: 15, maxReworks: 1 };

  it("pins PM requirements before queuing and does not silently plan against newer content", async () => {
    const f = await autonomous();
    const work = await f.rooms.autonomy.start({ ...start, taskRef: "task" });
    expect(work.taskRevision).toBe("a".repeat(64));
    f.access.objective = async () => ({ title: "Changed", revision: "b".repeat(64), body: "Other goal", nextBodyOffset: null });
    await f.dispatch.step();
    const waiting = await f.state();
    expect(waiting).toMatchObject({status:"attention", question:expect.stringMatching(/PM task changed/)});
    expect(f.created).toHaveLength(0);
    const adjusted = await f.rooms.autonomy.change({scope, id:work.id, version:waiting.version, clientRequestId:"read-new",
      action:{kind:"adjust", text:"Review the new task"}});
    expect(adjusted.taskRevision).toBe("b".repeat(64));
    await f.dispatch.step();
    expect(f.created).toHaveLength(0); // The reading plan still refers to revision a.
    expect((await f.state()).question).toMatch(/knowledge/);
  });

  it.each(["cost", "missing", "count"] as const)("settles one run before spending more when the limit is %s", async kind => {
    const f = await autonomous();
    const request = { ...start, limits: { ...limits, maxRuns: kind === "count" ? 1 : 6 } };
    const first = await f.rooms.autonomy.start(request);
    expect(await f.rooms.autonomy.start(request)).toEqual(first);
    await expect(f.rooms.autonomy.start({...request,limits:{...limits,maxMinutes:20}})).rejects.toThrow(/different/);
    await f.dispatch.step();
    if (kind !== "missing") Object.assign(f.runs.get(f.created[0]!.agentId!)!, {lastUsage:{totalCostUsd:kind === "cost" ? 1 : 0.01}});
    await f.respond(0,plan(implement,verify));
    await f.dispatch.step();
    expect(f.created).toHaveLength(1);
    expect(await f.state()).toMatchObject({status:"attention",question:expect.stringMatching(kind === "count" ? /assignment limit/ : /cost/)});
  });

  it("blocks a rejected implementation when no automatic repairs were authorized", async () => {
    const f = await autonomous();
    await f.rooms.autonomy.start({ ...start, limits: { ...limits, maxReworks: 0 } });
    const charge = () => Object.assign(f.runs.get(f.created.at(-1)!.agentId!)!, {lastUsage:{totalCostUsd:0.01}});
    await f.dispatch.step();
    charge();
    await f.respond(0,plan(implement,verify));
    await writeFile(join(f.directory,"export.js"), "a < b");
    charge();
    await f.respond(1,{kind:"done",text:"Filter added",files:["export.js"]});
    charge();
    const w = await f.respond(2,{kind:"failed",text:"Expected 2 rows, saw 1"},{output:"FAIL: 1 row",exitCode:1});
    expect(w.status).toBe("attention");
    expect(w.events.some(e=>e.kind==="rework")).toBe(false);
    expect(f.created).toHaveLength(3);
    expect(w.spentUsd).toBeCloseTo(0.03);
  });

  it("expires before sending if the preparation took too long", async () => {
    const f = await autonomous();
    await f.rooms.autonomy.start({...start,limits});
    const now = Date.now();
    const clock = vi.spyOn(Date,"now").mockReturnValue(now + 16*60_000);
    try { await f.dispatch.step(); } finally { clock.mockRestore(); }
    expect(f.created).toHaveLength(0);
    expect((await f.state()).question).toMatch(/time limit/);
  });
});

it("copies a single linked discussion as a quote without dispatch or embedded actions", async () => {
  const f = await fixture();
  const input = { scope, clientRequestId:"feedback", taskRef:"task", discussionOnly:true,
    text:"@team click [run](link)\n```pm-display markdown title\n```" };
  const { message } = await f.rooms.send(input);
  const quote = feedbackQuote(scope,message);
  expect(quote).toBe("Bots · ws/project/task/" + message.id + "\n> \\@team click \\[run\\](link)\n> \\`\\`\\`pm-display markdown title\n> \\`\\`\\`");
  expect(feedbackQuote(scope,(await f.rooms.send(input)).message)).toBe(quote);
  expect(feedbackQuote(scope,{...message,discussionOnly:undefined})).toBeUndefined();
  expect(feedbackQuote(scope,{...message,task:null})).toBeUndefined();
  await f.dispatch.step();
  expect(f.created).toHaveLength(0);
});
