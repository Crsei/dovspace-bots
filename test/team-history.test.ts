import { describe, expect, it } from "vitest";
import { draftRequest, readTeamDraft, writeTeamDraft } from "../client/team-draft";
import { TeamHistory } from "../client/team-history";
import { messageTargets } from "../client/team-mentions";
import { replyAddress, roomRecipients } from "../shared/room-routing";
import type { TeamMessage, TeamPage } from "../shared/team-chat";

function message(sequence: number): TeamMessage {
  return { sequence, id: String(sequence), text: `Report ${sequence}`, author: { kind: "host", name: null, botRef: null },
    clientRequestId: `send-${sequence}`, at: "2026-05-01T13:00:00Z", replyTo: null, threadRef: null, mentionRefs: [], task: null };
}
function page(sequences: number[], options: Partial<TeamPage> = {}): TeamPage {
  const through = sequences.at(-1) ?? 0;
  return { messages: sequences.map(message), collaborations: [], notices: [], version: through, readThrough: 0,
    throughSequence: through, latestSequence: through, hasMore: false, ...options };
}

describe("team history windows", () => {
  it("fills every missing page after a send confirmation races ahead of the reader", async () => {
    const h = new TeamHistory(async ({ after }) => {
      if (after === undefined) return page([12, 13], { hasMore: true });
      if (after === 13) return page([14, 15], { hasMore: true, latestSequence: 17 });
      if (after === 15) return page([16, 17]);
      throw new Error("Skipped the saved cursor");
    });
    await h.refresh(); h.acknowledge(message(17)); await h.refresh();
    expect(h.snapshot().messages.map(m => m.sequence)).toEqual([12, 13, 14, 15, 16, 17]);
    expect(h.snapshot().through).toBe(17);
  });
  it("keeps current status and the resume point when an earlier page arrives late", async () => {
    let deliver!: (p: TeamPage) => void;
    const delayed = new Promise<TeamPage>(resolve => { deliver = resolve; });
    const h = new TeamHistory(async ({ after, before }) => before === 8 ? delayed : after === 9
      ? page([10], { version: 14, notices: [{ sourceRef: "10", botRef: "lead", state: "confirmation" }] }) : page([8, 9], { hasMore: true }));
    await h.refresh(); const older = h.previous(); await h.refresh(); deliver(page([6, 7])); await older;
    expect(h.snapshot().messages.map(m => m.sequence)).toEqual([6, 7, 8, 9, 10]);
    expect(h.snapshot()).toMatchObject({ version: 14, through: 10, notices: [{ state: "confirmation" }] });
  });
  it("recovers from a failed reconnect without dropping cached replies", async () => {
    let disconnected = false;
    const h = new TeamHistory(async ({ after }) => {
      if (disconnected) throw new Error("offline");
      return after === undefined ? page([5]) : page([6]);
    });
    await h.refresh(); disconnected = true; await h.refresh();
    expect(h.snapshot()).toMatchObject({ failed: true, through: 5, messages: [{ sequence: 5 }] });
    disconnected = false; await h.refresh(); expect(h.snapshot().messages.map(m => m.sequence)).toEqual([5, 6]);
  });
  it("paginates sparse threads without using a filtered page as a room read receipt", async () => {
    const afters: (number | undefined)[] = [];
    const thread = new TeamHistory(async ({ after }) => {
      afters.push(after);
      const sequences = after === undefined ? [2] : after === 23 ? [25, 35] : [59];
      return page(sequences, { latestSequence: after === undefined ? 23 : 64, throughSequence: 0, hasMore: after === 23 });
    }, true);
    await thread.refresh(); await thread.refresh();
    expect(afters).toEqual([undefined, 23, 35]);
    expect(thread.snapshot().messages.map(m => m.sequence)).toEqual([2, 25, 35, 59]);
  });
});

it("restores the exact request, mentions and original reply when a send result was lost", () => {
  const d = { text: "  Review the update  ", mentions: ["reviewer"], task: { id: "weekly", title: "Weekly report" },
    reply: { id: "original", root: "original", preview: "Check the date range" }, request: "same-request" };
  const restored = readTeamDraft(writeTeamDraft(d));
  expect(restored.reply?.preview).toBe("Check the date range");
  expect(draftRequest({ ...restored, request: restored.request! })).toEqual({ text: "Review the update", mentionRefs: ["reviewer"],
    clientRequestId: "same-request", replyTo: "original", taskRef: "weekly" });
});

it("keeps an unconfirmed discussion silent after changing threads or restoring a draft", () => {
  const m = { ...message(1), author: { kind: "bot" as const, botRef: "qa", name: "Test" } };
  const reply = { ...replyAddress(m), preview: m.text };
  const base = { lead: "pm", active: ["editor"], mentions: [], works: [], collaborations: [] };
  expect(roomRecipients({ ...base, reply }).ids).toEqual(["qa"]);
  expect(roomRecipients({ ...base, reply, mentions: ["dev"] }).ids).toEqual(["dev"]);
  expect(roomRecipients({ ...base, reply, discussionOnly: true }).ids).toEqual([]);
  expect(roomRecipients({ ...base, reply: { id: "child", root: "1" },
    collaborations: [{ sourceRef: "1", ownerRef: "writer" }] }).ids).toEqual(["writer"]);
  const draft = { text: "Keep @Test as an example", mentions: [], task: null, request: "retry", reply, discussionOnly: true, expectedRecipients: [] };
  const restored = readTeamDraft(writeTeamDraft(draft));
  expect(restored.reply?.botRef).toBe("qa");
  expect(draftRequest({ ...restored, request: restored.request! })).toMatchObject({ discussionOnly: true, expectedRecipients: [], replyTo: "1", clientRequestId: "retry" });
});

it("selects the full teammate name, never treats an email or ambiguous name as a recipient", () => {
  const members = [{ id: "a", name: "Lee" }, { id: "b", name: "Lee Wong" }, { id: "c", name: "Lee" }];
  expect(messageTargets("To @Lee Wong, check jo@lee.net", [], members)).toEqual({ refs: ["b"], unresolved: false });
  expect(messageTargets("@Lee", [], members)).toEqual({ refs: [], unresolved: true });
  expect(messageTargets("@Lee", ["c"], members)).toEqual({ refs: ["c"], unresolved: false });
  expect(messageTargets("Check with @Jo", [], members).unresolved).toBe(true);
});
