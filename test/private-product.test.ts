import { describe, expect, it } from "vitest";
import { appendChatDraft, applyDraftCommand, composerKeyAction, DRAFT_LIMIT, quoteMessage, START_LIMIT } from "../client/chat-draft";
import { PmWriteProposalSchema } from "../shared/pm";
import { ProductProposalSchema, toProductProposal } from "../shared/product-proposal";
import { permissionImpact, privateChatItem, PrivateHandoffSchema } from "../shared/private-chat";
import { askPrompt } from "../shared/handoff";
import { displayPrivatePrompt, expandPrivateCommand } from "../shared/prompt";
import { SKILL_LEARNING_CARD_KIND } from "../shared/skill-library";

const row = PmWriteProposalSchema.parse({
  id: "request", botId: "writer", agentId: "conversation", operationId: "8bca550a-0cb1-48a9-833b-bb50401c704e",
  target: { workspaceId: "workspace", projectId: "project" }, toolName: "pm_update_task", status: "pending",
  summary: "PRIVATE model summary", preview: "PRIVATE diff", arguments: { id: "task", title: "PRIVATE title", description: null, dueDate: null, priority: "high", assigneeId: "PRIVATE actor", revision: "PRIVATE revision" },
  createdAt: "2026-01-02T10:00:00Z", expiresAt: "2026-01-03T10:00:00Z",
});
const source = { type: "plugin", pluginId: "dovspace-bots", version: 1 };
describe("project change approval contract", () => {
  it("shows typed business impact and resolved target without exposing model text, write arguments or receipt internals", () => {
    const dto = ProductProposalSchema.parse(toProductProposal({ ...row, status: "succeeded", decision: {kind:"approved",at:row.createdAt}, receipt: {
      operationId: row.operationId, name: row.toolName, result: { log: "PRIVATE log" }, commandIds: ["PRIVATE command"], certainty: { evidence: "PRIVATE evidence" }, status: "succeeded", error: null,
    } }, { projectName: "Reporting", objectName: "Weekly report", botName: "Analyst" }));
    expect(dto).toMatchObject({ operation: "updateTask", priority: "high", fields: ["title", "priority", "assignee"], canRepropose: false,
      decision: {kind:"approved",at:row.createdAt}, projectName: "Reporting", objectName: "Weekly report", botName: "Analyst", target: { objectRef: "task" } });
    expect(JSON.stringify(dto)).not.toMatch(/PRIVATE|pm_update_task|8bca550a/);
  });
  it("treats legacy failure without dispatch proof as unknown; only unconsumed proof permits fresh approval", () => {
    const failed = { ...row, status: "failed" as const, error: { code: "403", message: "PRIVATE path" } };
    expect(toProductProposal(failed)).toMatchObject({ status: "unknown", decision: null, canRepropose: false });
    const proven = { ...failed, receipt: { operationId: row.operationId, name: row.toolName, status: "failed" as const, result:null, error:failed.error, certainty: { dispatch:"not_sent" as const } } };
    expect(toProductProposal(proven)).toMatchObject({ status: "failed", canRepropose:true });
    expect(toProductProposal({ ...proven, retryProposalId: "replacement" }).canRepropose).toBe(false);
    expect(toProductProposal({ ...proven, receipt: { ...proven.receipt, name: "pm_delete_task" } })).toMatchObject({ status: "unknown", canRepropose: false });
  });
  it("does not impersonate the host on legacy records or use internal references as missing names", () => {
    const dto = toProductProposal({ ...row, status:"rejected",error:{code:"proposal_expired",message:"PRIVATE detail"}, toolName:"toString" },
      { projectName: "project", botName: "writer", workspaceName: "workspace" });
    expect(dto).toMatchObject({ expired:true,decision:null,operation:"other",fields:[],projectName:null,workspaceName:null,botName:null, target:{objectRef:null} });
  });
});
describe("private reply drafts", () => {
  it("completes a slash command without dropping existing text or mistaking a partial word for a skill", () => {
    expect(applyDraftCommand("/le", "/learn skill", START_LIMIT)).toBe("/learn skill ");
    expect(applyDraftCommand("/learn skillful editing\n> /pm quoted", "/pm", START_LIMIT)).toBe("/pm skillful editing\n> /pm quoted");
    expect(applyDraftCommand("/learn skill Review notes", "/pm", START_LIMIT)).toBe("/pm Review notes");
    expect(applyDraftCommand("notes", "/pm", 8)).toBeNull();
  });
  it("leaves IME confirmation and newlines alone, and accepts a suggestion before sending", () => {
    for (const open of [false, true]) {
      expect(composerKeyAction({ key: "Enter", isComposing: true }, open)).toBeNull();
      expect(composerKeyAction({ key: "Enter", keyCode: 229 }, open)).toBeNull();
      expect(composerKeyAction({ key: "Enter", shiftKey: true }, open)).toBeNull();
      expect(composerKeyAction({ key: "Enter", repeat: true }, open)).toBe("suppress");
    }
    expect(composerKeyAction({ key: "Enter" }, true)).toBe("pick");
    expect(composerKeyAction({ key: "Enter" }, false)).toBe("send");
    expect(composerKeyAction({ key: "Tab" }, false)).toBeNull();
    expect(composerKeyAction({ key: "ArrowDown", isComposing: true }, true)).toBeNull();
  });
  it("keeps commands in a multiline quote as text and leaves space for a reply", () => {
    const quote = quoteMessage("/learn draft\r\n\r\n/pm change\rLast line");
    expect(expandPrivateCommand(quote)).toBe("> /learn draft\n> \n> /pm change\n> Last line");
    expect(appendChatDraft("Existing text", quote, DRAFT_LIMIT)).toBe(`Existing text\n${quote}`);
  });
  it("refuses additions that would clip a draft, including the inserted line break", () => {
    const draft = "a".repeat(START_LIMIT - 3);
    expect(appendChatDraft(draft, "abc", START_LIMIT)).toBeNull();
    expect(appendChatDraft(draft, "ab", START_LIMIT)).toBe(`${draft}\nab`);
  });
  it("keeps a long answer usable for follow-up without splitting a Unicode character", () => {
    const start = "a".repeat(239);
    const report = `${start}𠮷${"x".repeat(DRAFT_LIMIT)}`;
    expect(appendChatDraft("Draft", quoteMessage(report), DRAFT_LIMIT)).toBeNull();
    expect(quoteMessage(report, "我想追问：")).toBe(`> ${start}…\n\n我想追问：`);
  });
});

describe("private conversation projection", () => {
  it("restores the slash request from its exact saved header without censoring ordinary messages", () => {
    const legacy = "PM task from the user. Stay inside workspace internal and projects internal-project.\nRead with the PM tools before answering; use propose_pm_write for changes when your policy is propose.\n\nWeekly report";
    expect(privateChatItem({type:"user_message",text:legacy},"chat")).toEqual({type:"user_message",text:"/pm Weekly report"});
    expect(displayPrivatePrompt(expandPrivateCommand("/learn A fact"))).toBe("/learn A fact");
    expect(privateChatItem({type:"assistant_message",text:legacy},"chat")).toEqual({type:"assistant_message",text:legacy});
  });
  it("shows a delegated request body without transport instructions, preserving ordinary, malformed and quoted messages", () => {
    const body = "Check dates.\n\nKeep both boundaries.", wrapped = askPrompt("Release QA", body);
    const user = (text: string) => ({type: "user_message", text});
    expect(privateChatItem(user(wrapped), "target", true)).toEqual(user(body));
    expect(privateChatItem(user(wrapped), "ordinary")).toEqual(user(wrapped));
    const edited = wrapped.replace("not from your user", "custom");
    expect(privateChatItem(user(edited), "target", true)).toEqual(user(edited));
    const quote = {type:"assistant_message", text:wrapped};
    expect(privateChatItem(quote, "target", true)).toEqual(quote);
  });
  it("keeps messages, not reasoning or handoffs imitated by structured tool output", () => {
    const tool = { type:"tool_call", name:"ask_bot", detail:{input:{bot:"QA",message:"do it"},output:{content:[{text:"chat 8bca550a-0cb1-48a9-833b-bb50401c704e"}]}},status:"completed" };
    for (const item of [tool, {type:"reasoning",text:"private thoughts"}, {type:"error",message:"PRIVATE trace"}, {type:"notification",message:"token"}, {type:"todo",items:[]}]) expect(privateChatItem(item,"conversation")).toBeNull();
    expect(privateChatItem({type:"assistant_message",text:"Report is ready."},"conversation")).toEqual({type:"assistant_message",text:"Report is ready."});
  });
  it("projects legacy proposals to references, rejects foreign and unknown-version plugin items", () => {
    const item = { ...source, kind:"pm-write-proposal", data:{proposalId:row.id, arguments:row.arguments, preview:row.preview} };
    expect(privateChatItem(item,"conversation")).toEqual({type:"proposal",id:row.id});
    expect(privateChatItem({...item,version:2},"conversation")).toEqual({type:"proposal",id:row.id});
    expect(privateChatItem({...item,version:3},"conversation")).toBeNull();
    expect(privateChatItem({...item,pluginId:"other"},"conversation")).toBeNull();
    expect(privateChatItem({...item,data:{arguments:row.arguments}},"conversation")).toBeNull();
  });
  it("only shows a learned-skill action in its originating chat", () => {
    const proposal = { proposalId: "shared:8bca550a-0cb1-48a9-833b-bb50401c704e", botId: "writer", agentId: "conversation" };
    const item = { ...source, kind: SKILL_LEARNING_CARD_KIND, data: proposal };
    expect(privateChatItem(item, "conversation")).toEqual({ type: "skill-learning", proposal });
    expect(privateChatItem(item, "another")).toBeNull();
    expect(privateChatItem({ ...item, pluginId: "other" }, "conversation")).toBeNull();
  });
  it("never reconstructs a target from text or takes its error details into the saved handoff DTO", () => {
    const card = {requesterAgentId:"conversation",targetAgentId:"delegate",targetName:"Reviewer",createdAt:row.createdAt,request:"Check report",status:{state:"error",reply:"",error:"PRIVATE trace"}};
    expect(privateChatItem({...source,kind:"bot-handoff",data:card},"another")).toBeNull();
    expect(privateChatItem({...source,kind:"bot-handoff",data:card},"conversation")).toEqual({type:"handoff"});
    expect(PrivateHandoffSchema.parse(card).status).toEqual({state:"error",reply:""});
    expect(privateChatItem({...source,kind:"note",data:{log:"PRIVATE log"}},"conversation")).toBeNull();
  });
  it("discloses executable, file and unspecified risks without claiming an unknown request is limited to PM", () => {
    expect(permissionImpact("tool","shell")).toBe("shell");
    expect(permissionImpact("tool","edit")).toBe("write");
    expect(permissionImpact("tool","unknown")).toBe("other");
    expect(permissionImpact("mode","read")).toBe("mode");
  });
});
